/**
 * A pure loop over `evaluateObservation` in a synthetic world (#1873): what a policy costs in refused turns,
 * pay-per-token spend, warm sessions moved and allowance left unused. The world holds the truth (each
 * subscription's capacity and usage); the policy sees only readings as old as the telemetry lag, the way routing
 * sees only its usage cache. One call is one run: no clock, no I/O, the same report for the same arguments.
 *
 * The loop stands in for what surrounds the rule in production, and only that: `Router.observe` (here a fresh
 * reading blocks at 100% until its reset) and the dispatch heat `Router.route` writes. A refused turn blocks
 * nothing by itself, as for a collected provider: only the next reading does.
 */
import { DEFAULTS } from "../../src/defaults.ts";
import { DiversityQueue } from "../../src/diversity.ts";
import { type ModelRef, refKey } from "../../src/model-ref.ts";
import { type MemberObservation, toKnowledge } from "../../src/observation.ts";
import { evaluateObservation, heatHalfLife, type PolicySpec } from "../../src/policy.ts";
import { Seeded } from "./seeded.ts";

const START = Date.parse("2030-01-01T00:00:00Z");

/** A subscription's true allowance: `capacity` units per `periodMs`, resetting whole. */
export interface Allowance {
	capacity: number;
	periodMs: number;
	/** When the first reset falls, from the start of the run. */
	firstResetMs: number;
	/** Units other clients of the same account spend each turn. */
	outsidePerTurn?: number;
}

/** A chain member: a subscription with an allowance, or without one a pay-per-token key that never refuses. */
export interface WorldMember extends ModelRef {
	allowance?: Allowance;
}

export interface World {
	/** The chain, in order. */
	members: readonly WorldMember[];
	turns: number;
	/** Time between turns. Sessions take turns in rotation, each a new user prompt. */
	turnMs: number;
	sessions: number;
	/** How old a subscription's published reading gets before it is read again. Zero is live telemetry. */
	lagMs: number;
	/** Each turn costs a whole number of units in this inclusive range, drawn from `seed`. */
	cost: readonly [number, number];
	seed: number;
}

export interface MemberReport {
	model: string;
	/** Turns it answered. */
	dispatches: number;
	/** Turns it refused: routed to it with its allowance already spent. */
	limitHits: number;
	resets: number;
	/** Mean share of the allowance left unspent at a reset; 0 with no reset. */
	unusedAtReset: number;
}

export interface SimulationReport {
	members: MemberReport[];
	/** Share of all answered cost that went to pay-per-token members. */
	payPerTokenShare: number;
	/** Answered prompts that left the session's previous model within the warm span of its last answer. */
	warmSwitches: number;
	/** Turns with no open member. */
	stalled: number;
}

/** Four decimals: enough to compare runs, and immune to the last bit of an engine's `2 ** x`. */
function rounded(value: number): number {
	return Math.round(value * 1e4) / 1e4;
}

export function simulate(spec: PolicySpec, world: World): SimulationReport {
	const random = new Seeded(world.seed);
	let at = START;
	const heat = new DiversityQueue(() => at);
	const halfLifeMs = heatHalfLife(spec);
	const truth = world.members.map(({ allowance }) => ({
		used: 0,
		resetAt: START + (allowance?.firstResetMs ?? 0),
		reading: undefined as { usedPercent: number; resetAt: number; retrievedAt: number } | undefined,
		dispatches: 0,
		limitHits: 0,
		resets: 0,
		unused: 0,
	}));
	const sessions = Array.from({ length: world.sessions }, () => ({
		previous: undefined as number | undefined,
		answeredAt: 0,
	}));
	let paid = 0;
	let spent = 0;
	let warmSwitches = 0;
	let stalled = 0;
	for (let turn = 0; turn < world.turns; turn++) {
		at = START + turn * world.turnMs;
		// Drawn every turn, so every policy faces the same costs.
		const cost = world.cost[0] + random.integer(world.cost[1] - world.cost[0] + 1);
		const members = world.members.map((member, index): MemberObservation => {
			const state = truth[index] as (typeof truth)[number];
			const { allowance } = member;
			const pass = { outcome: "pass" } as const;
			const filters: MemberObservation["filters"] = [
				{ name: "registered-authenticated", result: pass },
				{ name: "confirmed-quota", result: pass },
			];
			const ref = { provider: member.provider, id: member.id };
			if (!allowance)
				return {
					ref,
					index,
					filters: [...filters, { name: "cached-exhaustion", result: pass }],
					knowledge: toKnowledge(undefined, member.id, at, false),
				};
			while (at >= state.resetAt) {
				state.unused += Math.max(0, allowance.capacity - state.used) / allowance.capacity;
				state.resets++;
				state.used = 0;
				state.resetAt += allowance.periodMs;
			}
			state.used = Math.min(allowance.capacity, state.used + (allowance.outsidePerTurn ?? 0));
			if (!state.reading || at - state.reading.retrievedAt >= world.lagMs)
				state.reading = {
					usedPercent: (100 * Math.min(state.used, allowance.capacity)) / allowance.capacity,
					resetAt: state.resetAt,
					retrievedAt: at,
				};
			const { usedPercent, resetAt, retrievedAt } = state.reading;
			const knowledge = toKnowledge(
				{
					provider: member.provider,
					status: "available",
					retrievedAt,
					expiresAt: retrievedAt + world.lagMs,
					windows: [{ name: "allowance", scope: "provider", usedPercent, resetAt, durationMs: allowance.periodMs }],
				},
				member.id,
				at,
				true,
			);
			const full = knowledge.windows.find((window) => window.active && window.blocks);
			return {
				ref,
				index,
				filters: [
					...filters,
					{
						name: "cached-exhaustion",
						result: full
							? { outcome: "reject", reason: `${full.name} exhausted`, recheckAt: full.resetAt ?? undefined }
							: pass,
					},
				],
				knowledge,
			};
		});
		const session = sessions[turn % sessions.length] as (typeof sessions)[number];
		const previous = session.previous === undefined ? undefined : members[session.previous];
		const { evaluation } = evaluateObservation(
			spec,
			{ at, members },
			{
				reason: "user",
				...(previous ? { previous: refKey(previous.ref) } : {}),
				diversity: heat.snapshot(at, halfLifeMs),
			},
		);
		const index = members.findIndex((member) => refKey(member.ref) === evaluation.chosen);
		if (index < 0) {
			stalled++;
			continue;
		}
		// The heat `Router.route` writes: a dispatch for a new or moved session, a touch for one that stayed.
		const group = (world.members[index] as WorldMember).provider;
		if (session.previous === index) heat.touch(group, at, halfLifeMs);
		else heat.record(group, at, halfLifeMs);
		const state = truth[index] as (typeof truth)[number];
		const allowance = world.members[index]?.allowance;
		if (allowance && state.used >= allowance.capacity) {
			state.limitHits++;
			continue;
		}
		state.used += cost;
		state.dispatches++;
		spent += cost;
		if (!allowance) paid += cost;
		if (
			session.previous !== undefined &&
			session.previous !== index &&
			at - session.answeredAt < DEFAULTS.warmSessionMs
		)
			warmSwitches++;
		session.previous = index;
		session.answeredAt = at;
	}
	return {
		members: world.members.map((member, index) => {
			const { dispatches, limitHits, resets, unused } = truth[index] as (typeof truth)[number];
			return {
				model: refKey(member),
				dispatches,
				limitHits,
				resets,
				unusedAtReset: resets ? rounded(unused / resets) : 0,
			};
		}),
		payPerTokenShare: spent ? rounded(paid / spent) : 0,
		warmSwitches,
		stalled,
	};
}

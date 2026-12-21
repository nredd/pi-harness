/**
 * A pure loop over `evaluateObservation` in a synthetic world (#1873): what a policy costs in refused turns,
 * pay-per-token spend, warm sessions moved and allowance left unused. The world holds the truth (each
 * subscription's capacity and usage); the policy sees only readings as old as the telemetry lag, the way routing
 * sees only its usage cache. One call is one run: no clock, no I/O, the same report for the same arguments.
 *
 * The loop stands in for what surrounds the rule in production, and only that: `Router.observe` (here a fresh
 * reading blocks at 100% until its reset), the dispatch heat `Router.commit` writes and the session's response
 * clocks: when its last answer ended and when each turn refused since did. A refused turn blocks nothing by
 * itself, as for a collected provider: only the next reading does.
 *
 * What that leaves out, and every figure read from a report assumes:
 * - It is not the router. `Router.observe`, `decide` and `route` are not called: the exhaustion verdict and the
 *   heat write here are this file's own copies of theirs.
 * - Every turn is a `user` prompt. No continuation, `direct` request or retry is routed, and a refused prompt is
 *   dropped: its session asks again only at its next turn, with a new cost.
 * - Every subscription is measured. The only member without a reading is the pay-per-token key, so nothing here
 *   learns a limit or re-checks one.
 * - A seed changes what each turn costs, when sessions pause and each reading's refresh offset. The chain, the
 *   allowances and the order of the prompts are the world's and do not vary.
 */
import { isWarm } from "../../src/affinity.ts";
import { DEFAULTS } from "../../src/defaults.ts";
import { DiversityQueue } from "../../src/diversity.ts";
import { type ModelRef, refKey } from "../../src/model-ref.ts";
import { type MemberObservation, toKnowledge } from "../../src/observation.ts";
import { evaluateObservation, heatHalfLife, type PolicySpec } from "../../src/policy.ts";
import { Seeded } from "./seeded.ts";

const START = Date.parse("2030-01-01T00:00:00Z");

/**
 * A subscription's true allowance: `capacity` units per `periodMs`. It resets whole, or with `rolling` each unit
 * comes back `periodMs` after it was spent and the reading says `kind: "rolling"`.
 */
export interface Allowance {
	capacity: number;
	periodMs: number;
	/** When the first reset falls, from the start of the run. A rolling allowance is sampled then, not reset. */
	firstResetMs: number;
	rolling?: true;
	/** Units already spent when the run starts. */
	used?: number;
	/** Units other clients of the same account spend each turn. */
	outsidePerTurn?: number;
}

/** A chain member: a subscription with an allowance, or without one a pay-per-token key that never refuses. */
export interface WorldMember extends ModelRef {
	allowance?: Allowance;
}

/**
 * One run's world: the chain and its true allowances, who prompts when, how old readings get and what a turn
 * costs. Turn `n` belongs to session `n % sessions` and is one `user` prompt; nothing here reacts to the policy, so
 * every policy faces the same prompts at the same instants for the same costs.
 */
export interface World {
	/** The chain, in order. */
	members: readonly WorldMember[];
	/** Turns in the run. Each is a prompt, or with `idle` a slot a silent session leaves empty. */
	turns: number;
	/** Time between instants. Without `burst` every turn is its own instant; zero puts the whole run at one. */
	turnMs: number;
	/** Sessions prompting in rotation, so each prompts every `sessions * turnMs`. Equal to `turns`, every prompt is a new session's. */
	sessions: number;
	/** How old a subscription's published reading gets before it is read again. Zero is live telemetry. */
	lagMs: number;
	/** Each turn costs a whole number of units in this inclusive range, drawn from `seed`. */
	cost: readonly [number, number];
	seed: number;
	/** Turns that share one instant, after which the clock advances `turnMs`: a fan-out. Absent is 1. */
	burst?: number;
	/**
	 * Idle gaps: after a prompt, once in `oneIn` on average (seeded), its session falls silent for `ms` and leaves
	 * its turns in that time empty. Absent, no session pauses.
	 */
	idle?: { oneIn: number; ms: number };
	/**
	 * Each subscription takes its second reading a seeded offset in `[0, refreshJitterMs]` early and keeps that
	 * phase, so the members refresh on their own schedules. Absent, all refresh on the same turn.
	 */
	refreshJitterMs?: number;
	/**
	 * Leave the refused turns out of a session's clocks, as a host that reports only its last answer would: warmth
	 * is then measured from that answer alone, the rule before a refused turn carried warmth on (#1879). The
	 * policy and the warm counters read the same clocks either way.
	 */
	answerOnlyWarmth?: true;
}

/** What one chain member did over a run. */
export interface MemberReport {
	model: string;
	/** Prompts it answered. */
	dispatches: number;
	/**
	 * Prompts it refused: routed to it on a reading that showed room, with its true allowance already spent. The
	 * prompt is lost: its cost is spent nowhere, and its session asks again only at its next turn.
	 */
	limitHits: number;
	/** Resets; for a rolling allowance, whole periods elapsed. */
	resets: number;
	/** Mean share of the allowance left unspent at a reset (rolling: of the trailing period); 0 with no reset. */
	unusedAtReset: number;
}

/**
 * One run's counters. "Previous model" is the member that last answered the session, as stock Pi reports it; a
 * move is an answered prompt on any other member. Warm is the router's own `isWarm` on the clocks the router would
 * read (the instant, the end of the last answer and of each refused turn since) over `DEFAULTS.warmSessionMs`,
 * for every policy, including those that have no warm span of their own.
 */
export interface SimulationReport {
	/** One entry per chain member, in chain order. */
	members: MemberReport[];
	/**
	 * Share of all answered cost that went to pay-per-token members. A refused prompt has no answered cost, so
	 * refusing more lowers the total this is a share of: read it beside the limit hits.
	 */
	payPerTokenShare: number;
	/** Prompts of a session with a previous model that were warm, whatever came of them. */
	warmPrompts: number;
	/** Warm prompts answered by another member than the previous model: the moves a margin exists to prevent. */
	warmMoves: number;
	/** Those of `warmMoves` that had to move: a reading blocked the previous model at that prompt. */
	forcedMoves: number;
	/**
	 * Those of `warmMoves` whose session was refused at least once since its last answer. They overlap
	 * `forcedMoves`: a reading may have caught up with the allowance that refused.
	 */
	postRefusalMoves: number;
	/** Prompts with no open member: every subscription read full and no pay-per-token key behind them. */
	stalled: number;
	/** Turns a silent session left empty (`World.idle`). Not prompts. */
	idle: number;
}

/** Four decimals: enough to compare runs, and immune to the last bit of an engine's `2 ** x`. */
function rounded(value: number): number {
	return Math.round(value * 1e4) / 1e4;
}

/**
 * Run `spec` through `world` once and count what it cost. Pure: the same report for the same arguments, on Node
 * and Bun, and neither argument is written to.
 *
 * Every turn, in this order: the truth ages (resets, a rolling allowance's returns, outside usage), each
 * subscription publishes a new reading when its last is `lagMs` old, the turn's session is routed by
 * `evaluateObservation` on those readings, and the chosen member answers and is debited, or refuses when its true
 * allowance is spent. Answered, refused, stalled and idle turns add up to `world.turns`.
 */
export function simulate(spec: PolicySpec, world: World): SimulationReport {
	const random = new Seeded(world.seed);
	// Its own sequence, so pauses and refresh offsets leave every world's costs as they were.
	const schedule = new Seeded(~world.seed);
	let at = START;
	const heat = new DiversityQueue(() => at);
	const halfLifeMs = heatHalfLife(spec);
	const truth = world.members.map(({ allowance }) => ({
		used: allowance?.used ?? 0,
		// A rolling allowance's debits, oldest first; its starting usage ages out one period in.
		debits: allowance?.rolling && allowance.used ? [{ at: START, units: allowance.used }] : [],
		resetAt: START + (allowance?.firstResetMs ?? 0),
		reading: undefined as { usedPercent: number; resetAt: number; retrievedAt: number } | undefined,
		// When the next reading is due. The first comes early by the member's offset, which sets its phase.
		refreshAt: START + world.lagMs - schedule.integer((world.refreshJitterMs ?? 0) + 1),
		dispatches: 0,
		limitHits: 0,
		resets: 0,
		unused: 0,
	}));
	const sessions = Array.from({ length: world.sessions }, () => ({
		previous: undefined as number | undefined,
		answeredAt: 0,
		// Turns refused since the last answer, as `lastAnswer` reads them from a session's messages.
		failedAt: [] as number[],
		silentUntil: 0,
	}));
	let paid = 0;
	let spent = 0;
	let warmPrompts = 0;
	let warmMoves = 0;
	let forcedMoves = 0;
	let postRefusalMoves = 0;
	let stalled = 0;
	let idle = 0;
	/** Debit `units` from a member's truth; a rolling allowance remembers when, to give them back. */
	const spend = (index: number, units: number): void => {
		const state = truth[index] as (typeof truth)[number];
		state.used += units;
		if (world.members[index]?.allowance?.rolling && units > 0) state.debits.push({ at, units });
	};
	for (let turn = 0; turn < world.turns; turn++) {
		at = START + Math.floor(turn / (world.burst ?? 1)) * world.turnMs;
		// Drawn every turn, so every policy faces the same costs and the same pauses.
		const cost = world.cost[0] + random.integer(world.cost[1] - world.cost[0] + 1);
		const pauses = world.idle !== undefined && schedule.oneIn(world.idle.oneIn);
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
			if (allowance.rolling) {
				while (state.debits[0] && at >= state.debits[0].at + allowance.periodMs)
					state.used -= (state.debits.shift() as (typeof state.debits)[number]).units;
			}
			while (at >= state.resetAt) {
				state.unused += Math.max(0, allowance.capacity - state.used) / allowance.capacity;
				state.resets++;
				if (!allowance.rolling) state.used = 0;
				state.resetAt += allowance.periodMs;
			}
			const outside = allowance.outsidePerTurn ?? 0;
			if (allowance.rolling) spend(index, Math.max(0, Math.min(outside, allowance.capacity - state.used)));
			else state.used = Math.min(allowance.capacity, state.used + outside);
			if (!state.reading || at >= state.refreshAt) {
				if (state.reading) state.refreshAt = at + world.lagMs;
				state.reading = {
					usedPercent: (100 * Math.min(state.used, allowance.capacity)) / allowance.capacity,
					// A rolling window's reset is when its oldest usage ages out.
					resetAt: allowance.rolling ? (state.debits[0]?.at ?? at) + allowance.periodMs : state.resetAt,
					retrievedAt: at,
				};
			}
			const { usedPercent, resetAt, retrievedAt } = state.reading;
			const kind = allowance.rolling ? { kind: "rolling" as const } : {};
			const knowledge = toKnowledge(
				{
					provider: member.provider,
					status: "available",
					retrievedAt,
					expiresAt: retrievedAt + world.lagMs,
					windows: [
						{ name: "allowance", scope: "provider", usedPercent, resetAt, durationMs: allowance.periodMs, ...kind },
					],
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
		if (at < session.silentUntil) {
			idle++;
			continue;
		}
		if (pauses) session.silentUntil = at + (world.idle?.ms ?? 0);
		const previous = session.previous === undefined ? undefined : members[session.previous];
		// The clocks `Router.decide` hands `settle`, read the way `settle` reads them.
		const failedAt = world.answerOnlyWarmth ? [] : session.failedAt;
		const clocks = { reason: "user", at, answeredAt: session.answeredAt, failedAt } as const;
		const warm = previous !== undefined && isWarm(clocks, DEFAULTS.warmSessionMs);
		if (warm) warmPrompts++;
		const { evaluation } = evaluateObservation(
			spec,
			{ at, members },
			{
				reason: "user",
				...(previous ? { previous: refKey(previous.ref), answeredAt: session.answeredAt, failedAt } : {}),
				diversity: heat.snapshot(at, halfLifeMs),
			},
		);
		const index = members.findIndex((member) => refKey(member.ref) === evaluation.chosen);
		if (index < 0) {
			stalled++;
			continue;
		}
		// The heat `Router.commit` writes: one placement for a new or moved session, nothing for one that stayed.
		if (session.previous !== index) heat.record((world.members[index] as WorldMember).provider, at, halfLifeMs);
		const state = truth[index] as (typeof truth)[number];
		const allowance = world.members[index]?.allowance;
		if (allowance && state.used >= allowance.capacity) {
			state.limitHits++;
			session.failedAt.push(at);
			continue;
		}
		spend(index, cost);
		state.dispatches++;
		spent += cost;
		if (!allowance) paid += cost;
		const moved = session.previous !== undefined && session.previous !== index;
		if (moved && warm) {
			warmMoves++;
			if (previous?.filters.some(({ result }) => result.outcome === "reject")) forcedMoves++;
			if (session.failedAt.length) postRefusalMoves++;
		}
		session.previous = index;
		session.answeredAt = at;
		session.failedAt = [];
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
		warmPrompts,
		warmMoves,
		forcedMoves,
		postRefusalMoves,
		stalled,
		idle,
	};
}

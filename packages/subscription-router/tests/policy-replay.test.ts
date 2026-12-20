/**
 * Replay check (#1873): every `router:decision` entry persisted in `tests/fixtures/policy-replay.json` recomputes to
 * itself from its frame's observation, its `cause` and published scores included (#1874). The entries are recorded
 * bytes. Never regenerate one to make a change pass: a change that moves one replaces it and records the approved
 * cut in the README.
 */
import { readFileSync } from "node:fs";
import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { ChainEntry } from "../src/config.ts";
import { refKey } from "../src/model-ref.ts";
import {
	compilePolicy,
	type DecisionCause,
	evaluateObservation,
	fromCompiledV1,
	type PolicyEvaluation,
	type PublishedScore,
} from "../src/policy.ts";
import { type RouteDecision, toLegacyDecision } from "../src/router.ts";
import { FairnessSimulation, type ReplayFrame } from "./fixtures/fairness-simulator.ts";

const frames = JSON.parse(
	readFileSync(new URL("./fixtures/policy-replay.json", import.meta.url), "utf8"),
) as ReplayFrame[];
const persisted = frames.flatMap((frame, index) =>
	Object.entries(frame.decisions ?? {}).map(([policy, decision]) => ({ index, policy, frame, decision })),
);

/** What the production router observes for `frame`, under a profile configured like the one that recorded it. */
function observe(frame: ReplayFrame, decision: RouteDecision) {
	// Any v1 policy observes alike; a persisted evaluation carries the one that ranks.
	const simulation = new FairnessSimulation(
		[100, 100],
		decision.evaluation ? { version: 1, kind: "strict-priority" } : (decision.strategy as "ordered" | "balanced"),
	);
	simulation.clock.advance(frame.at - simulation.clock.now());
	for (const snapshot of frame.snapshots) simulation.usage.snapshots.set(snapshot.provider, structuredClone(snapshot));
	const { profile, env } = simulation;
	return { profile, env, observation: simulation.router.observe(profile, env, frame.at) };
}

/** The candidates and blocked entries a legacy record lists, read off an evaluation's rows. */
function legacyLists(evaluation: PolicyEvaluation): Pick<RouteDecision, "chosen" | "candidates" | "blocked"> {
	return {
		chosen: evaluation.chosen as string,
		candidates: evaluation.members
			.filter((row) => row.eligible)
			.map((row) => ({
				model: row.model,
				quota: row.legacyScore,
				...(row.snapshot.ageMs === null ? {} : { ageMs: row.snapshot.ageMs }),
			})),
		blocked: evaluation.members
			.filter((row) => !row.eligible)
			.map((row) => ({
				model: row.model,
				reason: row.filters.flatMap(({ result }) => (result.outcome === "reject" ? [result.reason] : []))[0] as string,
			})),
	};
}

describe("persisted decisions", () => {
	it("cover every policy kind, both legacy strategies and every request reason", () => {
		expect([...new Set(persisted.map(({ decision }) => decision.strategy))].sort()).toEqual([
			"balanced",
			"diversity-balanced",
			"lexicographic",
			"ordered",
			"remaining-balanced",
			"strict-priority",
		]);
		expect([...new Set(persisted.map(({ decision }) => decision.reason))].sort()).toEqual([
			"continuation",
			"direct",
			"user",
		]);
		expect(new Set(persisted.map(({ decision }) => decision.evaluation?.override))).toEqual(
			new Set([undefined, "none", "sticky"]),
		);
		expect([...new Set(persisted.map(({ decision }) => decision.cause.kind))].sort()).toEqual([
			"kept",
			"ranked-first",
			"switched",
		]);
		// A legacy entry kept without scoring, and a spread metric's two readings.
		expect(persisted.filter(({ decision }) => !decision.evaluation && !decision.candidates.length)).toHaveLength(3);
		expect(persisted.some(({ decision }) => decision.candidates.some((candidate) => candidate.spread))).toBe(true);
	});

	it.each(persisted)("frame $index under $policy recomputes to itself", ({ frame, decision }) => {
		const { profile, env, observation } = observe(frame, decision);
		const recorded = decision.evaluation;
		/** `Router.decide` calls a first-ranked model that is not the request's previous one `switched`. */
		const said = (cause: DecisionCause, chosen: string | null, previous: string | undefined): DecisionCause =>
			cause.kind === "ranked-first" && previous !== undefined && chosen !== previous ? { kind: "switched" } : cause;
		// No frame carries heat, so no recorded placement was spread off the best.
		expect(decision.cause.kind).not.toBe("spread");
		if (!recorded) {
			// A legacy entry carries no policy: its strategy names the spec, and the frame its request.
			const spec = compilePolicy(profile);
			const previous = frame.previous === undefined ? undefined : refKey(profile.chain[frame.previous] as ChainEntry);
			const open = observation.members.some(
				(member) => refKey(member.ref) === previous && member.filters.every(({ result }) => result.outcome === "pass"),
			);
			const { at, profile: id, strategy, reason, ...rest } = decision;
			expect({ at, id, strategy, reason }).toEqual({ at: frame.at, id: profile.id, strategy, reason: frame.reason });
			if (open && spec.affinity.keep.includes(frame.reason)) {
				// Kept without scoring: the record lists no candidate and says which rule kept the model.
				expect(rest).toEqual({
					chosen: previous,
					candidates: [],
					blocked: [],
					cause: { kind: "kept", by: frame.reason },
				});
				return;
			}
			// A scored legacy evaluation is told the request's reason, and its previous model only for a balanced
			// user prompt.
			const incumbent = reason === "user" && strategy === "balanced" ? previous : undefined;
			const { evaluation, cause } = evaluateObservation(spec, observation, {
				reason: frame.reason,
				...(incumbent ? { previous: incumbent } : {}),
			});
			expect(JSON.stringify({ ...legacyLists(evaluation), cause: said(cause, evaluation.chosen, previous) })).toBe(
				JSON.stringify(rest),
			);
			return;
		}
		// Only what the entry itself carries, plus the observation, decides it again.
		const { evaluation, cause, scores } = evaluateObservation(fromCompiledV1(recorded.policy), observation, {
			reason: recorded.reason,
			...(recorded.previous === null ? {} : { previous: recorded.previous }),
			caller: recorded.caller,
		});
		expect(JSON.stringify(evaluation)).toBe(JSON.stringify(recorded));
		const resolved = (row: { index: number }) => {
			const entry = profile.chain[row.index] as ChainEntry;
			return { entry, model: env.resolve(entry) as Model<Api> };
		};
		const recomputed = toLegacyDecision(
			{
				profile: decision.profile,
				strategy: decision.strategy,
				reason: recorded.reason as RouteDecision["reason"] & ("user" | "direct" | "continuation"),
				chosen: resolved(evaluation.members.find((row) => row.model === evaluation.chosen) as { index: number }),
				cause: said(cause, evaluation.chosen, recorded.previous ?? undefined),
				// Each open member's published score, in chain order.
				candidates: evaluation.members.flatMap((row, at) =>
					row.eligible
						? [
								{
									...resolved(row),
									...(scores[at] as PublishedScore),
									...(row.snapshot.ageMs === null ? {} : { ageMs: row.snapshot.ageMs }),
								},
							]
						: [],
				),
				blocked: [],
				evaluation,
			},
			() => frame.at,
		);
		expect(JSON.stringify(recomputed)).toBe(JSON.stringify(decision));
	});
});

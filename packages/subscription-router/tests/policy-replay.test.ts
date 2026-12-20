/**
 * Replay check (#1873): every `router:decision` entry persisted in `tests/fixtures/policy-replay.json` recomputes to
 * itself from its frame's observation. The entries are recorded bytes. Never regenerate one to make a change pass:
 * a change that moves one replaces it and records the approved cut in the README.
 */
import { readFileSync } from "node:fs";
import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { ChainEntry } from "../src/config.ts";
import { refKey } from "../src/model-ref.ts";
import { compilePolicy, evaluateObservation, fromCompiledV1, type PolicyEvaluation } from "../src/policy.ts";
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
	});

	it.each(persisted)("frame $index under $policy recomputes to itself", ({ frame, decision }) => {
		const { profile, env, observation } = observe(frame, decision);
		const recorded = decision.evaluation;
		if (!recorded) {
			// A legacy entry carries no policy: its strategy names the spec, and its evaluation was told neither the
			// request's reason nor, except for a balanced user prompt, its previous model.
			const previous =
				decision.reason === "user" && decision.strategy === "balanced" && frame.previous !== undefined
					? refKey(profile.chain[frame.previous] as ChainEntry)
					: undefined;
			const { evaluation } = evaluateObservation(compilePolicy(profile), observation, {
				reason: "user",
				...(previous ? { previous } : {}),
			});
			const { at, profile: id, strategy, reason, ...lists } = decision;
			expect({ at, id, strategy, reason }).toEqual({ at: frame.at, id: profile.id, strategy, reason: frame.reason });
			expect(JSON.stringify(legacyLists(evaluation))).toBe(JSON.stringify(lists));
			return;
		}
		// Only what the entry itself carries, plus the observation, decides it again.
		const { evaluation, cause } = evaluateObservation(fromCompiledV1(recorded.policy), observation, {
			reason: recorded.reason,
			...(recorded.previous === null ? {} : { previous: recorded.previous }),
			caller: recorded.caller,
		});
		expect(JSON.stringify(evaluation)).toBe(JSON.stringify(recorded));
		const entry = profile.chain.find((item) => refKey(item) === evaluation.chosen) as ChainEntry;
		const recomputed = toLegacyDecision(
			{
				profile: decision.profile,
				strategy: decision.strategy,
				reason: recorded.reason as RouteDecision["reason"] & ("user" | "direct" | "continuation"),
				chosen: { entry, model: env.resolve(entry) as Model<Api> },
				cause,
				candidates: [],
				blocked: [],
				evaluation,
			},
			() => frame.at,
		);
		expect(JSON.stringify(recomputed)).toBe(JSON.stringify(decision));
	});
});

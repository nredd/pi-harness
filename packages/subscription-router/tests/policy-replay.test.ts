/**
 * Replay check (#1873): every `router:decision` entry persisted in `tests/fixtures/policy-replay.json` recomputes to
 * itself from its frame's observation, its `cause` and published scores included (#1874). The entries are recorded
 * bytes. Never regenerate one to make a change pass: a change that moves one replaces it and records the approved
 * cut in the README.
 */
import { readFileSync } from "node:fs";
import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { ChainEntry, Profile } from "../src/config.ts";
import { DiversityQueue } from "../src/diversity.ts";
import { ProviderDenialLatch } from "../src/exhaustion.ts";
import { refKey } from "../src/model-ref.ts";
import {
	compilePolicy,
	type DecisionCause,
	evaluateObservation,
	type PolicyEvaluation,
	type PublishedScore,
} from "../src/policy.ts";
import { type RouteDecision, type RouteEnv, Router, toLegacyDecision } from "../src/router.ts";
import { FairnessSimulation, type ReplayFrame } from "./fixtures/fairness-simulator.ts";
import { fromCompiledV1 } from "./fixtures/hand-stated.ts";
import { CachedUsage, Clock } from "./fixtures/router.ts";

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

describe("the router's own record", () => {
	const chain = [0, 1].map((index) => ({ provider: `quota-${index}`, id: "sonnet-test" }));
	const env: RouteEnv = { resolve: (entry) => ({ ...entry, api: "test" }) as unknown as Model<Api> };

	/** `Router.decide` over cached readings (`used` percent each) and `heat` already on `quota-0`, as `route` records it. */
	function record(policy: NonNullable<Profile["policy"]>, used: [number, number], heat = 0) {
		const clock = new Clock();
		const usage = new CachedUsage(clock);
		usage.set("quota-0", used[0]);
		usage.set("quota-1", used[1]);
		const queue = new DiversityQueue(clock.now);
		for (let unit = 0; unit < heat; unit++) queue.record("quota-0", clock.now());
		const profile: Profile = { id: "recorded", name: "Recorded", chain, policy };
		const router = new Router(usage, new ProviderDenialLatch(), clock.now, undefined, undefined, queue);
		const decision = router.decide(profile, env);
		const entry = toLegacyDecision(decision as Parameters<typeof toLegacyDecision>[0], clock.now);
		// What replay recomputes from the entry and the same observation alone, never through `Router.decide`.
		const again = evaluateObservation(
			fromCompiledV1((entry.evaluation as PolicyEvaluation).policy),
			router.observe(profile, env, entry.at),
			{
				reason: "user",
				...(heat ? { diversity: queue.snapshot(entry.at) } : {}),
			},
		);
		return { entry, again };
	}

	it("lists a blocked member as the replayed rows do", () => {
		const { entry, again } = record({ version: 1, kind: "remaining-balanced" }, [100, 20]);
		expect(entry).toMatchObject({
			chosen: "quota-1/sonnet-test",
			blocked: [{ model: "quota-0/sonnet-test", reason: "weekly exhausted" }],
			candidates: [{ model: "quota-1/sonnet-test" }],
			evaluation: { members: [{ eligible: false }, { eligible: true }] },
		});
		expect(JSON.stringify(again.evaluation)).toBe(JSON.stringify(entry.evaluation));
	});

	it("records a spread placement with its heat-weighted scores as the replayed one", () => {
		const { entry, again } = record({ version: 1, kind: "diversity-balanced" }, [20, 30], 3);
		expect(entry.cause).toMatchObject({ kind: "spread", best: { score: 0.8 }, chosen: { score: 0.7 } });
		expect(entry).toMatchObject({
			chosen: "quota-1/sonnet-test",
			candidates: [{ spread: { factor: 0.25 } }, { spread: { factor: 1 } }],
		});
		expect(JSON.stringify(again.evaluation)).toBe(JSON.stringify(entry.evaluation));
		expect(again.cause).toEqual(entry.cause);
	});
});

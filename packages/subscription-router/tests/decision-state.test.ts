/** Branch-stored routing history (#1720). Plain module and plain objects only: no Pi host, fork or stock runtime. */
import { describe, expect, it } from "vitest";
import { HISTORY_LIMIT, historyFromBranch, nextHistory, ROUTE_STATE_ENTRY } from "../src/decision-state.ts";
import type { RouteDecision } from "../src/router.ts";

const decision = (chosen: string, at = 1): RouteDecision =>
	({
		at,
		profile: "p",
		strategy: "ordered",
		reason: "user",
		chosen,
		candidates: [{ model: chosen, quota: { kind: "measured", score: 0.5, window: "7d" } }],
		blocked: [{ model: "x/y", reason: "blocked" }],
	}) as RouteDecision;
const entry = (modelId: string, state: unknown, provider = "router") => ({
	type: "custom",
	customType: ROUTE_STATE_ENTRY,
	data: { provider, modelId, state },
});

describe("nextHistory", () => {
	it("stores a profile's first decision and each change of chosen model, not every route", () => {
		const first = nextHistory(undefined, [decision("a/one")]);
		expect(first).toEqual({ v: 1, decisions: [decision("a/one")] });
		expect(nextHistory(first, [decision("a/one", 2)])).toBeUndefined();
		const second = nextHistory(first, [decision("a/one", 2), decision("b/two", 3)]);
		expect(second?.decisions.map((d) => d.chosen)).toEqual(["a/one", "b/two"]);
	});

	it("stores only what status prints: the policy version and evaluation are dropped", () => {
		const traced = {
			...decision("a/one"),
			version: 1,
			evaluation: { members: [{ snapshot: "cached usage" }] },
		} as never;
		const stored = nextHistory(undefined, [traced])?.decisions[0];
		expect(stored).toEqual(decision("a/one"));
		expect(stored).not.toHaveProperty("evaluation");
		expect(stored).not.toHaveProperty("version");
	});

	it("projects nested rows too: extra fields on candidates, scores and blocked rows are not carried forward", () => {
		const row = (model: string) => ({
			model,
			ageMs: 5,
			snapshot: { windows: [1] },
			quota: { kind: "measured", score: 0.4, window: "7d", stale: 2, roundoff: 1, extra: { cached: true } },
		});
		const noisy = {
			...decision("a/one", 1),
			candidates: [
				row("a/one"),
				{ model: "b/two", quota: { kind: "fallback", reason: "usage stale", extra: 1 } },
				{ model: "c/three", quota: { kind: "unlimited", extra: 1 } },
			],
			blocked: [{ model: "x/y", reason: "blocked", resetAt: 9, extra: 1 }],
		};
		for (const prior of [undefined, { v: 1, decisions: [noisy] }]) {
			const state = nextHistory(prior, [{ ...noisy, chosen: "b/two" } as never]);
			const kept = state?.decisions.at(-1);
			expect(kept?.candidates).toEqual([
				{ model: "a/one", ageMs: 5, quota: { kind: "measured", score: 0.4, window: "7d", stale: 2 } },
				{ model: "b/two", quota: { kind: "fallback", reason: "usage stale" } },
				{ model: "c/three", quota: { kind: "unlimited" } },
			]);
			expect(kept?.blocked).toEqual([{ model: "x/y", reason: "blocked" }]);
		}
		expect(nextHistory({ v: 1, decisions: [noisy] }, [])).toBeUndefined();
		const carried = nextHistory({ v: 1, decisions: [noisy] }, [{ ...noisy, chosen: "z/last" } as never]);
		expect(carried?.decisions[0]?.candidates[0]).not.toHaveProperty("snapshot");
		expect(carried?.decisions[0]?.candidates[0]?.quota).not.toHaveProperty("roundoff");
	});

	it("drops stale fields from earlier state and keeps at most five decisions forward", () => {
		const old = (n: number) => ({ ...decision(`m${n}`, n), version: 1, evaluation: { members: [n] }, extra: true });
		const prior = { v: 1, decisions: Array.from({ length: 7 }, (_v, i) => old(i)) };
		const next = nextHistory(prior, [decision("fresh", 99)]);
		expect(next?.decisions.map((d) => d.chosen)).toEqual(["m3", "m4", "m5", "m6", "fresh"]);
		for (const kept of next?.decisions ?? [])
			expect(Object.keys(kept).sort()).toEqual(Object.keys(decision("x")).sort());
	});

	it("returns nothing when no decision was made, so no state entry is appended", () => {
		expect(nextHistory(undefined, [])).toBeUndefined();
		expect(nextHistory({ v: 1, decisions: [decision("a/one")] }, [])).toBeUndefined();
	});

	it("keeps only the last five and treats unreadable state as empty, never as authority", () => {
		let state = nextHistory(undefined, [decision("m0")]);
		for (let i = 1; i < 9; i++) state = nextHistory(state, [decision(`m${i}`, i)]);
		expect(state?.decisions.map((d) => d.chosen)).toEqual(["m4", "m5", "m6", "m7", "m8"]);
		expect(HISTORY_LIMIT).toBe(5);
		for (const bad of [null, "x", 3, { v: 2, decisions: [] }, { v: 1, decisions: "x" }])
			expect(nextHistory(bad, [decision("a/one")])?.decisions).toHaveLength(1);
	});

	it("treats state with any malformed decision as unreadable, so nothing downstream sees a bad element", () => {
		const good = decision("keep");
		const elements = [
			null,
			7,
			"x",
			{},
			{ ...good, at: "late" },
			{ ...good, at: Number.NaN },
			{ ...good, chosen: 3 },
			{ ...good, candidates: null },
			{ ...good, candidates: [null] },
			{ ...good, candidates: [{ model: "a/b" }] },
			{ ...good, candidates: [{ model: "a/b", quota: { kind: "measured", score: "x", window: "w" } }] },
			{ ...good, candidates: [{ model: "a/b", quota: { kind: "fallback" } }] },
			{ ...good, candidates: [{ model: "a/b", quota: { kind: "other" } }] },
			{ ...good, candidates: [{ model: "a/b", quota: { kind: "unlimited" }, ageMs: "old" }] },
			{ ...good, at: 8.7e15 },
			{ ...good, strategy: "anything" },
			{ ...good, reason: "whatever" },
			{ ...good, blocked: [{ reason: "x" }] },
		];
		for (const element of elements) {
			expect(
				nextHistory({ v: 1, decisions: [good, element] }, [decision("new")])?.decisions.map((d) => d.chosen),
			).toEqual(["new"]);
			expect(historyFromBranch([entry("fast", { v: 1, decisions: [good, element] })], "router")).toEqual([]);
		}
	});
});

describe("historyFromBranch", () => {
	it("returns the latest stored state of each profile of the provider, oldest first, capped", () => {
		const branch = [
			entry("fast", { v: 1, decisions: [decision("a", 1)] }),
			entry("fast", { v: 1, decisions: [decision("a", 1), decision("b", 4)] }),
			entry("deep", { v: 1, decisions: [decision("c", 2), decision("d", 3)] }),
			entry("other", { v: 1, decisions: [decision("x", 9)] }, "elsewhere"),
			{ type: "custom", customType: "something-else", data: { provider: "router", modelId: "fast", state: {} } },
			{ type: "message" },
			entry("bad", "not a history"),
		];
		expect(historyFromBranch(branch, "router").map((d) => d.chosen)).toEqual(["a", "c", "d", "b"]);
	});

	it("ignores entries with no data, a non-string model id or another provider", () => {
		const good = { v: 1, decisions: [decision("a", 1)] };
		const branch = [
			{ type: "custom", customType: ROUTE_STATE_ENTRY },
			entry("fast", good, "other"),
			{ type: "custom", customType: ROUTE_STATE_ENTRY, data: { provider: "router", modelId: 7, state: good } },
			entry("deep", good),
		];
		expect(historyFromBranch(branch, "router").map((d) => d.chosen)).toEqual(["a"]);
	});

	it("caps at the last five and is empty without a branch", () => {
		const many = { v: 1, decisions: Array.from({ length: 5 }, (_v, i) => decision(`m${i}`, i)) };
		const other = { v: 1, decisions: [decision("late", 99)] };
		const got = historyFromBranch([entry("a", many), entry("b", other)], "router");
		expect(got.map((d) => d.chosen)).toEqual(["m1", "m2", "m3", "m4", "late"]);
		expect(historyFromBranch(undefined, "router")).toEqual([]);
	});

	it("a resumed branch continues from its stored history", () => {
		const stored = nextHistory(undefined, [decision("a/one", 1)]);
		const resumed = historyFromBranch([entry("fast", stored)], "router");
		expect(nextHistory({ v: 1, decisions: resumed }, [decision("a/one", 2)])).toBeUndefined();
		expect(nextHistory({ v: 1, decisions: resumed }, [decision("b/two", 3)])?.decisions).toHaveLength(2);
	});
});

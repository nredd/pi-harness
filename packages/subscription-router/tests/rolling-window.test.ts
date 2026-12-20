/**
 * A rolling window has no reset moment (#1875): its `resetAt` is when its oldest usage ages out, so the one `score`
 * gives it time left 1. A table of fixed against rolling scores, the issue's repro through the real ledger and
 * evaluator, and seeded properties, the same on Node and Bun.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { Profile, WindowConfig } from "../src/config.ts";
import { DEFAULTS } from "../src/defaults.ts";
import { ProviderDenialLatch } from "../src/exhaustion.ts";
import { refKey } from "../src/model-ref.ts";
import { observeWindows, toKnowledge } from "../src/observation.ts";
import { compilePolicy, evaluateObservation } from "../src/policy.ts";
import { Router } from "../src/router.ts";
import { PACE, type RankMetric, type Score, score } from "../src/selection.ts";
import { UsageService, type UsageSnapshot, type UsageWindow } from "../src/usage.ts";
import { VirtualUsageLedger } from "../src/virtual-usage.ts";
import { Seeded } from "./fixtures/seeded.ts";

const SEED = 0x1875;
const CASES = 2_000;
const T0 = Date.parse("2030-01-01T00:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const WEEK = 168 * HOUR;
/** The flat bound `score` puts on a remaining fraction. */
const ROUNDOFF = 4 * Number.EPSILON;

const CAPPED: RankMetric & { kind: "pace" } = { kind: "pace", cap: DEFAULTS.headroomCap };
const SPREAD: RankMetric & { kind: "pace" } = { ...CAPPED, spread: { halfLifeMs: DEFAULTS.halfLifeMs } };
const REMAINING: RankMetric & { kind: "remaining" } = { kind: "remaining", window: "binding" };
/** Every metric the one `score` computes; chain order has none. */
const METRICS = [PACE, CAPPED, SPREAD, REMAINING, { kind: "remaining", window: { name: "weekly" } }] as const;

const A = { provider: "provider-a", id: "model-x" };
const B = { provider: "provider-b", id: "model-x" };
const C = { provider: "provider-c", id: "model-x" };

function reading(provider: string, at: number, windows: UsageWindow[]): UsageSnapshot {
	return { provider, status: "available", retrievedAt: at, expiresAt: at + MINUTE, windows };
}

/** The score of `windows` read fresh at `at`; no dispatch heat. */
function scoreOf(metric: (typeof METRICS)[number], windows: UsageWindow[], at = T0): Score {
	return score(metric, toKnowledge(reading(A.provider, at, windows), A.id, at, true), at);
}

/** What the ledger reports for `provider-a`'s declared windows at its own clock; the ledger types it more widely. */
function declaredReading(ledger: VirtualUsageLedger, declaredWindows: WindowConfig[]): UsageSnapshot {
	const snapshot = ledger.snapshotFor({ provider: A.provider, quotaGroup: A.provider, declaredWindows });
	if (!snapshot) throw new Error("declared windows always give a reading");
	return snapshot as UsageSnapshot;
}

function measured(scored: Score): Extract<Score, { kind: "measured" }> {
	if (scored.kind !== "measured") throw new Error(`expected a measured score, got ${scored.reason}`);
	return scored;
}

describe("a rolling window's score", () => {
	/** 10% of a 5 h window used at `T0`, so the reported `resetAt` is `T0 + 5 h`. */
	const window = (kind?: UsageWindow["kind"]): UsageWindow => ({
		name: "5h",
		scope: "provider",
		usedPercent: 10,
		resetAt: T0 + 5 * HOUR,
		durationMs: 5 * HOUR,
		...(kind ? { kind } : {}),
	});

	// Elapsed since the usage, then the fixed-reset `pace`, capped `pace` and `remaining`, then the rolling figure.
	it.each([
		["1 min", MINUTE, 0.903, 0.903, 0.9, 0.9],
		["2 h 30 min", 150 * MINUTE, 1.8, 1.8, 0.9, 0.9],
		["4 h", 4 * HOUR, 4.5, 4.5, 0.9, 0.9],
		["4 h 45 min", 285 * MINUTE, 18, 5, 0.9, 0.9],
		["4 h 59 min", 299 * MINUTE, 18, 5, 0.9, 0.9],
	])(
		"is the remaining fraction %s after the usage, whatever a fixed reset scores",
		(_label, elapsed, pace, capped, remaining, rolling) => {
			const at = T0 + elapsed;
			for (const kind of [undefined, "calendar"] as const) {
				expect(measured(scoreOf(PACE, [window(kind)], at)).base).toBeCloseTo(pace, 3);
				expect(measured(scoreOf(CAPPED, [window(kind)], at)).base).toBeCloseTo(capped, 3);
				expect(measured(scoreOf(REMAINING, [window(kind)], at)).base).toBe(remaining);
			}
			for (const metric of [PACE, CAPPED, REMAINING]) {
				expect(scoreOf(metric, [window("rolling")], at)).toEqual({
					kind: "measured",
					value: rolling,
					base: rolling,
					limiter: ["5h"],
					measurement: "reported",
					spread: 1,
					// Time left 1 leaves the uncapped pace's bound unscaled.
					roundoff: ROUNDOFF,
				});
			}
			// Spread still weighs a rolling window: never routed doubles it.
			expect(measured(scoreOf(SPREAD, [window("rolling")], at))).toMatchObject({ base: rolling, value: 2 * rolling });
		},
	);

	it("lets a rolling window limit a member a late fixed window used to mask", () => {
		const at = T0 + 4 * HOUR;
		const weekly: UsageWindow = {
			name: "weekly",
			scope: "provider",
			usedPercent: 50,
			resetAt: at + WEEK / 2,
			durationMs: WEEK,
		};
		// The weekly window paces at exactly 1; the 5 h one is 4.5 when fixed and 0.9 when rolling.
		expect(measured(scoreOf(PACE, [window(), weekly], at))).toMatchObject({ base: 1, limiter: ["weekly"] });
		expect(measured(scoreOf(PACE, [window("rolling"), weekly], at))).toMatchObject({ base: 0.9, limiter: ["5h"] });
	});

	it("keeps `resetAt` on the observed window, for display and for blocking", () => {
		const at = T0 + 4 * HOUR;
		const windows = [window("rolling"), window("calendar"), window(), { ...window("rolling"), usedPercent: 100 }];
		const snapshot = reading(A.provider, at, windows);
		const observed = observeWindows(snapshot, A.id, at);
		expect(observed.map((entry) => entry.rolling)).toEqual([true, undefined, undefined, true]);
		// Only a rolling window carries the mark; no other window gains a key.
		expect(observed.map((entry) => "rolling" in entry)).toEqual([true, false, false, true]);
		expect(observed.map((entry) => entry.resetAt)).toEqual(windows.map(() => T0 + 5 * HOUR));
		expect(observed.map((entry) => entry.blocks)).toEqual([false, false, false, true]);
		const usage = new UsageService({
			now: () => at,
			fetch: async () => {
				throw new Error("must not fetch");
			},
			getAccessToken: async () => {
				throw new Error("must not authenticate");
			},
		});
		expect(usage.decisionFor(A, snapshot)).toMatchObject({ block: true, window: "5h", resetAt: T0 + 5 * HOUR });
		expect(scoreOf(PACE, [windows[3] as UsageWindow], at)).toMatchObject({ kind: "measured", value: 0 });
	});
});

describe("the repro: 10% of a declared rolling 5 h window spent in one request, then nothing", () => {
	const DECLARED: WindowConfig[] = [
		{ name: "5h", kind: "rolling", durationMinutes: 300, unit: "tokens", scope: "provider", limits: 1_000 },
	];

	/** The production router over the real ledger for `provider-a` and collector-style readings for the others. */
	function decide(policy: Profile["strategy"] | NonNullable<Profile["policy"]>, at: number) {
		const ledger = new VirtualUsageLedger(undefined, () => at);
		ledger.record({ quotaGroup: A.provider, modelId: A.id, at: T0, tokens: 100 });
		const snapshots: Record<string, UsageSnapshot> = {
			[A.provider]: declaredReading(ledger, DECLARED),
			// 70% left with 90% of the window ahead.
			[B.provider]: reading(B.provider, at, [
				{ name: "weekly", scope: "provider", usedPercent: 30, resetAt: at + 0.9 * WEEK, durationMs: WEEK },
			]),
			// Untouched, with its whole window ahead.
			[C.provider]: reading(C.provider, at, [
				{ name: "weekly", scope: "provider", usedPercent: 0, resetAt: at + WEEK, durationMs: WEEK },
			]),
		};
		const usage = new UsageService({
			now: () => at,
			fetch: async () => {
				throw new Error("must not fetch");
			},
			getAccessToken: async () => {
				throw new Error("must not authenticate");
			},
		});
		const router = new Router(
			{
				decisionFor: (ref) => usage.decisionFor(ref, snapshots[ref.provider]),
				peek: (provider) => snapshots[provider],
			},
			new ProviderDenialLatch(),
			() => at,
		);
		const profile: Profile = {
			id: "repro",
			name: "Repro",
			chain: [A, B, C],
			...(typeof policy === "object" ? { policy } : { strategy: policy }),
		};
		const observation = router.observe(
			profile,
			{ resolve: (entry) => ({ ...entry, api: "test" }) as unknown as Model<Api>, isSubscriptionOAuth: () => true },
			at,
		);
		const { evaluation } = evaluateObservation(compilePolicy(profile), observation, { reason: "user" });
		return {
			chosen: evaluation.chosen,
			scores: evaluation.members.map(({ legacyScore }) =>
				legacyScore.kind === "measured" ? Number(legacyScore.score.toFixed(3)) : legacyScore.reason,
			),
			limiter: evaluation.members[0]?.legacyScore,
		};
	}

	// Before #1875 `provider-a` scored 0.903, 4.500 and 18.000 in the first three rows and was chosen in the last
	// three: it outranked the untouched `provider-c` on nothing but the age of its own usage.
	const ROWS = [
		["1 min", MINUTE, 0.9, C],
		["4 h", 4 * HOUR, 0.9, C],
		["4 h 45 min", 285 * MINUTE, 0.9, C],
		["4 h 59 min 59 s", 5 * HOUR - 1_000, 0.9, C],
		// Aged out: full again, and chain order breaks the tie with `provider-c`.
		["5 h", 5 * HOUR, 1, A],
		["6 h", 6 * HOUR, 1, A],
	] as const;

	describe.each([
		["balanced", "balanced"],
		["diversity-balanced", { version: 1, kind: "diversity-balanced" }],
	] as const)("%s", (_name, policy) => {
		it.each(ROWS)("scores it the same %s later", (_label, elapsed, expected, chosen) => {
			const decided = decide(policy, T0 + elapsed);
			expect(decided.scores).toEqual([expected, 0.778, 1]);
			expect(decided.chosen).toBe(refKey(chosen));
			expect(decided.limiter).toMatchObject({ window: "5h", basis: "observed" });
		});
	});
});

describe("seeded properties", () => {
	const KINDS = [undefined, "calendar", "rolling", "rolling"] as const;

	/** Valid readings mixed with exact limits, passed resets and values no reading should carry, of every kind. */
	function usageWindow(random: Seeded): UsageWindow {
		const kind = random.choose(KINDS);
		return {
			name: random.choose(["5h", "weekly", "weekly", "monthly"]),
			scope: random.choose(["provider", "provider", "model"]),
			families: random.choose([undefined, ["x"], ["y"], ["x", "y"]]),
			usedPercent: random.choose([random.next() * 100, random.next() * 100, 0, 50, 99.99, 100, 104, -1, Number.NaN]),
			resetAt: random.choose([undefined, T0 - 1, T0 + 1, T0 + MINUTE, T0 + HOUR, T0 + 5 * HOUR, T0 + WEEK]),
			durationMs: random.choose([undefined, 0, HOUR, 5 * HOUR, WEEK]),
			basis: random.choose([undefined, undefined, "observed", "inferred"]),
			...(kind ? { kind } : {}),
		};
	}

	/** A member's reading and a way to score any variant of it under one metric, freshness and heat. */
	function scored(random: Seeded) {
		const snapshot: UsageSnapshot = {
			provider: A.provider,
			status: "available",
			retrievedAt: T0 - random.choose([0, 0, MINUTE, DEFAULTS.staleGraceMs, DEFAULTS.staleGraceMs + 1]),
			expiresAt: T0 + random.choose([-1, MINUTE, MINUTE]),
			windows: Array.from({ length: random.integer(4) }, () => usageWindow(random)),
			...(random.oneIn(6) ? { credits: { available: true, unlimited: true } } : {}),
		};
		const fresh = !random.oneIn(4);
		const metric = random.choose(METRICS);
		const heat = random.choose([
			undefined,
			{ heat: random.next() * 3, lastRoutedAt: T0 - random.choose([0, MINUTE, HOUR]) },
		]);
		return {
			snapshot,
			metric,
			of: (windows: UsageWindow[]) =>
				score(metric, toKnowledge({ ...snapshot, windows }, "model-x", T0, fresh), T0, heat),
		};
	}

	it("scores a rolling window as one of unknown duration, and a calendar window as an unmarked one", () => {
		const random = new Seeded(SEED);
		let moved = 0;
		let kept = 0;
		for (let index = 0; index < CASES; index++) {
			const { snapshot, of } = scored(random);
			const label = `seed=0x${SEED.toString(16)} case=${index}`;
			const actual = of(snapshot.windows);
			// Time left 1 is what a window with no usable duration has always scored.
			const stripped = snapshot.windows.map(({ kind, ...window }) =>
				kind === "rolling" ? { ...window, durationMs: undefined } : window,
			);
			expect(actual, label).toEqual(of(stripped));
			// What the same reading scored when a rolling window was read as a fixed reset.
			const unmarked = of(snapshot.windows.map(({ kind: _kind, ...window }) => window));
			if (snapshot.windows.every(({ kind }) => kind !== "rolling")) {
				expect(actual, label).toEqual(unmarked);
				if (actual.kind === "measured" && actual.base !== 1) kept++;
			} else if (JSON.stringify(actual) !== JSON.stringify(unmarked)) moved++;
		}
		expect(moved).toBeGreaterThan(CASES / 40);
		expect(kept).toBeGreaterThan(CASES / 20);
	});

	it("does not move with a rolling window's reset or duration while the window is open", () => {
		const random = new Seeded(SEED);
		let limited = 0;
		for (let index = 0; index < CASES; index++) {
			const { snapshot, metric, of } = scored(random);
			const before = of(snapshot.windows);
			let changed = 0;
			const windows = snapshot.windows.map((window) => {
				if (window.kind !== "rolling" || (window.resetAt !== undefined && window.resetAt <= T0)) return window;
				changed++;
				return {
					...window,
					resetAt: random.choose([undefined, T0 + 1, T0 + MINUTE, T0 + 3 * HOUR, T0 + WEEK]),
					durationMs: random.choose([undefined, MINUTE, HOUR, WEEK]),
				};
			});
			if (!changed) continue;
			if (metric.kind === "pace" && before.kind === "measured" && before.base > 0 && before.base < 1) limited++;
			expect(of(windows), `seed=0x${SEED.toString(16)} case=${index}`).toEqual(before);
		}
		expect(limited).toBeGreaterThan(CASES / 20);
	});

	it("with no new usage is constant until usage ages out, and never falls when it does", () => {
		const random = new Seeded(SEED);
		let constant = 0;
		let rose = 0;
		let refilled = 0;
		for (let index = 0; index < CASES / 10; index++) {
			let now = T0;
			const ledger = new VirtualUsageLedger(undefined, () => now);
			const declared: WindowConfig[] = Array.from({ length: 1 + random.integer(3) }, (_, position) => ({
				name: random.choose(["5h", "weekly", `window-${position}`]),
				kind: "rolling",
				durationMinutes: random.choose([30, 60, 300, 1_440]),
				unit: random.choose(["requests", "tokens"]),
				scope: "provider",
				limits: random.choose([20, 1_000, 50_000]),
			}));
			// Usage arrives over the first two hours, then stops for good.
			for (let spend = 1 + random.integer(8); spend > 0; spend--) {
				now += random.integer(15 * MINUTE);
				ledger.record({ quotaGroup: A.provider, modelId: A.id, at: now, requests: 1, tokens: random.integer(2_000) });
			}
			const read = () => {
				const snapshot = declaredReading(ledger, declared);
				return {
					used: snapshot.windows.map(({ quantity }) => quantity?.used),
					scores: METRICS.map((metric) => score(metric, toKnowledge(snapshot, A.id, now, true), now)),
				};
			};
			let before = read();
			while (now < T0 + 27 * HOUR) {
				now += random.choose([1, 1_000, MINUTE, 7 * MINUTE, HOUR, 3 * HOUR]);
				const after = read();
				const label = `seed=0x${SEED.toString(16)} case=${index} at=T0+${now - T0}`;
				if (JSON.stringify(after.used) === JSON.stringify(before.used)) {
					constant++;
					expect(after.scores, label).toEqual(before.scores);
				} else {
					for (const [position, scoredAfter] of after.scores.entries()) {
						const scoredBefore = before.scores[position] as Score;
						expect(scoredAfter.kind, label).toBe(scoredBefore.kind);
						if (scoredAfter.kind !== "measured" || scoredBefore.kind !== "measured") continue;
						expect(scoredAfter.value, label).toBeGreaterThanOrEqual(scoredBefore.value);
						if (scoredAfter.value > scoredBefore.value) rose++;
					}
				}
				before = after;
			}
			// Every window is longer than nothing and shorter than the 25 h since the last usage.
			expect(before.used.every((used) => used === 0)).toBe(true);
			for (const final of before.scores) if (final.kind === "measured" && final.base === 1) refilled++;
		}
		expect(constant).toBeGreaterThan(CASES);
		expect(rose).toBeGreaterThan(CASES / 10);
		expect(refilled).toBeGreaterThan(CASES / 5);
	});
});

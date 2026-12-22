/** Every `strategy` and `policy.kind` is one `PolicySpec`, ranked by one `score` and one margin comparator. */
import { describe, expect, it } from "vitest";
import type { Profile, Strategy } from "../src/config.ts";
import { DEFAULTS } from "../src/defaults.ts";
import { type Knowledge, STALE_GRACE_MS, toKnowledge } from "../src/observation.ts";
import {
	canonicalPolicy,
	compilePolicy,
	evaluateObservation,
	heatHalfLife,
	type PolicySpec,
	type PolicyV1,
	toCompiledV1,
} from "../src/policy.ts";
import {
	compareScores,
	keepsIncumbent,
	PACE,
	type RankMetric,
	type Score,
	scoreKnowledge as score,
	toQuotaScore,
} from "../src/selection.ts";
import type { UsageSnapshot, UsageWindow } from "../src/usage.ts";
import { evaluateDecision, fromCompiledV1, type PolicyMember, selectCandidate } from "./fixtures/hand-stated.ts";

const AT = 1_800_000_000_000;
const HOUR = 3_600_000;
const ROUNDOFF = 4 * Number.EPSILON;
const CHAIN = [
	{ provider: "provider-a", id: "model-x" },
	{ provider: "provider-b", id: "model-x" },
];
const [A, B] = ["provider-a/model-x", "provider-b/model-x"];

function profile(config: { strategy?: Strategy; policy?: PolicyV1 }): Profile {
	return { id: "test", name: "test", chain: CHAIN, ...config };
}

function window(usedPercent: number, extra: Partial<UsageWindow> = {}): UsageWindow {
	return { name: "5h", scope: "provider", usedPercent, resetAt: AT + 5 * HOUR, durationMs: 5 * HOUR, ...extra };
}

function snapshot(windows: UsageWindow[], extra: Partial<UsageSnapshot> = {}): UsageSnapshot {
	return {
		provider: "provider-a",
		status: "available",
		retrievedAt: AT,
		expiresAt: AT + 300_000,
		windows,
		...extra,
	};
}

function knowledge(windows: UsageWindow[], extra: Partial<UsageSnapshot> = {}): Knowledge {
	return toKnowledge(snapshot(windows, extra), "model-x", AT, true);
}

function measured(value: number, roundoff = 0, base = value): Score {
	return { kind: "measured", value, base, limiter: ["5h"], measurement: "reported", spread: 1, roundoff };
}

const UNKNOWN: Score = { kind: "unknown", reason: "usage missing" };
const SPREAD: RankMetric & { kind: "pace" } = { kind: "pace", cap: 5, spread: { halfLifeMs: 300_000 } };
const REMAINING: RankMetric & { kind: "remaining" } = { kind: "remaining", window: "binding" };

it("gathers every tunable in one defaults object", () => {
	expect(DEFAULTS).toStrictEqual({
		switchMargin: 1,
		legacyMargin: 0.2,
		marginFloor: 0.01,
		timeLeftFloor: 0.05,
		headroomCap: 5,
		heatWeight: 1,
		halfLifeMs: 300_000,
		warmSessionMs: 300_000,
		staleGraceMs: 900_000,
	});
	expect(STALE_GRACE_MS).toBe(DEFAULTS.staleGraceMs);
});

describe("compilePolicy", () => {
	const remainingKey = { metric: "remaining", window: "binding", direction: "desc" } as const;
	const chainKey = { metric: "chain-index", direction: "asc" } as const;
	const rows: {
		name: string;
		config: { strategy?: Strategy; policy?: PolicyV1 };
		spec: PolicySpec;
		serialized: string;
	}[] = [
		{
			name: "no strategy",
			config: {},
			spec: { legacy: "ordered", rank: { kind: "chain" }, affinity: { keep: ["continuation"], margin: 0 } },
			serialized:
				'{"version":1,"legacy":"ordered","by":[{"metric":"chain-index","direction":"asc"}],"stickiness":"continuation","switchMargin":0}',
		},
		{
			name: "strategy ordered",
			config: { strategy: "ordered" },
			spec: { legacy: "ordered", rank: { kind: "chain" }, affinity: { keep: ["continuation"], margin: 0 } },
			serialized:
				'{"version":1,"legacy":"ordered","by":[{"metric":"chain-index","direction":"asc"}],"stickiness":"continuation","switchMargin":0}',
		},
		{
			name: "strategy balanced",
			config: { strategy: "balanced" },
			spec: {
				legacy: "balanced",
				rank: { kind: "pace" },
				affinity: { keep: ["continuation", "direct"], margin: 0.2 },
			},
			serialized:
				'{"version":1,"legacy":"balanced","by":[{"metric":"legacy-reset-headroom","direction":"desc"},{"metric":"chain-index","direction":"asc"}],"stickiness":"legacy-balanced","switchMargin":0.2}',
		},
		{
			name: "strict-priority",
			config: { policy: { version: 1, kind: "strict-priority" } },
			spec: { rank: { kind: "chain" }, affinity: { keep: [], margin: 0 } },
			serialized:
				'{"version":1,"by":[{"metric":"chain-index","direction":"asc"}],"stickiness":"none","switchMargin":0}',
		},
		{
			name: "remaining-balanced",
			config: { policy: { version: 1, kind: "remaining-balanced" } },
			spec: { rank: { kind: "remaining", window: "binding" }, affinity: { keep: ["continuation"], margin: 0 } },
			serialized:
				'{"version":1,"by":[{"metric":"remaining","window":"binding","direction":"desc"},{"metric":"chain-index","direction":"asc"}],"stickiness":"continuation","switchMargin":0}',
		},
		{
			name: "remaining-balanced with both knobs",
			config: { policy: { version: 1, kind: "remaining-balanced", switchMargin: 0.5, stickiness: "none" } },
			spec: { rank: { kind: "remaining", window: "binding" }, affinity: { keep: [], margin: 0.5, floor: 0.01 } },
			serialized:
				'{"version":1,"by":[{"metric":"remaining","window":"binding","direction":"desc"},{"metric":"chain-index","direction":"asc"}],"stickiness":"none","switchMargin":0.5}',
		},
		{
			name: "diversity-balanced",
			config: { policy: { version: 1, kind: "diversity-balanced" } },
			spec: {
				rank: { kind: "pace", cap: 5, spread: { halfLifeMs: 300_000 } },
				affinity: { keep: ["continuation"], margin: 1, floor: 0.01, warmMs: 300_000 },
			},
			serialized:
				'{"version":1,"by":[{"metric":"diversity-headroom","direction":"desc"},{"metric":"chain-index","direction":"asc"}],"stickiness":"continuation","switchMargin":1,"halfLifeMs":300000}',
		},
		{
			// A profile's own margin wins over the default.
			name: "diversity-balanced at an explicit margin",
			config: { policy: { version: 1, kind: "diversity-balanced", switchMargin: 0.2 } },
			spec: {
				rank: { kind: "pace", cap: 5, spread: { halfLifeMs: 300_000 } },
				affinity: { keep: ["continuation"], margin: 0.2, floor: 0.01, warmMs: 300_000 },
			},
			serialized:
				'{"version":1,"by":[{"metric":"diversity-headroom","direction":"desc"},{"metric":"chain-index","direction":"asc"}],"stickiness":"continuation","switchMargin":0.2,"halfLifeMs":300000}',
		},
		{
			name: "diversity-balanced with session stickiness and every knob",
			config: {
				policy: {
					version: 1,
					kind: "diversity-balanced",
					switchMargin: 0,
					stickiness: "session",
					halfLifeMinutes: 2,
				},
			},
			spec: {
				rank: { kind: "pace", cap: 5, spread: { halfLifeMs: 120_000 } },
				affinity: { keep: ["continuation", "user"], margin: 0, warmMs: 300_000 },
			},
			serialized:
				'{"version":1,"by":[{"metric":"diversity-headroom","direction":"desc"},{"metric":"chain-index","direction":"asc"}],"stickiness":"session","switchMargin":0,"halfLifeMs":120000}',
		},
		{
			name: "diversity-balanced without stickiness",
			config: { policy: { version: 1, kind: "diversity-balanced", stickiness: "none" } },
			spec: {
				rank: { kind: "pace", cap: 5, spread: { halfLifeMs: 300_000 } },
				affinity: { keep: [], margin: 1, floor: 0.01, warmMs: 300_000 },
			},
			serialized:
				'{"version":1,"by":[{"metric":"diversity-headroom","direction":"desc"},{"metric":"chain-index","direction":"asc"}],"stickiness":"none","switchMargin":1,"halfLifeMs":300000}',
		},
		{
			name: "lexicographic on a named window",
			config: {
				policy: {
					version: 1,
					kind: "lexicographic",
					by: [{ metric: "remaining", window: { name: "weekly" }, direction: "desc" }, chainKey],
					switchMargin: 0.1,
				},
			},
			spec: {
				rank: { kind: "remaining", window: { name: "weekly" } },
				affinity: { keep: ["continuation"], margin: 0.1, floor: 0.01 },
			},
			serialized:
				'{"version":1,"by":[{"metric":"remaining","window":{"name":"weekly"},"direction":"desc"},{"metric":"chain-index","direction":"asc"}],"stickiness":"continuation","switchMargin":0.1}',
		},
		{
			name: "lexicographic on chain order, sticky",
			config: { policy: { version: 1, kind: "lexicographic", by: [chainKey], stickiness: "continuation" } },
			spec: { rank: { kind: "chain" }, affinity: { keep: ["continuation"], margin: 0 } },
			serialized:
				'{"version":1,"by":[{"metric":"chain-index","direction":"asc"}],"stickiness":"continuation","switchMargin":0}',
		},
	];

	it.each(rows)("compiles $name to one PolicySpec", ({ config, spec, serialized }) => {
		const compiled = compilePolicy(profile(config));
		expect(compiled).toStrictEqual(spec);
		// The serialized expansion keeps its persisted bytes and reads back as the same spec.
		expect(JSON.stringify(toCompiledV1(compiled))).toBe(serialized);
		expect(fromCompiledV1(toCompiledV1(compiled))).toStrictEqual(spec);
		expect(heatHalfLife(compiled)).toBe(spec.rank.kind === "pace" ? spec.rank.spread?.halfLifeMs : undefined);
	});

	it("covers every strategy and policy kind", () => {
		expect(new Set(rows.map(({ config }) => config.policy?.kind ?? config.strategy ?? "omitted"))).toEqual(
			new Set([
				"omitted",
				"ordered",
				"balanced",
				"strict-priority",
				"remaining-balanced",
				"diversity-balanced",
				"lexicographic",
			]),
		);
	});

	it("strict-priority deep-equals chain-only lexicographic", () => {
		expect(compilePolicy(profile({ policy: { version: 1, kind: "strict-priority" } }))).toStrictEqual(
			compilePolicy(profile({ policy: { version: 1, kind: "lexicographic", by: [chainKey] } })),
		);
	});

	it("remaining-balanced deep-equals lexicographic on binding remaining", () => {
		for (const by of [[remainingKey], [remainingKey, chainKey]])
			expect(compilePolicy(profile({ policy: { version: 1, kind: "remaining-balanced" } }))).toStrictEqual(
				compilePolicy(profile({ policy: { version: 1, kind: "lexicographic", by } })),
			);
	});

	it("states each alias as the lexicographic policy it stands for, with its knobs", () => {
		const strict: PolicyV1 = { version: 1, kind: "strict-priority" };
		expect(canonicalPolicy(strict)).toStrictEqual({ version: 1, kind: "lexicographic", by: [chainKey] });
		// The alias is not rewritten: the configured policy keeps its own name.
		expect(strict).toStrictEqual({ version: 1, kind: "strict-priority" });
		for (const switchMargin of [undefined, 0, 0.2, 1])
			for (const stickiness of [undefined, "none", "continuation"] as const) {
				const knobs = {
					...(switchMargin === undefined ? {} : { switchMargin }),
					...(stickiness === undefined ? {} : { stickiness }),
				};
				const alias: PolicyV1 = { version: 1, kind: "remaining-balanced", ...knobs };
				const long: PolicyV1 = { version: 1, kind: "lexicographic", by: [remainingKey, chainKey], ...knobs };
				expect(canonicalPolicy(alias)).toStrictEqual(long);
				expect(canonicalPolicy(long)).toBe(long);
				const [short, spelled] = [alias, long].map((policy) => compilePolicy(profile({ policy })));
				expect(short).toStrictEqual(spelled);
				expect(JSON.stringify(toCompiledV1(short as PolicySpec))).toBe(
					JSON.stringify(toCompiledV1(spelled as PolicySpec)),
				);
			}
	});

	it("reads a hand-stated expansion back with today's defaults", () => {
		expect(fromCompiledV1({ version: 1, by: [], stickiness: "none", switchMargin: 0 })).toStrictEqual({
			rank: { kind: "chain" },
			affinity: { keep: [], margin: 0 },
		});
		expect(
			fromCompiledV1({
				version: 1,
				by: [{ metric: "diversity-headroom", direction: "desc" }],
				stickiness: "continuation",
				switchMargin: 1,
			}),
		).toStrictEqual(compilePolicy(profile({ policy: { version: 1, kind: "diversity-balanced" } })));
	});

	it("carries no uncertainty, confidence, discount or size field", () => {
		const specKeys = new Set<string>();
		for (const { config } of rows) {
			const spec = compilePolicy(profile(config));
			for (const key of [...Object.keys(spec), ...Object.keys(spec.rank), ...Object.keys(spec.affinity)])
				specKeys.add(key);
		}
		expect([...specKeys].sort()).toEqual([
			"affinity",
			"cap",
			"floor",
			"keep",
			"kind",
			"legacy",
			"margin",
			"rank",
			"spread",
			"warmMs",
			"window",
		]);
		for (const metric of [PACE, REMAINING, SPREAD]) {
			expect(Object.keys(score(metric, knowledge([window(40)]), AT)).sort()).toEqual([
				"base",
				"kind",
				"limiter",
				"measurement",
				"roundoff",
				"spread",
				"value",
			]);
			// An unmeasured member with no window is unknown, nothing more.
			expect(score(metric, toKnowledge(undefined, "model-x", AT, false), AT)).toStrictEqual({
				kind: "unknown",
				reason: "usage missing",
			});
			expect(score(metric, knowledge([]), AT)).toStrictEqual({
				kind: "unknown",
				reason: "no applicable active windows",
			});
		}
	});
});

describe("score", () => {
	it("paces the tightest window by its share of time left, keeping the first of a tie", () => {
		// Half left with half the window to go, and a quarter left with a quarter to go, both pace at exactly 1.
		const tied = knowledge([
			window(50, { resetAt: AT + 2.5 * HOUR, basis: "observed" }),
			window(75, { name: "weekly", resetAt: AT + 1.25 * HOUR, basis: "inferred" }),
			window(10, { name: "slack", resetAt: AT + 2.5 * HOUR }),
		]);
		expect(score(PACE, tied, AT)).toStrictEqual({
			kind: "measured",
			value: 1,
			base: 1,
			limiter: ["5h"],
			measurement: "declared",
			spread: 1,
			roundoff: ROUNDOFF / 0.5,
		});
		// No usable timing counts as a full window; time left never drops below the floor.
		expect(score(PACE, knowledge([window(50, { durationMs: undefined })]), AT)).toMatchObject({
			value: 0.5,
			roundoff: ROUNDOFF,
		});
		expect(score(PACE, knowledge([window(50, { resetAt: AT + 1 })]), AT)).toMatchObject({
			value: 0.5 / DEFAULTS.timeLeftFloor,
			roundoff: ROUNDOFF / DEFAULTS.timeLeftFloor,
		});
		// Past resets, invalid readings and other models' windows do not rank.
		expect(
			score(
				PACE,
				knowledge([
					window(99, { resetAt: AT }),
					window(Number.NaN),
					window(99, { scope: "model", families: ["model-y"] }),
				]),
				AT,
			),
		).toStrictEqual({ kind: "unknown", reason: "no applicable active windows" });
	});

	it("reads remaining from the selected windows, naming every tied limiter and the most indirect measurement", () => {
		const tied = knowledge([
			window(40, { basis: "observed" }),
			window(40, { name: "weekly", basis: "inferred" }),
			window(40, { name: "monthly" }),
			window(10, { name: "slack" }),
		]);
		expect(score(REMAINING, tied, AT)).toStrictEqual({
			kind: "measured",
			value: 0.6,
			base: 0.6,
			limiter: ["5h", "weekly", "monthly"],
			measurement: "estimated",
			spread: 1,
			roundoff: ROUNDOFF,
		});
		// A less indirect later tie does not weaken the label.
		expect(
			score(REMAINING, knowledge([window(40, { basis: "inferred" }), window(40, { name: "weekly" })]), AT),
		).toMatchObject({ limiter: ["5h", "weekly"], measurement: "estimated" });
		// Time left is not part of `remaining`.
		expect(score(REMAINING, knowledge([window(40, { resetAt: AT + 1 })]), AT)).toMatchObject({ value: 0.6 });
		const named = { kind: "remaining", window: { name: "slack" } } as const;
		expect(score(named, tied, AT)).toMatchObject({ value: 0.9, limiter: ["slack"], measurement: "reported" });
		expect(score({ kind: "remaining", window: { name: "absent" } }, tied, AT)).toStrictEqual({
			kind: "unknown",
			reason: "no applicable active windows",
		});
	});

	it("caps a spread pace and divides it by dispatch heat alone", () => {
		const soon = knowledge([window(0, { resetAt: AT + 1 })]);
		// No heat, no weight: a group never routed to gets no bonus.
		expect(score(SPREAD, soon, AT)).toStrictEqual({
			kind: "measured",
			value: 5,
			base: 5,
			limiter: ["5h"],
			measurement: "reported",
			spread: 1,
			roundoff: ROUNDOFF,
		});
		// A cap without a spread only caps.
		expect(score({ kind: "pace", cap: 3 }, soon, AT)).toMatchObject({ value: 3, base: 3, spread: 1 });
		const half = knowledge([window(50)]);
		// One unit of heat is a load of 2, three a load of 4.
		expect(score(SPREAD, half, AT, { heat: 1 })).toMatchObject({ value: 0.25, base: 0.5, spread: 0.5 });
		expect(score(SPREAD, half, AT, { heat: 3 })).toMatchObject({ value: 0.125, base: 0.5, spread: 0.25 });
		expect(score(SPREAD, half, AT, { heat: 0 })).toMatchObject({ value: 0.5, spread: 1 });
		// An unspread metric ignores heat.
		expect(score(PACE, half, AT, { heat: 3 })).toMatchObject({ value: 0.5, spread: 1 });
	});

	it("ranks a fresh unlimited reading with no window at one", () => {
		const unlimited = knowledge([], { credits: { available: true, unlimited: true } });
		const one = { kind: "measured", value: 1, base: 1, limiter: ["unlimited"], measurement: "reported", spread: 1 };
		expect(score(PACE, unlimited, AT)).toStrictEqual({ ...one, roundoff: 0 });
		expect(score(REMAINING, unlimited, AT)).toStrictEqual({ ...one, roundoff: ROUNDOFF });
		expect(score(SPREAD, unlimited, AT)).toStrictEqual({ ...one, roundoff: ROUNDOFF });
		expect(toQuotaScore(score(PACE, unlimited, AT))).toStrictEqual({ kind: "measured", score: 1, window: "unlimited" });
	});

	it("serializes the legacy shape with roundoff, basis and stale age in order", () => {
		const paced = score(PACE, knowledge([window(40, { resetAt: AT + 2.5 * HOUR, basis: "inferred" })]), AT);
		expect(JSON.stringify(toQuotaScore(paced, 60_000))).toBe(
			`{"kind":"measured","score":1.2,"window":"5h","roundoff":${ROUNDOFF / 0.5},"basis":"inferred","stale":60000}`,
		);
		expect(toQuotaScore(UNKNOWN, 60_000)).toStrictEqual({ kind: "fallback", reason: "usage missing" });
	});
});

describe("the one comparator", () => {
	it("orders measured before unknown, then by the compared figure", () => {
		expect(compareScores(measured(0.1), UNKNOWN)).toBeLessThan(0);
		expect(compareScores(UNKNOWN, measured(0.1))).toBeGreaterThan(0);
		expect(compareScores(UNKNOWN, UNKNOWN)).toBe(0);
		expect(compareScores(measured(0.5), measured(0.4))).toBeLessThan(0);
		expect(compareScores(measured(0.4), measured(0.4))).toBe(0);
		// The spread value and the unspread base can disagree.
		expect(compareScores(measured(0.5, 0, 1), measured(0.6, 0, 0.9))).toBeGreaterThan(0);
		expect(compareScores(measured(0.5, 0, 1), measured(0.6, 0, 0.9), "base")).toBeLessThan(0);
	});

	it("keeps an incumbent within the margin, by knowledge first", () => {
		expect(keepsIncumbent(measured(1), UNKNOWN, 0.2)).toBe(true);
		expect(keepsIncumbent(UNKNOWN, UNKNOWN, 0.2)).toBe(true);
		expect(keepsIncumbent(UNKNOWN, measured(0), 0.2)).toBe(false);
		expect(keepsIncumbent(measured(1), measured(1.2), 0.2)).toBe(true);
		expect(keepsIncumbent(measured(1), measured(1.200001), 0.2)).toBe(false);
		expect(keepsIncumbent(measured(1), measured(1.5), 0.5)).toBe(true);
		expect(keepsIncumbent(measured(1), measured(1.500001), 0.5)).toBe(false);
		// A zero incumbent yields to any positive score and holds only a zero.
		expect(keepsIncumbent(measured(0), measured(1e-20), 0.2)).toBe(false);
		expect(keepsIncumbent(measured(0), measured(0), 0.2)).toBe(true);
		expect(keepsIncumbent(measured(0, ROUNDOFF), measured(1e-20, ROUNDOFF), 0.2)).toBe(false);
		// An exact tie holds even where the allowed error underflows to zero.
		expect(keepsIncumbent(measured(Number.MIN_VALUE), measured(Number.MIN_VALUE), 0.2)).toBe(true);
		// The compared figure is the unspread base, whatever the spread values say.
		expect(keepsIncumbent(measured(1, 0, 1), measured(1.1, 0, 2), 0.2)).toBe(false);
		expect(keepsIncumbent(measured(1, 0, 0), measured(1.1, 0, 2), 0.2)).toBe(false);
		expect(keepsIncumbent(measured(2, 0, 1), measured(3, 0, 1.1), 0.2)).toBe(true);
	});

	it("adds the floor to the threshold, so the band does not close near zero", () => {
		// 2.0% left against 2.5%: past 1.2 times, and held by a floor of one point.
		expect(keepsIncumbent(measured(0.02), measured(0.025), 0.2)).toBe(false);
		expect(keepsIncumbent(measured(0.02), measured(0.025), 0.2, 0.01)).toBe(true);
		expect(keepsIncumbent(measured(0.02), measured(0.034), 0.2, 0.01)).toBe(true);
		expect(keepsIncumbent(measured(0.02), measured(0.0340001), 0.2, 0.01)).toBe(false);
		// Two members both under the floor hold against each other, an empty one included.
		expect(keepsIncumbent(measured(0), measured(0.0099), 0.2, 0.01)).toBe(true);
		expect(keepsIncumbent(measured(0.0099), measured(0), 0.2, 0.01)).toBe(true);
		expect(keepsIncumbent(measured(0), measured(0.0100001), 0.2, 0.01)).toBe(false);
		// The floor never promotes an unknown member over a measured one.
		expect(keepsIncumbent(UNKNOWN, measured(0), 0.2, 0.01)).toBe(false);
		// Far from zero it is a small widening, not a second margin.
		expect(keepsIncumbent(measured(1), measured(1.21), 0.2, 0.01)).toBe(true);
		expect(keepsIncumbent(measured(1), measured(1.2100001), 0.2, 0.01)).toBe(false);
	});

	it("allows exactly the roundoff of both scores past the threshold", () => {
		// `1.2 + k * EPSILON` is exactly `k` units in the last place past the threshold of an incumbent at 1.
		const past = (k: number) => measured(1.2 + k * Number.EPSILON);
		const pastRounded = (k: number) => measured(1.2 + k * Number.EPSILON, ROUNDOFF);
		// The scores' own magnitude allows nine units.
		expect(keepsIncumbent(measured(1), past(9), 0.2)).toBe(true);
		expect(keepsIncumbent(measured(1), past(10), 0.2)).toBe(false);
		// The challenger's roundoff adds four.
		expect(keepsIncumbent(measured(1), pastRounded(13), 0.2)).toBe(true);
		expect(keepsIncumbent(measured(1), pastRounded(14), 0.2)).toBe(false);
		// The incumbent's is scaled by the margin like the incumbent itself.
		expect(keepsIncumbent(measured(1, ROUNDOFF), past(14), 0.2)).toBe(true);
		expect(keepsIncumbent(measured(1, ROUNDOFF), past(15), 0.2)).toBe(false);
		// Both add.
		expect(keepsIncumbent(measured(1, ROUNDOFF), pastRounded(18), 0.2)).toBe(true);
		expect(keepsIncumbent(measured(1, ROUNDOFF), pastRounded(20), 0.2)).toBe(false);
	});

	it("is what the legacy index selection applies at the default margin", () => {
		const quota = (value: number, roundoff?: number) =>
			({ kind: "measured", score: value, window: "5h", ...(roundoff === undefined ? {} : { roundoff }) }) as const;
		const fallback = { kind: "fallback", reason: "usage missing" } as const;
		expect(selectCandidate([quota(1), quota(1.2 + 9 * Number.EPSILON)], "balanced", 0)).toBe(0);
		expect(selectCandidate([quota(1), quota(1.2 + 10 * Number.EPSILON)], "balanced", 0)).toBe(1);
		expect(selectCandidate([quota(1, ROUNDOFF), quota(1.2 + 14 * Number.EPSILON)], "balanced", 0)).toBe(0);
		expect(selectCandidate([quota(1), quota(1.2 + 13 * Number.EPSILON, ROUNDOFF)], "balanced", 0)).toBe(0);
		expect(selectCandidate([fallback, quota(0)], "balanced", 0)).toBe(1);
		expect(selectCandidate([fallback, fallback], "balanced", 1)).toBe(1);
		expect(selectCandidate([quota(0.5), quota(0.5), quota(0.6), quota(0.6)], "balanced")).toBe(2);
	});
});

describe("evaluateObservation over a PolicySpec", () => {
	function member(index: number, usedPercent?: number): PolicyMember {
		const ref = CHAIN[index] as (typeof CHAIN)[number];
		return {
			ref,
			index,
			filters: [],
			fresh: true,
			...(usedPercent === undefined ? {} : { snapshot: snapshot([window(usedPercent)], { provider: ref.provider }) }),
		};
	}
	const observe = (members: PolicyMember[]) => ({
		at: AT,
		members: members.map(({ snapshot: cached, fresh, ...rest }) => ({
			...rest,
			knowledge: toKnowledge(cached, rest.ref.id, AT, fresh),
		})),
	});

	it("ranks an unmeasured member after a measured one under every scoring metric, and by chain order alone", () => {
		const members = [member(0), member(1, 99)];
		for (const rank of [PACE, REMAINING, SPREAD]) {
			const { evaluation, score: chosen } = evaluateObservation(
				{ rank, affinity: { keep: [], margin: 0 } },
				observe(members),
				{ reason: "user" },
			);
			expect(evaluation.chosen).toBe(B);
			expect(evaluation.members[0]?.legacyScore).toStrictEqual({ kind: "fallback", reason: "usage missing" });
			expect(chosen).toMatchObject({ kind: "measured" });
		}
		const chain = evaluateObservation(
			{ rank: { kind: "chain" }, affinity: { keep: [], margin: 0 } },
			observe(members),
			{
				reason: "user",
			},
		);
		expect(chain.evaluation.chosen).toBe(A);
		expect(chain.score).toStrictEqual({ kind: "fallback", reason: "usage missing" });
	});

	it("never lets the legacy mark change a choice, only the override label", () => {
		// B is first-ranked, but not by more than the margin over the previous model A.
		const members = [member(0, 50), member(1, 45)];
		const spec: PolicySpec = { rank: PACE, affinity: { keep: ["continuation", "direct"], margin: 0.2 } };
		for (const context of [
			{ reason: "user", previous: A },
			{ reason: "user", previous: B },
			{ reason: "user" },
			{ reason: "direct", previous: A },
			{ reason: "continuation", previous: A },
		] as const) {
			const plain = evaluateObservation(spec, observe(members), context);
			const legacy = evaluateObservation({ ...spec, legacy: "balanced" }, observe(members), context);
			expect(legacy.evaluation.chosen).toBe(plain.evaluation.chosen);
			expect(legacy.cause).toStrictEqual(plain.cause);
			expect(legacy.score).toStrictEqual(plain.score);
		}
		const context = { reason: "user", previous: A } as const;
		const kept = evaluateObservation(spec, observe(members), context);
		expect(kept.evaluation).toMatchObject({ chosen: A, override: "hysteresis" });
		expect(kept.cause).toMatchObject({ kind: "kept", by: "margin", threshold: 1.2 * 0.5 });
		expect(evaluateObservation({ ...spec, legacy: "balanced" }, observe(members), context).evaluation.override).toBe(
			"none",
		);
	});

	it("applies one margin rule to every metric", () => {
		// B leads A by exactly 20% of A, then by more.
		for (const rank of [PACE, REMAINING, { kind: "pace", cap: 5 }] as const) {
			const spec: PolicySpec = { rank, affinity: { keep: [], margin: 0.2 } };
			const context = { reason: "user", previous: A } as const;
			expect(evaluateObservation(spec, observe([member(0, 50), member(1, 40)]), context).evaluation.chosen).toBe(A);
			expect(evaluateObservation(spec, observe([member(0, 50), member(1, 39)]), context).evaluation.chosen).toBe(B);
			// Zero margin keeps nothing, not even a tie.
			const none: PolicySpec = { rank, affinity: { keep: [], margin: 0 } };
			const tie = evaluateObservation(none, observe([member(0, 50), member(1, 50)]), { reason: "user", previous: B });
			expect(tie.evaluation).toMatchObject({ chosen: A, override: "none" });
			expect(tie.cause).toStrictEqual({ kind: "ranked-first" });
		}
	});

	it("holds a warm session on its unspread base, and places a cold one by heat inside the band", () => {
		const spec: PolicySpec = { rank: SPREAD, affinity: { keep: [], margin: 0.2, warmMs: 300_000 } };
		const members = [member(0, 50), member(1, 45)];
		const diversity = new Map([["provider-a", { heat: 1 }]]);
		// Warm: A's base 0.5 holds against B's 0.55, though heat halves A's spread value.
		const warm = evaluateObservation(spec, observe(members), {
			reason: "user",
			previous: A,
			answeredAt: AT - 299_999,
			diversity,
		});
		expect(warm.evaluation).toMatchObject({ chosen: A, override: "hysteresis" });
		expect(warm.score).toStrictEqual({ kind: "measured", score: 0.5, window: "5h" });
		expect(warm.cause).toStrictEqual({
			kind: "kept",
			by: "margin",
			incumbent: { kind: "measured", score: 0.5, window: "5h" },
			best: { kind: "measured", score: 0.55, window: "5h" },
			threshold: 1.2 * 0.5,
		});
		// A session that never said when it was answered counts as warm.
		expect(evaluateObservation(spec, observe(members), { reason: "user", previous: A, diversity }).cause).toStrictEqual(
			warm.cause,
		);
		// No longer warm at the span itself: the request is placed, and B is the best.
		const cold = evaluateObservation(spec, observe(members), {
			reason: "user",
			previous: A,
			answeredAt: AT - 300_000,
			diversity,
		});
		expect(cold.evaluation).toMatchObject({ chosen: B, override: "none" });
		expect(cold.cause).toStrictEqual({ kind: "ranked-first" });
		// Heat on B instead places it on A, inside the band, and the cause carries both unspread scores.
		const spread = evaluateObservation(spec, observe(members), {
			reason: "user",
			previous: A,
			answeredAt: AT - 300_000,
			diversity: new Map([["provider-b", { heat: 1 }]]),
		});
		expect(spread.evaluation).toMatchObject({ chosen: A, override: "spread" });
		expect(spread.score).toStrictEqual({ kind: "measured", score: 0.5, window: "5h" });
		expect(spread.cause).toStrictEqual({
			kind: "spread",
			chosen: { kind: "measured", score: 0.5, window: "5h" },
			best: { kind: "measured", score: 0.55, window: "5h" },
			threshold: 1.2 * 0.5,
		});
		// Without a warm span every user turn is warm, however long ago the answer.
		const { warmMs: _, ...affinity } = spec.affinity;
		const spanless = evaluateObservation({ ...spec, affinity }, observe(members), {
			reason: "user",
			previous: A,
			answeredAt: 0,
			diversity,
		});
		expect(spanless.evaluation.chosen).toBe(A);
		// The floor is part of the threshold a cause states.
		const floored = evaluateObservation({ ...spec, affinity: { ...spec.affinity, floor: 0.01 } }, observe(members), {
			reason: "user",
			previous: A,
		});
		expect(floored.cause).toMatchObject({ kind: "kept", by: "margin", threshold: 1.2 * 0.5 + 0.01 });
	});

	it("evaluates a serialized expansion as the spec it stands for", () => {
		const members = [member(0, 50), member(1, 20)];
		for (const config of [
			{ strategy: "balanced" },
			{ policy: { version: 1, kind: "remaining-balanced" } },
			{ policy: { version: 1, kind: "diversity-balanced" } },
			{ policy: { version: 1, kind: "strict-priority" } },
		] as const) {
			const spec = compilePolicy(profile(config));
			const context = { reason: "user", previous: A } as const;
			expect(evaluateDecision(fromCompiledV1(toCompiledV1(spec)), members, AT, context)).toStrictEqual(
				evaluateDecision(spec, members, AT, context),
			);
		}
	});
});

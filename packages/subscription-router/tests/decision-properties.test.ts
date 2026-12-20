/**
 * Seeded invariants of the routing rule (#1873), over `evaluateObservation`, `Router.decide` and the one `score`.
 * Each property replays the same fixed-seed cases on Node and Bun. A property that does not hold yet is an
 * expected failure (`it.fails`) named after the issue that fixes it; that issue turns it into `it`.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { Profile } from "../src/config.ts";
import { DEFAULTS } from "../src/defaults.ts";
import { DiversityQueue, type DiversityState } from "../src/diversity.ts";
import { AllowanceCooldown, ProviderDenialLatch } from "../src/exhaustion.ts";
import { formatDecision } from "../src/explain.ts";
import { type ModelRef, refKey, sameModel } from "../src/model-ref.ts";
import { type MemberObservation, type Observation, toKnowledge } from "../src/observation.ts";
import {
	compilePolicy,
	evaluateObservation,
	heatHalfLife,
	type PolicyContext,
	type PolicySpec,
	type PolicyV1,
} from "../src/policy.ts";
import {
	type ChosenDecision,
	type DecisionRequest,
	isoSeconds,
	type RouteDecision,
	type RouteEnv,
	Router,
	toLegacyDecision,
} from "../src/router.ts";
import { PACE, type QuotaScore, type RankMetric, score } from "../src/selection.ts";
import { UsageService, type UsageSnapshot, type UsageWindow } from "../src/usage.ts";
import { Seeded } from "./fixtures/seeded.ts";

const SEED = 0x1873;
const CASES = 2_000;
const AT = Date.parse("2030-01-01T00:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const WEEK = 168 * HOUR;
/** The flat bound `score` puts on a remaining fraction; a serialized score without its own carries this one. */
const ROUNDOFF = 4 * Number.EPSILON;

const POLICIES: readonly (NonNullable<Profile["strategy"]> | PolicyV1)[] = [
	"ordered",
	"balanced",
	{ version: 1, kind: "strict-priority" },
	{ version: 1, kind: "remaining-balanced" },
	{ version: 1, kind: "remaining-balanced", switchMargin: 0.1, stickiness: "none" },
	{ version: 1, kind: "diversity-balanced" },
	{ version: 1, kind: "diversity-balanced", stickiness: "session", halfLifeMinutes: 1 },
	{ version: 1, kind: "diversity-balanced", stickiness: "none", switchMargin: 0 },
	{
		version: 1,
		kind: "lexicographic",
		by: [
			{ metric: "remaining", window: { name: "weekly" }, direction: "desc" },
			{ metric: "chain-index", direction: "asc" },
		],
		switchMargin: 0.5,
	},
	{ version: 1, kind: "lexicographic", by: [{ metric: "chain-index", direction: "asc" }] },
];

/** Every metric the one `score` computes; chain order has none. */
const METRICS: readonly Exclude<RankMetric, { kind: "chain" }>[] = [
	PACE,
	{ kind: "pace", cap: DEFAULTS.headroomCap },
	{ kind: "pace", cap: DEFAULTS.headroomCap, spread: { halfLifeMs: DEFAULTS.halfLifeMs } },
	{ kind: "remaining", window: "binding" },
	{ kind: "remaining", window: { name: "weekly" } },
];

const REFS: readonly ModelRef[] = ["a", "b", "c", "d"].flatMap((provider) =>
	["model-x", "model-y"].map((id) => ({ provider: `provider-${provider}`, id })),
);

/** Valid readings mixed with exact limits, passed resets and values no reading should carry. */
function usageWindow(random: Seeded): UsageWindow {
	return {
		name: random.choose(["5h", "weekly", "weekly", "monthly"]),
		scope: random.choose(["provider", "provider", "model"]),
		families: random.choose([undefined, ["x"], ["y"], ["x", "y"]]),
		usedPercent: random.choose([random.next() * 100, random.next() * 100, 0, 50, 99.99, 100, 104, -1, Number.NaN]),
		resetAt: random.choose([undefined, AT - 1, AT + 1, AT + MINUTE, AT + HOUR, AT + 5 * HOUR, AT + WEEK]),
		durationMs: random.choose([undefined, 0, HOUR, 5 * HOUR, WEEK]),
		basis: random.choose([undefined, undefined, "observed", "inferred"]),
	};
}

function usageSnapshot(random: Seeded, provider: string): UsageSnapshot {
	return {
		provider,
		status: random.choose(["available", "available", "available", "stale", "error", "unavailable"]),
		// Fresh, expired within the stale grace, and one millisecond past it.
		retrievedAt: AT - random.choose([0, 0, MINUTE, DEFAULTS.staleGraceMs, DEFAULTS.staleGraceMs + 1]),
		expiresAt: AT + random.choose([-1, MINUTE, MINUTE]),
		windows: Array.from({ length: random.integer(4) }, () => usageWindow(random)),
		...(random.oneIn(6) ? { credits: { available: true, unlimited: true } } : {}),
	};
}

/** One routing situation: a profile, what is cached and blocked, the dispatch heat and the request. */
interface Case {
	profile: Profile;
	snapshots: Record<string, UsageSnapshot>;
	denied: string[];
	unresolved: string[];
	cooling: string[];
	/** Providers recently dispatched to, each with how long ago. */
	routed: { provider: string; agoMs: number }[];
	request: DecisionRequest;
}

function generate(random: Seeded): Case {
	const chain = [...REFS];
	for (let index = chain.length - 1; index > 0; index--) {
		const other = random.integer(index + 1);
		[chain[index], chain[other]] = [chain[other] as ModelRef, chain[index] as ModelRef];
	}
	chain.length = 2 + random.integer(4);
	const providers = [...new Set(chain.map((entry) => entry.provider))];
	const policy = random.choose(POLICIES);
	return {
		profile: {
			id: "property",
			name: "Seeded property",
			chain,
			...(typeof policy === "object" ? { policy } : { strategy: policy }),
		},
		snapshots: Object.fromEntries(
			providers.filter(() => !random.oneIn(6)).map((provider) => [provider, usageSnapshot(random, provider)]),
		),
		denied: providers.filter(() => random.oneIn(10)),
		unresolved: chain.filter(() => random.oneIn(10)).map(refKey),
		cooling: providers.filter(() => random.oneIn(10)),
		routed: providers
			.filter(() => random.oneIn(2))
			.map((provider) => ({ provider, agoMs: random.choose([0, MINUTE, 4 * MINUTE, 10 * MINUTE, HOUR]) })),
		request: {
			reason: random.choose(["user", "user", "continuation", "direct"]),
			previous: random.choose([...chain, ...chain, undefined, { provider: "provider-z", id: "model-x" }]),
		},
	};
}

/** The production router over a case: real denial latch, cooldown, cached-usage verdicts and heat queue. */
function routerOf(state: Case): { router: Router; env: RouteEnv; heat: DiversityQueue } {
	const now = () => AT;
	const usage = new UsageService({
		now,
		fetch: async () => {
			throw new Error("a property must not fetch");
		},
		getAccessToken: async () => {
			throw new Error("a property must not authenticate");
		},
	});
	const tracker = new ProviderDenialLatch();
	for (const provider of state.denied) tracker.deny(provider);
	const cooldowns = new AllowanceCooldown(() => 0);
	for (const provider of state.cooling) cooldowns.record(provider, AT, AT + HOUR);
	const heat = new DiversityQueue(now);
	for (const { provider, agoMs } of state.routed) heat.record(provider, AT - agoMs);
	const router = new Router(
		{
			decisionFor: (ref) => usage.decisionFor(ref, state.snapshots[ref.provider]),
			peek: (provider) => state.snapshots[provider],
		},
		tracker,
		now,
		undefined,
		cooldowns,
		heat,
	);
	const env: RouteEnv = {
		resolve: (entry) =>
			state.unresolved.includes(refKey(entry)) ? undefined : ({ ...entry, api: "test" } as unknown as Model<Api>),
		isSubscriptionOAuth: () => true,
	};
	return { router, env, heat };
}

/** What the pure evaluator is given for a case: the spec, the observed record and the request's context. */
function evaluationInput(state: Case): { spec: PolicySpec; observation: Observation; context: PolicyContext } {
	const { router, env, heat } = routerOf(state);
	const spec = compilePolicy(state.profile);
	const { reason, previous } = state.request;
	return {
		spec,
		observation: router.observe(state.profile, env, AT),
		context: {
			reason,
			...(previous ? { previous: refKey(previous) } : {}),
			diversity: heat.snapshot(AT, heatHalfLife(spec)),
		},
	};
}

/**
 * A warm session's next prompt under `diversity-balanced`: every provider was dispatched to within the last ten
 * minutes and the previous model is in the chain. Rare among general cases, and the one path that compares the
 * unspread score.
 */
function generateWarm(random: Seeded): Case {
	const state = generate(random);
	const { chain } = state.profile;
	return {
		...state,
		profile: { id: "property", name: "Seeded property", chain, policy: { version: 1, kind: "diversity-balanced" } },
		routed: [...new Set(chain.map((entry) => entry.provider))].map((provider) => ({
			provider,
			agoMs: random.choose([0, MINUTE, 4 * MINUTE, 10 * MINUTE]),
		})),
		request: { reason: "user", previous: random.choose(chain) },
	};
}

/** Run `check` over the fixed-seed cases, general then warm, labelled so a failure names its case. */
function forCases(check: (state: Case, label: string) => void): void {
	for (const [stream, next] of Object.entries({ general: generate, warm: generateWarm })) {
		const random = new Seeded(SEED);
		for (let index = 0; index < CASES; index++)
			check(next(random), `seed=0x${SEED.toString(16)} ${stream} case=${index}`);
	}
}

function deepFreeze<T>(value: T): T {
	if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value)) deepFreeze(child);
	}
	return value;
}

/** A member some safety verdict rejects, or one whose verdict is unknown under a rule that rejects. */
function blocked(member: MemberObservation): boolean {
	return member.filters.some(
		({ result }) => result.outcome === "reject" || (result.outcome === "unknown" && result.rule === "reject"),
	);
}

/**
 * The members a decision may choose, best first, in the order stated here and not by the production comparator:
 * measured before unknown, then the higher figure of the spec's metric read as `by`, then the lower chain index.
 */
function ranking(
	spec: PolicySpec,
	observation: Observation,
	diversity: ReadonlyMap<string, DiversityState> | undefined,
	by: "value" | "base",
): string[] {
	const open = observation.members.filter((member) => !blocked(member));
	const { rank } = spec;
	if (rank.kind === "chain") return open.map((member) => refKey(member.ref));
	return open
		.map((member) => {
			const group = member.quotaGroup ?? member.ref.provider;
			const scored = score(rank, member.knowledge, observation.at, diversity?.get(group));
			return { member, figure: scored.kind === "measured" ? scored[by] : Number.NEGATIVE_INFINITY };
		})
		.sort((a, b) => (a.figure === b.figure ? a.member.index - b.member.index : b.figure - a.figure))
		.map(({ member }) => refKey(member.ref));
}

/**
 * Which reading of the scores a request compares, derived here from `AffinitySpec.warmMs` and not read off the
 * decision: the unspread `base` for a user prompt whose open previous model's quota group was dispatched to within
 * the warm span, the spread `value` otherwise. A request kept by rule compares nothing and publishes `value`.
 */
function comparison(spec: PolicySpec, observation: Observation, context: PolicyContext): "value" | "base" {
	const { warmMs, keep } = spec.affinity;
	const previous = observation.members.find((member) => refKey(member.ref) === context.previous);
	if (warmMs === undefined || context.reason !== "user" || !previous || blocked(previous)) return "value";
	if (keep.includes("user")) return "value";
	const last = context.diversity?.get(previous.quotaGroup ?? previous.ref.provider)?.lastRoutedAt;
	return last !== undefined && observation.at - last < warmMs ? "base" : "value";
}

/** Whether serialized score `a` ranks strictly ahead of `b`: measured before unknown, then the higher figure. */
function outranks(a: QuotaScore, b: QuotaScore): boolean {
	if (a.kind !== "measured") return false;
	return b.kind !== "measured" || a.score > b.score;
}

describe("evaluateObservation", () => {
	it("is deterministic and mutates nothing on a frozen observation", () => {
		forCases((state, label) => {
			const { spec, observation, context } = evaluationInput(state);
			const before = structuredClone({ spec, observation, heat: [...(context.diversity ?? [])] });
			deepFreeze(spec);
			deepFreeze(observation);
			const first = evaluateObservation(spec, observation, Object.freeze(context));
			const second = evaluateObservation(spec, observation, context);
			expect(second, label).toEqual(first);
			expect(JSON.stringify(second), label).toBe(JSON.stringify(first));
			expect({ spec, observation, heat: [...(context.diversity ?? [])] }, label).toEqual(before);
		});
	});

	it("never chooses a blocked member, and chooses one whenever any member is open", () => {
		let withBlocked = 0;
		let exhausted = 0;
		forCases((state, label) => {
			const { spec, observation, context } = evaluationInput(state);
			const { evaluation, cause } = evaluateObservation(spec, observation, context);
			const open = observation.members.filter((member) => !blocked(member)).map((member) => refKey(member.ref));
			if (open.length < observation.members.length) withBlocked++;
			if (open.length === 0) {
				exhausted++;
				expect({ chosen: evaluation.chosen, cause }, label).toEqual({ chosen: null, cause: { kind: "exhausted" } });
			} else expect(open, label).toContain(evaluation.chosen);
		});
		expect(withBlocked).toBeGreaterThan(CASES / 2);
		expect(exhausted).toBeGreaterThan(10);
	});

	it("chooses the first-ranked member unless it keeps the previous one, and a margin cause states an inequality that holds", () => {
		const seen = { ranked: 0, warm: 0, rule: 0, margin: 0, unmeasuredMargin: 0 };
		forCases((state, label) => {
			const { spec, observation, context } = evaluationInput(state);
			const { evaluation, cause, compared } = evaluateObservation(spec, observation, context);
			const by = comparison(spec, observation, context);
			// Only a spread metric has two readings, and the decision says which one it compared.
			expect(compared, label).toBe(heatHalfLife(spec) === undefined ? undefined : by);
			if (cause.kind === "exhausted") return;
			expect(cause.kind, label).not.toBe("switched");
			const ranked = ranking(spec, observation, context.diversity, by);
			if (cause.kind !== "kept") {
				if (by === "base") seen.warm++;
				else seen.ranked++;
				expect(evaluation.chosen, label).toBe(ranked[0]);
				return;
			}
			expect(evaluation.chosen, label).toBe(context.previous);
			if (cause.by !== "margin") {
				seen.rule++;
				expect(spec.affinity.keep, label).toContain(context.reason);
				return;
			}
			seen.margin++;
			const { incumbent, best, threshold } = cause;
			const { margin } = spec.affinity;
			expect(context.reason, label).toBe("user");
			expect(margin, label).toBeGreaterThan(0);
			if (incumbent.kind !== "measured" || best.kind !== "measured") {
				// Only an unmeasured challenger fails to move a member without a comparison.
				seen.unmeasuredMargin++;
				expect({ best: best.kind, threshold }, label).toEqual({ best: "fallback", threshold: undefined });
				return;
			}
			expect(threshold, label).toBe((1 + margin) * incumbent.score);
			const slack =
				ROUNDOFF * (Math.abs(best.score) + Math.abs(threshold as number)) +
				(best.roundoff ?? ROUNDOFF) +
				(1 + margin) * (incumbent.roundoff ?? ROUNDOFF);
			expect(best.score - (threshold as number), label).toBeLessThanOrEqual(slack);
		});
		for (const [path, count] of Object.entries(seen)) expect(count, path).toBeGreaterThan(10);
	});

	it("resolves ties by chain index", () => {
		const random = new Seeded(SEED);
		let chosen = 0;
		for (let index = 0; index < CASES; index++) {
			const state = generate(random);
			// Every member holds the same reading of the same model id, with no heat and nothing else blocking.
			const shared = usageSnapshot(random, "shared");
			state.profile.chain = ["a", "b", "c", "d"]
				.slice(0, 2 + random.integer(3))
				.map((provider) => ({ provider: `provider-${provider}`, id: "model-x" }));
			state.snapshots = Object.fromEntries(
				state.profile.chain.map(({ provider }) => [provider, { ...structuredClone(shared), provider }]),
			);
			state.request.previous = random.choose([...state.profile.chain, undefined]);
			Object.assign(state, { denied: [], unresolved: [], cooling: [], routed: [] });
			const { spec, observation, context } = evaluationInput(state);
			const { evaluation, cause } = evaluateObservation(spec, observation, context);
			const label = `seed=0x${SEED.toString(16)} case=${index}`;
			if (cause.kind === "exhausted") continue;
			chosen++;
			if (cause.kind === "kept") expect(evaluation.chosen, label).toBe(context.previous);
			else expect(evaluation.chosen, label).toBe(refKey(state.profile.chain[0] as ModelRef));
		}
		expect(chosen).toBeGreaterThan(CASES / 2);
	});
});

describe("Router.decide", () => {
	it("never chooses a blocked member, keeps only the previous model and switches only away from it", () => {
		const causes = new Set<string>();
		forCases((state, label) => {
			const { router, env } = routerOf(state);
			const decision = router.decide(state.profile, env, state.request, AT);
			const { chosen, cause } = decision;
			const { previous } = state.request;
			causes.add(cause.kind);
			const members = router.observe(state.profile, env, AT).members;
			if (!chosen) {
				expect(members.every(blocked), label).toBe(true);
				return;
			}
			const member = members.find((item) => sameModel(item.ref, chosen.entry));
			expect(member && !blocked(member), label).toBe(true);
			if (cause.kind === "kept") expect(previous && sameModel(chosen.entry, previous), label).toBe(true);
			if (cause.kind === "switched") expect(previous && !sameModel(chosen.entry, previous), label).toBe(true);
		});
		expect([...causes].sort()).toEqual(["exhausted", "kept", "ranked-first", "switched"]);
	});

	// A warm `diversity-balanced` turn compares unspread scores: `candidates` carry those, not the spread ones, so
	// the chosen model never shows the lower number (#1874).
	it("publishes for each candidate the score its cause was decided on", () => {
		const seen = { base: 0, value: 0, margin: 0, first: 0 };
		forCases((state, label) => {
			const { router, env } = routerOf(state);
			const decision = router.decide(state.profile, env, state.request, AT);
			const { chosen, cause, candidates, compared, score: decidedOn } = decision;
			if (!chosen || !decidedOn) return;
			if (compared) seen[compared]++;
			// A spread score is published as the reading that was compared, beside both readings.
			for (const { score: published, spread } of candidates) {
				expect(spread !== undefined, label).toBe(compared !== undefined && published.kind === "measured");
				if (spread) expect(published, label).toMatchObject({ score: spread[compared as "value" | "base"] });
			}
			const published = (ref: ModelRef) => candidates.find((candidate) => sameModel(candidate.entry, ref))?.score;
			expect(published(chosen.entry), label).toEqual(decidedOn);
			if (cause.kind === "kept" && cause.by === "margin") {
				seen.margin++;
				expect(published(chosen.entry), label).toEqual(cause.incumbent);
				expect(
					candidates.map((candidate) => candidate.score),
					label,
				).toContainEqual(cause.best);
			}
			// Chain order ranks without scores; a kept model need not rank first.
			if (cause.kind === "kept" || compilePolicy(state.profile).rank.kind === "chain") return;
			seen.first++;
			for (const other of candidates) expect(outranks(other.score, decidedOn), label).toBe(false);
		});
		for (const [path, count] of Object.entries(seen)) expect(count, path).toBeGreaterThan(10);
	});
});

/** Every number a record's scores and cause carry, as `formatDecision` may print it: a figure or whole minutes. */
function printable(record: RouteDecision): { figures: Set<string>; minutes: Set<string> } {
	const figures = new Set<string>();
	const minutes = new Set<string>();
	const figure = (value: number | undefined) => value !== undefined && figures.add(value.toFixed(3));
	const quota = (score: QuotaScore) => score.kind === "measured" && figure(score.score);
	for (const { quota: score, spread, ageMs } of record.candidates) {
		quota(score);
		for (const value of Object.values(spread ?? {})) figure(value);
		for (const age of [ageMs, score.kind === "measured" ? score.stale : undefined])
			if (age !== undefined) minutes.add(`${Math.floor(age / MINUTE)}m`);
	}
	if (record.cause.kind === "kept" && record.cause.by === "margin") {
		quota(record.cause.incumbent);
		quota(record.cause.best);
		figure(record.cause.threshold);
	}
	return { figures, minutes };
}

describe("formatDecision", () => {
	it("prints no number that is not a field of the decision", () => {
		const seen = { figures: 0, minutes: 0, spread: 0, margin: 0, kept: 0 };
		forCases((state, label) => {
			const { router, env } = routerOf(state);
			const decision = router.decide(state.profile, env, state.request, AT);
			if (!decision.chosen) return;
			const record = toLegacyDecision(decision as ChosenDecision, () => AT);
			const [head, ...rows] = formatDecision(record).split("\n") as [string, ...string[]];
			const { figures, minutes } = printable(record);
			// The head is the record's time, route and cause; names carry no digit here but the window's.
			const stamp = `${isoSeconds(record.at)} router/property ${record.reason} -> ${record.chosen} (${record.strategy}; `;
			expect(head.startsWith(stamp), label).toBe(true);
			expect(rows, label).toHaveLength(record.candidates.length + record.blocked.length);
			const scored = rows.slice(0, record.candidates.length).map((row, at) => {
				const { quota } = record.candidates[at] as RouteDecision["candidates"][number];
				return quota.kind === "measured" ? row.replace(`, limiting ${quota.window}`, "") : row;
			});
			for (const text of [head.slice(stamp.length), ...scored])
				for (const [number] of text.matchAll(/\d+(?:\.\d+)?m?/g)) {
					const whole = number.endsWith("m");
					seen[whole ? "minutes" : "figures"]++;
					expect(whole ? minutes : figures, `${label}: ${number} in ${text}`).toContain(number);
				}
			// An unmeasured member prints its reason and no number at all.
			for (const [at, { quota }] of record.candidates.entries())
				if (quota.kind === "fallback") expect(rows[at]?.replace(/, data \d+m old$/, ""), label).not.toMatch(/\d/);
			if (record.candidates.some((candidate) => candidate.spread)) seen.spread++;
			if (record.cause.kind === "kept") seen[record.cause.by === "margin" ? "margin" : "kept"]++;
		});
		for (const [path, count] of Object.entries(seen)) expect(count, path).toBeGreaterThan(100);
	});
});

describe("score", () => {
	/** A member's reading, its dispatch heat and a metric to score it under. */
	function scored(random: Seeded) {
		const snapshot = usageSnapshot(random, "provider-a");
		snapshot.status = "available";
		const fresh = !random.oneIn(4);
		const metric = random.choose(METRICS);
		const heat = random.choose<DiversityState | undefined>([
			undefined,
			{ heat: random.next() * 3, lastRoutedAt: AT - random.choose([0, MINUTE, HOUR]) },
		]);
		return {
			snapshot,
			of: (reading: UsageSnapshot) => score(metric, toKnowledge(reading, "model-x", AT, fresh), AT, heat),
		};
	}

	it("never rises when a window's used share rises", () => {
		const random = new Seeded(SEED);
		let measured = 0;
		let fell = 0;
		for (let index = 0; index < CASES; index++) {
			const { snapshot, of } = scored(random);
			// A reading that is not a finite share is no reading; only real ones can rise.
			const real = snapshot.windows.filter(({ usedPercent }) => Number.isFinite(usedPercent) && usedPercent >= 0);
			if (!real.length) continue;
			const before = of(snapshot);
			random.choose(real).usedPercent += random.choose([1e-9, random.next() * 50, 100]);
			const after = of(snapshot);
			const label = `seed=0x${SEED.toString(16)} case=${index}`;
			expect(after.kind, label).toBe(before.kind);
			if (before.kind !== "measured" || after.kind !== "measured") continue;
			measured++;
			if (after.value < before.value) fell++;
			expect(after.value, label).toBeLessThanOrEqual(before.value);
			expect(after.base, label).toBeLessThanOrEqual(before.base);
		}
		expect(measured).toBeGreaterThan(CASES / 4);
		expect(fell).toBeGreaterThan(CASES / 10);
	});

	it("is unchanged when a fixed-reset window's time left and duration scale together", () => {
		const random = new Seeded(SEED);
		let paced = 0;
		for (let index = 0; index < CASES; index++) {
			const { snapshot, of } = scored(random);
			const before = of(snapshot);
			let scaled = 0;
			for (const window of snapshot.windows) {
				const { resetAt, durationMs } = window;
				if (resetAt === undefined || resetAt <= AT || !durationMs) continue;
				// Whole milliseconds times a whole factor: both quotients are the same real number, rounded once.
				const factor = 2 + random.integer(6);
				window.resetAt = AT + factor * (resetAt - AT);
				window.durationMs = factor * durationMs;
				scaled++;
			}
			if (!scaled) continue;
			if (before.kind === "measured" && before.base !== 1) paced++;
			expect(of(snapshot), `seed=0x${SEED.toString(16)} case=${index}`).toEqual(before);
		}
		expect(paced).toBeGreaterThan(CASES / 10);
	});
});

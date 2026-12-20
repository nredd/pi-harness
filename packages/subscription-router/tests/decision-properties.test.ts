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
import { PACE, type QuotaScore, type RankMetric, type Score, score } from "../src/selection.ts";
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

/** `previous` as a session's last response: ended just now, inside the warm span, at its edge, past it, or unsaid. */
function answered(random: Seeded, previous: ModelRef | undefined): DecisionRequest["previous"] {
	const ago = random.choose([undefined, 0, MINUTE, DEFAULTS.warmSessionMs - 1, DEFAULTS.warmSessionMs, HOUR]);
	return previous && ago !== undefined ? { ...previous, answeredAt: AT - ago } : previous;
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
			previous: answered(
				random,
				random.choose([...chain, ...chain, undefined, { provider: "provider-z", id: "model-x" }]),
			),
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
			...(previous?.answeredAt === undefined ? {} : { answeredAt: previous.answeredAt }),
			diversity: heat.snapshot(AT, heatHalfLife(spec)),
		},
	};
}

/**
 * A session's next prompt under `diversity-balanced`: every provider carries dispatch heat and the previous model
 * is in the chain. Rare among general cases, and the path where heat reorders the band.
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
		request: { reason: "user", previous: answered(random, random.choose(chain)) },
	};
}

/**
 * Members close enough to share a band under `diversity-balanced`: every provider reports one window between 40%
 * and 60% used, some carry heat, and the request is a new session's or a continuing one's. Rare among general
 * cases, and the one path where heat places a request off the best.
 */
function generateBand(random: Seeded): Case {
	const state = generate(random);
	const { chain } = state.profile;
	const providers = [...new Set(chain.map((entry) => entry.provider))];
	const switchMargin = random.choose([undefined, undefined, 0, 1]);
	return {
		...state,
		profile: {
			id: "property",
			name: "Seeded property",
			chain,
			policy: { version: 1, kind: "diversity-balanced", ...(switchMargin === undefined ? {} : { switchMargin }) },
		},
		snapshots: Object.fromEntries(
			providers.map((provider) => [
				provider,
				{
					provider,
					status: "available",
					retrievedAt: AT,
					expiresAt: AT + MINUTE,
					windows: [{ name: "weekly", scope: "provider", usedPercent: 40 + random.integer(21) }],
				},
			]),
		),
		routed: providers
			.filter(() => random.oneIn(2))
			.map((provider) => ({ provider, agoMs: random.choose([0, MINUTE, 10 * MINUTE]) })),
		request: { reason: "user", previous: answered(random, random.choose([...chain, undefined, undefined])) },
	};
}

/** Run `check` over the fixed-seed cases of every stream, labelled so a failure names its case. */
function forCases(check: (state: Case, label: string) => void): void {
	for (const [stream, next] of Object.entries({ general: generate, warm: generateWarm, band: generateBand })) {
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

/** An open member's score under the spec's metric; chain order ranks without one. */
interface Standing {
	key: string;
	index: number;
	scored: Score;
}

/** Every member a decision may choose, in chain order, scored here by the one `score` and nothing else. */
function standings(
	spec: PolicySpec,
	observation: Observation,
	diversity: ReadonlyMap<string, DiversityState> | undefined,
): Standing[] {
	const { rank } = spec;
	return observation.members
		.filter((member) => !blocked(member))
		.map((member) => ({
			key: refKey(member.ref),
			index: member.index,
			scored:
				rank.kind === "chain"
					? score(PACE, member.knowledge, observation.at)
					: score(rank, member.knowledge, observation.at, diversity?.get(member.quotaGroup ?? member.ref.provider)),
		}));
}

/**
 * The first of `open` in the order stated here and not by the production comparator: measured before unknown,
 * then the higher figure read as `by`, then the lower chain index.
 */
function first(open: readonly Standing[], by: "value" | "base"): Standing | undefined {
	const figure = ({ scored }: Standing) => (scored.kind === "measured" ? scored[by] : Number.NEGATIVE_INFINITY);
	return [...open].sort((a, b) => (figure(a) === figure(b) ? a.index - b.index : figure(b) - figure(a)))[0];
}

/**
 * The band, restated: `member` is inside it when `best`'s unspread score does not exceed
 * `(1 + margin) * member + floor` by more than both scores' roundoff. An unknown best excludes nobody, an unknown
 * member is outside a measured best's band, and with no floor an empty member is inside only an empty best's.
 */
function inBand(member: Score, best: Score, { margin, floor = 0 }: PolicySpec["affinity"]): boolean {
	if (best.kind !== "measured") return true;
	if (member.kind !== "measured") return false;
	if (member.base === 0 && floor === 0) return best.base === 0;
	const threshold = (1 + margin) * member.base + floor;
	const slack = ROUNDOFF * (Math.abs(best.base) + Math.abs(threshold)) + best.roundoff + (1 + margin) * member.roundoff;
	return best.base - threshold <= slack;
}

/**
 * Whether a request is a user turn on an open previous model whose last response is inside the warm span, derived
 * from `AffinitySpec.warmMs` and the request alone. A spec without a span, and a response with no time, are warm.
 */
function warmTurn(spec: PolicySpec, observation: Observation, context: PolicyContext): boolean {
	const previous = observation.members.find((member) => refKey(member.ref) === context.previous);
	if (context.reason !== "user" || !previous || blocked(previous)) return false;
	const { warmMs } = spec.affinity;
	return warmMs === undefined || context.answeredAt === undefined || observation.at - context.answeredAt < warmMs;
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

	it("keeps a warm session inside the band, places every other request on the band's first member by spread value, and states inequalities that hold", () => {
		const seen = { ranked: 0, spread: 0, cold: 0, rule: 0, margin: 0, unmeasuredMargin: 0, floored: 0 };
		forCases((state, label) => {
			const { spec, observation, context } = evaluationInput(state);
			const { evaluation, cause, ...rest } = evaluateObservation(spec, observation, context);
			// One reading is compared, so a decision names none.
			expect(rest, label).not.toHaveProperty("compared");
			if (cause.kind === "exhausted") return;
			expect(cause.kind, label).not.toBe("switched");
			const { affinity, rank } = spec;
			const { margin, floor = 0 } = affinity;
			const open = standings(spec, observation, context.diversity);
			const best = (rank.kind === "chain" ? open[0] : first(open, "base")) as Standing;
			const chosen = open.find(({ key }) => key === evaluation.chosen) as Standing;
			const previous = open.find(({ key }) => key === context.previous);
			const warm = warmTurn(spec, observation, context);
			if (cause.kind === "kept" && cause.by !== "margin") {
				seen.rule++;
				expect(evaluation.chosen, label).toBe(context.previous);
				expect(affinity.keep, label).toContain(context.reason);
				return;
			}
			// Whatever no rule kept is inside the band of the best, whatever the heat.
			if (rank.kind !== "chain") expect(inBand(chosen.scored, best.scored, affinity), label).toBe(true);
			// A warm session inside the band stays, and nothing else is kept.
			const held = warm && previous !== undefined && margin > 0 && inBand(previous.scored, best.scored, affinity);
			if (previous && !affinity.keep.includes(context.reason) && held) expect(chosen, label).toBe(previous);
			if (cause.kind === "kept") {
				seen.margin++;
				if (floor > 0) seen.floored++;
				expect(held, label).toBe(true);
				expect(chosen, label).toBe(previous);
				expect(chosen, label).not.toBe(best);
				const { incumbent, best: challenger, threshold } = cause;
				if (incumbent.kind !== "measured" || challenger.kind !== "measured") {
					// Only an unmeasured challenger fails to move a member without a comparison.
					seen.unmeasuredMargin++;
					expect({ best: challenger.kind, threshold }, label).toEqual({ best: "fallback", threshold: undefined });
					return;
				}
				expect(threshold, label).toBe((1 + margin) * incumbent.score + floor);
				const slack =
					ROUNDOFF * (Math.abs(challenger.score) + Math.abs(threshold as number)) +
					(challenger.roundoff ?? ROUNDOFF) +
					(1 + margin) * (incumbent.roundoff ?? ROUNDOFF);
				expect(challenger.score - (threshold as number), label).toBeLessThanOrEqual(slack);
				return;
			}
			if (previous && !held && !warm && context.reason === "user") seen.cold++;
			if (cause.kind === "ranked-first") {
				seen.ranked++;
				expect(chosen, label).toBe(best);
				// Held on the best, or placed: then no member of the band has a higher spread value.
				if (!held && rank.kind !== "chain")
					expect(chosen, label).toBe(
						first(
							open.filter(({ scored }) => inBand(scored, best.scored, affinity)),
							"value",
						),
					);
				return;
			}
			// Placed off the best: only heat does that, inside the band, on the highest spread value there.
			seen.spread++;
			expect(heatHalfLife(spec), label).toBeDefined();
			expect(chosen, label).not.toBe(best);
			expect(chosen, label).toBe(
				first(
					open.filter(({ scored }) => inBand(scored, best.scored, affinity)),
					"value",
				),
			);
			expect(cause, label).toEqual({
				kind: "spread",
				chosen: expect.objectContaining({ score: (chosen.scored as { base: number }).base }),
				best: expect.objectContaining({ score: (best.scored as { base: number }).base }),
				threshold: (1 + margin) * (chosen.scored as { base: number }).base + floor,
			});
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
		expect([...causes].sort()).toEqual(["exhausted", "kept", "ranked-first", "spread", "switched"]);
	});

	// Every comparison reads the unspread score, so `candidates` carry that one: a model kept or ranked first never
	// shows the lower number (#1874), and one that heat placed off the best says so in its cause.
	it("publishes each candidate's unspread score, and a cause that explains any chosen model not ranked first", () => {
		const seen = { spread: 0, plain: 0, margin: 0, first: 0, placed: 0, moved: 0 };
		forCases((state, label) => {
			const { router, env } = routerOf(state);
			const decision = router.decide(state.profile, env, state.request, AT);
			const { chosen, cause, candidates, score: decidedOn } = decision;
			expect(decision, label).not.toHaveProperty("compared");
			if (!chosen || !decidedOn) return;
			const spreads = heatHalfLife(compilePolicy(state.profile)) !== undefined;
			seen[spreads ? "spread" : "plain"]++;
			// A spread score is published as its base, beside both readings.
			for (const { score: published, spread } of candidates) {
				expect(spread !== undefined, label).toBe(spreads && published.kind === "measured");
				if (spread) expect(published, label).toMatchObject({ score: spread.base });
			}
			const published = (ref: ModelRef) => candidates.find((candidate) => sameModel(candidate.entry, ref))?.score;
			expect(published(chosen.entry), label).toEqual(decidedOn);
			const scores = candidates.map((candidate) => candidate.score);
			if (cause.kind === "kept" && cause.by === "margin") {
				seen.margin++;
				expect(published(chosen.entry), label).toEqual(cause.incumbent);
				expect(scores, label).toContainEqual(cause.best);
			}
			const spread = cause.kind === "spread" ? cause : cause.kind === "switched" ? cause.spread : undefined;
			if (spread) {
				seen[cause.kind === "spread" ? "placed" : "moved"]++;
				expect(published(chosen.entry), label).toEqual(spread.chosen);
				expect(scores, label).toContainEqual(spread.best);
				// The best ranks ahead of it, or ties it earlier in the chain.
				expect(outranks(spread.chosen, spread.best), label).toBe(false);
			}
			// Chain order ranks without scores; a kept or spread model need not rank first.
			if (cause.kind === "kept" || spread || compilePolicy(state.profile).rank.kind === "chain") return;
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
	const { cause } = record;
	if (cause.kind === "kept" && cause.by === "margin") {
		quota(cause.incumbent);
		quota(cause.best);
		figure(cause.threshold);
	}
	const spread = cause.kind === "spread" ? cause : cause.kind === "switched" ? cause.spread : undefined;
	if (spread) {
		quota(spread.chosen);
		quota(spread.best);
		figure(spread.threshold);
	}
	return { figures, minutes };
}

describe("alias policies", () => {
	const chainKey = { metric: "chain-index", direction: "asc" } as const;
	const remainingKey = { metric: "remaining", window: "binding", direction: "desc" } as const;

	it("route identically under either name, and record the name that was configured", () => {
		const random = new Seeded(SEED);
		const causes = new Set<string>();
		for (let index = 0; index < CASES; index++) {
			const state = generate(random);
			const switchMargin = random.choose([undefined, 0, 0.2, 1]);
			const stickiness = random.choose([undefined, "none", "continuation"] as const);
			const knobs = {
				...(switchMargin === undefined ? {} : { switchMargin }),
				...(stickiness === undefined ? {} : { stickiness }),
			};
			const pairs: readonly (readonly [PolicyV1, PolicyV1])[] = [
				[
					{ version: 1, kind: "strict-priority" },
					{ version: 1, kind: "lexicographic", by: [chainKey] },
				],
				[
					{ version: 1, kind: "remaining-balanced", ...knobs },
					{ version: 1, kind: "lexicographic", by: [remainingKey, chainKey], ...knobs },
				],
				[
					{ version: 1, kind: "remaining-balanced", ...knobs },
					{ version: 1, kind: "lexicographic", by: [remainingKey], ...knobs },
				],
			];
			for (const pair of pairs) {
				const label = `seed=0x${SEED.toString(16)} case=${index} ${pair[0].kind}`;
				const [alias, long] = pair.map((policy) => {
					const { id, name, chain } = state.profile;
					const profile: Profile = { id, name, chain, policy };
					const { router, env } = routerOf({ ...state, profile });
					const { strategy, ...decision } = router.decide(profile, env, state.request, AT);
					expect(strategy, label).toBe(policy.kind);
					if (!decision.chosen) return { decision };
					const chosen = { ...decision, strategy, chosen: decision.chosen };
					const { strategy: recorded, ...record } = toLegacyDecision(chosen, () => AT);
					expect(recorded, label).toBe(policy.kind);
					return { decision, record };
				});
				expect(alias, label).toStrictEqual(long);
				causes.add(alias?.decision.cause.kind as string);
			}
		}
		// The set is not one easy outcome: sessions are placed, kept, moved and refused in it.
		expect([...causes].sort()).toEqual(["exhausted", "kept", "ranked-first", "switched"]);
	});
});

describe("formatDecision", () => {
	it("prints no number that is not a field of the decision", () => {
		const seen = { figures: 0, minutes: 0, spread: 0, margin: 0, kept: 0, placed: 0 };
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
			if (record.cause.kind === "spread" || (record.cause.kind === "switched" && record.cause.spread)) seen.placed++;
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
		const heat = random.choose<DiversityState | undefined>([undefined, { heat: random.next() * 3 }]);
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

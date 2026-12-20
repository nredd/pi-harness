/**
 * `/router explain` serializes the one `Decision` (#1870): one observation, one evaluation, no second read of a
 * member, and for a legacy profile the bytes the two-pass explain it replaces printed.
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChainEntry, Profile } from "../src/config.ts";
import { DEFAULTS } from "../src/defaults.ts";
import { AllowanceCooldown, ProviderDenialLatch } from "../src/exhaustion.ts";
import { type ModelRef, refKey } from "../src/model-ref.ts";
import { compilePolicy, evaluateObservation, type PolicyV1 } from "../src/policy.ts";
import { type Decision, type Explanation, type RouteEnv, Router, type ScoredDecision } from "../src/router.ts";
import { isFreshReading, UsageService, type UsageSnapshot, type UsageWindow } from "../src/usage.ts";
import { evaluatePolicy } from "./fixtures/hand-stated.ts";
import { Seeded } from "./fixtures/seeded.ts";

vi.mock("../src/policy.ts", async (original) => {
	const actual = await original<typeof import("../src/policy.ts")>();
	return { ...actual, evaluateObservation: vi.fn(actual.evaluateObservation) };
});

const SEED = 0x1870;
const CASES = 1_500;
const AT = Date.parse("2030-01-01T00:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const REFS: readonly ModelRef[] = ["a", "b", "c", "d"].flatMap((provider) =>
	["model-x", "model-y"].map((id) => ({ provider: `provider-${provider}`, id })),
);
const POLICIES: readonly (NonNullable<Profile["strategy"]> | PolicyV1 | undefined)[] = [
	undefined,
	"ordered",
	"balanced",
	{ version: 1, kind: "strict-priority" },
	{ version: 1, kind: "remaining-balanced", switchMargin: 0.2 },
	{ version: 1, kind: "diversity-balanced" },
];

const modelOf = (entry: ModelRef): Model<Api> => ({ ...entry, api: "test" }) as unknown as Model<Api>;

function usageWindow(random: Seeded): UsageWindow {
	return {
		name: random.choose(["5h", "weekly"]),
		scope: random.choose(["provider", "provider", "model"]),
		families: random.choose([undefined, ["x"], ["y"]]),
		// Full windows are common: a blocked member is what the two explains differed on.
		usedPercent: random.choose([random.next() * 100, 100, 100, 104, 0, Number.NaN]),
		resetAt: random.choose([undefined, AT - 1, AT + MINUTE, AT + 5 * HOUR]),
		durationMs: random.choose([undefined, HOUR, 5 * HOUR]),
		basis: random.choose([undefined, "observed", "inferred"]),
	};
}

function usageSnapshot(random: Seeded, provider: string): UsageSnapshot {
	return {
		provider,
		status: random.choose(["available", "available", "available", "stale", "error"]),
		retrievedAt: AT - random.choose([0, MINUTE, DEFAULTS.staleGraceMs, DEFAULTS.staleGraceMs + 1]),
		expiresAt: AT + random.choose([-1, MINUTE]),
		windows: Array.from({ length: random.integer(3) }, () => usageWindow(random)),
		...(random.oneIn(6) ? { credits: { available: true, unlimited: true } } : {}),
	};
}

interface Case {
	profile: Profile;
	snapshots: Record<string, UsageSnapshot>;
	denied: string[];
	unresolved: string[];
	cooling: string[];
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
			id: "explained",
			name: "Seeded explain",
			chain,
			...(typeof policy === "object" ? { policy } : policy ? { strategy: policy } : {}),
		},
		snapshots: Object.fromEntries(
			providers.filter(() => !random.oneIn(5)).map((provider) => [provider, usageSnapshot(random, provider)]),
		),
		denied: providers.filter(() => random.oneIn(6)),
		unresolved: chain.filter(() => random.oneIn(6)).map(refKey),
		cooling: providers.filter(() => random.oneIn(6)),
	};
}

/** A router over the case's cached state, with every usage read it makes counted per provider. */
function routerOf(state: Case) {
	const service = new UsageService({
		now: () => AT,
		fetch: async () => {
			throw new Error("explain must not fetch");
		},
		getAccessToken: async () => {
			throw new Error("explain must not authenticate");
		},
	});
	const peeks: string[] = [];
	const verdicts: string[] = [];
	const usage = {
		decisionFor: (model: ModelRef, _snapshot?: undefined, at?: number) => {
			verdicts.push(refKey(model));
			return service.decisionFor(model, state.snapshots[model.provider], at);
		},
		peek: (provider: string) => {
			peeks.push(provider);
			return state.snapshots[provider];
		},
	};
	const tracker = new ProviderDenialLatch();
	for (const provider of state.denied) tracker.deny(provider);
	const cooldowns = new AllowanceCooldown(() => AT);
	for (const provider of state.cooling) cooldowns.record(provider, AT, AT + HOUR);
	const env: RouteEnv = {
		resolve: (entry) => (state.unresolved.includes(refKey(entry)) ? undefined : modelOf(entry)),
		isSubscriptionOAuth: () => true,
	};
	const router = new Router(usage, tracker, () => AT, undefined, cooldowns);
	return { router, env, tracker, usage, peeks, verdicts };
}

/**
 * What a legacy `/router explain` printed before it serialized the decision: the route's own decision, then a
 * second evaluation of the chain with every undenied member's usage read again.
 */
function twoPassExplain(state: Case): Explanation {
	const { router, env, tracker, usage } = routerOf(state);
	const { profile } = state;
	const decision = router.decide(profile, env) as ScoredDecision;
	const { at } = decision.evaluation;
	const members = decision.evaluation.members.map((row) => {
		const ref = profile.chain[row.index] as ChainEntry;
		const snapshot = tracker.isDenied(ref.provider) ? undefined : usage.peek(ref.provider);
		return {
			ref,
			index: row.index,
			filters: row.filters,
			snapshot,
			fresh: snapshot ? isFreshReading(snapshot, at) : false,
		};
	});
	return {
		...evaluatePolicy(compilePolicy(profile), members, at, { reason: "direct" }),
		forecast: true,
		cause: decision.cause,
	};
}

const evaluations = vi.mocked(evaluateObservation);

afterEach(() => {
	evaluations.mockClear();
});

describe("/router explain", () => {
	it(`evaluates one observation once and reads no member twice: ${CASES} cases, seed 0x${SEED.toString(16)}`, () => {
		const random = new Seeded(SEED);
		const seen = { legacy: 0, blockedLegacy: 0, exhausted: 0, chosen: 0 };
		for (let index = 0; index < CASES; index++) {
			const state = generate(random);
			const label = `seed=0x${SEED.toString(16)} case=${index}`;
			const { profile } = state;
			const h = routerOf(state);
			evaluations.mockClear();
			const decide = vi.spyOn(h.router, "decide");
			const explained = h.router.explain(profile, h.env);

			// One decision, one evaluation: what explain prints is that decision, serialized.
			expect(decide, label).toHaveBeenCalledTimes(1);
			expect(evaluations, label).toHaveBeenCalledTimes(1);
			const decision = decide.mock.results[0]?.value as Decision & Pick<ScoredDecision, "evaluation">;
			expect(explained, label).toStrictEqual({
				...decision.evaluation,
				reason: "direct",
				forecast: true,
				cause: decision.cause,
			});
			expect(explained.members, label).toBe(decision.evaluation.members);

			// Each undenied member's usage is read once to show and once for its verdict when it resolves, never again.
			const undenied = profile.chain.filter((entry) => !state.denied.includes(entry.provider));
			expect(h.peeks, label).toEqual(undenied.map((entry) => entry.provider));
			expect(h.verdicts, label).toEqual(
				undenied.filter((entry) => !state.unresolved.includes(refKey(entry))).map(refKey),
			);

			// Reading the members a legacy profile cannot choose moves nothing: the decision every other consumer
			// reads has the same choice, cause, score, candidates and blocked entries, and the same row for every
			// eligible member. Only the display rows of ineligible members gain their usage.
			const plain = routerOf(state).router.decide(profile, h.env) as typeof decision;
			const { evaluation: shown, ...rest } = decision;
			const { evaluation: routed, ...routedRest } = plain;
			expect(rest, label).toEqual(routedRest);
			const { members: shownRows, ...shownHead } = shown;
			const { members: routedRows, ...routedHead } = routed;
			expect(shownHead, label).toEqual(routedHead);
			for (const [position, row] of shownRows.entries()) {
				const other = routedRows[position] as (typeof routedRows)[number];
				if (row.eligible || profile.policy) expect(row, label).toEqual(other);
				else
					expect([row.model, row.index, row.filters, row.eligible], label).toEqual([
						other.model,
						other.index,
						other.filters,
						false,
					]);
			}

			if (!profile.policy) {
				seen.legacy++;
				if (
					shownRows.some(
						(row, position) => !row.eligible && row.snapshot.status !== routedRows[position]?.snapshot.status,
					)
				)
					seen.blockedLegacy++;
				// The bytes a legacy explain has always printed.
				const before = twoPassExplain(state);
				expect(explained, label).toEqual(before);
				expect(JSON.stringify(explained), label).toBe(JSON.stringify(before));
			}
			if (explained.chosen === null) seen.exhausted++;
			else seen.chosen++;
		}
		// The property is not vacuous: legacy profiles whose blocked members carry usage, and both outcomes.
		expect(seen.legacy).toBeGreaterThan(500);
		expect(seen.blockedLegacy).toBeGreaterThan(200);
		expect(seen.exhausted).toBeGreaterThan(20);
		expect(seen.chosen).toBeGreaterThan(1_000);
	});

	it("shows a blocked legacy member's windows from the one observation that blocked it", () => {
		const blocked: UsageSnapshot = {
			provider: "provider-a",
			status: "available",
			retrievedAt: AT,
			expiresAt: AT + MINUTE,
			windows: [{ name: "weekly", scope: "provider", usedPercent: 100, resetAt: AT + HOUR, durationMs: 5 * HOUR }],
		};
		const state: Case = {
			profile: { id: "explained", name: "explained", chain: [REFS[0] as ModelRef, REFS[2] as ModelRef] },
			snapshots: { "provider-a": blocked },
			denied: [],
			unresolved: [],
			cooling: [],
		};
		const h = routerOf(state);
		const explained = h.router.explain(state.profile, h.env);
		expect(explained).toMatchObject({ chosen: "provider-b/model-x", cause: { kind: "ranked-first" } });
		expect(explained.members[0]).toMatchObject({
			eligible: false,
			snapshot: { status: "available", ageMs: 0 },
			windows: [{ name: "weekly", usedPercent: 100, active: true }],
			legacyScore: { kind: "measured", score: 0, window: "weekly" },
		});
		expect(evaluations).toHaveBeenCalledTimes(1);
		expect(h.peeks).toEqual(["provider-a", "provider-b"]);
		// A route of the same profile never reads the member it cannot choose, as the differential test pins.
		const routed = routerOf(state);
		const decision = routed.router.decide(state.profile, routed.env) as ScoredDecision;
		expect(routed.peeks).toEqual(["provider-b"]);
		expect(decision.evaluation.members[0]).toMatchObject({
			eligible: false,
			snapshot: { status: "missing" },
			windows: [],
		});
		expect(refKey(decision.chosen.entry)).toBe(explained.chosen);
	});
});

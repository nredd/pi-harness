/**
 * One margin for fresh placement and warm retention (#1879): `settle`, the four situations the issue reports, the
 * holds it asks for as seeded properties, and the one place dispatch heat is written.
 */
import { EventEmitter } from "node:events";
import type { Api, Message, Model } from "@earendil-works/pi-ai";
import { type ExtensionCommandContext, type ModelRouteRequest, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import { type AffinitySpec, settle } from "../src/affinity.ts";
import type { Profile } from "../src/config.ts";
import { DEFAULTS } from "../src/defaults.ts";
import { DiversityQueue, type DiversityState } from "../src/diversity.ts";
import { ProviderDenialLatch } from "../src/exhaustion.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import { type MemberObservation, toKnowledge } from "../src/observation.ts";
import {
	compilePolicy,
	evaluateObservation,
	type PolicyContext,
	type PolicySpec,
	type PolicyV1,
} from "../src/policy.ts";
import { lastAnswer, type RouteEnv, Router } from "../src/router.ts";
import { type Score, scoreKnowledge as score } from "../src/selection.ts";
import { UsageService, type UsageSnapshot, type UsageWindow } from "../src/usage.ts";
import { CachedUsage, Clock } from "./fixtures/router.ts";
import { Seeded } from "./fixtures/seeded.ts";

const AT = Date.parse("2030-01-01T00:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const { warmSessionMs: WARM, marginFloor: FLOOR } = DEFAULTS;
const SEED = 0x1879;
const CASES = 2_000;

const A = { provider: "provider-a", id: "model-x" };
const B = { provider: "provider-b", id: "model-x" };
const C = { provider: "provider-c", id: "model-x" };
const KEY = { a: "provider-a/model-x", b: "provider-b/model-x", c: "provider-c/model-x" };

const modelOf = (entry: { provider: string; id: string }): Model<Api> =>
	({ ...entry, api: "test" }) as unknown as Model<Api>;

function specOf(policy: "ordered" | "balanced" | PolicyV1): PolicySpec {
	return compilePolicy({
		id: "affinity",
		name: "Affinity",
		chain: [A, B, C],
		...(typeof policy === "object" ? { policy } : { strategy: policy }),
	});
}

const DIVERSITY = specOf({ version: 1, kind: "diversity-balanced" });
/** Every rule with a positive margin: the legacy one, two v1 metrics and a narrower factor. */
const MARGINS: readonly PolicySpec[] = [
	DIVERSITY,
	specOf({ version: 1, kind: "diversity-balanced", switchMargin: 0.2 }),
	specOf({ version: 1, kind: "remaining-balanced", switchMargin: 0.2 }),
	specOf("balanced"),
];

describe("settle", () => {
	/** A member by name: its unspread score and, when heat weighs on it, its spread value. */
	const scored = (name: string, base: number | undefined, value = base) => ({
		name,
		scored: (base === undefined
			? { kind: "unknown", reason: "usage missing" }
			: {
					kind: "measured",
					value,
					base,
					limiter: ["weekly"],
					measurement: "reported",
					spread: 1,
					roundoff: 0,
				}) as Score,
	});
	const affinity: AffinitySpec = { keep: ["continuation"], margin: 0.2, floor: 0.01, warmMs: WARM };
	const user = { reason: "user", at: AT, answeredAt: AT - MINUTE } as const;
	const names = (settled: ReturnType<typeof settle<ReturnType<typeof scored>>>) =>
		settled && { chosen: settled.chosen.name, best: settled.best.name, by: settled.by };

	it("returns nothing when nothing is open", () => {
		expect(settle(affinity, [], undefined, user)).toBeUndefined();
		expect(settle(affinity, [], undefined, user, { chain: true })).toBeUndefined();
	});

	it("keeps by rule without comparing, then a warm session inside the band, and places everything else", () => {
		const [best, near, far] = [scored("best", 1), scored("near", 0.9), scored("far", 0.5)];
		const open = [far, near, best];
		// A continuation stays wherever it is, outside the band included.
		expect(names(settle(affinity, open, far, { ...user, reason: "continuation" }))).toEqual({
			chosen: "far",
			best: "best",
			by: "kept-by-rule",
		});
		// A warm user turn stays inside the band and leaves from outside it.
		expect(names(settle(affinity, open, near, user))).toEqual({ chosen: "near", best: "best", by: "kept-in-band" });
		expect(names(settle(affinity, open, best, user))).toEqual({ chosen: "best", best: "best", by: "kept-in-band" });
		expect(names(settle(affinity, open, far, user))).toEqual({ chosen: "best", best: "best", by: "placed" });
		// A request with no previous model, or with a reason no rule keeps, is placed.
		expect(names(settle(affinity, open, undefined, user))?.by).toBe("placed");
		expect(names(settle(affinity, open, near, { ...user, reason: "direct" }))).toEqual({
			chosen: "best",
			best: "best",
			by: "placed",
		});
	});

	it("measures warmth from the session's last response, and counts an unknown one as warm", () => {
		const open = [scored("near", 0.9), scored("best", 1)];
		const [near] = open;
		const by = (answered: number | undefined, spec = affinity) =>
			settle(spec, open, near, { reason: "user", at: AT, ...(answered === undefined ? {} : { answeredAt: answered }) })
				?.by;
		expect(by(AT)).toBe("kept-in-band");
		expect(by(AT - WARM + 1)).toBe("kept-in-band");
		expect(by(AT - WARM)).toBe("placed");
		expect(by(AT - HOUR)).toBe("placed");
		expect(by(undefined)).toBe("kept-in-band");
		// Without a warm span every user turn is warm.
		const { warmMs: _, ...spanless } = affinity;
		expect(by(AT - HOUR, spanless)).toBe("kept-in-band");
	});

	it("keeps the warmth a session had through a refused attempt, which neither refreshes nor expires it", () => {
		const open = [scored("near", 0.9), scored("best", 1)];
		const [near] = open;
		/** The last answer ended `answered` ago, and each of `failed` attempts since ended that long ago. */
		const by = (answered: number, ...failed: number[]) =>
			settle(affinity, open, near, {
				reason: "user",
				at: AT,
				answeredAt: AT - answered,
				failedAt: failed.map((ago) => AT - ago),
			})?.by;
		// Answered six minutes ago, refused three minutes ago: warm at the refusal, and prompting again within the
		// span of it. The last answer alone is a whole span old.
		expect(by(6 * MINUTE)).toBe("placed");
		expect(by(6 * MINUTE, 3 * MINUTE)).toBe("kept-in-band");
		// Each refused attempt carries it on, to the last millisecond of every gap.
		expect(by(9 * MINUTE, 6 * MINUTE, 3 * MINUTE)).toBe("kept-in-band");
		expect(by(3 * WARM - 3, 2 * WARM - 2, WARM - 1)).toBe("kept-in-band");
		// No refresh: a session already cold when it was refused stays cold, however recent the refusal.
		expect(by(10 * MINUTE, 2 * MINUTE)).toBe("placed");
		expect(by(WARM + MINUTE, MINUTE)).toBe("placed");
		expect(by(12 * MINUTE, 9 * MINUTE, 2 * MINUTE, MINUTE)).toBe("placed");
		// No hold either: a whole span of silence after the refusal is cold.
		expect(by(8 * MINUTE, 6 * MINUTE)).toBe("placed");
		expect(by(WARM + 1, WARM)).toBe("placed");
		// An answer of unknown time is warm whatever followed it.
		expect(settle(affinity, open, near, { reason: "user", at: AT, failedAt: [AT - HOUR] })?.by).toBe("kept-in-band");
	});

	it("lets heat reorder only inside the band", () => {
		// The best carries heat; `near` is inside its band and `far` outside, with the highest spread value of all.
		const [best, near, far] = [scored("best", 1, 0.2), scored("near", 0.9, 0.6), scored("far", 0.5, 0.7)];
		expect(names(settle(affinity, [best, near, far], undefined, user))).toEqual({
			chosen: "near",
			best: "best",
			by: "placed",
		});
		// The earlier member wins a tie on either reading.
		const tied = [scored("first", 1, 0.5), scored("second", 1, 0.5)];
		expect(names(settle(affinity, tied, undefined, user))).toEqual({ chosen: "first", best: "first", by: "placed" });
		// A wider factor takes `far` in.
		expect(names(settle({ ...affinity, margin: 1 }, [best, near, far], undefined, user))?.chosen).toBe("far");
	});

	it("keeps nothing at a zero margin, and leaves only ties in the band", () => {
		const none: AffinitySpec = { keep: [], margin: 0 };
		const [best, tie, near] = [scored("best", 1, 0.2), scored("tie", 1, 0.9), scored("near", 0.999, 1)];
		// The session on the best is placed like any other request, by heat among the members tied with it.
		expect(names(settle(none, [best, tie, near], best, user))).toEqual({ chosen: "tie", best: "best", by: "placed" });
		expect(names(settle(none, [best, near], near, user))).toEqual({ chosen: "best", best: "best", by: "placed" });
	});

	it("adds the floor to the band, so two members under it never trade a warm session", () => {
		const [low, lower] = [scored("low", 0.009), scored("lower", 0.001)];
		expect(names(settle(affinity, [low, lower], lower, user))?.by).toBe("kept-in-band");
		expect(names(settle(affinity, [lower, low], low, user))?.by).toBe("kept-in-band");
		// Without it the lower one is far outside 1.2 times.
		const { floor: _, ...bare } = affinity;
		expect(names(settle(bare, [low, lower], lower, user))).toEqual({ chosen: "low", best: "low", by: "placed" });
		// 2.0% left against 2.5%: held by the floor, moved without it.
		const [incumbent, challenger] = [scored("incumbent", 0.02), scored("challenger", 0.025)];
		expect(names(settle(affinity, [incumbent, challenger], incumbent, user))?.chosen).toBe("incumbent");
		expect(names(settle(bare, [incumbent, challenger], incumbent, user))?.chosen).toBe("challenger");
	});

	it("ranks an unknown member behind every measured one, and by chain order among unknowns", () => {
		const [unknown, other, measured] = [
			scored("unknown", undefined),
			scored("other", undefined),
			scored("measured", 0),
		];
		// A measured best has no unknown member in its band, however little it has left.
		expect(names(settle(affinity, [unknown, measured], unknown, user))).toEqual({
			chosen: "measured",
			best: "measured",
			by: "placed",
		});
		// With nothing measured the first is the best, and a warm session on another holds.
		expect(names(settle(affinity, [unknown, other], undefined, user))?.chosen).toBe("unknown");
		expect(names(settle(affinity, [unknown, other], other, user))).toEqual({
			chosen: "other",
			best: "unknown",
			by: "kept-in-band",
		});
	});

	it("takes the first member under chain order, whatever the scores", () => {
		const [first, better] = [scored("first", 0.1), scored("better", 1)];
		expect(names(settle({ keep: [], margin: 0 }, [first, better], better, user, { chain: true }))).toEqual({
			chosen: "first",
			best: "first",
			by: "placed",
		});
		expect(
			names(settle(affinity, [first, better], better, { ...user, reason: "continuation" }, { chain: true }))?.by,
		).toBe("kept-by-rule");
	});
});

describe("lastAnswer", () => {
	const response = (extra: Partial<Extract<Message, { role: "assistant" }>>): Message => ({
		...fauxAssistantMessage("answer"),
		timestamp: AT,
		...extra,
	});

	const prompt = (timestamp: number): Message => ({ role: "user", content: "prompt", timestamp });

	it("is the latest successful response, when it ended and when each failed one since did", () => {
		expect(lastAnswer([])).toBeUndefined();
		expect(lastAnswer([prompt(AT)])).toBeUndefined();
		expect(lastAnswer([response({})])).toMatchObject({ answeredAt: AT, failedAt: [] });
		expect(lastAnswer([response({ durationMs: 30_000 })])).toMatchObject({ answeredAt: AT + 30_000, failedAt: [] });
		// Failed and aborted responses after the answer are not it: each is a clock of its own, oldest first, and
		// one before the answer is none.
		const answer = response({ durationMs: 1_000 });
		const found = lastAnswer([
			response({ timestamp: AT - HOUR }),
			response({ timestamp: AT - MINUTE, stopReason: "error" }),
			answer,
			response({ timestamp: AT + MINUTE, durationMs: 2_000, stopReason: "error" }),
			prompt(AT + 2 * MINUTE),
			response({ timestamp: AT + 2 * MINUTE, stopReason: "aborted" }),
			prompt(AT + 3 * MINUTE),
		]);
		expect(found).toEqual({
			message: answer,
			answeredAt: AT + 1_000,
			failedAt: [AT + MINUTE + 2_000, AT + 2 * MINUTE],
		});
		expect(found?.message).toBe(answer);
		expect(lastAnswer([response({ stopReason: "error" })])).toBeUndefined();
	});
});

/**
 * A reading with one five-hour window: `used` percent of it spent and `left` of its duration to go. A fixed reset
 * unless `kind` says rolling, where `resetAt` is only when its oldest usage ages out.
 */
function reading(provider: string, used: number, left = 1, at = AT, kind?: UsageWindow["kind"]): UsageSnapshot {
	return {
		provider,
		status: "available",
		retrievedAt: at,
		expiresAt: at + 5 * MINUTE,
		windows: [
			{
				name: "5h",
				scope: "provider",
				usedPercent: used,
				resetAt: at + left * 5 * HOUR,
				durationMs: 5 * HOUR,
				...(kind ? { kind } : {}),
			},
		],
	};
}

/**
 * The production router over mutable readings and a real heat queue, on one settable clock. Eligibility is the
 * production verdict on those readings (`UsageService.decisionFor`), so a full window blocks its member.
 */
function routing(policy: PolicyV1, readings: Record<string, UsageSnapshot>) {
	const clock = { now: AT };
	const heat = new DiversityQueue(() => clock.now);
	const record = vi.spyOn(heat, "record");
	const service = new UsageService({
		now: () => clock.now,
		fetch: async () => {
			throw new Error("affinity tests must not fetch");
		},
		getAccessToken: async () => {
			throw new Error("affinity tests must not authenticate");
		},
	});
	const router = new Router(
		{
			decisionFor: (model, _snapshot, at) => service.decisionFor(model, readings[model.provider], at),
			peek: (provider) => readings[provider],
		},
		new ProviderDenialLatch(),
		() => clock.now,
		undefined,
		undefined,
		heat,
	);
	const profile: Profile = { id: "affinity", name: "Affinity", chain: [A, B], policy };
	const env: RouteEnv = { resolve: modelOf, quotaGroup: (model) => model.provider };
	/**
	 * Route one request; a previous model's last response ended `agoMs` ago, and each of `refusedAgo` is an attempt
	 * since that it refused, that long ago.
	 */
	const route = async (
		reason: Exclude<ModelRouteRequest["reason"], "retry">,
		previous?: { provider: string; id: string },
		agoMs = 0,
		refusedAgo: readonly number[] = [],
	): Promise<string> => {
		const answer = (ago: number, extra: Partial<Extract<Message, { role: "assistant" }>> = {}): Message => ({
			...fauxAssistantMessage("answer"),
			provider: (previous as { provider: string }).provider,
			model: (previous as { id: string }).id,
			timestamp: clock.now - ago,
			...extra,
		});
		const messages: Message[] = previous
			? [answer(agoMs), ...refusedAgo.map((ago) => answer(ago, { stopReason: "error", errorMessage: "429" }))]
			: [];
		const routed = await router.route(
			profile,
			{
				model: modelOf({ provider: "router", id: "affinity" }),
				thinkingLevel: "medium",
				reason,
				messages,
				...(previous ? { previous: { model: modelOf(previous) } } : {}),
			},
			env,
		);
		return `${routed.model.provider}/${routed.model.id}`;
	};
	return { clock, heat, record, router, profile, env, readings, route };
}

describe("the situations #1879 reports", () => {
	// The issue's figures are at the factor it was reported at, 1.2; the default is tested below.
	const policy: PolicyV1 = { version: 1, kind: "diversity-balanced", switchMargin: 0.2 };

	it("does not undo a placement at the session's next prompt", async () => {
		// Headroom 1.5 against 0.9: the second fresh session used to go to `provider-b` for spread and be pulled back
		// a minute later. `provider-b` is outside the band, so both sessions start where they will stay.
		const far = routing(policy, { [A.provider]: reading(A.provider, 25, 0.5), [B.provider]: reading(B.provider, 10) });
		expect(await far.route("user")).toBe(KEY.a);
		expect(await far.route("user")).toBe(KEY.a);
		far.clock.now += MINUTE;
		expect(await far.route("user", A, MINUTE)).toBe(KEY.a);
		// Inside the band the second session is spread to `provider-b`, and its next prompt keeps it there.
		const near = routing(policy, { [A.provider]: reading(A.provider, 0), [B.provider]: reading(B.provider, 10) });
		expect(await near.route("user")).toBe(KEY.a);
		expect(await near.route("user")).toBe(KEY.b);
		near.clock.now += MINUTE;
		expect(
			near.router.decide(near.profile, near.env, { reason: "user", previous: { ...B, answeredAt: AT } }),
		).toMatchObject({ chosen: { entry: B }, cause: { kind: "kept", by: "margin" } });
		expect(await near.route("user", B, MINUTE)).toBe(KEY.b);
		expect(near.record).toHaveBeenCalledTimes(2);
	});

	it("treats a session straight out of a tool loop as warm, however long ago its user turn was", async () => {
		// Equal headroom, `provider-b` never routed to. The session's user turn was six minutes ago and its last
		// response has just ended: the cache is hot, and the idle bonus that moved it is gone.
		const h = routing(policy, { [A.provider]: reading(A.provider, 0), [B.provider]: reading(B.provider, 0) });
		expect(await h.route("user")).toBe(KEY.a);
		h.clock.now += 6 * MINUTE;
		for (const provider of [A.provider, B.provider]) h.readings[provider] = reading(provider, 0, 1, h.clock.now);
		expect(await h.route("user", A, 0)).toBe(KEY.a);
		// Only a response a whole warm span old is cold; that prompt is placed, and `provider-a` still carries heat.
		expect(await h.route("user", A, WARM - 1)).toBe(KEY.a);
		expect(await h.route("user", A, WARM)).toBe(KEY.b);
	});

	it("holds a warm session through a refused turn, and still leaves a member that is blocked", async () => {
		// `provider-b` is inside the band of `provider-a`. The session on it was answered six minutes ago and refused
		// three minutes ago: its last answer is a whole warm span old, and it used to be placed like a new session.
		// Each prompt is a router of its own, so no placement's heat reaches the next.
		const land = (answeredAgo: number, refusedAgo: number[], used = 10): Promise<string> =>
			routing(policy, { [A.provider]: reading(A.provider, 0), [B.provider]: reading(B.provider, used) }).route(
				"user",
				B,
				answeredAgo,
				refusedAgo,
			);
		expect(await land(6 * MINUTE, [])).toBe(KEY.a);
		expect(await land(6 * MINUTE, [3 * MINUTE])).toBe(KEY.b);
		expect(await land(9 * MINUTE, [6 * MINUTE, 3 * MINUTE])).toBe(KEY.b);
		// The refusal carries warmth on and starts none: a session cold when it was refused is placed.
		expect(await land(10 * MINUTE, [2 * MINUTE])).toBe(KEY.a);
		expect(await land(8 * MINUTE, [6 * MINUTE])).toBe(KEY.a);
		// Warmth is no eligibility: once a reading shows the refusing member full, the session leaves it.
		expect(await land(6 * MINUTE, [3 * MINUTE], 100)).toBe(KEY.a);
		// Both arms of leaving: a full member is rejected on its cached reading, while one that merely scores lower
		// is not, and only the first is a matter of eligibility.
		const decideFor = (used: number) => {
			const h = routing(policy, { [A.provider]: reading(A.provider, 0), [B.provider]: reading(B.provider, used) });
			return h.router.decide(h.profile, h.env, {
				reason: "user",
				previous: { ...B, answeredAt: AT - 6 * MINUTE, failedAt: [AT - 3 * MINUTE] },
			});
		};
		const full = decideFor(100);
		expect(full.evaluation?.members[1]).toMatchObject({
			eligible: false,
			filters: [
				{ name: "registered-authenticated", result: { outcome: "pass" } },
				{ name: "confirmed-quota", result: { outcome: "pass" } },
				{ name: "cached-exhaustion", result: { outcome: "reject", reason: "5h exhausted", recheckAt: AT + 5 * HOUR } },
			],
		});
		expect(full).toMatchObject({ chosen: { entry: A } });
		expect(full.cause.kind).not.toBe("kept");
		const lower = decideFor(10);
		expect(lower.evaluation?.members[1]).toMatchObject({ eligible: true });
		expect(lower).toMatchObject({ chosen: { entry: B }, cause: { kind: "kept" } });
	});

	it("does not let recency outvote quota", async () => {
		// 90% left with one dispatch five seconds ago against 45% left and never routed to, a full window ahead of both.
		const h = routing(policy, { [A.provider]: reading(A.provider, 10), [B.provider]: reading(B.provider, 55) });
		h.heat.record(A.provider, AT - 5_000);
		expect(h.router.decide(h.profile, h.env)).toMatchObject({ chosen: { entry: A }, cause: { kind: "ranked-first" } });
		// Whatever the heat: 45% is outside the band of 90%.
		for (let index = 0; index < 50; index++) h.heat.record(A.provider, AT);
		expect(await h.route("user")).toBe(KEY.a);
	});

	it.each<PolicyV1>([
		{ version: 1, kind: "remaining-balanced", switchMargin: 0.2 },
		{ version: 1, kind: "diversity-balanced", switchMargin: 0.2 },
	])("holds a session for half a percent near zero: $kind", async (margin) => {
		// 2.0% left against 2.5%: more than 1.2 times, and half a point.
		const h = routing(margin, { [A.provider]: reading(A.provider, 98), [B.provider]: reading(B.provider, 97.5) });
		const held = h.router.decide(h.profile, h.env, { reason: "user", previous: A });
		expect(held).toMatchObject({ chosen: { entry: A }, cause: { kind: "kept", by: "margin" } });
		expect((held.cause as { threshold: number }).threshold).toBeCloseTo(1.2 * 0.02 + FLOOR, 12);
		expect(await h.route("user", A)).toBe(KEY.a);
		// A real difference still moves it: 2.0% against 4%.
		h.readings[B.provider] = reading(B.provider, 96);
		expect(await h.route("user", A)).toBe(KEY.b);
	});
});

/** A measured member: `used` percent of one window with no reset, so every metric scores its remaining fraction. */
function member(index: number, used: number): MemberObservation {
	const ref = [A, B, C][index] as typeof A;
	const pass = { outcome: "pass" } as const;
	return {
		ref,
		index,
		filters: [
			{ name: "registered-authenticated", result: pass },
			{ name: "confirmed-quota", result: pass },
			{ name: "cached-exhaustion", result: pass },
		],
		knowledge: toKnowledge(
			{
				provider: ref.provider,
				status: "available",
				retrievedAt: AT,
				expiresAt: AT + MINUTE,
				windows: [{ name: "weekly", scope: "provider", usedPercent: used }],
			},
			ref.id,
			AT,
			true,
		),
	};
}

const keyOf = (index: number): string => Object.values(KEY)[index] as string;

function heatOf(random: Seeded, count: number): Map<string, DiversityState> {
	return new Map(
		[A, B, C]
			.slice(0, count)
			.flatMap(({ provider }) => (random.oneIn(3) ? [] : [[provider, { heat: random.next() * 20 }]])),
	);
}

function chosen(spec: PolicySpec, members: MemberObservation[], context: PolicyContext) {
	return evaluateObservation(spec, { at: AT, members }, context);
}

describe("the default margin", () => {
	/** Where a warm session on `provider-b` with 40% left goes when `provider-a` has `left` percent. */
	const next = (policy: "balanced" | PolicyV1, left: number): string | null =>
		chosen(specOf(policy), [member(0, 100 - left), member(1, 60)], { reason: "user", previous: KEY.b, answeredAt: AT })
			.evaluation.chosen;

	it("moves a warm `diversity-balanced` session only for more than twice its rate plus the floor", () => {
		const policy: PolicyV1 = { version: 1, kind: "diversity-balanced" };
		expect(DIVERSITY.affinity).toMatchObject({ margin: 1, floor: 0.01 });
		// 2 x 0.40 + 0.01 = 0.81: half as much again, twice as much and the threshold itself all hold.
		for (const left of [41, 49, 60, 80, 81]) expect(next(policy, left), `${left}% left`).toBe(KEY.b);
		expect(next(policy, 82)).toBe(KEY.a);
		expect(next(policy, 100)).toBe(KEY.a);
	});

	it("leaves a profile's own margin, legacy `balanced` and the zero-margin policies where they were", () => {
		// An explicit margin wins, a zero one included: 1.2 x 0.40 + 0.01 = 0.49.
		const explicit: PolicyV1 = { version: 1, kind: "diversity-balanced", switchMargin: 0.2 };
		expect(next(explicit, 49)).toBe(KEY.b);
		expect(next(explicit, 50)).toBe(KEY.a);
		expect(next({ version: 1, kind: "diversity-balanced", switchMargin: 0 }, 41)).toBe(KEY.a);
		// Legacy `balanced` keeps 0.2 and no floor: 1.2 x 0.40 = 0.48.
		expect(specOf("balanced").affinity).toEqual({ keep: ["continuation", "direct"], margin: DEFAULTS.legacyMargin });
		expect(DEFAULTS.legacyMargin).toBe(0.2);
		expect(next("balanced", 48)).toBe(KEY.b);
		expect(next("balanced", 49)).toBe(KEY.a);
		// `remaining-balanced` and `lexicographic` still default to no margin: any better member takes the session.
		expect(next({ version: 1, kind: "remaining-balanced" }, 41)).toBe(KEY.a);
		expect(
			next(
				{ version: 1, kind: "lexicographic", by: [{ metric: "remaining", window: "binding", direction: "desc" }] },
				41,
			),
		).toBe(KEY.a);
	});
});

describe("holds", () => {
	/** Two or three members with anything from nothing to almost everything used. */
	const usage = (random: Seeded): number[] =>
		Array.from({ length: 2 + random.integer(2) }, () => random.choose([random.next() * 99.9, 40 + random.next() * 20]));

	it("keeps a session placed fresh at its next warm user turn when no reading changed", () => {
		const random = new Seeded(SEED);
		const seen = { spread: 0, margin: 0 };
		for (let index = 0; index < CASES; index++) {
			const spec = random.choose(MARGINS);
			const members = usage(random).map((used, at) => member(at, used));
			const heat = new DiversityQueue(() => AT);
			for (const [group, { heat: units }] of heatOf(random, members.length))
				for (let unit = 0; unit < units; unit++) heat.record(group, AT);
			const fresh = chosen(spec, members, { reason: "user", diversity: heat.snapshot(AT) });
			const placed = fresh.evaluation.chosen as string;
			if (fresh.cause.kind === "spread") seen.spread++;
			// What `Router.commit` writes for the placement, then whatever other sessions add before the next prompt.
			heat.record(placed.split("/")[0] as string, AT);
			for (const [group] of heatOf(random, members.length)) heat.record(group, AT);
			const next = chosen(spec, members, {
				reason: "user",
				previous: placed,
				answeredAt: AT - random.choose([0, MINUTE, WARM - 1]),
				diversity: heat.snapshot(AT),
			});
			const label = `seed=0x${SEED.toString(16)} case=${index}`;
			expect(next.evaluation.chosen, label).toBe(placed);
			expect(["kept", "ranked-first"], label).toContain(next.cause.kind);
			if (next.cause.kind === "kept") seen.margin++;
		}
		for (const [path, count] of Object.entries(seen)) expect(count, path).toBeGreaterThan(50);
	});

	it("holds a placed session while time passes only on a rolling window, or until a fixed window's pace crosses the threshold", async () => {
		// Heat spreads a fresh session to `provider-b` (pace 0.50) beside `provider-a` (pace 1.00), inside the band:
		// 1.00 <= 2 x 0.50 + 0.01. Readings are the same objects throughout, so nothing was re-read.
		const policy: PolicyV1 = { version: 1, kind: "diversity-balanced" };
		const over = async (kind?: UsageWindow["kind"]) => {
			const h = routing(policy, {
				// 6% left with 6% of its five hours to go: 18 minutes.
				[A.provider]: reading(A.provider, 94, 0.06, AT, kind),
				[B.provider]: reading(B.provider, 50, 1, AT, kind),
			});
			for (let index = 0; index < 3; index++) h.heat.record(A.provider, AT);
			expect(await h.route("user")).toBe(KEY.b);
			// Three minutes on: the same readings, the same heat order, a warm session.
			h.clock.now += 3 * MINUTE;
			return { h, next: await h.route("user", B, MINUTE) };
		};
		// A fixed window's time left fell from 0.06 to 0.05, so pace rose from 1.00 to 1.20 with no new reading: past
		// 2 x 0.505 + 0.01, so the session moves. The guarantee is "no reading changed AND no pacing window crossed".
		const fixed = await over();
		expect(fixed.next).toBe(KEY.a);
		expect(
			score(
				{ kind: "pace" },
				toKnowledge(fixed.h.readings[A.provider], A.id, fixed.h.clock.now, true),
				fixed.h.clock.now,
			),
		).toMatchObject({ base: expect.closeTo(1.2, 9) });
		// A rolling window has no share of time left to pace against: nothing moves with the clock.
		expect((await over("rolling")).next).toBe(KEY.b);
	});

	it("agrees for fresh placement and warm retention on which members the best does not displace", () => {
		const random = new Seeded(SEED);
		const seen = { inside: 0, outside: 0 };
		for (let index = 0; index < CASES; index++) {
			// Only a spread metric can place a fresh request off the best.
			const spec = random.choose(MARGINS.slice(0, 2));
			const members = usage(random).map((used, at) => member(at, used));
			const label = `seed=0x${SEED.toString(16)} case=${index}`;
			for (const candidate of members) {
				const key = keyOf(candidate.index);
				// Heat on every other member is the fresh dispatch most in the candidate's favour.
				const others = new Map(
					members.filter((other) => other !== candidate).map((other) => [other.ref.provider, { heat: 1e9 }]),
				);
				const fresh = chosen(spec, members, { reason: "user", diversity: others }).evaluation.chosen === key;
				const warm =
					chosen(spec, members, { reason: "user", previous: key, answeredAt: AT, diversity: heatOf(random, 3) })
						.evaluation.chosen === key;
				expect(warm, `${label} ${key}`).toBe(fresh);
				seen[warm ? "inside" : "outside"]++;
			}
		}
		for (const [path, count] of Object.entries(seen)) expect(count, path).toBeGreaterThan(CASES / 2);
	});

	it("never places a fresh dispatch outside the band, whatever the heat", () => {
		const random = new Seeded(SEED);
		let spread = 0;
		for (let index = 0; index < CASES; index++) {
			const spec = random.choose(MARGINS.slice(0, 2));
			const used = usage(random);
			const members = used.map((percent, at) => member(at, percent));
			const result = chosen(spec, members, { reason: "user", diversity: heatOf(random, members.length) });
			const remaining = used.map((percent) => 1 - percent / 100);
			const picked = remaining[members.findIndex((item) => keyOf(item.index) === result.evaluation.chosen)] as number;
			// Stated on the raw fractions, with slack far above any roundoff.
			expect(Math.max(...remaining), `seed=0x${SEED.toString(16)} case=${index}`).toBeLessThanOrEqual(
				(1 + spec.affinity.margin) * picked + FLOOR + 1e-9,
			);
			if (result.cause.kind === "spread") spread++;
		}
		expect(spread).toBeGreaterThan(50);
	});

	it("is warm within the cache lifetime of the session's last response, whatever the heat says", () => {
		const random = new Seeded(SEED);
		let off = 0;
		for (let index = 0; index < CASES; index++) {
			// Both members inside the band of each other, the session on either.
			const low = random.next() * 80;
			const members = [member(0, 100 - low), member(1, 100 - low * (1 + random.next() * 0.19))];
			const previous = keyOf(random.integer(2));
			const context = { reason: "user", previous, diversity: heatOf(random, 2) } as const;
			const label = `seed=0x${SEED.toString(16)} case=${index}`;
			const answered = AT - random.choose([0, 1, MINUTE, WARM - 1]);
			expect(chosen(DIVERSITY, members, { ...context, answeredAt: answered }).evaluation.chosen, label).toBe(previous);
			// At the lifetime itself the prompt is placed: on the best, or wherever heat sends it inside the band.
			if (chosen(DIVERSITY, members, { ...context, answeredAt: AT - WARM }).evaluation.chosen !== previous) off++;
		}
		expect(off).toBeGreaterThan(CASES / 10);
	});

	it("never trades a warm session between two members both under the floor", () => {
		const random = new Seeded(SEED);
		for (let index = 0; index < CASES; index++) {
			// Each has less than the floor left, down to nothing.
			const members = [0, 1].map((at) => member(at, 100 - random.next() * FLOOR * 100 * random.choose([0, 0.5, 1])));
			const previous = keyOf(random.integer(2));
			for (const spec of MARGINS.slice(0, 3)) {
				const result = chosen(spec, members, {
					reason: "user",
					previous,
					answeredAt: AT,
					diversity: heatOf(random, 2),
				});
				expect(result.evaluation.chosen, `seed=0x${SEED.toString(16)} case=${index}`).toBe(previous);
			}
		}
		// The legacy margin has no floor: nearly empty members still trade there.
		const legacy = chosen(specOf("balanced"), [member(0, 99.9), member(1, 99.5)], { reason: "user", previous: KEY.a });
		expect(legacy.evaluation.chosen).toBe(KEY.b);
	});

	it("never flips a warm session between two providers whose scores stay inside the band", () => {
		const random = new Seeded(SEED);
		for (let run = 0; run < 100; run++) {
			const spec = random.choose(MARGINS);
			const { margin, floor = 0 } = spec.affinity;
			let previous = keyOf(random.integer(2));
			const start = previous;
			for (let step = 0; step < 50; step++) {
				// New readings and new heat every prompt; the lower score stays within the factor of the higher.
				const high = 0.05 + random.next() * 0.95;
				const edge = Math.max(0, (high - floor) / (1 + margin));
				const low = edge + (0.001 + 0.999 * random.next()) * (high - edge);
				const [first, second] = random.oneIn(2) ? [high, low] : [low, high];
				const members = [member(0, 100 * (1 - (first as number))), member(1, 100 * (1 - (second as number)))];
				const result = chosen(spec, members, {
					reason: "user",
					previous,
					answeredAt: AT - random.integer(WARM),
					diversity: heatOf(random, 2),
				});
				previous = result.evaluation.chosen as string;
				// Every step, so a switch away that a later one undoes still fails.
				expect(previous, `seed=0x${SEED.toString(16)} run=${run} step=${step}`).toBe(start);
			}
		}
	});
});

describe("dispatch heat", () => {
	const policy: PolicyV1 = { version: 1, kind: "diversity-balanced" };
	const readings = () => ({ [A.provider]: reading(A.provider, 0), [B.provider]: reading(B.provider, 10) });

	it("is written by a route for a new or moved session, and by nothing that only decides", async () => {
		const h = routing(policy, readings());
		const profiles = new Map([[h.profile.id, h.profile]]);
		// Every read-only consumer of a decision.
		h.router.decide(h.profile, h.env);
		h.router.decide(h.profile, h.env, { reason: "user", previous: B });
		h.router.pick(h.profile, h.env);
		h.router.explain(h.profile, h.env);
		expect(h.router.admit("router/affinity", profiles, h.env)).toEqual({ ok: true, resolvedModel: KEY.a });
		expect(h.router.admit(KEY.b, profiles, h.env)).toEqual({ ok: true, resolvedModel: KEY.b });
		expect(h.record).not.toHaveBeenCalled();
		expect(h.heat.snapshot().size).toBe(0);

		// A new session is a placement.
		expect(await h.route("user")).toBe(KEY.a);
		expect(h.record.mock.calls).toEqual([[A.provider, AT, DEFAULTS.halfLifeMs]]);
		// A session that stays is not, on a user turn or a continuation.
		expect(await h.route("user", A)).toBe(KEY.a);
		expect(await h.route("continuation", A)).toBe(KEY.a);
		expect(h.record).toHaveBeenCalledTimes(1);
		// A session that moves is.
		h.readings[A.provider] = reading(A.provider, 60);
		expect(await h.route("user", A)).toBe(KEY.b);
		expect(h.record.mock.calls.at(-1)).toEqual([B.provider, AT, DEFAULTS.halfLifeMs]);
		// A continuation forced off its blocked model is not a placement.
		const blocked = new ProviderDenialLatch();
		blocked.deny(B.provider);
		const forced = new Router(
			{ decisionFor: () => ({ block: false }), peek: (provider) => h.readings[provider] },
			blocked,
			() => AT,
			undefined,
			undefined,
			h.heat,
		);
		const request = {
			model: modelOf({ provider: "router", id: "affinity" }),
			thinkingLevel: "medium",
			reason: "continuation",
			messages: [],
			previous: { model: modelOf(B) },
		} as const;
		expect((await forced.route(h.profile, request, h.env)).model.provider).toBe(A.provider);
		expect(h.record).toHaveBeenCalledTimes(2);
	});

	it("commits at the half-life the profile's policy reads, and at the default for none", () => {
		const h = routing({ ...policy, halfLifeMinutes: 1 }, readings());
		h.router.commit(h.profile, A.provider, AT);
		h.router.commit(undefined, B.provider, AT);
		// A metric without spread reads no heat; its placements are still recorded at the default.
		h.router.commit({ ...h.profile, policy: { version: 1, kind: "remaining-balanced" } }, C.provider, AT);
		expect(h.record.mock.calls).toEqual([
			[A.provider, AT, MINUTE],
			[B.provider, AT, undefined],
			[C.provider, AT, undefined],
		]);
		// A router without a heat queue commits nothing.
		const bare = new Router({ decisionFor: () => ({ block: false }) }, new ProviderDenialLatch());
		expect(() => bare.commit(h.profile, A.provider, AT)).not.toThrow();
	});

	it("is never written by the forecast, /router status, /router explain or the tier preview, and once by a portable admission", async () => {
		const clock = new Clock();
		const usage = new CachedUsage(clock);
		usage.set(A.provider, 0);
		usage.set(B.provider, 10);
		const heat = new DiversityQueue(clock.now);
		const record = vi.spyOn(heat, "record");
		const emitter = new EventEmitter();
		const registerVirtualModel = vi.fn();
		const { pi, commands, handlers } = createRecordingPi({ overrides: { registerVirtualModel } });
		const tiers: unknown[] = [];
		emitter.on("router:tiers", (payload) => tiers.push(payload));
		await createSubscriptionRouter({
			config: { ok: true, profiles: [{ id: "default", name: "default", chain: [A, B], policy }] },
			usage,
			diversity: heat,
			now: clock.now,
		})({
			...pi,
			events: {
				on: (channel, listener) => {
					emitter.on(channel, listener);
					return () => void emitter.off(channel, listener);
				},
				emit: (channel, data) => void emitter.emit(channel, data),
			},
		});
		const sessionManager = SessionManager.inMemory();
		sessionManager.appendMessage({ role: "user", content: "prompt", timestamp: 0 });
		sessionManager.appendMessage({
			...fauxAssistantMessage("answer"),
			provider: B.provider,
			model: B.id,
			timestamp: clock.now(),
		});
		const notify = vi.fn();
		const ctx = {
			scopedModels: [],
			ui: { notify },
			model: modelOf({ provider: "router", id: "default" }),
			sessionManager,
			modelRegistry: {
				getAvailable: () => [A, B].map(modelOf),
				find: (provider: string, id: string) => modelOf({ provider, id }),
				hasConfiguredAuth: () => true,
				getRegisteredProviderConfig: () => undefined,
				getRegisteredNativeProvider: () => undefined,
			},
		} as unknown as ExtensionCommandContext;
		// The tier preview decides for every profile at session start.
		await handlers.get("session_start")?.[0]?.({ type: "session_start" }, ctx);
		expect(tiers).toEqual([{ default: [{ model: KEY.a }, { model: KEY.b }] }]);
		const command = async (action: string): Promise<string> => {
			await commands.get("router")?.handler(action, ctx);
			return String(notify.mock.calls.at(-1)?.[0]);
		};
		// Status prints the profile forecast and this session's: a warm session held inside the band.
		expect(await command("status")).toContain(
			"  next prompt -> provider-b/model-x (kept: within the switch margin (0.900 against 1.000, moves above 1.810))",
		);
		expect(await command("explain default")).toContain("router/default -> provider-a/model-x (ranked first)");
		expect(await command("explain default --json")).toContain('"chosen": "provider-a/model-x"');
		const admit = (params: Record<string, unknown>) =>
			new Promise<{ success: boolean; data: { ok: boolean; resolvedModel?: string } }>((resolve) => {
				const requestId = `admit-${JSON.stringify(params)}`;
				emitter.once(`router:rpc:admit:reply:${requestId}`, resolve);
				emitter.emit("router:rpc:admit", { requestId, ...params });
			});
		expect((await admit({ model: "router/default" })).data).toEqual({ ok: true, resolvedModel: KEY.a });
		expect(record).not.toHaveBeenCalled();
		expect(heat.snapshot().size).toBe(0);

		// A portable admission places a child: one commit on the admitted model's group, and the next one spreads.
		expect((await admit({ model: "router/default", portable: true })).data).toEqual({ ok: true, resolvedModel: KEY.a });
		expect(record.mock.calls).toEqual([[A.provider, clock.now(), DEFAULTS.halfLifeMs]]);
		expect((await admit({ model: "@default", portable: true })).data).toEqual({ ok: true, resolvedModel: KEY.b });
		// A physical model admitted portably has no profile: the default half-life.
		expect((await admit({ model: KEY.b, portable: true })).data).toEqual({ ok: true, resolvedModel: KEY.b });
		expect(record.mock.calls.slice(1)).toEqual([
			[B.provider, clock.now(), DEFAULTS.halfLifeMs],
			[B.provider, clock.now(), undefined],
		]);
	});
});

/** One observation and one request make one `Decision`, and every consumer reads that record (#1870). */
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	type ExtensionCommandContext,
	type ModelRoute,
	type ModelRouteRequest,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Profile } from "../src/config.ts";
import { DEFAULTS } from "../src/defaults.ts";
import { DiversityQueue } from "../src/diversity.ts";
import { ProviderDenialLatch } from "../src/exhaustion.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import {
	type Decision,
	type RouteDecision,
	type RouteEnv,
	Router,
	type ScoredDecision,
	toEvaluationV1,
	toLegacyDecision,
} from "../src/router.ts";
import { evaluateDecision, evaluatePolicy, fromCompiledV1 } from "./fixtures/hand-stated.ts";
import { CachedUsage, Clock } from "./fixtures/router.ts";

const A = { provider: "provider-a", id: "model-x" };
const B = { provider: "provider-b", id: "model-y" };
const A_KEY = "provider-a/model-x";
const B_KEY = "provider-b/model-y";

const modelOf = (entry: { provider: string; id: string }): Model<Api> =>
	({ ...entry, api: "test" }) as unknown as Model<Api>;

const ordered: Profile = { id: "default", name: "default", chain: [A, B] };
const balanced: Profile = { ...ordered, strategy: "balanced" };
const remaining: Profile = { ...ordered, policy: { version: 1, kind: "remaining-balanced", switchMargin: 0.2 } };
const diversity: Profile = { ...ordered, policy: { version: 1, kind: "diversity-balanced", switchMargin: 0.2 } };

afterEach(() => {
	vi.restoreAllMocks();
});

type Route = (request: ModelRouteRequest, ctx: unknown) => Promise<ModelRoute>;

/** A real extension over a frozen clock and fixed cached usage, with every `Router.decide` result captured. */
async function extension(profile: Profile) {
	const decide = vi.spyOn(Router.prototype, "decide");
	const pick = vi.spyOn(Router.prototype, "pick");
	const sessionManager = SessionManager.inMemory();
	const clock = new Clock();
	const usage = new CachedUsage(clock);
	usage.set(A.provider, 40);
	usage.set(B.provider, 50);
	const registerVirtualModel = vi.fn();
	const { pi, commands, handlers } = createRecordingPi({ overrides: { registerVirtualModel } });
	const tiers: Record<string, { model: string }[]>[] = [];
	pi.events.on("router:tiers", (payload) => tiers.push(payload as (typeof tiers)[number]));
	await createSubscriptionRouter({ config: { ok: true, profiles: [profile] }, usage, now: clock.now })(pi);
	const notify = vi.fn();
	const entries: RouteDecision[] = [];
	const ctx = {
		scopedModels: [],
		ui: { notify },
		model: modelOf({ provider: "router", id: profile.id }),
		sessionManager,
		session: { sessionManager },
		appendEntry: (_type: string, data: RouteDecision) => entries.push(data),
		modelRegistry: {
			getAvailable: () => [A, B].map(modelOf),
			find: (provider: string, id: string) =>
				[A, B].some((entry) => entry.provider === provider && entry.id === id) ? modelOf({ provider, id }) : undefined,
			hasConfiguredAuth: () => true,
			getRegisteredProviderConfig: () => undefined,
			getRegisteredNativeProvider: () => undefined,
		},
	} as unknown as ExtensionCommandContext;
	/** Run one consumer and return the decisions it read. */
	const reading = async (consumer: () => unknown): Promise<Decision[]> => {
		decide.mockClear();
		await consumer();
		return decide.mock.results.map((result) => result.value as Decision);
	};
	const routeOf = (): Route => registerVirtualModel.mock.calls[0]?.[0].route as Route;
	const route = (reason: "user" | "continuation", previous?: { provider: string; id: string }) =>
		routeOf()(
			{
				model: modelOf({ provider: "router", id: profile.id }),
				thinkingLevel: "medium",
				reason,
				messages: [],
				...(previous ? { previous: { model: modelOf(previous) } } : {}),
			},
			ctx,
		);
	const command = async (action: string): Promise<string> => {
		await commands.get("router")?.handler(action, ctx);
		return notify.mock.calls.at(-1)?.[0] as string;
	};
	const admit = (): Promise<unknown> =>
		new Promise((resolve) => {
			pi.events.on("router:rpc:admit:reply:decision", resolve);
			pi.events.emit("router:rpc:admit", { requestId: "decision", model: `router/${profile.id}` });
		});
	const start = () => handlers.get("session_start")?.[0]?.({ type: "session_start" }, ctx);
	return { clock, sessionManager, entries, tiers, pick, reading, route, command, admit, start };
}

describe("one decision per observation", () => {
	it.each([
		["ordered", ordered],
		["balanced", balanced],
		["remaining-balanced", remaining],
	])(
		"route, status, explain, admit and the tier preview read one fresh-dispatch decision (%s)",
		async (strategy, profile) => {
			const h = await extension(profile);

			const preview = await h.reading(h.start);
			let routed: ModelRoute | undefined;
			const dispatch = await h.reading(async () => {
				routed = await h.route("user");
			});
			let status = "";
			const statusRead = await h.reading(async () => {
				status = await h.command("status");
			});
			let explained = "";
			const explainRead = await h.reading(async () => {
				explained = await h.command("explain default --json");
			});
			let admitted: unknown;
			const admitRead = await h.reading(async () => {
				admitted = await h.admit();
			});

			// Status, explain and admission each refresh the tier preview before reading their own decision.
			expect([preview, dispatch, statusRead, explainRead, admitRead].map((read) => read.length)).toEqual([
				1, 1, 2, 2, 2,
			]);
			const decision = preview[0] as ScoredDecision;
			for (const read of [preview, dispatch, statusRead, explainRead, admitRead])
				for (const seen of read) expect(seen).toStrictEqual(decision);
			// No consumer scores on its own beside the record.
			expect(h.pick).not.toHaveBeenCalled();

			expect(decision).toMatchObject({ profile: "default", strategy, reason: "user", cause: { kind: "ranked-first" } });
			expect(decision.chosen.entry).toEqual(A);
			expect(decision.score).toEqual(decision.candidates[0]?.score);
			// What each consumer shows is that record, not a second computation.
			expect(h.tiers.at(-1)?.default?.map((tier) => tier.model)).toEqual([A_KEY, B_KEY]);
			expect(routed?.model).toEqual(decision.chosen.model);
			expect(h.entries).toEqual([toLegacyDecision(decision, h.clock.now)]);
			expect(status).toContain(`router/default (${strategy}) -> ${A_KEY}`);
			expect(JSON.parse(explained)).toEqual(JSON.parse(JSON.stringify(toEvaluationV1(decision))));
			expect(admitted).toEqual({ success: true, data: { ok: true, resolvedModel: A_KEY } });
		},
	);

	it.each([
		["ordered", ordered, "switched", "kept"],
		["balanced", balanced, "kept", "kept"],
		["remaining-balanced", remaining, "kept", "kept"],
	])(
		"the session forecast reads the decision its next route reads (%s)",
		async (_strategy, profile, prompt, continuation) => {
			const h = await extension(profile);
			await h.start();
			h.sessionManager.appendMessage({ role: "user", content: "first prompt", timestamp: 0 });
			h.sessionManager.appendMessage({ ...fauxAssistantMessage("answer"), provider: B.provider, model: B.id });

			// Tier preview and the new-session line are fresh dispatches; the last two are this session's forecast.
			const [, , nextPrompt, nextContinuation, ...rest] = await h.reading(() => h.command("status"));
			expect(rest).toEqual([]);
			expect([nextPrompt?.cause.kind, nextContinuation?.cause.kind]).toEqual([prompt, continuation]);
			expect(await h.reading(() => h.route("user", B))).toStrictEqual([nextPrompt]);
			expect(await h.reading(() => h.route("continuation", B))).toStrictEqual([nextContinuation]);
			expect(h.pick).not.toHaveBeenCalled();
		},
	);
});

describe("Router.decide", () => {
	const env: RouteEnv = { resolve: modelOf, quotaGroup: (model) => model.provider };
	function fixture(used: { a?: number; b?: number } = { a: 40, b: 50 }) {
		const clock = new Clock();
		const usage = new CachedUsage(clock);
		if (used.a !== undefined) usage.set(A.provider, used.a);
		if (used.b !== undefined) usage.set(B.provider, used.b);
		const heat = new DiversityQueue(clock.now);
		const router = new Router(usage, new ProviderDenialLatch(), clock.now, undefined, undefined, heat);
		return { clock, usage, heat, router };
	}

	it("says a fresh dispatch ranked first and a moved session switched", () => {
		const { router } = fixture();
		const fresh = router.decide(ordered, env);
		expect(fresh).toMatchObject({ reason: "user", cause: { kind: "ranked-first" }, score: { score: 0.6 } });
		expect(fresh).not.toHaveProperty("previous");
		// An ordered prompt ignores the previous model, and a legacy evaluation is never told it.
		const moved = router.decide(ordered, env, { reason: "user", previous: B });
		expect(moved).toMatchObject({ previous: B_KEY, cause: { kind: "switched" } });
		expect(moved.evaluation?.previous).toBeNull();
		// It is told the request's reason, as a policy evaluation is.
		for (const profile of [ordered, balanced, remaining])
			expect(router.decide(profile, env, { reason: "direct" }).evaluation?.reason).toBe("direct");
		expect(router.decide(ordered, env, { reason: "user", previous: A }).cause).toEqual({ kind: "ranked-first" });
	});

	it("keeps a legacy continuation and a balanced direct call without scoring", () => {
		const { router, usage } = fixture();
		const kept = router.decide(ordered, env, { reason: "continuation", previous: B });
		expect(kept).toEqual({
			profile: "default",
			strategy: "ordered",
			reason: "continuation",
			previous: B_KEY,
			chosen: { entry: B, model: modelOf(B) },
			cause: { kind: "kept", by: "continuation" },
			candidates: [],
			blocked: [],
		});
		expect(router.decide(balanced, env, { reason: "direct", previous: B }).cause).toEqual({
			kind: "kept",
			by: "direct",
		});
		// An ordered direct call is not sticky, and a blocked or unknown previous model is scored like any other.
		expect(router.decide(ordered, env, { reason: "direct", previous: B }).cause).toEqual({ kind: "switched" });
		expect(
			router.decide(ordered, env, { reason: "continuation", previous: { provider: "provider-c", id: "model-z" } })
				.cause,
		).toEqual({ kind: "switched" });
		expect(
			router.decide(
				ordered,
				{ resolve: (entry) => (entry.id === B.id ? undefined : modelOf(entry)) },
				{
					reason: "continuation",
					previous: B,
				},
			).cause,
		).toEqual({ kind: "switched" });
		usage.set(B.provider, 100);
		const released = router.decide(ordered, env, { reason: "continuation", previous: B });
		expect(released).toMatchObject({ chosen: { entry: A }, cause: { kind: "switched" } });
		expect(released.blocked.map((item) => item.reason)).toEqual(["weekly exhausted"]);
	});

	it("reports the scores and threshold a legacy balanced margin compared", () => {
		const { router, usage } = fixture();
		const kept = router.decide(balanced, env, { reason: "user", previous: B });
		expect(kept.chosen?.entry).toEqual(B);
		expect(kept.cause).toMatchObject({
			kind: "kept",
			by: "margin",
			incumbent: { kind: "measured", score: 0.5 },
			best: { kind: "measured", score: 0.6 },
			threshold: 0.6,
		});
		expect(kept.score).toMatchObject({ score: 0.5 });
		// The incumbent itself ranking first is not a margin, and a challenger past the margin moves the session.
		expect(router.decide(balanced, env, { reason: "user", previous: A }).cause).toEqual({ kind: "ranked-first" });
		usage.set(A.provider, 10);
		expect(router.decide(balanced, env, { reason: "user", previous: B }).cause).toEqual({ kind: "switched" });
	});

	it("keeps an unmeasured incumbent against an unmeasured challenger with no threshold", () => {
		const { router } = fixture({});
		expect(router.decide(balanced, env, { reason: "user", previous: B }).cause).toEqual({
			kind: "kept",
			by: "margin",
			incumbent: { kind: "fallback", reason: "usage missing" },
			best: { kind: "fallback", reason: "usage missing" },
		});
	});

	it("reports policy stickiness and the policy margin", () => {
		const { router, usage } = fixture();
		expect(router.decide(remaining, env, { reason: "continuation", previous: B }).cause).toEqual({
			kind: "kept",
			by: "continuation",
		});
		const session: Profile = { ...ordered, policy: { version: 1, kind: "diversity-balanced", stickiness: "session" } };
		expect(router.decide(session, env, { reason: "user", previous: B }).cause).toEqual({ kind: "kept", by: "session" });
		const kept = router.decide(remaining, env, { reason: "user", previous: B });
		expect(kept.evaluation?.override).toBe("hysteresis");
		expect(kept.cause).toEqual({
			kind: "kept",
			by: "margin",
			incumbent: { kind: "measured", score: 0.5, window: "weekly" },
			best: { kind: "measured", score: 0.6, window: "weekly" },
			// A v1 margin adds the floor.
			threshold: 1.2 * 0.5 + DEFAULTS.marginFloor,
		});
		expect(kept.score).toEqual({ kind: "measured", score: 0.5, window: "weekly" });
		// The evaluation calls an incumbent that ranked first "hysteresis" too; the cause does not.
		const first = router.decide(remaining, env, { reason: "user", previous: A });
		expect(first.evaluation?.override).toBe("hysteresis");
		expect(first.cause).toEqual({ kind: "ranked-first" });
		usage.set(A.provider, 10);
		expect(router.decide(remaining, env, { reason: "user", previous: B })).toMatchObject({
			chosen: { entry: A },
			cause: { kind: "switched" },
		});
	});

	it("publishes unspread scores beside their spread, and says when heat placed a request off the best", () => {
		const { router, heat, clock } = fixture();
		const published = (decision: Decision) => decision.candidates.map(({ score, spread }) => ({ score, spread }));
		const [best, held] = [
			{ kind: "measured", score: 0.6, window: "weekly" },
			{ kind: "measured", score: 0.5, window: "weekly" },
		];
		const threshold = 1.2 * 0.5 + DEFAULTS.marginFloor;
		const margin = { kind: "kept", by: "margin", incumbent: held, best, threshold };
		// No heat: each spread leaves its score as it is, and the session is held inside the band.
		const kept = router.decide(diversity, env, { reason: "user", previous: B });
		expect(kept).toMatchObject({ cause: margin, score: held });
		expect(kept).not.toHaveProperty("compared");
		expect(published(kept)).toEqual([
			{ score: best, spread: { value: 0.6, base: 0.6, factor: 1 } },
			{ score: held, spread: { value: 0.5, base: 0.5, factor: 1 } },
		]);
		expect(router.decide(diversity, env, { reason: "user", previous: A }).cause).toEqual({ kind: "ranked-first" });
		// Heat on the session's group lowers its spread value, never the score it is held on.
		heat.record(B.provider, clock.now());
		const hot = router.decide(diversity, env, { reason: "user", previous: B });
		expect(hot.cause).toEqual(margin);
		expect(published(hot)[1]).toEqual({ score: held, spread: { value: 0.25, base: 0.5, factor: 0.5 } });
		// Heat on the best moves a fresh request onto the other member of the band, and the cause says so.
		heat.record(A.provider, clock.now());
		heat.record(A.provider, clock.now());
		const spread = { chosen: held, best, threshold };
		const placed = router.decide(diversity, env);
		expect(placed).toMatchObject({ chosen: { entry: B }, cause: { kind: "spread", ...spread }, score: held });
		expect(placed.evaluation?.override).toBe("spread");
		// A session whose last response is a warm span old is placed the same way; one that moves there switched.
		const answeredAt = clock.now() - DEFAULTS.warmSessionMs;
		expect(router.decide(diversity, env, { reason: "user", previous: { ...B, answeredAt } }).cause).toEqual(
			placed.cause,
		);
		expect(router.decide(diversity, env, { reason: "user", previous: { ...A, answeredAt } }).cause).toEqual({
			kind: "switched",
			spread,
		});
		// The best member's own session ranked first inside its band: the evaluation calls that "hysteresis" too.
		const first = router.decide(diversity, env, { reason: "user", previous: A });
		expect(first.evaluation?.override).toBe("hysteresis");
		expect(first).toMatchObject({ cause: { kind: "ranked-first" }, score: best });
		// A metric without spread publishes none.
		for (const profile of [ordered, balanced, remaining]) {
			const plain = router.decide(profile, env, { reason: "user", previous: B });
			expect(plain.candidates.every((candidate) => candidate.spread === undefined)).toBe(true);
		}
	});

	it("reports exhaustion with the earliest reset and no score", () => {
		const { router, usage, clock } = fixture({ a: 100, b: 100 });
		const exhausted = router.decide(balanced, env);
		expect(exhausted).toMatchObject({ cause: { kind: "exhausted" }, candidates: [], resetAt: clock.now() + 3_600_000 });
		expect(exhausted).not.toHaveProperty("chosen");
		expect(exhausted).not.toHaveProperty("score");
		expect(exhausted.blocked).toHaveLength(2);
		// A chain blocked for a reason with no reset carries none.
		usage.snapshots.clear();
		expect(router.decide(ordered, { resolve: () => undefined })).not.toHaveProperty("resetAt");
	});
});

describe("decision adapters", () => {
	const env: RouteEnv = { resolve: modelOf };

	it("serialize a legacy and a v1 decision the way route records them", async () => {
		for (const profile of [balanced, remaining]) {
			const clock = new Clock();
			const usage = new CachedUsage(clock);
			usage.set(A.provider, 40);
			usage.set(B.provider, 100);
			const recorded: RouteDecision[] = [];
			const router = new Router(usage, new ProviderDenialLatch(), clock.now, (decision) => recorded.push(decision));
			const decision = router.decide(profile, env) as ScoredDecision;
			await router.route(
				profile,
				{
					model: modelOf({ provider: "router", id: "default" }),
					thinkingLevel: "medium",
					reason: "user",
					messages: [],
				},
				env,
			);
			expect(recorded).toEqual([toLegacyDecision(decision, clock.now)]);
			expect(recorded[0]?.evaluation).toEqual(profile.policy ? decision.evaluation : undefined);
			expect(recorded[0]?.blocked).toEqual([{ model: B_KEY, reason: "weekly exhausted" }]);
			expect(recorded[0]?.cause).toEqual({ kind: "ranked-first" });
			expect(toEvaluationV1(decision)).toEqual({
				...decision.evaluation,
				reason: "direct",
				forecast: true,
				cause: { kind: "ranked-first" },
			});
			expect(router.explain(profile, env)).toMatchObject({ chosen: A_KEY, cause: { kind: "ranked-first" } });
		}
	});

	it("evaluatePolicy is the evaluation of evaluateDecision", () => {
		const policy = fromCompiledV1({ version: 1, by: [], stickiness: "none", switchMargin: 0 });
		const context = { reason: "user" as const };
		expect(evaluateDecision(policy, [], 0, context)).toEqual({
			evaluation: evaluatePolicy(policy, [], 0, context),
			cause: { kind: "exhausted" },
			scores: [],
		});
	});
});

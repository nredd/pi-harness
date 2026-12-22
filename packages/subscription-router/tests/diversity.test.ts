import { EventEmitter } from "node:events";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import { type Profile, resolveQuotaGroup } from "../src/config.ts";
import { DEFAULTS } from "../src/defaults.ts";
import { DiversityQueue, type DiversityState } from "../src/diversity.ts";
import { ProviderDenialLatch } from "../src/exhaustion.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import { toKnowledge } from "../src/observation.ts";
import { compilePolicy } from "../src/policy.ts";
import { type RouteEnv, Router } from "../src/router.ts";
import { type Score, scoreKnowledge as score } from "../src/selection.ts";
import { UsageService, type UsageSnapshot } from "../src/usage.ts";
import { VirtualUsageLedger } from "../src/virtual-usage.ts";
import { COLLECTING_TIERS, optedIn } from "./fixtures/consumer-collectors.ts";
import { evaluatePolicy, type PolicyMember, remainingMetric } from "./fixtures/hand-stated.ts";

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const { halfLifeMs: DEFAULT_HALF_LIFE_MS, warmSessionMs: WARM_SESSION_MS } = DEFAULTS;

const modelOf = (provider: string, id: string): Model<Api> => ({ provider, id, api: "test" }) as unknown as Model<Api>;

function snap(provider: string, usedPercent: number, overrides: Partial<UsageSnapshot> = {}): UsageSnapshot {
	return {
		provider,
		status: "available",
		retrievedAt: T0,
		expiresAt: T0 + 300_000,
		windows: [{ name: "5h", scope: "provider", usedPercent, resetAt: T0 + 5 * HOUR, durationMs: 5 * HOUR }],
		...overrides,
	};
}

describe("diversity math and DiversityQueue", () => {
	it("computes capped pace, division by heat alone, zero-quota preservation, and exponential heat decay", () => {
		const spread = { kind: "pace", cap: DEFAULTS.headroomCap, spread: { halfLifeMs: DEFAULT_HALF_LIFE_MS } } as const;
		// One window with `remaining` left and `timeLeft` of its duration to go.
		const scored = (remaining: number, timeLeft: number, heat?: DiversityState) => {
			const window = { usedPercent: (1 - remaining) * 100, resetAt: T0 + timeLeft * HOUR, durationMs: HOUR };
			const knowledge = toKnowledge(
				snap("a", 0, { windows: [{ name: "5h", scope: "provider", ...window }] }),
				"x",
				T0,
				true,
			);
			return score(spread, knowledge, T0, heat) as Extract<Score, { kind: "measured" }>;
		};
		expect(scored(0, 0.5).base).toBe(0);
		expect(scored(-0.1, 0.5).base).toBe(0);
		expect(scored(0.5, 1).base).toBeCloseTo(0.5);
		expect(scored(0.5, 0.01).base).toBeCloseTo(5); // clamped at 0.05 and capped at 5
		expect(scored(1, 0.01).base).toBeCloseTo(5);

		expect(scored(0, 1).value).toBe(0);
		expect(scored(0, 1, { heat: -1 }).value).toBe(0); // zero headroom never divides by a degenerate load
		// No idle bonus: a group never routed to scores its base, and heat alone divides it.
		expect(scored(1, 1)).toMatchObject({ value: 1, spread: 1 });
		expect(scored(1, 1, { heat: 0 })).toMatchObject({ value: 1, spread: 1 });
		expect(scored(1, 1, { heat: 1 })).toMatchObject({ value: 0.5, spread: 0.5 });
		expect(scored(0.9, 1, { heat: 3 }).value).toBeCloseTo(0.225);

		let now = T0;
		const queue = new DiversityQueue(() => now);
		expect(queue.heatAt("a")).toBe(0);
		queue.record("a");
		expect(queue.heatAt("a")).toBeCloseTo(1);
		now += DEFAULT_HALF_LIFE_MS;
		expect(queue.heatAt("a")).toBeCloseTo(0.5);
		queue.record("a");
		expect(queue.heatAt("a")).toBeCloseTo(1.5);
		// A snapshot is the decayed heat and nothing else.
		expect([...queue.snapshot()]).toEqual([["a", { heat: queue.heatAt("a") }]]);
		expect(queue.snapshot(now + DEFAULT_HALF_LIFE_MS).get("a")?.heat).toBeCloseTo(0.75);
		queue.clear();
		expect(queue.heatAt("a")).toBe(0);
		expect(queue.snapshot().size).toBe(0);
	});
});

describe("diversity-balanced policy and KV-cache stickiness", () => {
	const profile: Profile = {
		id: "div",
		name: "Diversity",
		policy: {
			version: 1,
			kind: "diversity-balanced",
			switchMargin: 0.2,
			stickiness: "continuation",
			halfLifeMinutes: 5,
		},
		chain: [
			{ provider: "a", id: "m1" },
			{ provider: "b", id: "m2" },
		],
	};

	it("spreads fresh sessions inside the band, keeps a warm session whatever the heat, and writes heat only for a placement", async () => {
		let now = T0;
		const diversity = new DiversityQueue(() => now);
		const snapshots = new Map<string, UsageSnapshot>([
			["a", snap("a", 20)],
			["b", snap("b", 20)],
		]);
		const router = new Router(
			{ decisionFor: () => ({ block: false }), peek: (p) => snapshots.get(p) },
			new ProviderDenialLatch(),
			() => now,
			undefined,
			undefined,
			diversity,
		);
		const env: RouteEnv = { resolve: (e) => modelOf(e.provider, e.id), quotaGroup: (m) => m.provider };
		/** A request whose session last got a response from `previous`, ended at `answered`. */
		const req = (reason: ModelRouteRequest["reason"], previous?: Model<Api>, answered = now): ModelRouteRequest => ({
			model: modelOf("router", "div"),
			reason,
			thinkingLevel: "medium",
			messages: previous
				? [{ ...fauxAssistantMessage("ok"), provider: previous.provider, model: previous.id, timestamp: answered }]
				: [],
			...(previous ? { previous: { model: previous } } : {}),
		});
		const heat = () => [diversity.heatAt("a", now), diversity.heatAt("b", now)];
		const refresh = (a: number, b: number) => {
			snapshots.set("a", snap("a", a, { retrievedAt: now, expiresAt: now + 300_000 }));
			snapshots.set("b", snap("b", b, { retrievedAt: now, expiresAt: now + 300_000 }));
		};

		// pick and explain are strictly read-only.
		expect(router.pick(profile, env).ok).toBe(true);
		expect(router.explain(profile, env).chosen).toBe("a/m1");
		expect(heat()).toEqual([0, 0]);

		// Fresh session 1 -> a, which commits heat on a.
		const r1 = await router.route(profile, req("user"), env);
		expect(r1.model.provider).toBe("a");
		expect(heat()).toEqual([1, 0]);

		// Fresh session 2 (parallel fan-out) -> b: both are in the band and a carries heat.
		const r2 = await router.route(profile, req("user"), env);
		expect(r2.model.provider).toBe("b");
		expect(heat()).toEqual([1, 1]);

		// A continuation stays on a and writes no heat.
		expect((await router.route(profile, req("continuation", r1.model), env)).model.provider).toBe("a");
		expect(heat()).toEqual([1, 1]);

		// A warm user turn stays on a however much hotter a is, and a session that stays writes no heat.
		now += MINUTE;
		for (let i = 0; i < 4; i++) diversity.record("a", now);
		const hot = heat();
		expect((await router.route(profile, req("user", r1.model), env)).model.provider).toBe("a");
		expect(heat()).toEqual(hot);
		// Warmth is the session's last response: one that just ended is warm long after its group was last routed to.
		now += 2 * WARM_SESSION_MS;
		for (let i = 0; i < 4; i++) diversity.record("a", now);
		expect((await router.route(profile, req("user", r1.model, now - MINUTE), env)).model.provider).toBe("a");
		// One that ended a warm span ago has no cache to keep: the prompt is placed like a new session's, on b.
		const before = heat();
		expect((await router.route(profile, req("user", r1.model, now - WARM_SESSION_MS), env)).model.provider).toBe("b");
		expect(heat()).toEqual([before[0], (before[1] as number) + 1]);

		// A challenger more than the factor better moves a warm session, whatever the challenger's heat.
		refresh(80, 10);
		for (let i = 0; i < 8; i++) diversity.record("b", now);
		const moved = evaluatePolicy(
			compilePolicy(profile),
			[
				{ ref: { provider: "a", id: "m1" }, index: 0, filters: [], fresh: true, snapshot: snapshots.get("a") },
				{ ref: { provider: "b", id: "m2" }, index: 1, filters: [], fresh: true, snapshot: snapshots.get("b") },
			],
			now,
			{ reason: "user", previous: "a/m1", answeredAt: now, diversity: diversity.snapshot(now) },
		);
		expect(moved).toMatchObject({ chosen: "b/m2", override: "none" });
		expect((await router.route(profile, req("user", r1.model), env)).model.provider).toBe("b");

		// A zero margin keeps nothing: every prompt is placed afresh, by heat among the members tied with the best.
		const noSticky: Profile = {
			...profile,
			policy: { version: 1, kind: "diversity-balanced", switchMargin: 0, stickiness: "none" },
		};
		refresh(20, 20);
		diversity.clear();
		diversity.record("a", now);
		const members: PolicyMember[] = [
			{ ref: { provider: "a", id: "m1" }, index: 0, filters: [], fresh: true, snapshot: snapshots.get("a") },
			{ ref: { provider: "b", id: "m2" }, index: 1, filters: [], fresh: true, snapshot: snapshots.get("b") },
		];
		const context = { reason: "user", previous: "a/m1", answeredAt: now, diversity: diversity.snapshot(now) } as const;
		expect(evaluatePolicy(compilePolicy(noSticky), members, now, context)).toMatchObject({
			chosen: "b/m2",
			override: "spread",
		});
		// The same prompt under the default margin is held.
		expect(evaluatePolicy(compilePolicy(profile), members, now, context)).toMatchObject({
			chosen: "a/m1",
			override: "hysteresis",
		});
	});

	it("handles session stickiness, missing/stale/invalid/model-scoped/unlimited-empty snapshots in diversity-balanced", () => {
		const sessionProfile: Profile = {
			id: "sess",
			name: "Sess",
			policy: { version: 1, kind: "diversity-balanced", stickiness: "session" },
			chain: [
				{ provider: "a", id: "sonnet" },
				{ provider: "b", id: "opus" },
			],
		};
		const members: PolicyMember[] = [
			{ ref: { provider: "a", id: "sonnet" }, index: 0, filters: [], fresh: true, snapshot: snap("a", 10) },
			{ ref: { provider: "b", id: "opus" }, index: 1, filters: [], fresh: true, snapshot: snap("b", 90) },
		];
		const sticky = evaluatePolicy(compilePolicy(sessionProfile), members, T0, {
			reason: "user",
			previous: "b/opus",
		});
		expect(sticky.chosen).toBe("b/opus");
		expect(sticky.override).toBe("sticky");

		const edgeMembers: PolicyMember[] = [
			{ ref: { provider: "missing", id: "x" }, index: 0, filters: [], fresh: false },
			{
				ref: { provider: "err", id: "x" },
				index: 1,
				filters: [],
				fresh: false,
				snapshot: { provider: "err", status: "error", windows: [], retrievedAt: T0, expiresAt: T0 },
			},
			{
				ref: { provider: "stale", id: "x" },
				index: 2,
				filters: [],
				fresh: false,
				snapshot: snap("stale", 10, { status: "stale", retrievedAt: T0 - HOUR, expiresAt: T0 }),
			},
			{
				ref: { provider: "empty", id: "x" },
				index: 3,
				filters: [],
				fresh: true,
				snapshot: snap("empty", 10, {
					windows: [
						{ name: "other-family", scope: "model", families: ["opus"], usedPercent: 10 },
						{ name: "past", scope: "provider", usedPercent: 10, resetAt: T0 - 1 },
						{ name: "bad", scope: "provider", usedPercent: Number.NaN },
					],
				}),
			},
			{
				ref: { provider: "unlim", id: "x" },
				index: 4,
				filters: [],
				fresh: true,
				snapshot: snap("unlim", 0, { windows: [], credits: { available: true, unlimited: true } }),
			},
		];
		const evaluated = evaluatePolicy(compilePolicy(profile), edgeMembers, T0, { reason: "user" });
		expect(evaluated.chosen).toBe("unlim/x");

		// Default stickiness on diversity-balanced is "continuation" and remainingMetric preserves observed basis.
		const defaultDiv = compilePolicy({
			id: "d",
			name: "d",
			policy: { version: 1, kind: "diversity-balanced" },
			chain: [{ provider: "a", id: "sonnet" }],
		});
		expect(defaultDiv.affinity.keep).toEqual(["continuation"]);
		expect(
			remainingMetric(
				{
					ref: { provider: "a", id: "sonnet" },
					index: 0,
					filters: [],
					fresh: true,
					snapshot: snap("a", 25, {
						windows: [{ name: "1h", scope: "provider", usedPercent: 25, basis: "observed" }],
					}),
				},
				"binding",
				T0,
			),
		).toEqual({ kind: "measured", value: 0.75, limiters: ["1h"], basis: "observed" });

		// Router without env.quotaGroup falls back to entry.provider when recording diversity heat.
		const fallbackDiv = new DiversityQueue(() => T0);
		const plainRouter = new Router(
			{ decisionFor: () => ({ block: false }), peek: (p) => snap(p, 10) },
			new ProviderDenialLatch(),
			() => T0,
			undefined,
			undefined,
			fallbackDiv,
		);
		void plainRouter.route(
			profile,
			{ model: modelOf("router", "div"), reason: "user", thinkingLevel: "medium", messages: [] },
			{ resolve: (e) => modelOf(e.provider, e.id) },
		);
		expect(fallbackDiv.heatAt("a", T0)).toBe(1);
	});
});

describe("quotaGroup unification, UsageService peer sharing, RPC v2 views, and outcome deduplication", () => {
	it("resolves chatgpt quotaGroup for openai-codex and subscription OAuth openai while keeping API key separate", async () => {
		expect(resolveQuotaGroup("openai-codex")).toBe("chatgpt");
		expect(resolveQuotaGroup("openai", {}, new Set(["openai"]))).toBe("chatgpt");
		expect(resolveQuotaGroup("openai", {}, new Set())).toBe("openai");
		expect(resolveQuotaGroup("openai", { openai: { quotaGroup: "custom" } }, new Set(["openai"]))).toBe("custom");

		const fetch = vi.fn(async () =>
			Response.json({
				rate_limit: { secondary_window: { used_percent: 35, limit_window_seconds: 604800, reset_at: T0 + HOUR } },
			}),
		);
		const usage = new UsageService({ fetch, now: () => T0, getAccessToken: async () => "token" });
		usage.setSubscriptionOAuthProviders(new Set(["openai", "openai-codex"]));
		const snapshot = await usage.get({} as never, "openai");
		expect(snapshot.provider).toBe("openai-codex");
		expect(usage.peek("openai")?.windows[0]?.usedPercent).toBe(35);
		expect(fetch).toHaveBeenCalledTimes(1);

		// Without subscription OAuth, openai does not share openai-codex's snapshot.
		usage.setSubscriptionOAuthProviders(new Set(["openai-codex"]));
		expect(usage.peek("openai")).toBeUndefined();

		// Explicit quotaGroup separation stops sharing; explicit custom quotaGroup shares with collected peer.
		usage.setSubscriptionOAuthProviders(new Set(["openai", "openai-codex"]));
		usage.configureCollectors({ "openai-codex": { quotaGroup: "separate" } });
		expect(usage.peek("openai")).toBeUndefined();
		usage.configureCollectors({
			"openai-codex": { quotaGroup: "work" },
			openai: { quotaGroup: "work" },
		});
		await usage.get({} as never, "openai-codex");
		expect(usage.peek("openai")?.windows[0]?.usedPercent).toBe(35);
	});

	it("serves v2 deduplicated views over router:rpc:usage and deduplicates message_end + router:outcome via messageRef", async () => {
		const now = T0;
		const emitter = new EventEmitter();
		const ledger = new VirtualUsageLedger(undefined, () => now);
		const usage = new UsageService({
			now: () => now,
			getAccessToken: async () => "token",
			fetch: async () =>
				Response.json({
					rate_limit: { secondary_window: { used_percent: 25, limit_window_seconds: 604800, reset_at: now + HOUR } },
				}),
		});
		const recording = createRecordingPi({ overrides: { registerVirtualModel: vi.fn() } });
		await createSubscriptionRouter({
			config: {
				ok: true,
				auto: true,
				tierCollectors: COLLECTING_TIERS,
				profiles: [],
				providers: {
					"openai-codex": { label: { full: "Codex Custom", compact: "Cdx" } },
					"google-ai-ultra": { label: { full: "Google Ultra Custom", compact: "GUC" } },
					custom: {
						windows: [
							{ name: "1h", kind: "rolling", durationMinutes: 60, unit: "requests", scope: "provider", limits: 10 },
							{ name: "meter-1h", kind: "rolling", durationMinutes: 60, unit: "tokens", scope: "provider" },
						],
					},
				},
			},
			usage,
			virtualUsage: ledger,
			now: () => now,
		})({
			...recording.pi,
			events: {
				on: (ch, fn) => {
					emitter.on(ch, fn);
					return () => void emitter.off(ch, fn);
				},
				emit: (ch, data) => void emitter.emit(ch, data),
			},
		});

		const models = [
			modelOf("openai-codex", "gpt-6.1-terra"),
			modelOf("openai", "gpt-6.1-terra"),
			modelOf("google-ai-ultra", "gemini-4-neon"),
			modelOf("custom", "m1"),
			modelOf("anthropic", "claude-sonnet-5-5"),
		];
		const ctx = {
			scopedModels: [],
			ui: { notify: vi.fn() },
			modelRegistry: {
				getAvailable: () => models,
				find: (p: string, id: string) => models.find((m) => m.provider === p && m.id === id),
				hasConfiguredAuth: () => true,
				isUsingOAuth: (m: Model<Api>) => m.provider !== "custom",
				getProvider: (p: string) => (p !== "custom" ? { auth: { oauth: { isSubscription: true } } } : undefined),
				getRegisteredProviderConfig: () => undefined,
				getRegisteredNativeProvider: () => undefined,
			},
		} as unknown as ExtensionCommandContext;

		await recording.handlers.get("session_start")?.[0]?.({ type: "session_start" }, ctx);
		await usage.get(ctx, "openai-codex");

		// Record one turn via message_end and duplicate it via router:outcome with the same messageRef -> counted once!
		const msg = {
			...fauxAssistantMessage("ok"),
			provider: "custom",
			model: "m1",
			usage: {
				input: 100,
				output: 50,
				cacheRead: 500,
				cacheWrite: 0,
				totalTokens: 650,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1 },
			},
			timestamp: now,
		};
		await recording.handlers.get("message_end")?.[0]?.({ type: "message_end", message: msg }, ctx);
		emitter.emit("router:outcome", {
			provider: "custom",
			model: "m1",
			stopReason: "stop",
			usage: msg.usage,
			timestamp: now,
			messageRef: msg,
		});
		const customSnap = ledger.snapshotFor({
			provider: "custom",
			quotaGroup: "custom",
			declaredWindows: [
				{ name: "1h", kind: "rolling", durationMinutes: 60, unit: "requests", scope: "provider", limits: 10 },
			],
			now,
		});
		expect(customSnap?.windows[0]?.usedPercent).toBe(10); // 1 of 10, not 2 of 10!

		// v1 RPC returns { snapshots } only; v2 RPC returns { version: 2, snapshots, views } deduplicated by quotaGroup.
		const rpc = (params: Record<string, unknown>) =>
			new Promise<{
				success: boolean;
				data: {
					version?: number;
					snapshots: UsageSnapshot[];
					views?: { provider: string; display: { full: string }; pools?: UsageSnapshot["pools"] }[];
				};
			}>((resolve) => {
				const requestId = `req-${Math.random()}`;
				emitter.once(`router:rpc:usage:reply:${requestId}`, resolve);
				emitter.emit("router:rpc:usage", { requestId, ...params });
			});

		const v1 = await rpc({});
		expect(v1.data.version).toBeUndefined();
		expect(v1.data.views).toBeUndefined();

		const v2 = await rpc({ version: 2 });
		expect(v2.data.version).toBe(2);
		const viewProviders = v2.data.views?.map((v) => v.provider) ?? [];
		expect(viewProviders).toContain("openai-codex");
		expect(viewProviders).not.toContain("openai"); // deduplicated into chatgpt group with openai-codex
		// A collectorless subscription without declared windows has no reading, so it has no view yet.
		expect(viewProviders).not.toContain("google-ai-ultra");
		expect(viewProviders).toContain("custom");
		expect(v2.data.views?.find((v) => v.provider === "openai-codex")?.display.full).toBe("Codex Custom");

		// Calling v2 RPC before openai-codex is cached exercises groupHasCollector for openai OAuth.
		usage.invalidate("openai-codex");
		const v2Cold = await rpc({ version: 2 });
		expect(v2Cold.data.views?.some((v) => v.provider === "openai")).toBe(false);

		// v2 RPC forwards pools when a collector snapshot includes them.
		const poolSnap: UsageSnapshot = {
			provider: "anthropic",
			status: "available",
			windows: [{ name: "five_hour", scope: "provider", usedPercent: 10 }],
			pools: [{ name: "extra", unit: "usd", role: "overage", balance: 5 }],
			retrievedAt: now,
			expiresAt: now + 60_000,
		};
		vi.spyOn(usage, "peek").mockImplementation((p) => (p === "anthropic" ? poolSnap : undefined));
		const v2Pool = await rpc({ version: 2 });
		expect(v2Pool.data.views?.find((v) => v.provider === "anthropic")?.pools).toEqual(poolSnap.pools);

		// /router status surfaces persisted virtualUsage clamps (deduplicated with in-memory cooldowns).
		ledger.clamp("google-ai-ultra", now, now + HOUR);
		ledger.clamp("xai", now);
		emitter.emit("router:outcome", {
			provider: "google-ai-ultra",
			model: "gemini-4-neon",
			stopReason: "error",
			errorMessage: "429 Daily quota exceeded. Resets in 1h.",
		});
		// The allowance clamp is its first reading: one exhausted window under the declared label.
		const clampedView = (await rpc({ version: 2 })).data.views?.find((v) => v.provider === "google-ai-ultra");
		expect(clampedView?.display.full).toBe("Google Ultra Custom");
		const notifications: string[] = [];
		const statusCtx = {
			...ctx,
			ui: { notify: (text: string) => notifications.push(text) },
		} as unknown as ExtensionCommandContext;
		await recording.commands.get("router")?.handler("status", statusCtx);
		expect(notifications.at(-1)).toContain("google-ai-ultra: until");
		expect(notifications.at(-1)).toContain("xai: default cooldown");

		// A persisted subscription-OAuth clamp does not leak onto API-key auth when OAuth is turned off.
		const apiCtx = {
			...ctx,
			modelRegistry: { ...ctx.modelRegistry, isUsingOAuth: () => false },
		} as unknown as ExtensionCommandContext;
		await recording.handlers.get("session_start")?.[0]?.({ type: "session_start" }, apiCtx);
		const admitPhysical = (requestId: string, model: string) =>
			new Promise<{ success: boolean; data: { ok: boolean } }>((resolve) => {
				emitter.once(`router:rpc:admit:reply:${requestId}`, resolve);
				emitter.emit("router:rpc:admit", { requestId, model, portable: true });
			});
		expect((await admitPhysical("api-after-clamp", "google-ai-ultra/gemini-4-neon")).data.ok).toBe(true);
	});

	it("warms and refreshes openai-codex via chatgpt quotaGroup when only subscription-OAuth openai is in the chain", async () => {
		const now = T0;
		const emitter = new EventEmitter();
		const fetch = vi.fn(async () =>
			Response.json({
				rate_limit: { secondary_window: { used_percent: 40, limit_window_seconds: 604800, reset_at: now + HOUR } },
			}),
		);
		const usage = new UsageService({ fetch, now: () => now, getAccessToken: async () => "token" });
		const recording = createRecordingPi({ overrides: { registerVirtualModel: vi.fn() } });
		await createSubscriptionRouter({
			config: {
				ok: true,
				profiles: [optedIn({ id: "oai", name: "OAI", chain: [{ provider: "openai", id: "gpt-6.1-terra" }] })],
			},
			usage,
			now: () => now,
		})({
			...recording.pi,
			events: {
				on: (ch, fn) => {
					emitter.on(ch, fn);
					return () => void emitter.off(ch, fn);
				},
				emit: (ch, data) => void emitter.emit(ch, data),
			},
		});

		const oaiModel = modelOf("openai", "gpt-6.1-terra");
		const ctx = {
			scopedModels: [],
			ui: { notify: vi.fn() },
			modelRegistry: {
				getAvailable: () => [oaiModel],
				find: (p: string, id: string) => (p === "openai" && id === "gpt-6.1-terra" ? oaiModel : undefined),
				hasConfiguredAuth: () => true,
				isUsingOAuth: (m: Model<Api>) => m.provider === "openai",
				getProvider: (p: string) => (p === "openai" ? { auth: { oauth: { isSubscription: true } } } : undefined),
				getRegisteredProviderConfig: () => undefined,
				getRegisteredNativeProvider: () => undefined,
			},
		} as unknown as ExtensionCommandContext;

		// session_start warms openai-codex via the shared "chatgpt" quotaGroup and populates usage.peek("openai").
		await recording.handlers.get("session_start")?.[0]?.({ type: "session_start" }, ctx);
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
		expect(usage.peek("openai")?.windows[0]?.usedPercent).toBe(40);

		// router:rpc:admit with refresh: true resolves openai -> openai-codex and refreshes it after invalidation.
		usage.invalidate("openai-codex");
		const admitReply = await new Promise<{ success: boolean; data: { ok: boolean; resolvedModel?: string } }>(
			(resolve) => {
				emitter.once("router:rpc:admit:reply:oai-refresh", resolve);
				emitter.emit("router:rpc:admit", { requestId: "oai-refresh", model: "router/oai", refresh: true });
			},
		);
		expect(admitReply).toEqual({ success: true, data: { ok: true, resolvedModel: "openai/gpt-6.1-terra" } });
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(usage.peek("openai")?.windows[0]?.usedPercent).toBe(40);

		// subscription_usage tool without an explicit provider reads the resolved openai-codex peer.
		const toolReg = vi.mocked(recording.pi.registerTool).mock.calls.find(([t]) => t.name === "subscription_usage")?.[0];
		const toolResult = await toolReg?.execute("call-1", {}, undefined, () => {}, ctx as never);
		expect((toolResult?.content[0] as { text?: string } | undefined)?.text).toContain("openai-codex: 7d 40% used");
	});

	it("leaves override unset when a warm session moves to the best member", () => {
		const diversity = new DiversityQueue();
		diversity.record("a", T0 - 30_000);
		const profile: Profile = {
			id: "warm-same",
			name: "WarmSame",
			chain: [
				{ provider: "a", id: "m1" },
				{ provider: "b", id: "m2" },
			],
			policy: { version: 1, kind: "diversity-balanced", switchMargin: 0.2, stickiness: "continuation" },
		};
		const decision = evaluatePolicy(
			compilePolicy(profile),
			[
				{ ref: { provider: "a", id: "m1" }, index: 0, filters: [], fresh: true, snapshot: snap("a", 80) },
				{ ref: { provider: "b", id: "m2" }, index: 1, filters: [], fresh: true, snapshot: snap("b", 10) },
			],
			T0,
			{ reason: "user", previous: "a/m1", diversity: diversity.snapshot(T0) },
		);
		expect(decision.chosen).toBe("b/m2");
		expect(decision.override).toBe("none");
	});

	it("renders virtual-usage clamps with and without parsed resets in /router status", async () => {
		const now = T0;
		const virtualUsage = new VirtualUsageLedger(undefined, () => now);
		virtualUsage.clamp("google-ai-ultra", now);
		virtualUsage.clamp("xai", now, now + HOUR);

		const usage = new UsageService({ fetch: vi.fn(), now: () => now, getAccessToken: async () => "token" });
		const recording = createRecordingPi({ overrides: { registerVirtualModel: vi.fn() } });
		await createSubscriptionRouter({
			config: {
				ok: true,
				profiles: [{ id: "g", name: "G", chain: [{ provider: "google-ai-ultra", id: "gemini-3.5-pro" }] }],
			},
			usage,
			virtualUsage,
			now: () => now,
		})(recording.pi);

		const gModel = modelOf("google-ai-ultra", "gemini-3.5-pro");
		const notify = vi.fn();
		const ctx = {
			scopedModels: [],
			ui: { notify },
			modelRegistry: {
				getAvailable: () => [gModel],
				find: (p: string, id: string) => (p === "google-ai-ultra" && id === "gemini-3.5-pro" ? gModel : undefined),
				hasConfiguredAuth: () => true,
				isUsingOAuth: () => true,
				getProvider: () => ({ auth: { oauth: { isSubscription: true } } }),
				getRegisteredProviderConfig: () => undefined,
				getRegisteredNativeProvider: () => undefined,
			},
		} as unknown as ExtensionCommandContext;

		const routerCmd = recording.commands.get("router");
		await routerCmd?.handler("status", ctx);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("google-ai-ultra: default cooldown"), "info");
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("xai: until "), "info");
	});
});

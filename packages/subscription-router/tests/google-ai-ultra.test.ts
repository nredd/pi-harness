import { EventEmitter } from "node:events";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage, registerFauxProvider } from "@nredd/pi-test-lib/harness";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_COLLECTORS } from "../src/builtin-collectors.ts";
import { collectedProviders, collectorFor } from "../src/collectors.ts";
import { type Profile, parseConfigDocument } from "../src/config.ts";
import { DiversityQueue } from "../src/diversity.ts";
import { AllowanceCooldown, DEFAULT_ALLOWANCE_COOLDOWN_MS, ProviderDenialLatch } from "../src/exhaustion.ts";
import { parseAllowanceExhaustion } from "../src/failure.ts";
import { automaticProfiles, resolveFamilies } from "../src/families.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import { refKey } from "../src/model-ref.ts";
import { compilePolicy, evaluatePolicy, metricScore, type PolicyMember, remainingMetric } from "../src/policy.ts";
import { type RouteEnv, Router } from "../src/router.ts";
import { formatScore, type QuotaScore, scoreQuota, selectCandidate } from "../src/selection.ts";
import { UsageService, type UsageSnapshot } from "../src/usage.ts";
import { DEFAULT_VIRTUAL_WINDOWS, VirtualUsageLedger } from "../src/virtual-usage.ts";

const T0 = 1_800_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const ULTRA_NEON = { provider: "google-ai-ultra", id: "gemini-4-neon" };
const SONNET = { provider: "anthropic", id: "claude-sonnet-5-5" };
const GOOGLE_API = { provider: "google", id: "gemini-4-neon" };

const modelOf = (entry: { provider: string; id: string }): Model<Api> =>
	({ provider: entry.provider, id: entry.id, api: "test" }) as unknown as Model<Api>;

const measured = (score: number, basis?: "observed" | "inferred"): QuotaScore => ({
	kind: "measured",
	score,
	window: "5h",
	...(basis ? { basis } : {}),
});
const fallback: QuotaScore = { kind: "fallback", reason: "usage missing" };

const ULTRA_MONTHLY_LIMIT =
	"429 You've reached your monthly Google AI Ultra allowance in third-party apps. Resets in 12d 4h. Learn more: https://ai.dev/connect";

describe("google-ai-ultra collector removal and unmeasured status", () => {
	it("ships only anthropic and openai-codex built-in collectors", () => {
		expect(BUILTIN_COLLECTORS.map((collector) => collector.provider)).toEqual(["anthropic", "openai-codex"]);
		expect(collectedProviders()).toEqual(["anthropic", "openai-codex"]);
		expect(collectorFor("antigravity")).toBeUndefined();
		expect(collectorFor("google-ai-ultra")).toBeUndefined();
	});

	it("reports google-ai-ultra as unmeasured without hitting the network", async () => {
		const fetch = vi.fn();
		const usage = new UsageService({ fetch, now: () => T0, getAccessToken: async () => "omit-token" });
		expect(await usage.get({} as never, "google-ai-ultra")).toEqual({
			provider: "google-ai-ultra",
			status: "unavailable",
			message: "No subscription usage collector exists for this provider.",
			windows: [],
			retrievedAt: T0,
			expiresAt: T0,
		});
		expect(usage.peek("google-ai-ultra")).toBeUndefined();
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("google-ai-ultra automatic tiers and selection preference", () => {
	it("resolves native google-ai-ultra models first and ignores antigravity", () => {
		const config = parseConfigDocument({ auto: true });
		const profiles = automaticProfiles(config.profiles);
		const models = [
			"antigravity/gemini-4-neon",
			"google-ai-ultra/gemini-3.5-flash-lite",
			"google-ai-ultra/gemini-4-hydrogen",
			"google-ai-ultra/gemini-4-neon",
			"google-ai-ultra/gemini-4-carbon",
			"anthropic/claude-haiku-5-5",
			"anthropic/claude-sonnet-5-5",
			"anthropic/claude-opus-5-5",
			"anthropic/claude-fable-5-2",
		].map((ref) => {
			const [provider, id] = ref.split("/");
			return { provider, id, api: "test" };
		});
		resolveFamilies(profiles, { getAvailable: () => models } as never, config.providerOrder);
		const byId = Object.fromEntries(profiles.map((p) => [p.id, p.chain.map((e) => refKey(e))]));
		expect(byId.cheap).toEqual(["google-ai-ultra/gemini-4-hydrogen", "anthropic/claude-haiku-5-5"]);
		expect(byId.default).toEqual(["google-ai-ultra/gemini-4-neon", "anthropic/claude-sonnet-5-5"]);
		expect(byId.deep).toEqual(["google-ai-ultra/gemini-4-neon", "anthropic/claude-opus-5-5"]);
		expect(byId.frontier).toEqual(["google-ai-ultra/gemini-4-carbon", "anthropic/claude-fable-5-2"]);
		expect(byId.review).toEqual(["google-ai-ultra/gemini-4-neon", "anthropic/claude-sonnet-5-5"]);
	});

	it("ranks collector usage above estimated subscriptions, and both above paid API fallback", () => {
		const ledger = new VirtualUsageLedger(undefined, () => T0);
		const ultraSnap = ledger.snapshotFor({
			provider: "google-ai-ultra",
			quotaGroup: "google-ai-ultra",
			defaultWindows: DEFAULT_VIRTUAL_WINDOWS["google-ai-ultra"],
			now: T0,
		});
		const ultraScore = scoreQuota(ULTRA_NEON, ultraSnap as UsageSnapshot, T0, true);
		expect(ultraScore).toMatchObject({ kind: "measured", score: 1, basis: "inferred" });
		expect(scoreQuota(GOOGLE_API, undefined, T0, false)).toEqual(fallback);
		expect(formatScore(ultraScore)).toContain("~score 1.000");
		expect(formatScore(ultraScore)).toContain("(estimated, below measured)");

		// Collector-backed measured peer with higher headroom beats virtual subscription; no monopoly.
		expect(selectCandidate([measured(0.5, "inferred"), measured(0.95), fallback], "balanced")).toBe(1);
		// An estimate never outranks a measured peer, however full the estimate and however busy the peer (#1862).
		expect(selectCandidate([measured(0.3), measured(0.9, "inferred"), fallback], "balanced")).toBe(0);
		expect(selectCandidate([measured(20, "inferred"), measured(0.001)], "balanced")).toBe(1);
		// A user-declared window is the user's own limit and competes on the measured scale.
		expect(selectCandidate([measured(0.3), measured(0.9, "observed")], "balanced")).toBe(1);
		// Estimates still compete with each other and beat paid API fallback.
		expect(selectCandidate([measured(0.3, "inferred"), measured(0.9, "inferred")], "balanced")).toBe(1);
		expect(selectCandidate([fallback, measured(0.5, "inferred")], "balanced")).toBe(1);
		// A measured challenger displaces an estimated incumbent; an estimated incumbent holds against fallback.
		expect(selectCandidate([measured(0.9, "inferred"), measured(0.1)], "balanced", 0)).toBe(1);
		expect(selectCandidate([measured(0.9, "inferred"), fallback], "balanced", 0)).toBe(0);
	});

	it("ranks an estimate below measured usage in policy v1 without an unmeasured monopoly", () => {
		const ledger = new VirtualUsageLedger(undefined, () => T0);
		const ultraSnap = ledger.snapshotFor({
			provider: "google-ai-ultra",
			quotaGroup: "google-ai-ultra",
			defaultWindows: DEFAULT_VIRTUAL_WINDOWS["google-ai-ultra"],
			now: T0,
		}) as UsageSnapshot;
		const ultraMember: PolicyMember = {
			ref: ULTRA_NEON,
			index: 0,
			filters: [{ name: "registered-authenticated", result: { outcome: "pass" } }],
			snapshot: ultraSnap,
			fresh: true,
		};
		const sonnetMember: PolicyMember = {
			ref: SONNET,
			index: 1,
			filters: [{ name: "registered-authenticated", result: { outcome: "pass" } }],
			snapshot: {
				provider: "anthropic",
				status: "available",
				retrievedAt: T0,
				expiresAt: T0 + 300_000,
				windows: [{ name: "weekly", scope: "provider", usedPercent: 10, resetAt: T0 + HOUR, durationMs: HOUR }],
			},
			fresh: true,
		};
		const apiMember: PolicyMember = {
			ref: GOOGLE_API,
			index: 2,
			filters: [{ name: "registered-authenticated", result: { outcome: "pass" } }],
			fresh: false,
		};
		expect(remainingMetric(ultraMember, "binding", T0)).toEqual({
			kind: "measured",
			value: 1,
			limiters: ["5h", "30d"],
			basis: "inferred",
		});
		expect(metricScore(remainingMetric(ultraMember, "binding", T0))).toEqual({
			kind: "measured",
			score: 1,
			window: "5h,30d",
			basis: "inferred",
		});
		expect(remainingMetric(apiMember, "binding", T0)).toEqual({ kind: "unknown", reason: "usage missing" });

		const profile: Profile = {
			id: "v1",
			name: "v1",
			policy: { version: 1, kind: "remaining-balanced", switchMargin: 0.2 },
			chain: [SONNET, ULTRA_NEON, GOOGLE_API],
		};
		const ordered = [
			{ ...sonnetMember, index: 0 },
			{ ...ultraMember, index: 1 },
			{ ...apiMember, index: 2 },
		];
		// Measured sonnet (0.9) outranks the fuller estimate (1.0) outright; the incumbent is the best member.
		const evaluated = evaluatePolicy(compilePolicy(profile), ordered, T0, {
			reason: "user",
			previous: refKey(SONNET),
		});
		expect(evaluated.chosen).toBe(refKey(SONNET));
		expect(evaluated.override).toBe("hysteresis");
		expect(evaluatePolicy(compilePolicy(profile), ordered, T0, { reason: "user" })).toMatchObject({
			chosen: refKey(SONNET),
			override: "none",
		});
		// An estimated incumbent yields to the measured member on the next prompt, whatever the margin.
		expect(
			evaluatePolicy(compilePolicy(profile), ordered, T0, { reason: "user", previous: refKey(ULTRA_NEON) }),
		).toMatchObject({ chosen: refKey(SONNET), override: "none" });
	});
});

describe("parseAllowanceExhaustion and AllowanceCooldown", () => {
	it.each([
		[ULTRA_MONTHLY_LIMIT, T0 + 12 * DAY + 4 * HOUR],
		[
			"429 Monthly Google AI Ultra allowance reached (resets in 5h 18m). Use a Gemini API key.",
			T0 + 5 * HOUR + 18 * MINUTE,
		],
		[
			"429 Monthly Google AI Ultra allowance reached (resets in 7m). Learn more: https://ai.dev/connect",
			T0 + 7 * MINUTE,
		],
		["429 You've reached your monthly allowance. Resets in 2d.", T0 + 2 * DAY],
		["429 You've reached today's allowance. Resets in 6h.", T0 + 6 * HOUR],
		["429 Daily quota exceeded. Resets in 6h.", T0 + 6 * HOUR],
		["429 Weekly usage limit reached. Resets in 3d.", T0 + 3 * DAY],
		["429 You've reached your 5-hour limit. Resets in 2h.", T0 + 2 * HOUR],
		["429 Session limit exceeded. Resets in 45m.", T0 + 45 * MINUTE],
		[
			'Google Interactions API error (429): {"error":{"code":429,"message":"Monthly quota exceeded. Resets in 30m."}}',
			T0 + 30 * MINUTE,
		],
		["429 Monthly Google AI Ultra allowance reached. Use a Gemini API key until then.", undefined],
		["429 Monthly Google AI Ultra allowance reached (resets in 0m).", undefined],
		["429 Monthly Google AI Ultra allowance reached (resets in 99d).", undefined],
	])("classifies allowance exhaustion %j", (message, expectedResetAt) => {
		const parsed = parseAllowanceExhaustion(message, T0);
		expect(parsed).toEqual(expectedResetAt === undefined ? {} : { resetAt: expectedResetAt });
	});

	it.each([
		undefined,
		"",
		"429 Too many requests per minute. Retry in 20s.",
		"429 Rate limit exceeded: TPM limit reached.",
		"429 rate limit exceeded (limit: 100 requests per minute) Resets in 5m",
		"429 Monthly quota exceeded; requests per minute limit reached.",
		"429 Rate limit exceeded (limit: 0 requests per day) model is not available on the Google AI Ultra plan. Choose another model.",
		"429 Rate limit exceeded (limit: 0 requests per month) model is not available on the Google AI Ultra plan.",
		"429 Rate limit exceeded (limit: 0 tokens per day).",
		"503 Service unavailable; reached your monthly allowance.",
		'429: {"error":{"code":500,"message":"Monthly quota exceeded."}}',
		'429: {"error":{"message":"Monthly quota exceeded."',
		"403 You've reached your monthly allowance.",
	])("ignores non-allowance or malformed error %j", (message) => {
		expect(parseAllowanceExhaustion(message, T0)).toBeUndefined();
	});

	it("anchors known resets and default cooldowns monotonically against wall rollbacks", () => {
		let wall = T0;
		let monotonic = 0;
		const cooldown = new AllowanceCooldown(() => monotonic);

		cooldown.record("google-ai-ultra", wall, wall + 2 * HOUR);
		expect(cooldown.blocking("google-ai-ultra", wall)).toEqual({ resetAt: T0 + 2 * HOUR });
		wall -= HOUR;
		monotonic += 30 * MINUTE;
		expect(cooldown.blocking("google-ai-ultra", wall)).toEqual({ resetAt: T0 + 30 * MINUTE });
		monotonic += 2 * HOUR;
		expect(cooldown.blocking("google-ai-ultra", wall)).toBeUndefined();

		// Default 15m elapsed cooldown when reset is absent.
		wall = T0;
		monotonic = 100;
		cooldown.record("google-ai-ultra", wall);
		expect(cooldown.blocking("google-ai-ultra", wall)).toEqual({});
		wall -= HOUR;
		monotonic += DEFAULT_ALLOWANCE_COOLDOWN_MS - 1;
		expect(cooldown.blocking("google-ai-ultra", wall)).toEqual({});
		monotonic += 1;
		expect(cooldown.blocking("google-ai-ultra", wall)).toBeUndefined();

		cooldown.record("google-ai-ultra", T0, T0 + HOUR);
		cooldown.record("other", T0, T0 + HOUR);
		cooldown.clear("google-ai-ultra");
		expect(cooldown.blocking("google-ai-ultra", T0)).toBeUndefined();
		expect(cooldown.blocking("other", T0)).toEqual({ resetAt: T0 + HOUR });
		cooldown.clear();
		expect(cooldown.blocking("other", T0)).toBeUndefined();

		// Default monotonic clock exercises the default constructor path.
		const defaultClockCooldown = new AllowanceCooldown();
		defaultClockCooldown.record("google-ai-ultra", Date.now());
		expect(defaultClockCooldown.blocking("google-ai-ultra", Date.now())).toEqual({});
	});

	it("lists active cooldowns in sorted provider order and prunes expired entries", () => {
		let monotonic = 0;
		const cooldown = new AllowanceCooldown(() => monotonic);
		cooldown.record("z-provider", T0, T0 + 2 * HOUR);
		cooldown.record("a-provider", T0);
		cooldown.record("m-provider", T0, T0 + 10 * MINUTE);

		expect(cooldown.active(T0)).toEqual([
			{ provider: "a-provider" },
			{ provider: "m-provider", resetAt: T0 + 10 * MINUTE },
			{ provider: "z-provider", resetAt: T0 + 2 * HOUR },
		]);

		monotonic += 10 * MINUTE;
		expect(cooldown.active(T0 + 10 * MINUTE)).toEqual([
			{ provider: "a-provider" },
			{ provider: "z-provider", resetAt: T0 + 2 * HOUR },
		]);
		expect(cooldown.blocking("m-provider", T0 + 10 * MINUTE)).toBeUndefined();
	});
});

describe("router integration with google-ai-ultra", () => {
	let cleanupHarness: (() => void) | undefined;
	afterEach(() => {
		cleanupHarness?.();
		cleanupHarness = undefined;
	});

	it("competes google-ai-ultra via virtual usage in balanced and v1 explain, fails over on cooldown, and routes paid API keys after measured", async () => {
		let now = T0;
		let monotonic = 0;
		const cooldowns = new AllowanceCooldown(() => monotonic);
		const ledger = new VirtualUsageLedger(undefined, () => now);
		const snapshots = new Map<string, UsageSnapshot>([
			[
				"anthropic",
				{
					provider: "anthropic",
					status: "available",
					retrievedAt: now,
					expiresAt: now + 300_000,
					windows: [{ name: "seven_day", scope: "provider", usedPercent: 50, resetAt: now + HOUR, durationMs: HOUR }],
				},
			],
		]);
		const router = new Router(
			{
				decisionFor: () => ({ block: false }),
				peek: (provider) =>
					snapshots.get(provider) ??
					(provider === "google-ai-ultra"
						? (ledger.snapshotFor({
								provider,
								quotaGroup: provider,
								defaultWindows: DEFAULT_VIRTUAL_WINDOWS[provider],
								now,
							}) as UsageSnapshot)
						: undefined),
			},
			new ProviderDenialLatch(),
			() => now,
			undefined,
			cooldowns,
		);
		const profile: Profile = {
			id: "default",
			name: "Router default",
			strategy: "balanced",
			chain: [SONNET, ULTRA_NEON, GOOGLE_API],
		};
		const env: RouteEnv = {
			resolve: modelOf,
			isSubscriptionOAuth: (model) => model.provider === "google-ai-ultra",
		};
		const request: ModelRouteRequest = {
			model: { provider: "router", id: "default", api: "pi-virtual" } as Model<Api>,
			thinkingLevel: "medium",
			reason: "user",
			messages: [],
		};

		// Unused estimated google-ai-ultra (1.0) never outranks 50%-used measured anthropic (0.5).
		expect((await router.route(profile, request, env)).model.provider).toBe("anthropic");
		expect(router.explain(profile, env).chosen).toBe(refKey(SONNET));
		// It does win once the measured reading is gone: an estimate outranks unknown usage.
		const anthropicReading = snapshots.get("anthropic") as UsageSnapshot;
		snapshots.delete("anthropic");
		expect((await router.route(profile, request, env)).model.provider).toBe("google-ai-ultra");
		expect(router.explain(profile, env).chosen).toBe(refKey(ULTRA_NEON));
		expect(router.admit("router/default", new Map([[profile.id, profile]]), env)).toEqual({
			ok: true,
			resolvedModel: "google-ai-ultra/gemini-4-neon",
		});

		// On allowance cooldown, skips google-ai-ultra and routes to measured anthropic (ahead of paid google API key).
		cooldowns.record("google-ai-ultra", now, now + 2 * HOUR);
		expect((await router.route(profile, request, env)).model.provider).toBe("anthropic");
		expect(router.admit("router/default", new Map([[profile.id, profile]]), env)).toEqual({
			ok: true,
			resolvedModel: "anthropic/claude-sonnet-5-5",
		});
		expect(router.admit("google-ai-ultra/gemini-4-neon", new Map(), env)).toEqual({
			ok: false,
			resetAt: now + 2 * HOUR,
			wait: true,
		});

		// Changing the provider to API-key authentication must not apply a subscription cooldown.
		const apiEnv: RouteEnv = { resolve: modelOf, isSubscriptionOAuth: () => false };
		expect(router.admit("google-ai-ultra/gemini-4-neon", new Map(), apiEnv)).toEqual({
			ok: true,
			resolvedModel: "google-ai-ultra/gemini-4-neon",
		});

		// Without anthropic available, paid API key still outranks nothing else; when anthropic is available, it beats paid API key.
		snapshots.set("anthropic", anthropicReading);
		const apiVsMeasured: Profile = { id: "m", name: "m", strategy: "balanced", chain: [GOOGLE_API, SONNET] };
		expect((await router.route(apiVsMeasured, request, env)).model.provider).toBe("anthropic");

		// After the cooldown expires, google-ai-ultra is primary again only while anthropic has no reading.
		now += 2 * HOUR;
		monotonic += 2 * HOUR;
		snapshots.delete("anthropic");
		expect((await router.route(profile, request, env)).model.provider).toBe("google-ai-ultra");
		snapshots.set("anthropic", {
			...anthropicReading,
			retrievedAt: now,
			expiresAt: now + 300_000,
			windows: [{ name: "seven_day", scope: "provider", usedPercent: 50, resetAt: now + HOUR, durationMs: HOUR }],
		});
		expect((await router.route(profile, request, env)).model.provider).toBe("anthropic");
	});

	it("anchors a 429 using one wall-clock sample even if the clock rolls back", async () => {
		const now = vi
			.fn()
			.mockReturnValueOnce(T0)
			.mockReturnValue(T0 - HOUR);
		const cooldowns = new AllowanceCooldown(() => 0);
		const { pi, handlers } = createRecordingPi({ overrides: { registerVirtualModel: vi.fn() } });
		await createSubscriptionRouter({
			config: { ok: true, auto: true, profiles: [] },
			tracker: new ProviderDenialLatch(),
			usage: new UsageService(),
			cooldowns,
			now,
		})(pi);
		const ctx = {
			modelRegistry: {
				find: () => modelOf(ULTRA_NEON),
				hasConfiguredAuth: () => true,
				isUsingOAuth: () => true,
				getProvider: () => ({ auth: { oauth: { isSubscription: true } } }),
			},
		} as unknown as ExtensionCommandContext;
		now.mockClear();
		now.mockReturnValueOnce(T0).mockReturnValue(T0 - HOUR);
		await handlers.get("message_end")?.[0]?.(
			{
				type: "message_end",
				message: {
					...fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 Daily quota exceeded. Resets in 2h." }),
					provider: "google-ai-ultra",
					model: "gemini-4-neon",
				},
			},
			ctx,
		);
		expect(now).toHaveBeenCalledTimes(1);
		expect(cooldowns.blocking("google-ai-ultra", T0 - HOUR)).toEqual({ resetAt: T0 + HOUR });
	});

	it("wires google-ai-ultra into real Pi session, tiers, allowance cooldown failover, and /router reset", async () => {
		const now = T0;
		const monotonic = 0;
		const cooldowns = new AllowanceCooldown(() => monotonic);
		const tracker = new ProviderDenialLatch();
		const ultra = registerFauxProvider({ provider: "google-ai-ultra", models: [{ id: "gemini-4-neon" }] });
		const anthropic = registerFauxProvider({ provider: "anthropic", models: [{ id: "claude-sonnet-5-5" }] });
		let anthropicReadable = false;
		const usage = new UsageService({
			now: () => now,
			getAccessToken: async () => "synthetic",
			fetch: async () =>
				anthropicReadable
					? Response.json({ seven_day: { utilization: 20, resets_at: new Date(now + 7 * DAY).toISOString() } })
					: new Response("unavailable", { status: 503 }),
		});
		const tiers = vi.fn();
		const harness = await createHarness({
			useModelRuntimeStream: true,
			settings: { retry: { enabled: false, maxRetries: 0, baseDelayMs: 0 } },
			extensionFactories: [
				(pi) => {
					pi.events.on("router:tiers", tiers);
				},
				createSubscriptionRouter({
					config: { ok: true, auto: true, profiles: [] },
					usage,
					tracker,
					cooldowns,
					now: () => now,
				}),
			],
		});
		cleanupHarness = () => {
			harness.cleanup();
			ultra.unregister();
			anthropic.unregister();
		};
		for (const reg of [ultra, anthropic]) {
			const model = reg.getModel();
			harness.session.modelRuntime.registerProvider(model.provider, {
				baseUrl: model.baseUrl,
				apiKey: "faux",
				api: reg.api,
				models: reg.models,
			});
		}
		// Simulate native Pi OAuth subscription provider metadata for google-ai-ultra.
		vi.spyOn(harness.session.modelRuntime, "isUsingOAuth").mockImplementation(
			(providerId) => providerId === "google-ai-ultra" || providerId === "anthropic",
		);
		vi.spyOn(harness.session.modelRuntime, "getProvider").mockImplementation((id) =>
			id === "google-ai-ultra" || id === "anthropic"
				? ({ auth: { oauth: { isSubscription: true } } } as never)
				: undefined,
		);
		vi.spyOn(harness.session.modelRuntime, "getRegisteredProviderConfig").mockReturnValue(undefined);
		await harness.session.bindExtensions({ mode: "rpc" });
		await usage.get({} as never, "anthropic");

		const routerDefault = harness.session.modelRuntime.getModel("router", "default");
		if (!routerDefault) throw new Error("Missing router/default");
		await harness.session.setModel(routerDefault);

		// Warm tiers & initial turn: estimated google-ai-ultra is preferred while anthropic has no reading.
		ultra.setResponses([
			fauxAssistantMessage("ok from ultra"),
			fauxAssistantMessage([], { stopReason: "error", errorMessage: ULTRA_MONTHLY_LIMIT }),
		]);
		anthropic.setResponses([fauxAssistantMessage("failover to anthropic"), fauxAssistantMessage("still anthropic")]);

		await harness.session.prompt("first turn");
		expect(ultra.state.callCount).toBe(1);
		expect(anthropic.state.callCount).toBe(0);
		expect(tiers.mock.calls.at(-1)?.[0]).toMatchObject({
			default: [
				{ model: "google-ai-ultra/gemini-4-neon", thinking: "medium" },
				{ model: "anthropic/claude-sonnet-5-5" },
			],
		});

		// Second turn hits monthly allowance 429 on google-ai-ultra -> cools down; third turn fails over to anthropic.
		await harness.session.prompt("second turn hits allowance");
		expect(cooldowns.blocking("google-ai-ultra", now)).toEqual({ resetAt: now + 12 * DAY + 4 * HOUR });

		await harness.session.prompt("third turn fails over");
		expect(anthropic.state.callCount).toBe(1);
		expect(ultra.state.callCount).toBe(2);

		// `/router reset` clears the allowance cooldown alongside provider denials.
		const notifications: string[] = [];
		const { pi, handlers, commands } = createRecordingPi({
			overrides: { registerVirtualModel: vi.fn() },
		});
		const emitter = new EventEmitter();
		await createSubscriptionRouter({
			config: { ok: true, auto: true, profiles: [] },
			usage,
			tracker,
			cooldowns,
			now: () => now,
		})({
			...pi,
			events: {
				on: (name, fn) => {
					emitter.on(name, fn);
					return () => void emitter.off(name, fn);
				},
				emit: (name, data) => void emitter.emit(name, data),
			},
		});
		const commandCtx = {
			modelRegistry: {
				getAvailable: () => [],
				find: () => undefined,
				hasConfiguredAuth: () => false,
				isUsingOAuth: (m: Model<Api>) => harness.session.modelRuntime.isUsingOAuth(m.provider),
				getProvider: (id: string) => harness.session.modelRuntime.getProvider(id),
			},
			scopedModels: [],
			ui: { notify: (text: string) => void notifications.push(text) },
		} as unknown as ExtensionCommandContext;
		await commands.get("router")?.handler("reset", commandCtx);
		expect(cooldowns.blocking("google-ai-ultra", now)).toBeUndefined();
		expect(notifications).toEqual([
			"subscription-router: cleared LOCAL provider denials and cooldowns; provider state unchanged",
		]);

		// Portable `router:rpc:admit` keeps measured anthropic ahead of the estimate, even carrying dispatch heat.
		anthropicReadable = true;
		usage.invalidate("anthropic");
		expect((await usage.get({} as never, "anthropic", { force: true })).status).toBe("available");
		const admitPortable = (requestId: string) =>
			new Promise<unknown>((resolve) => {
				emitter.once(`router:rpc:admit:reply:${requestId}`, resolve);
				emitter.emit("router:rpc:admit", { requestId, model: "router/default", portable: true });
			});
		const subCtx = {
			...commandCtx,
			modelRegistry: {
				...commandCtx.modelRegistry,
				getAvailable: () => [modelOf(ULTRA_NEON), modelOf(SONNET)],
				find: (provider: string, id: string) =>
					provider === "google-ai-ultra" && id === ULTRA_NEON.id
						? modelOf(ULTRA_NEON)
						: provider === "anthropic" && id === SONNET.id
							? modelOf(SONNET)
							: undefined,
				hasConfiguredAuth: () => true,
				getRegisteredProviderConfig: () => undefined,
				getRegisteredNativeProvider: () => undefined,
			},
		} as unknown as ExtensionCommandContext;
		await handlers.get("session_start")?.[0]?.({ type: "session_start" }, subCtx);
		expect(await admitPortable("portable-before")).toEqual({
			success: true,
			data: { ok: true, resolvedModel: "anthropic/claude-sonnet-5-5" },
		});
		expect(await admitPortable("portable-second")).toEqual({
			success: true,
			data: { ok: true, resolvedModel: "anthropic/claude-sonnet-5-5" },
		});
		cooldowns.record("google-ai-ultra", now, now + HOUR);
		expect(await admitPortable("portable-during")).toEqual({
			success: true,
			data: { ok: true, resolvedModel: "anthropic/claude-sonnet-5-5" },
		});
		cooldowns.clear();
		const diversity = new DiversityQueue(() => now);
		diversity.record("google-ai-ultra", now);
		expect(diversity.heatAt("google-ai-ultra", now)).toBe(1);

		// Collected providers and transient 429s do not record allowance cooldowns; non-error completions clear them.
		await handlers.get("message_end")?.[0]?.(
			{
				type: "message_end",
				message: {
					...fauxAssistantMessage([], { stopReason: "error", errorMessage: ULTRA_MONTHLY_LIMIT }),
					provider: "anthropic",
				},
			},
			subCtx,
		);
		expect(cooldowns.blocking("anthropic", now)).toBeUndefined();
		const allowanceEvent = {
			type: "message_end" as const,
			message: {
				...fauxAssistantMessage([], { stopReason: "error", errorMessage: ULTRA_MONTHLY_LIMIT }),
				provider: "google-ai-ultra",
			},
		};
		// Unknown models and API-key authentication must not create subscription cooldowns.
		await handlers.get("message_end")?.[0]?.(allowanceEvent, commandCtx);
		await handlers.get("message_end")?.[0]?.(allowanceEvent, {
			...subCtx,
			modelRegistry: {
				...subCtx.modelRegistry,
				isUsingOAuth: () => false,
			},
		} as unknown as ExtensionCommandContext);
		expect(cooldowns.blocking("google-ai-ultra", now)).toBeUndefined();
		await handlers.get("message_end")?.[0]?.(
			{
				type: "message_end",
				message: {
					...fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 Too many requests per minute." }),
					provider: "google-ai-ultra",
					model: ULTRA_NEON.id,
				},
			},
			subCtx,
		);
		expect(cooldowns.blocking("google-ai-ultra", now)).toBeUndefined();
		cooldowns.record("google-ai-ultra", now, now + HOUR);
		// Non-error completion under API-key auth must not clear an active subscription cooldown.
		await handlers.get("message_end")?.[0]?.(
			{
				type: "message_end",
				message: { ...fauxAssistantMessage("ok"), provider: "google-ai-ultra", model: ULTRA_NEON.id },
			},
			{
				...subCtx,
				modelRegistry: { ...subCtx.modelRegistry, isUsingOAuth: () => false },
			} as unknown as ExtensionCommandContext,
		);
		expect(cooldowns.blocking("google-ai-ultra", now)).toEqual({ resetAt: now + HOUR });
		await handlers.get("message_end")?.[0]?.(
			{
				type: "message_end",
				message: { ...fauxAssistantMessage("ok"), provider: "google-ai-ultra", model: ULTRA_NEON.id },
			},
			subCtx,
		);
		expect(cooldowns.blocking("google-ai-ultra", now)).toBeUndefined();

		// Forwarded `router:outcome` events update and clear cooldowns and denials for restricted children.
		emitter.emit("router:outcome", null);
		emitter.emit("router:outcome", { provider: 123, model: ULTRA_NEON.id, stopReason: "error" });
		emitter.emit("router:outcome", {
			provider: "google-ai-ultra",
			model: ULTRA_NEON.id,
			stopReason: "aborted",
			errorMessage: ULTRA_MONTHLY_LIMIT,
		});
		expect(cooldowns.blocking("google-ai-ultra", now)).toBeUndefined();
		emitter.emit("router:outcome", {
			provider: "google-ai-ultra",
			model: ULTRA_NEON.id,
			stopReason: "error",
			errorMessage: ULTRA_MONTHLY_LIMIT,
		});
		expect(cooldowns.blocking("google-ai-ultra", now)).toEqual({ resetAt: now + 12 * DAY + 4 * HOUR });
		emitter.emit("router:outcome", {
			provider: "google-ai-ultra",
			model: ULTRA_NEON.id,
			stopReason: "stop",
		});
		expect(cooldowns.blocking("google-ai-ultra", now)).toBeUndefined();

		// `router:outcome` before `session_start` has no registry and is safely ignored.
		const coldEmitter = new EventEmitter();
		const coldCooldowns = new AllowanceCooldown(() => monotonic);
		await createSubscriptionRouter({
			config: { ok: true, auto: true, profiles: [] },
			usage,
			tracker: new ProviderDenialLatch(),
			cooldowns: coldCooldowns,
			now: () => now,
		})({
			...createRecordingPi({ overrides: { registerVirtualModel: vi.fn() } }).pi,
			events: {
				on: (name, fn) => {
					coldEmitter.on(name, fn);
					return () => void coldEmitter.off(name, fn);
				},
				emit: (name, data) => void coldEmitter.emit(name, data),
			},
		});
		coldEmitter.emit("router:outcome", {
			provider: "google-ai-ultra",
			model: ULTRA_NEON.id,
			stopReason: "error",
			errorMessage: ULTRA_MONTHLY_LIMIT,
		});
		expect(coldCooldowns.blocking("google-ai-ultra", now)).toBeUndefined();

		// Terminal 403 still latches google-ai-ultra across profiles (via `message_end` and `router:outcome`).
		const denied = await handlers.get("message_end")?.[0]?.(
			{
				type: "message_end",
				message: {
					...fauxAssistantMessage([], {
						stopReason: "error",
						errorMessage: "403: Service is disabled for this credential.",
					}),
					provider: "google-ai-ultra",
				},
			},
			subCtx,
		);
		expect(denied).toMatchObject({ message: { errorMessage: expect.stringContaining("explicit reset required") } });
		expect(tracker.isDenied("google-ai-ultra")).toBe(true);
		const outcomeTracker = new ProviderDenialLatch();
		const outcomeEmitter = new EventEmitter();
		const outcomePi = createRecordingPi({ overrides: { registerVirtualModel: vi.fn() } });
		await createSubscriptionRouter({
			config: { ok: true, auto: true, profiles: [] },
			usage,
			tracker: outcomeTracker,
			cooldowns: new AllowanceCooldown(() => monotonic),
			now: () => now,
		})({
			...outcomePi.pi,
			events: {
				on: (name, fn) => {
					outcomeEmitter.on(name, fn);
					return () => void outcomeEmitter.off(name, fn);
				},
				emit: (name, data) => void outcomeEmitter.emit(name, data),
			},
		});
		await outcomePi.handlers.get("session_start")?.[0]?.({ type: "session_start" }, subCtx);
		outcomeEmitter.emit("router:outcome", {
			provider: "google-ai-ultra",
			model: ULTRA_NEON.id,
			stopReason: "error",
			errorMessage: "403: Service is disabled for this credential.",
		});
		expect(outcomeTracker.isDenied("google-ai-ultra")).toBe(true);
	});
});

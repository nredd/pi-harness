import { EventEmitter } from "node:events";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage, registerFauxProvider } from "@nredd/pi-test-lib/harness";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_COLLECTORS } from "../src/builtin-collectors.ts";
import { collectedProviders, collectorFor } from "../src/collectors.ts";
import { type ConfigResult, type Profile, parseConfigDocument, type WindowConfig } from "../src/config.ts";
import { DiversityQueue } from "../src/diversity.ts";
import { AllowanceCooldown, DEFAULT_ALLOWANCE_COOLDOWN_MS, ProviderDenialLatch } from "../src/exhaustion.ts";
import { formatScore } from "../src/explain.ts";
import { parseAllowanceExhaustion } from "../src/failure.ts";
import { automaticProfiles, resolveFamilies } from "../src/families.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import { refKey } from "../src/model-ref.ts";
import { compilePolicy, metricScore } from "../src/policy.ts";
import { type RouteEnv, Router } from "../src/router.ts";
import type { QuotaScore } from "../src/selection.ts";
import { UsageService, type UsageSnapshot } from "../src/usage.ts";
import { VirtualUsageLedger } from "../src/virtual-usage.ts";
import { COLLECTING_TIERS } from "./fixtures/consumer-collectors.ts";
import {
	evaluatePolicy,
	type PolicyMember,
	remainingMetric,
	scoreQuota,
	selectCandidate,
} from "./fixtures/hand-stated.ts";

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

/** Windows a user declares for the collectorless subscription; without them it has no usage reading. */
const ULTRA_WINDOWS: WindowConfig[] = [
	{ name: "5h", kind: "rolling", durationMinutes: 300, unit: "tokens", scope: "provider", limits: 2_000_000 },
	{ name: "30d", kind: "rolling", durationMinutes: 43_200, unit: "requests", scope: "provider", limits: 2_000 },
];

const ULTRA_CONFIG: ConfigResult = {
	ok: true,
	auto: true,
	profiles: [],
	providers: { "google-ai-ultra": { windows: ULTRA_WINDOWS } },
};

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

	it("ranks collector and virtually-tracked subscriptions on one measured scale above paid API fallback", () => {
		const ledger = new VirtualUsageLedger(undefined, () => T0);
		const ultraSnap = ledger.snapshotFor({
			provider: "google-ai-ultra",
			quotaGroup: "google-ai-ultra",
			declaredWindows: ULTRA_WINDOWS,
			now: T0,
		});
		const ultraScore = scoreQuota(ULTRA_NEON, ultraSnap as UsageSnapshot, T0, true);
		expect(ultraScore).toMatchObject({ kind: "measured", score: 1, basis: "observed" });
		expect(scoreQuota(GOOGLE_API, undefined, T0, false)).toEqual(fallback);
		expect(formatScore({ quota: ultraScore })).toBe("score 1.000, limiting 5h (local)");

		// Collector-backed measured peer with higher headroom beats virtual subscription; no monopoly.
		expect(selectCandidate([measured(0.5, "observed"), measured(0.95), fallback], "balanced")).toBe(1);
		// Virtual subscription with higher headroom beats busier collector peer, and both beat paid API fallback.
		expect(selectCandidate([measured(0.3), measured(0.9, "observed"), fallback], "balanced")).toBe(1);
		expect(selectCandidate([fallback, measured(0.5, "observed")], "balanced")).toBe(1);
	});

	it("applies the same unified measured scale in policy v1 without unmeasured monopoly", () => {
		const ledger = new VirtualUsageLedger(undefined, () => T0);
		const ultraSnap = ledger.snapshotFor({
			provider: "google-ai-ultra",
			quotaGroup: "google-ai-ultra",
			declaredWindows: ULTRA_WINDOWS,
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
			basis: "observed",
		});
		expect(metricScore(remainingMetric(ultraMember, "binding", T0))).toEqual({
			kind: "measured",
			score: 1,
			window: "5h,30d",
			basis: "observed",
		});
		expect(remainingMetric(apiMember, "binding", T0)).toEqual({ kind: "unknown", reason: "usage missing" });
		// Without declared windows the only reading is an allowance clamp: one exhausted window the router inferred.
		ledger.clamp("google-ai-ultra", T0, T0 + HOUR);
		const clamped = ledger.snapshotFor({ provider: "google-ai-ultra", quotaGroup: "google-ai-ultra", now: T0 });
		expect(remainingMetric({ ...ultraMember, snapshot: clamped as UsageSnapshot }, "binding", T0)).toEqual({
			kind: "measured",
			value: 0,
			limiters: ["allowance"],
			basis: "inferred",
		});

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
		// Incumbent sonnet (0.9) is within 20% of ultra (1.0), so hysteresis keeps sonnet!
		const evaluated = evaluatePolicy(compilePolicy(profile), ordered, T0, {
			reason: "user",
			previous: refKey(SONNET),
		});
		expect(evaluated.chosen).toBe(refKey(SONNET));
		expect(evaluated.override).toBe("hysteresis");
	});
});

describe("parseAllowanceExhaustion and AllowanceCooldown", () => {
	// Each wording's whole result: the reset it states, if a valid one, and the length of the period it names.
	it.each([
		[ULTRA_MONTHLY_LIMIT, { resetAt: T0 + 12 * DAY + 4 * HOUR, periodMs: 30 * DAY }],
		[
			"429 Monthly Google AI Ultra allowance reached (resets in 5h 18m). Use a Gemini API key.",
			{ resetAt: T0 + 5 * HOUR + 18 * MINUTE, periodMs: 30 * DAY },
		],
		[
			"429 Monthly Google AI Ultra allowance reached (resets in 7m). Learn more: https://ai.dev/connect",
			{ resetAt: T0 + 7 * MINUTE, periodMs: 30 * DAY },
		],
		["429 You've reached your monthly allowance. Resets in 2d.", { resetAt: T0 + 2 * DAY, periodMs: 30 * DAY }],
		["429 You've reached today's allowance. Resets in 6h.", { resetAt: T0 + 6 * HOUR, periodMs: DAY }],
		["429 Daily quota exceeded. Resets in 6h.", { resetAt: T0 + 6 * HOUR, periodMs: DAY }],
		["429 Weekly usage limit reached. Resets in 3d.", { resetAt: T0 + 3 * DAY, periodMs: 7 * DAY }],
		["429 You've reached your 5-hour limit. Resets in 2h.", { resetAt: T0 + 2 * HOUR, periodMs: 5 * HOUR }],
		// A session names no length: the reset alone.
		["429 Session limit exceeded. Resets in 45m.", { resetAt: T0 + 45 * MINUTE }],
		[
			'Google Interactions API error (429): {"error":{"code":429,"message":"Monthly quota exceeded. Resets in 30m."}}',
			{ resetAt: T0 + 30 * MINUTE, periodMs: 30 * DAY },
		],
		// No reset, or one that cannot be right: the period alone.
		["429 Monthly Google AI Ultra allowance reached. Use a Gemini API key until then.", { periodMs: 30 * DAY }],
		["429 Monthly Google AI Ultra allowance reached (resets in 0m).", { periodMs: 30 * DAY }],
		["429 Monthly Google AI Ultra allowance reached (resets in 99d).", { periodMs: 30 * DAY }],
	])("classifies allowance exhaustion %j", (message, expected) => {
		expect(parseAllowanceExhaustion(message, T0)).toEqual(expected);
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

	// The rule of the ledger's clamp (`tests/virtual-usage-merge.test.ts`), so status and the ledger name one time.
	it("keeps the later end of a running cooldown, lets a stated reset win a tie, and follows an ended one", () => {
		let monotonic = 0;
		const cooldown = new AllowanceCooldown(() => monotonic);
		const end = T0 + DEFAULT_ALLOWANCE_COOLDOWN_MS;
		const blocking = () => cooldown.blocking("provider-a", T0 + monotonic);

		cooldown.record("provider-a", T0);
		expect(blocking()).toEqual({});
		// A stated reset at the same instant replaces the default; a default at that instant does not replace it.
		cooldown.record("provider-a", T0, end);
		expect(blocking()).toEqual({ resetAt: end });
		cooldown.record("provider-a", T0);
		expect(blocking()).toEqual({ resetAt: end });
		// An earlier reset never shortens it, in either order; a later one extends it.
		cooldown.record("provider-a", T0, T0 + MINUTE);
		expect(blocking()).toEqual({ resetAt: end });
		cooldown.record("provider-a", T0, T0 + 2 * HOUR);
		cooldown.record("provider-a", T0, T0 + HOUR);
		expect(blocking()).toEqual({ resetAt: T0 + 2 * HOUR });
		// A default cooldown that would outlast a stated reset replaces it: the group is blocked until the later end.
		monotonic = 2 * HOUR - MINUTE;
		cooldown.record("provider-a", T0 + monotonic);
		expect(blocking()).toEqual({});
		monotonic += DEFAULT_ALLOWANCE_COOLDOWN_MS - 1;
		expect(blocking()).toEqual({});
		// Once it has ended, a new one starts from nothing, however short.
		monotonic += 1;
		cooldown.record("provider-a", T0 + monotonic, T0 + monotonic + MINUTE);
		expect(blocking()).toEqual({ resetAt: T0 + monotonic + MINUTE });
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
								declaredWindows: ULTRA_WINDOWS,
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

		// Unused google-ai-ultra (1.0) outscores 50%-used anthropic (0.5), even though anthropic is earlier in chain.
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
		const apiVsMeasured: Profile = { id: "m", name: "m", strategy: "balanced", chain: [GOOGLE_API, SONNET] };
		expect((await router.route(apiVsMeasured, request, env)).model.provider).toBe("anthropic");

		// After cooldown expires, google-ai-ultra becomes primary again.
		now += 2 * HOUR;
		monotonic += 2 * HOUR;
		expect((await router.route(profile, request, env)).model.provider).toBe("google-ai-ultra");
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
		const usage = new UsageService({
			now: () => now,
			getAccessToken: async () => "synthetic",
			fetch: async () =>
				// 40% left: outside the band of an untouched google-ai-ultra, so heat cannot place a prompt on it.
				Response.json({ seven_day: { utilization: 60, resets_at: new Date(now + 7 * DAY).toISOString() } }),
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
					config: ULTRA_CONFIG,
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

		// Warm tiers & initial turn: google-ai-ultra is preferred over measured anthropic.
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
			config: { ok: true, auto: true, tierCollectors: COLLECTING_TIERS, profiles: [] },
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
			"subscription-router: cleared LOCAL provider denials, cooldowns and learned limits; provider state unchanged",
		]);

		// Portable `router:rpc:admit` here has no declared windows for google-ai-ultra, so it has no usage reading
		// and measured anthropic is admitted first, with or without dispatch heat, and during a cooldown.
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

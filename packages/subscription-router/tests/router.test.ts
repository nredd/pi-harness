import { type Api, fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import type { ChainEntry, Profile } from "../src/config.ts";
import { ExhaustionTracker } from "../src/exhaustion.ts";
import { refKey } from "../src/model-ref.ts";
import {
	ChainExhaustedError,
	formatDecision,
	hasPartialOutput,
	isoSeconds,
	isQuotaError,
	type RouteDecision,
	type RouteEnv,
	Router,
	type UsageDecider,
} from "../src/router.ts";
import { STALE_GRACE_MS } from "../src/selection.ts";
import { modelMatchesFamily, type UsageDecision, type UsageSnapshot } from "../src/usage.ts";

const T0 = 1_700_000_000_000;
const MINUTE = 60_000;

const SONNET_55: ChainEntry = { provider: "anthropic", id: "claude-sonnet-5-5" };
const TERRA: ChainEntry = { provider: "openai-codex", id: "gpt-5.6-terra", thinking: "high" };
const SONNET_5: ChainEntry = { provider: "anthropic", id: "claude-sonnet-5" };
const OPUS: ChainEntry = { provider: "anthropic", id: "claude-opus-5-5" };
const PROFILE: Profile = { id: "default", name: "Router default", chain: [SONNET_55, TERRA, SONNET_5] };

function model(entry: ChainEntry): Model<Api> {
	return { provider: entry.provider, id: entry.id, api: "test" } as unknown as Model<Api>;
}

/**
 * Usage as the router sees it: `cached` answers `decisionFor`, and `live` is
 * what a fresh read would reveal. `refresh` copies live into cached, the way a
 * real fresh read replaces the cache.
 */
function harness(options: { live?: Record<string, UsageDecision>; unknown?: string[]; stale?: boolean } = {}) {
	const clock = { now: T0 };
	const cached: Record<string, UsageDecision> = {};
	const live = options.live ?? {};
	const refreshed: string[] = [];
	const usage: UsageDecider = {
		observeResets: () => {},
		decisionFor: (m) => {
			const decision = cached[`${m.provider}/${m.id}`] ?? cached[m.provider];
			if (!decision?.block) return { block: false };
			const applies = decision.scope !== "model" || decision.families?.some((f) => modelMatchesFamily(m.id, f));
			return applies ? decision : { block: false };
		},
	};
	const tracker = new ExhaustionTracker(
		() => clock.now,
		() => clock.now - T0,
	);
	const env: RouteEnv = {
		resolve: (entry) => (options.unknown?.includes(entry.id) ? undefined : model(entry)),
		refresh: async (model) => {
			const { provider } = model;
			refreshed.push(provider);
			if (options.stale) return undefined;
			for (const [key, decision] of Object.entries(live)) {
				if (key === provider || key.startsWith(`${provider}/`)) cached[key] = decision;
			}
			return usage.decisionFor(model);
		},
	};
	return { router: new Router(usage, tracker), tracker, env, clock, cached, refreshed };
}

function request(overrides: Partial<ModelRouteRequest> = {}): ModelRouteRequest {
	return {
		model: { provider: "router", id: "default", api: "pi-virtual" } as unknown as Model<Api>,
		thinkingLevel: "medium",
		reason: "user",
		messages: [],
		...overrides,
	};
}

function failure(entry: ChainEntry, errorMessage: string): ModelRouteRequest["failed"] {
	return {
		model: model(entry),
		message: fauxAssistantMessage([], { stopReason: "error", errorMessage, timestamp: T0 }),
	};
}

const sonnetWeekly: UsageDecision = {
	block: true,
	window: "seven_day_sonnet",
	scope: "model",
	families: ["sonnet"],
	resetAt: T0 + 60 * MINUTE,
};

describe("Router.route", () => {
	it("refuses confirmation before and after a denial during refresh", async () => {
		const { router, tracker, env } = harness();
		const checking = router.confirm(
			model(SONNET_55),
			{
				...env,
				refresh: async () => {
					tracker.deny(SONNET_55.provider);
					return { block: true };
				},
			},
			undefined,
			T0,
		);
		expect(await checking).toBe(false);
		expect(await router.confirm(model(SONNET_55), env, undefined, T0)).toBe(false);
	});

	it("confirms nothing when the host supplies no evidence refresh", async () => {
		const { router, env } = harness();
		const { refresh: _refresh, ...withoutRefresh } = env;
		expect(await router.confirm(model(SONNET_55), withoutRefresh, undefined, T0)).toBe(false);
	});

	it("stops a retry if denial arrives during quota confirmation", async () => {
		const { router, tracker, env } = harness();
		const racing = {
			...env,
			refresh: async () => {
				tracker.deny(SONNET_55.provider);
				return { block: true };
			},
		};
		await expect(
			router.route(PROFILE, request({ reason: "retry", failed: failure(SONNET_55, "429: quota exceeded") }), racing),
		).rejects.toThrow("Provider route blocked.");
	});

	it("stops a repeated terminal retry without reannouncing the denial", async () => {
		const { router, tracker, env } = harness();
		tracker.deny(SONNET_55.provider);
		await expect(
			router.route(
				PROFILE,
				request({ reason: "retry", failed: failure(SONNET_55, "403: Service denied for this credential.") }),
				env,
			),
		).rejects.toThrow("Provider route blocked.");
	});
	it("does not repeat the denial diagnostic for an already blocked profile", async () => {
		const { router, env, tracker } = harness();
		tracker.deny(SONNET_55.provider);
		await expect(router.route({ ...PROFILE, chain: [SONNET_55, SONNET_5] }, request(), env)).rejects.not.toThrow(
			"explicit reset required",
		);
	});

	it("refuses terminal retries without reading usage and skips sibling models on a later route", async () => {
		const { router, env, tracker, refreshed } = harness();
		const retry = (entry: ChainEntry, text: string) =>
			router.route(PROFILE, request({ reason: "retry", failed: failure(entry, text) }), env);
		await expect(retry(SONNET_55, "403: Service access denied for this credential.")).rejects.toThrow(
			"explicit reset required",
		);
		await expect(retry(SONNET_5, "503: unavailable")).rejects.toThrow("Provider route blocked.");
		expect(refreshed).toEqual([]);
		const sameProvider = { ...PROFILE, chain: [SONNET_55, SONNET_5] };
		expect(router.admit("router/default", new Map([[PROFILE.id, sameProvider]]), env)).toEqual({
			ok: false,
			resetAt: undefined,
			wait: false,
		});
		expect(router.explain(sameProvider, env).members.map((member) => member.eligible)).toEqual([false, false]);
		const route = await router.route(
			PROFILE,
			request({ reason: "continuation", previous: { model: model(SONNET_55) } }),
			env,
		);
		expect(route.model.id).toBe(TERRA.id);
		tracker.clear();
		expect((await router.route(PROFILE, request(), env)).model.id).toBe(SONNET_55.id);
	});

	it("picks the first chain entry at user, direct, and first continuation", async () => {
		const { router, env } = harness();
		for (const reason of ["user", "direct", "continuation"] as const) {
			const route = await router.route(PROFILE, request({ reason }), env);
			expect(route.model.id, reason).toBe(SONNET_55.id);
			expect(route.thinkingLevel).toBe("medium");
		}
	});

	it("sticks with the previous model on continuation, even when it is not first", async () => {
		const { router, env } = harness();
		const route = await router.route(
			PROFILE,
			request({ reason: "continuation", previous: { model: model(TERRA), thinkingLevel: "high" } }),
			env,
		);
		expect(route).toMatchObject({ model: { id: TERRA.id }, thinkingLevel: "high" });
	});

	it("leaves a continuation's previous model once its family is marked", async () => {
		const { router, env, tracker } = harness();
		tracker.mark(model(TERRA), { block: true, window: "5h", scope: "provider", resetAt: T0 + MINUTE });
		const route = await router.route(
			PROFILE,
			request({ reason: "continuation", previous: { model: model(TERRA) } }),
			env,
		);
		expect(route.model.id).toBe(SONNET_55.id);
	});

	it("retries the same model on a 429 that a fresh usage read does not confirm", async () => {
		const { router, env, refreshed, tracker } = harness();
		const route = await router.route(
			PROFILE,
			request({ reason: "retry", failed: failure(TERRA, "429 Too Many Requests") }),
			env,
		);
		expect(route.model.id).toBe(TERRA.id);
		expect(refreshed).toEqual(["openai-codex"]);
		expect(tracker.active()).toEqual([]);
	});

	it("does not mark from a confirming read that returned no live data", async () => {
		const { router, env, tracker } = harness({
			live: { "openai-codex": { block: true, window: "5h", resetAt: T0 + MINUTE } },
			stale: true,
		});
		const route = await router.route(PROFILE, request({ reason: "retry", failed: failure(TERRA, "429") }), env);
		expect(route.model.id).toBe(TERRA.id);
		expect(tracker.active()).toEqual([]);
	});

	it("does not read usage for a non-quota retry", async () => {
		const { router, env, refreshed } = harness();
		const route = await router.route(
			PROFILE,
			request({ reason: "retry", failed: failure(SONNET_55, "overloaded_error") }),
			env,
		);
		expect(route.model.id).toBe(SONNET_55.id);
		expect(refreshed).toEqual([]);
	});

	it("advances the chain on a confirmed 429 and pins the entry's thinking level", async () => {
		const { router, env, tracker } = harness({ live: { anthropic: { ...sonnetWeekly } } });
		const route = await router.route(
			PROFILE,
			request({ reason: "retry", failed: failure(SONNET_55, "429 rate_limit_error") }),
			env,
		);
		expect(route).toMatchObject({ model: { id: TERRA.id }, thinkingLevel: "high" });
		expect(tracker.active()).toMatchObject([{ provider: "anthropic", families: ["sonnet"] }]);
	});

	it("keeps another family of the same provider eligible after a family-scoped block", async () => {
		const { router, env } = harness({ live: { anthropic: { ...sonnetWeekly } } });
		const deep: Profile = { id: "deep", name: "deep", chain: [SONNET_55, OPUS, TERRA] };
		const route = await router.route(
			deep,
			request({ reason: "retry", failed: failure(SONNET_55, "429 rate_limit_error") }),
			env,
		);
		expect(route.model.id).toBe(OPUS.id);
	});

	it("skips entries whose cached usage is already exhausted, without a network read", async () => {
		const { router, env, cached, refreshed } = harness();
		cached.anthropic = { block: true, window: "five_hour", scope: "provider", resetAt: T0 + MINUTE };
		const route = await router.route(PROFILE, request(), env);
		expect(route.model.id).toBe(TERRA.id);
		expect(refreshed).toEqual([]);
	});

	it("skips entries that are unknown or lack credentials", async () => {
		const { router, env } = harness({ unknown: [SONNET_55.id] });
		expect((await router.route(PROFILE, request(), env)).model.id).toBe(TERRA.id);
	});

	it("throws with the earliest reset when every entry is blocked", async () => {
		const { router, env, cached } = harness();
		cached.anthropic = { block: true, window: "five_hour", scope: "provider", resetAt: T0 + 90 * MINUTE };
		cached["openai-codex"] = { block: true, window: "5h", scope: "provider", resetAt: T0 + 30 * MINUTE };
		const attempt = router.route(PROFILE, request(), env);
		await expect(attempt).rejects.toBeInstanceOf(ChainExhaustedError);
		await expect(attempt).rejects.toMatchObject({ resetAt: T0 + 30 * MINUTE });
		await expect(attempt).rejects.toThrow(isoSeconds(T0 + 30 * MINUTE));
	});

	it("honors an aborted signal before routing and after a confirming read", async () => {
		const { router, env } = harness();
		const aborted = AbortSignal.abort();
		await expect(router.route(PROFILE, request({ signal: aborted }), env)).rejects.toThrow();

		const controller = new AbortController();
		const slow: RouteEnv = {
			...env,
			refresh: async () => {
				controller.abort();
				return { block: true };
			},
		};
		await expect(
			router.route(
				PROFILE,
				request({ reason: "retry", signal: controller.signal, failed: failure(SONNET_55, "429") }),
				slow,
			),
		).rejects.toThrow();
	});

	it("falls through to the first eligible entry for a retry of a model outside the chain", async () => {
		const { router, env } = harness();
		const route = await router.route(
			PROFILE,
			request({ reason: "retry", failed: failure(OPUS, "429 rate limit") }),
			env,
		);
		expect(route.model.id).toBe(SONNET_55.id);
	});
});

describe("balanced routing", () => {
	const third: ChainEntry = { provider: "third", id: "third-model" };
	const profile: Profile = { ...PROFILE, strategy: "balanced", chain: [SONNET_55, TERRA, third] };
	function balanced() {
		const h = harness();
		const snapshots: Record<string, UsageSnapshot> = {};
		const usage: UsageDecider = {
			observeResets: () => {},
			decisionFor: (entry) => h.cached[entry.provider] ?? { block: false },
			peek: (provider) => snapshots[provider],
		};
		const router = new Router(usage, h.tracker, () => T0);
		const set = (entry: ChainEntry, remaining: number) => {
			snapshots[entry.provider] = {
				provider: entry.provider,
				status: "available",
				windows: [{ name: "weekly", usedPercent: (1 - remaining) * 100, scope: "provider" }],
				retrievedAt: T0,
				expiresAt: T0 + MINUTE,
			};
		};
		return { ...h, router, snapshots, set };
	}
	it("records why each pick happened, including freshness, and skips sticky continuations", async () => {
		const { tracker, env, snapshots, set } = balanced();
		const decisions: RouteDecision[] = [];
		const usage: UsageDecider = {
			observeResets: () => {},
			decisionFor: () => ({ block: false }),
			peek: (provider) => snapshots[provider],
		};
		const router = new Router(
			usage,
			tracker,
			() => T0,
			(decision) => decisions.push(decision),
		);
		set(SONNET_55, 0.2);
		set(TERRA, 0.8);
		const old = snapshots[SONNET_55.provider];
		if (old) Object.assign(old, { status: "stale", retrievedAt: T0 - 6 * MINUTE, expiresAt: T0 });
		const route = await router.route(profile, request(), env);
		expect(route.model.id).toBe(TERRA.id);
		expect(decisions).toHaveLength(1);
		expect(decisions[0]).toMatchObject({
			at: T0,
			profile: "default",
			strategy: "balanced",
			reason: "user",
			chosen: refKey(TERRA),
			candidates: [
				{
					model: refKey(SONNET_55),
					ageMs: 6 * MINUTE,
					quota: { kind: "measured", window: "weekly", stale: 6 * MINUTE },
				},
				{ model: refKey(TERRA), ageMs: 0, quota: { kind: "measured", window: "weekly" } },
				{ model: refKey(third), quota: { kind: "fallback", reason: "usage missing" } },
			],
		});
		await router.route(profile, request({ reason: "continuation", previous: { model: model(TERRA) } }), env);
		expect(decisions).toHaveLength(1);
	});
	it("shares pure >=3-provider selection with admission and diagnostic pick", async () => {
		const { router, env, set, refreshed, tracker } = balanced();
		set(SONNET_55, 0.2);
		set(TERRA, 0.4);
		set(third, 0.8);
		const picked = router.pick(profile, env);
		expect(picked).toMatchObject({
			ok: true,
			entry: third,
			candidates: [
				{ score: { kind: "measured", window: "weekly" } },
				{ score: { kind: "measured" } },
				{ score: { kind: "measured" } },
			],
		});
		expect(router.admit("router/default", new Map([["default", profile]]), env)).toEqual({
			ok: true,
			resolvedModel: "third/third-model",
		});
		expect((await router.route(profile, request(), env)).model.id).toBe(third.id);
		expect(refreshed).toEqual([]);
		expect(tracker.active()).toEqual([]);
	});
	it("switches on new prompts only above hysteresis and preserves balanced direct/continuations", async () => {
		const { router, env, set } = balanced();
		set(TERRA, 0.5);
		set(third, 0.59);
		const previous = { model: model(TERRA), thinkingLevel: "high" as const };
		expect((await router.route(profile, request({ previous }), env)).model.id).toBe(TERRA.id);
		set(third, 0.9);
		for (const reason of ["direct", "continuation"] as const) {
			expect((await router.route(profile, request({ reason, previous }), env)).model.id).toBe(TERRA.id);
		}
		expect((await router.route(profile, request({ previous }), env)).model.id).toBe(third.id);
		expect(
			(await router.route({ ...profile, strategy: "ordered" }, request({ reason: "direct", previous }), env)).model.id,
		).toBe(SONNET_55.id);
	});
	it("retains all-unmeasured incumbent, promotes measured, leaves sticky model when unavailable or blocked", async () => {
		const { router, env, set, tracker, snapshots } = balanced();
		const previous = { model: model(third) };
		expect((await router.route(profile, request({ previous }), env)).model.id).toBe(third.id);
		set(TERRA, 0.3);
		expect((await router.route(profile, request({ previous }), env)).model.id).toBe(TERRA.id);
		set(third, 0.9);
		const stale = snapshots[third.provider];
		if (!stale) throw new Error("missing fixture snapshot");
		stale.status = "stale";
		stale.retrievedAt = T0 - STALE_GRACE_MS - 1;
		expect((await router.route(profile, request(), env)).model.id).toBe(TERRA.id);
		tracker.mark(model(third), { block: true, window: "weekly", resetAt: T0 + MINUTE });
		expect((await router.route(profile, request({ reason: "continuation", previous }), env)).model.id).toBe(TERRA.id);
		tracker.clear();
		expect(
			(
				await router.route(profile, request({ reason: "direct", previous }), {
					...env,
					resolve: (entry) => (entry.provider === third.provider ? undefined : model(entry)),
				})
			).model.id,
		).toBe(TERRA.id);
	});
	it("keeps confirmed and unconfirmed retry semantics under balancing", async () => {
		const { router, env, tracker, set, refreshed, cached } = balanced();
		set(SONNET_55, 0.2);
		set(TERRA, 0.4);
		set(third, 0.8);
		const failed = failure(SONNET_55, "429");
		expect((await router.route(profile, request({ reason: "retry", failed }), env)).model.id).toBe(SONNET_55.id);
		expect(refreshed).toEqual(["anthropic"]);
		expect(tracker.active()).toEqual([]);
		const confirmedEnv: RouteEnv = {
			...env,
			refresh: async () => {
				cached.anthropic = { block: true, window: "weekly", scope: "provider", resetAt: T0 + MINUTE };
				return cached.anthropic;
			},
		};
		expect((await router.route(profile, request({ reason: "retry", failed }), confirmedEnv)).model.id).toBe(third.id);
		expect(tracker.active()).toHaveLength(1);
	});
});

describe("ExhaustionTracker", () => {
	it("backs off 5m doubling to 60m when no reset is known, then starts over after a quiet cycle", () => {
		const { tracker, clock } = harness();
		const sonnet = model(SONNET_55);
		const durations: number[] = [];
		for (let i = 0; i < 6; i++) {
			const mark = tracker.mark(sonnet, { block: true, window: "five_hour", scope: "provider" });
			durations.push((mark.until - clock.now) / MINUTE);
			expect(mark.resetKnown).toBe(false);
			clock.now = mark.until;
		}
		expect(durations).toEqual([5, 10, 20, 40, 60, 60]);
		expect(tracker.blocking(sonnet)).toBeUndefined();
		clock.now += 61 * MINUTE;
		expect(tracker.mark(sonnet, { block: true, window: "five_hour", scope: "provider" }).until - clock.now).toBe(
			5 * MINUTE,
		);
	});

	it("uses a known future reset and ignores one already past", () => {
		const { tracker, clock } = harness();
		expect(tracker.mark(model(TERRA), { block: true, resetAt: T0 + 3 * MINUTE }).until).toBe(T0 + 3 * MINUTE);
		clock.now = T0 + 10 * MINUTE;
		const mark = tracker.mark(model(TERRA), { block: true, resetAt: T0 });
		expect(mark.resetKnown).toBe(false);
		expect(mark.until).toBeGreaterThan(clock.now);
	});
});

describe("isQuotaError", () => {
	it("matches retryable rate limits and upstream's terminal quota errors", () => {
		for (const text of [
			"429 Too Many Requests",
			"rate_limit_error",
			"insufficient_quota",
			"You exceeded your current quota exceeded",
			"subscription_sharing_usage_limit_exceeded",
			"Your credit balance is too low; check billing",
			`400 {"type":"error","error":{"type":"invalid_request_error","message":"You're out of extra usage. Add more at claude.ai/settings/usage and keep going."}}`,
		]) {
			expect(isQuotaError({ stopReason: "error", errorMessage: text }), text).toBe(true);
		}
	});

	it("ignores unrelated errors and non-error stops", () => {
		expect(isQuotaError({ stopReason: "error", errorMessage: "overloaded_error" })).toBe(false);
		expect(isQuotaError({ stopReason: "error", errorMessage: "request took 4290ms" })).toBe(false);
		expect(isQuotaError({ stopReason: "aborted", errorMessage: "429" })).toBe(false);
		expect(isQuotaError({ stopReason: "error" })).toBe(false);
	});
});

describe("hasPartialOutput", () => {
	it("counts non-empty text or thinking and any tool call as output", () => {
		const of = (...content: unknown[]) => hasPartialOutput({ content } as Parameters<typeof hasPartialOutput>[0]);
		expect(of()).toBe(false);
		expect(of({ type: "text", text: "" }, { type: "thinking", thinking: "" })).toBe(false);
		expect(of({ type: "text", text: "partial" })).toBe(true);
		expect(of({ type: "thinking", thinking: "partial" })).toBe(true);
		expect(of({ type: "toolCall", id: "t", name: "read", arguments: {} })).toBe(true);
	});
});

describe("Router.blockedBy", () => {
	it("names the window a usage block reports, or quota when it reports none", () => {
		const { router, cached } = harness();
		cached.anthropic = { block: true, window: "five_hour", resetAt: T0 + MINUTE };
		expect(router.blockedBy(SONNET_55)).toEqual({ reason: "five_hour exhausted", resetAt: T0 + MINUTE });
		cached.anthropic = { block: true };
		expect(router.blockedBy(SONNET_55)).toEqual({ reason: "quota exhausted", resetAt: undefined });
		expect(router.blockedBy(TERRA)).toBeUndefined();
	});
});

describe("formatDecision", () => {
	it("renders candidate data age, or no data for a candidate scored without a snapshot", () => {
		const text = formatDecision({
			at: Date.UTC(2026, 8, 30, 18, 50, 3, 500),
			profile: "default",
			strategy: "ordered",
			reason: "user",
			chosen: refKey(SONNET_55),
			candidates: [
				{ model: refKey(SONNET_55), quota: { kind: "fallback", reason: "usage missing" }, ageMs: 3 * MINUTE + 59_000 },
				{ model: refKey(TERRA), quota: { kind: "fallback", reason: "usage missing" } },
			],
			blocked: [{ model: refKey(SONNET_5), reason: "5h exhausted" }],
		});
		expect(text.split("\n")).toEqual([
			"2026-09-30T18:50:03Z router/default user -> anthropic/claude-sonnet-5-5 (ordered)",
			"    anthropic/claude-sonnet-5-5: fallback: usage missing, data 3m old",
			"    openai-codex/gpt-5.6-terra: fallback: usage missing, no data",
			"    anthropic/claude-sonnet-5: 5h exhausted",
		]);
	});
});

describe("Router.admit", () => {
	const profiles = new Map([["default", PROFILE]]);

	it("admits a router profile with its current pick", () => {
		const { router, env } = harness();
		expect(router.admit("router/default", profiles, env)).toEqual({
			ok: true,
			resolvedModel: "anthropic/claude-sonnet-5-5",
		});
	});

	it("refuses a router profile only when a quota block leaves nothing eligible", () => {
		const { router, env, cached } = harness({ unknown: [TERRA.id] });
		cached.anthropic = { block: true, window: "5h", resetAt: T0 + MINUTE };
		expect(router.admit("router/default", profiles, env)).toEqual({ ok: false, resetAt: T0 + MINUTE, wait: true });
	});

	it("tells the caller to fail now when the profile's policy is fail", () => {
		const { router, env, cached } = harness({ unknown: [TERRA.id] });
		cached.anthropic = { block: true, window: "5h", resetAt: T0 + MINUTE };
		const failing = new Map([["default", { ...PROFILE, exhaustion: { policy: "fail" as const } }]]);
		expect(router.admit("router/default", failing, env)).toEqual({ ok: false, resetAt: T0 + MINUTE, wait: false });
	});

	it("tells the caller to fail when the reset is beyond maxWaitMs or unknown", () => {
		vi.useFakeTimers({ now: T0 });
		try {
			const { router, env, cached } = harness({ unknown: [TERRA.id] });
			const capped = new Map([["default", { ...PROFILE, exhaustion: { policy: "wait" as const, maxWaitMs: MINUTE } }]]);
			cached.anthropic = { block: true, window: "5h", resetAt: T0 + MINUTE };
			expect(router.admit("router/default", capped, env)).toMatchObject({ ok: false, wait: true });
			cached.anthropic = { block: true, window: "5h", resetAt: T0 + 2 * MINUTE };
			expect(router.admit("router/default", capped, env)).toMatchObject({ ok: false, wait: false });
			cached.anthropic = { block: true, window: "5h" };
			expect(router.admit("router/default", profiles, env)).toMatchObject({ ok: false, wait: false });
		} finally {
			vi.useRealTimers();
		}
	});

	it("admits a profile that is unusable only for config or credential reasons", () => {
		const { router, env } = harness({ unknown: [SONNET_55.id, TERRA.id, SONNET_5.id] });
		expect(router.admit("router/default", profiles, env)).toEqual({ ok: true });
	});

	it("refuses a blocked physical model and admits unknown refs", () => {
		const { router, env, cached } = harness();
		cached["openai-codex"] = { block: true, window: "5h", resetAt: T0 + MINUTE };
		expect(router.admit("openai-codex/gpt-5.6-terra", profiles, env)).toEqual({
			ok: false,
			resetAt: T0 + MINUTE,
			wait: true,
		});
		expect(router.admit("anthropic/claude-opus-5-5", profiles, env)).toEqual({
			ok: true,
			resolvedModel: "anthropic/claude-opus-5-5",
		});
		expect(router.admit("router/missing", profiles, env)).toEqual({ ok: true });
		expect(router.admit("garbage", profiles, env)).toEqual({ ok: true });
	});
});

describe("isoSeconds", () => {
	it("drops milliseconds so errors never carry a bare 500/502/503", () => {
		expect(isoSeconds(Date.UTC(2026, 8, 30, 18, 50, 3, 500))).toBe("2026-09-30T18:50:03Z");
		const error = new ChainExhaustedError("default", [], Date.UTC(2026, 8, 30, 18, 50, 3, 503));
		expect(error.message).not.toMatch(/50[023]/);
	});

	it("says an exhausted chain resets at an unknown time when no reset is known", () => {
		const error = new ChainExhaustedError(
			"default",
			[{ entry: SONNET_55, reason: "quota exhausted", quota: true }],
			undefined,
		);
		expect(error.message).toBe(
			"router/default: every model is unavailable (anthropic/claude-sonnet-5-5: quota exhausted). Earliest reset an unknown time.",
		);
	});
});

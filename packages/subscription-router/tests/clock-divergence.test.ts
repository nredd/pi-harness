/** Every admission path that reads a collected reset anchor treats a diverged anchor as unverified (#1447). */
import { expect, it } from "vitest";
import type { Profile } from "../src/config.ts";
import { ExhaustionTracker } from "../src/exhaustion.ts";
import { type RouteEnv, Router } from "../src/router.ts";
import { COLLECTOR_RESET, type RegistryContext, UsageService } from "../src/usage.ts";

const T0 = 1_700_000_000_000;
const MINUTE = 60_000;
const RESET = T0 + 30 * MINUTE;
const SONNET = { provider: "anthropic", id: "claude-sonnet-5" };
const ctx = {} as RegistryContext;

/** An exhausted Sonnet window whose wall and monotonic clocks are moved independently. */
async function setup() {
	const clocks = { wall: T0, elapsed: 0, reads: 0, used: 100 };
	const usage = new UsageService({
		fetch: async () => {
			clocks.reads++;
			return Response.json({ five_hour: { utilization: clocks.used, resets_at: new Date(RESET).toISOString() } });
		},
		now: () => clocks.wall,
		monotonicNow: () => clocks.elapsed,
		getAccessToken: async () => "synthetic",
	});
	const tracker = new ExhaustionTracker(
		() => clocks.wall,
		() => clocks.elapsed,
	);
	const router = new Router(usage, tracker, () => clocks.wall);
	const snapshot = await usage.get(ctx, SONNET.provider);
	const decision = usage.decisionFor(SONNET, snapshot);
	const env: RouteEnv = {
		resolve: (entry) => ({ ...entry }) as never,
		refresh: async () => decision,
	};
	/** A suspend the monotonic clock missed: wall time moves, elapsed time does not. */
	const suspend = (ms: number) => {
		clocks.wall += ms;
	};
	return { clocks, usage, tracker, router, snapshot, decision, env, suspend };
}

it("keeps a ticking clock verified on every path", async () => {
	const { clocks, usage, tracker, router, snapshot, decision, env } = await setup();
	expect(decision).toMatchObject({ block: true, resetAt: RESET });
	clocks.wall += 4 * MINUTE;
	clocks.elapsed += 4 * MINUTE;
	expect(usage.decisionFor(SONNET, snapshot)).toMatchObject({ block: true, resetAt: RESET });
	expect(usage.needsRevalidation(SONNET.provider)).toBe(false);
	expect(usage.peek(SONNET.provider)).toBe(snapshot);
	expect(await router.confirm(SONNET as never, env, undefined, T0)).toBe(true);
	expect(tracker.blocking(SONNET)).toMatchObject({ resetKnown: true, until: RESET });
});

it("fails cached admission open on a diverged anchor, including an explicit snapshot", async () => {
	const { usage, router, snapshot, suspend } = await setup();
	suspend(10 * MINUTE);
	expect(usage.decisionFor(SONNET, snapshot)).toEqual({ block: false });
	expect(usage.decisionFor(SONNET)).toEqual({ block: false });
	expect(router.blockedBy(SONNET)).toBeUndefined();
	const profile: Profile = { id: "solo", name: "Solo", chain: [SONNET] };
	const env: RouteEnv = { resolve: (entry) => ({ ...entry }) as never, refresh: async () => undefined };
	expect(router.admit("router/solo", new Map([[profile.id, profile]]), env)).toEqual({
		ok: true,
		resolvedModel: "anthropic/claude-sonnet-5",
	});
});

it("never records a confirmation from a diverged anchor", async () => {
	const { tracker, router, decision, env, suspend } = await setup();
	suspend(-10 * MINUTE);
	expect(tracker.record(SONNET, decision)).toBeUndefined();
	expect(await router.confirm(SONNET as never, env, undefined, T0)).toBe(false);
	expect(tracker.active()).toEqual([]);
});

it("retains confirmed marks after divergence until a fresh matching reading", async () => {
	const { tracker, router, usage, decision, env, suspend } = await setup();
	expect(await router.confirm(SONNET as never, env, undefined, T0)).toBe(true);
	// An overlapping model-scoped mark sharing the same anchor (the spread drops the symbol).
	const scoped = { ...decision, scope: "model" as const, families: ["sonnet"] };
	tracker.mark(SONNET, Object.defineProperty(scoped, COLLECTOR_RESET, { value: decision[COLLECTOR_RESET] }));
	expect(tracker.active()).toHaveLength(2);
	suspend(5 * MINUTE);
	expect(tracker.blocking(SONNET)).toBeDefined();
	expect(tracker.active()).toHaveLength(2);
	suspend(-5 * MINUTE);
	expect(tracker.blocking(SONNET)).toBeDefined();
	expect(router.admit("anthropic/claude-sonnet-5", new Map(), env).ok).toBe(false);
	const fresh = await usage.get(ctx, SONNET.provider, { revalidate: true });
	const window = fresh.windows[0] as (typeof fresh.windows)[number];
	tracker.revalidate({ ...fresh, provider: "other" });
	tracker.revalidate({ ...fresh, windows: [{ ...window, scope: "model", families: ["other"] }] });
	expect(tracker.active()).toHaveLength(2);
	tracker.revalidate(fresh);
	expect(tracker.active()).toHaveLength(1);
	tracker.revalidate({ ...fresh, windows: [{ ...window, scope: "model", families: ["sonnet"] }] });
	expect(tracker.active()).toEqual([]);
});

it("retains an unrelated fresh no-reset block when another reset diverges", async () => {
	let wall = T0;
	const usage = new UsageService({
		fetch: async () =>
			Response.json({
				five_hour: { utilization: 20, resets_at: new Date(RESET).toISOString() },
				seven_day: { utilization: 100, resets_at: null },
			}),
		now: () => wall,
		monotonicNow: () => 0,
		getAccessToken: async () => "synthetic",
	});
	await usage.get(ctx, SONNET.provider);
	wall += MINUTE;
	expect(usage.needsRevalidation(SONNET.provider)).toBe(true);
	expect(usage.decisionFor(SONNET)).toMatchObject({ block: true, window: "seven_day" });
});

it("documents the indistinguishable cancelling rollback and suspend", async () => {
	const { clocks, usage, tracker, router, env } = await setup();
	expect(await router.confirm(SONNET as never, env, undefined, T0)).toBe(true);
	// 35 minutes real time: 25 awake minutes, a ten-minute rollback, then ten minutes asleep.
	// There is no router observation between the rollback and suspend.
	clocks.wall += 25 * MINUTE;
	clocks.elapsed += 25 * MINUTE;
	// Both clocks look identical to an ordinary 25-minute interval, so expiry cannot be established.
	expect(usage.needsRevalidation(SONNET.provider)).toBe(false);
	expect(tracker.blocking(SONNET)).toMatchObject({ until: RESET });
});

it("revalidates a diverged cached reading on the next read instead of reusing it", async () => {
	const { clocks, usage, snapshot, suspend } = await setup();
	expect(await usage.get(ctx, SONNET.provider)).toBe(snapshot);
	expect(clocks.reads).toBe(1);
	suspend(MINUTE);
	expect(usage.needsRevalidation(SONNET.provider)).toBe(true);
	expect(usage.needsRevalidation("openai-codex")).toBe(false);
	const revalidated = await usage.get(ctx, SONNET.provider);
	expect(clocks.reads).toBe(2);
	expect(revalidated).not.toBe(snapshot);
	expect(usage.needsRevalidation(SONNET.provider)).toBe(false);
	// The new anchor starts from the current clocks, so the provider's timestamp blocks again.
	expect(usage.decisionFor(SONNET)).toMatchObject({ block: true, resetAt: RESET });
	expect(usage.decisionFor(SONNET)[COLLECTOR_RESET]).toBeDefined();
});

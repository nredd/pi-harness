/** Every admission path that reads a collected reset anchor treats a diverged anchor as unverified (#1447). */
import { expect, it } from "vitest";
import type { Profile } from "../src/config.ts";
import { ProviderDenialLatch } from "../src/exhaustion.ts";
import { type RouteEnv, Router } from "../src/router.ts";
import { type RegistryContext, UsageService } from "../src/usage.ts";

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
	const router = new Router(usage, new ProviderDenialLatch(), () => clocks.wall);
	const snapshot = await usage.get(ctx, SONNET.provider);
	const decision = usage.decisionFor(SONNET, snapshot);
	const env: RouteEnv = {
		resolve: (entry) => ({ ...entry }) as never,
	};
	/** A suspend the monotonic clock missed: wall time moves, elapsed time does not. */
	const suspend = (ms: number) => {
		clocks.wall += ms;
	};
	return { clocks, usage, router, snapshot, decision, env, suspend };
}

it("keeps a ticking clock verified across cached reads and routing", async () => {
	const { clocks, usage, router, snapshot, decision } = await setup();
	expect(decision).toMatchObject({ block: true, resetAt: RESET });
	clocks.wall += 4 * MINUTE;
	clocks.elapsed += 4 * MINUTE;
	expect(usage.decisionFor(SONNET, snapshot)).toMatchObject({ block: true, resetAt: RESET });
	expect(usage.needsRevalidation(SONNET.provider)).toBe(false);
	expect(usage.peek(SONNET.provider)).toBe(snapshot);
	expect(router.blockedBy(SONNET)).toMatchObject({ resetAt: RESET });
});

it("fails cached admission open on a diverged anchor, including an explicit snapshot", async () => {
	const { usage, router, snapshot, env, suspend } = await setup();
	suspend(10 * MINUTE);
	expect(usage.decisionFor(SONNET, snapshot)).toEqual({ block: false });
	expect(usage.decisionFor(SONNET)).toEqual({ block: false });
	expect(router.blockedBy(SONNET)).toBeUndefined();
	const profile: Profile = { id: "solo", name: "Solo", chain: [SONNET] };
	expect(router.admit("router/solo", new Map([[profile.id, profile]]), env)).toEqual({
		ok: true,
		resolvedModel: "anthropic/claude-sonnet-5",
	});
});

it("keeps an unrelated fresh no-reset window blocking when another window diverges", async () => {
	const clocks = { wall: T0, elapsed: 0 };
	const usage = new UsageService({
		fetch: async () =>
			Response.json({
				five_hour: { utilization: 100, resets_at: new Date(RESET).toISOString() },
				seven_day_sonnet: { utilization: 100 },
			}),
		now: () => clocks.wall,
		monotonicNow: () => clocks.elapsed,
		getAccessToken: async () => "synthetic",
	});
	await usage.get(ctx, SONNET.provider);
	clocks.wall += 2 * MINUTE;
	expect(usage.needsRevalidation(SONNET.provider)).toBe(true);
	expect(usage.decisionFor(SONNET)).toMatchObject({ block: true, window: "seven_day_sonnet" });
});

it("forces a fresh read on get when a cached anchor diverged", async () => {
	const { clocks, usage, snapshot, suspend } = await setup();
	suspend(2 * MINUTE);
	expect(usage.needsRevalidation(SONNET.provider)).toBe(true);
	expect(usage.needsRevalidation("openai-codex")).toBe(false);
	const revalidated = await usage.get(ctx, SONNET.provider);
	expect(clocks.reads).toBe(2);
	expect(revalidated).not.toBe(snapshot);
	expect(usage.needsRevalidation(SONNET.provider)).toBe(false);
	expect(usage.decisionFor(SONNET)).toMatchObject({ block: true, resetAt: RESET });
});

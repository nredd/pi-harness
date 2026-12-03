import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import type { ChainEntry } from "../src/config.ts";
import { ExhaustionTracker } from "../src/exhaustion.ts";
import { refKey } from "../src/model-ref.ts";
import { type RouteEnv, Router } from "../src/router.ts";
import { UsageService } from "../src/usage.ts";

const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;
const SONNET: ChainEntry = { provider: "anthropic", id: "claude-sonnet-5-5" };
const ctx = {} as never;

function model(entry: ChainEntry): Model<Api> {
	return { provider: entry.provider, id: entry.id, api: "test" } as unknown as Model<Api>;
}

describe("overlapping resets", () => {
	it.each(["cached", "confirmed", "both"] as const)(
		"expires overlapping %s resets hidden behind an earlier block",
		async (source) => {
			let wall = T0;
			let elapsed = 0;
			let utilization = 100;
			const usage = new UsageService({
				fetch: async () =>
					Response.json({
						five_hour: { utilization, resets_at: new Date(T0 + 4 * HOUR).toISOString() },
						seven_day_sonnet: { utilization: 100, resets_at: new Date(T0 + 2 * HOUR).toISOString() },
					}),
				now: () => wall,
				monotonicNow: () => elapsed,
				getAccessToken: async () => "synthetic",
			});
			const router = new Router(
				usage,
				new ExhaustionTracker(
					() => wall,
					() => elapsed,
				),
				() => wall,
			);
			const env: RouteEnv = {
				resolve: model,
				refresh: async (target, signal, notBefore) =>
					usage.decisionFor(target, await usage.get(ctx, target.provider, { fresh: true, signal, notBefore })),
			};
			const admit = () => router.admit(refKey(SONNET), new Map(), env);
			await usage.get(ctx, SONNET.provider);
			if (source !== "cached") {
				expect(await router.confirm(model(SONNET), env, undefined, T0)).toBe(true);
				wall += 1;
				elapsed += 1;
				utilization = 50;
				await usage.get(ctx, SONNET.provider, { force: true });
				if (source === "confirmed") {
					expect(await router.confirm(model(SONNET), env, undefined, wall)).toBe(true);
					usage.invalidate(SONNET.provider);
				}
			}
			wall = T0 + 3 * HOUR;
			expect(admit()).toEqual({ ok: false, resetAt: T0 + 4 * HOUR, wait: true });
			wall = T0;
			elapsed += HOUR;
			expect(admit()).toEqual({ ok: true, resolvedModel: refKey(SONNET) });
		},
	);
});

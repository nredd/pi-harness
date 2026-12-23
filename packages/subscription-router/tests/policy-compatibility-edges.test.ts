/**
 * Extended receipts generated against immutable pre-calculus base 1e93038c, not the new compiler. The third receipt
 * (settle recovery) asserted the `SettleRecovery` class that cut R1 (#1720) removed. The original snapshot is archived
 * at `3a0df3a9`; the current snapshot differs because approved cuts removed obsolete entries. Do not regenerate it.
 */
import { type Api, fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.ts";
import { ProviderDenialLatch } from "../src/exhaustion.ts";
import { formatDecision } from "../src/explain.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import { type RouteDecision, Router } from "../src/router.ts";
import { CachedUsage, Clock } from "./fixtures/router.ts";

const STATES = [
	"hysteresis-below",
	"hysteresis-equal",
	"hysteresis-above",
	"roundoff-clamp",
	"roundoff-tiny",
	"missing-reset",
	"missing-duration",
	"reset-equal",
	"reset-past",
	"grace-before",
	"grace-equal",
	"grace-after",
	"stale-unlimited",
	"family-overlap",
	"all-blocked",
	"partial-retry",
	"nonquota-retry",
	"cancelled",
	"cancelled-confirmation",
	"no-credentials",
] as const;

it("preserves boundary route, full status, decision JSON/text, confirmation and wake receipts", async () => {
	const results = [];
	for (const strategy of [undefined, "ordered", "balanced"] as const)
		for (const state of STATES) {
			const profile = parseConfig({
				profiles: {
					edges: {
						strategy,
						chain: [{ model: "a/sonnet", thinking: "high" }, { model: "b/terra" }, { model: "a/opus" }],
						exhaustionPolicy: "wait",
						maxWaitMinutes: 90,
					},
				},
			})[0];
			if (!profile) throw new Error("fixture profile missing");
			const clock = new Clock();
			const usage = new CachedUsage(clock);
			const tracker = new ProviderDenialLatch();
			usage.set("a", 50);
			usage.set("b", 40);
			const a = usage.peek("a");
			const b = usage.peek("b");
			if (!a?.windows[0] || !b?.windows[0]) throw new Error("fixture windows missing");
			if (state === "hysteresis-below") b.windows[0].usedPercent = 40.000001;
			if (state === "hysteresis-above") b.windows[0].usedPercent = 39.999999;
			if (state === "roundoff-clamp") {
				a.windows[0].usedPercent = 99.99;
				b.windows[0].usedPercent = 99.988;
				a.windows[0].resetAt = b.windows[0].resetAt = clock.now() + 1;
			}
			if (state === "roundoff-tiny") {
				a.windows[0].usedPercent = 99.9999999999999;
				b.windows[0].usedPercent = 99.9999999999998;
			}
			if (state === "missing-reset") {
				delete a.windows[0].resetAt;
				delete b.windows[0].resetAt;
			}
			if (state === "missing-duration") {
				delete a.windows[0].durationMs;
				delete b.windows[0].durationMs;
			}
			if (state === "reset-equal" || state === "reset-past")
				a.windows[0].resetAt = clock.now() - (state === "reset-past" ? 1 : 0);
			if (state.startsWith("grace-")) {
				a.status = "stale";
				a.retrievedAt -= 900_000 + (state === "grace-before" ? -1 : state === "grace-after" ? 1 : 0);
				a.windows[0].usedPercent = 1;
			}
			if (state === "stale-unlimited") {
				a.status = "stale";
				a.windows = [];
				a.credits = { available: true, unlimited: true };
			}
			if (state === "family-overlap")
				a.windows.push(
					{
						name: "sonnet-weekly",
						scope: "model",
						families: ["sonnet"],
						usedPercent: 100,
						resetAt: clock.now() + 120_000,
					},
					{ name: "opus-weekly", scope: "model", families: ["opus"], usedPercent: 60 },
				);
			if (state === "all-blocked") {
				const active = a.windows[0];
				if (!active) throw new Error("fixture window missing");
				active.usedPercent = b.windows[0].usedPercent = 100;
				a.windows.push({ name: "later", scope: "provider", usedPercent: 100, resetAt: clock.now() + 7_200_000 });
			}
			const controller = new AbortController();
			if (state === "cancelled") controller.abort(new Error("synthetic cancellation"));
			if (["partial-retry", "cancelled-confirmation"].includes(state))
				usage.onRefresh = (provider) => {
					usage.set(provider, 100);
					if (state === "cancelled-confirmation") controller.abort(new Error("synthetic cancellation"));
				};
			const entries: unknown[] = [];
			const notifications: string[] = [];
			const recording = createRecordingPi({
				overrides: {
					registerVirtualModel: vi.fn(),
					appendEntry: (type, data) => {
						entries.push({ type, data });
					},
				},
			});
			await createSubscriptionRouter({ config: { ok: true, profiles: [profile] }, usage, tracker, now: clock.now })(
				recording.pi,
			);
			const registration = vi.mocked(recording.pi.registerVirtualModel).mock.calls[0]?.[0];
			const command = recording.commands.get("router");
			const model = (provider: string, id: string): Model<Api> =>
				({ provider, id, api: "test" }) as unknown as Model<Api>;
			const ctx = {
				scopedModels: [],
				sessionManager: {},
				modelRegistry: {
					find: (provider: string, id: string) => (state === "no-credentials" ? undefined : model(provider, id)),
					hasConfiguredAuth: () => true,
				},
				ui: { notify: (message: string) => notifications.push(message) },
			} as unknown as ExtensionCommandContext;
			const retry = state.endsWith("retry") || state === "cancelled-confirmation";
			const request: ModelRouteRequest = {
				model: model("router", "edges"),
				thinkingLevel: "low",
				reason: retry ? "retry" : "user",
				messages: [],
				previous: { model: model("a", "sonnet") },
				signal: controller.signal,
				failed: {
					model: model("a", "sonnet"),
					message: fauxAssistantMessage(state === "partial-retry" ? "visible partial" : [], {
						stopReason: "error",
						errorMessage: state === "nonquota-retry" ? "overloaded" : "429",
						timestamp: clock.now(),
					}),
				},
			};
			let route: unknown;
			try {
				route = await registration?.route(request, ctx);
			} catch (error) {
				route = { name: (error as Error).name, message: (error as Error).message };
			}
			await command?.handler("status", ctx);
			const status = notifications.map((text) => {
				const start = text.indexOf("router/edges");
				expect(start).toBeGreaterThan(0);
				const providerRows = text
					.slice(0, start)
					.trim()
					.replace(/resets [^,;\n]+/g, "resets <time>");
				if (state === "hysteresis-below") {
					expect(providerRows).toBe("a: weekly 50% used, resets <time>\nb: weekly 40% used, resets <time>");
				} else if (state === "grace-before") {
					expect(providerRows).toBe("a: usage stale: not available\nb: weekly 40% used, resets <time>");
				} else {
					expect(providerRows).toMatch(/^a: .+\nb: .+$/);
				}
				return text.slice(start);
			});
			const router = new Router(usage, tracker, clock.now);
			const admission = router.admit("router/edges", new Map([["edges", profile]]), {
				resolve: (entry) => ctx.modelRegistry.find(entry.provider, entry.id),
			});
			results.push({
				strategy,
				state,
				route,
				entries,
				decisionText: entries.flatMap((entry) => {
					const record = entry as { data: RouteDecision };
					return [formatDecision(record.data)];
				}),
				status,
				reads: usage.reads.map(({ provider, options }) => ({
					provider,
					fresh: options.fresh,
					notBefore: options.notBefore,
					aborted: options.signal?.aborted,
				})),
				admission,
			});
		}
	expect(JSON.stringify(results, null, 2)).toMatchSnapshot();
});

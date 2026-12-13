/**
 * Overlapping exact-snapshot confirmation receipts, generated against immutable pre-calculus base 1e93038c and kept
 * verbatim from `3a0df3a9`. The other two tests of the original file (boundary receipts through the extension, and
 * settle recovery) assert behavior #1720 retired and are archived at `3a0df3a9`; their snapshot entries stay in the
 * byte-identical snapshot file as obsolete entries, so its sha256 is unchanged. Do not update the snapshot.
 */
import { type Api, fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.ts";
import { ExhaustionTracker } from "../src/exhaustion.ts";
import { formatDecision, type RouteDecision, Router } from "../src/router.ts";
import { UsageService } from "../src/usage.ts";

it("preserves overlapping exact-snapshot confirmations in both completion orders", async () => {
	const results = [];
	for (const strategy of [undefined, "ordered", "balanced"] as const)
		for (const newerFirst of [false, true]) {
			const profile = parseConfig({
				profiles: { race: { strategy, chain: [{ model: "anthropic/sonnet" }, { model: "other/terra" }] } },
			})[0];
			if (!profile) throw new Error("fixture profile missing");
			let now = 1_700_000_000_000;
			const pending: ((value: Response) => void)[] = [];
			const usage = new UsageService({
				now: () => now,
				monotonicNow: () => now - 1_700_000_000_000,
				getAccessToken: async () => "synthetic",
				fetch: async () => new Promise<Response>((resolve) => pending.push(resolve)),
			});
			const tracker = new ExhaustionTracker(() => now);
			const decisions: RouteDecision[] = [];
			const router = new Router(
				usage,
				tracker,
				() => now,
				(decision) => decisions.push(decision),
			);
			const physical = { provider: "anthropic", id: "sonnet", api: "test" } as unknown as Model<Api>;
			const env = {
				resolve: (entry: { provider: string; id: string }) => ({ ...entry, api: "test" }) as unknown as Model<Api>,
				refresh: async (m: Model<Api>, signal: AbortSignal | undefined, notBefore: number) => {
					const snapshot = await usage.get({} as never, m.provider, { fresh: true, signal, notBefore });
					return snapshot.status === "available" && snapshot.retrievedAt >= notBefore
						? usage.decisionFor(m, snapshot)
						: undefined;
				},
			};
			const request = (): ModelRouteRequest => ({
				model: physical,
				reason: "retry",
				thinkingLevel: "off",
				messages: [],
				failed: {
					model: physical,
					message: fauxAssistantMessage([], { stopReason: "error", errorMessage: "429", timestamp: now }),
				},
			});
			const early = router.route(profile, request(), env);
			await vi.waitFor(() => expect(pending).toHaveLength(1));
			now++;
			const late = router.route(profile, request(), env);
			await vi.waitFor(() => expect(pending).toHaveLength(2));
			const response = (used: number) =>
				new Response(
					JSON.stringify({ five_hour: { utilization: used, resets_at: new Date(now + 60_000).toISOString() } }),
				);
			if (newerFirst) {
				pending[1]?.(response(100));
				await late;
				pending[0]?.(response(1));
			} else {
				pending[0]?.(response(1));
				pending[1]?.(response(100));
			}
			const routes = await Promise.all([early, late]);
			results.push({
				strategy,
				newerFirst,
				routes,
				reads: pending.length,
				decisions,
				text: decisions.map(formatDecision),
				blocks: tracker.active(),
				cached: usage.peek("anthropic"),
				admission: router.admit("router/race", new Map([["race", profile]]), env),
			});
		}
	expect(JSON.stringify(results, null, 2)).toMatchSnapshot();
});

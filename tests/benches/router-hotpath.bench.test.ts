import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type { Profile } from "../../packages/subscription-router/src/config.ts";
import { ProviderDenialLatch } from "../../packages/subscription-router/src/exhaustion.ts";
import { type RouteEnv, Router } from "../../packages/subscription-router/src/router.ts";
import { recordBench } from "./bench-record.ts";

function fakeModel(provider: string, id: string): Model<Api> {
	return { provider, id, api: "anthropic-messages", name: id } as unknown as Model<Api>;
}

describe("subscription-router hot-path deterministic benchmarks", () => {
	it("executes 1,000 cached route and @tier admit calls with zero network reads and deduplicated decisions", async () => {
		const start = performance.now();
		const networkGet = vi.fn(() => {
			throw new Error("Hot path must never trigger network reads");
		});
		const usage = {
			decisionFor: () => ({ block: false }),
			peek: () => ({
				provider: "anthropic",
				status: "available" as const,
				windows: [
					{
						name: "5h",
						usedPercent: 20,
						remainingPercent: 80,
						scope: "provider" as const,
						resetAt: 2_000_000_000_000,
					},
				],
				retrievedAt: 1_700_000_000_000,
				expiresAt: 1_700_000_300_000,
			}),
			get: networkGet,
		};

		const persistedByProfile = new Map<string, string>();
		let persistedEntries = 0;
		const router = new Router(
			usage,
			new ProviderDenialLatch(),
			() => 1_700_000_001_000,
			(decision) => {
				if (persistedByProfile.get(decision.profile) === decision.chosen) return;
				persistedByProfile.set(decision.profile, decision.chosen);
				persistedEntries++;
			},
		);

		const deepProfile: Profile = {
			id: "deep",
			name: "Router deep",
			strategy: "balanced",
			exhaustion: { policy: "wait" },
			chain: [
				{ provider: "anthropic", id: "claude-opus-5-5" },
				{ provider: "openai-codex", id: "gpt-6.2-sol" },
			],
		};
		const profiles = new Map<string, Profile>([["deep", deepProfile]]);
		const env: RouteEnv = {
			resolve: (entry) => fakeModel(entry.provider, entry.id),
		};

		const virtualModel = fakeModel("router", "deep");
		let resolvedTierCount = 0;
		for (let i = 0; i < 1_000; i++) {
			const route = await router.route(
				deepProfile,
				{ model: virtualModel, messages: [], reason: "user", thinkingLevel: "medium" },
				env,
			);
			expect(route.model.provider).toBe("anthropic");
			const admission = router.admit("@deep", profiles, env);
			expect(admission.ok).toBe(true);
			if (admission.resolvedModel === "anthropic/claude-opus-5-5") resolvedTierCount++;
		}

		expect(networkGet).toHaveBeenCalledTimes(0);
		expect(resolvedTierCount).toBe(1_000);
		expect(persistedEntries).toBe(1);

		recordBench({
			suite: "subscription-router",
			case: "hotpath-route-and-admit",
			metrics: {
				hotPathCalls: 1_000,
				networkCalls: networkGet.mock.calls.length,
				tierShorthandHits: resolvedTierCount,
				persistedDecisions: persistedEntries,
			},
			elapsedMs: performance.now() - start,
		});
	});
});

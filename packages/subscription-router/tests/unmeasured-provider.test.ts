/** A subscription no collector measures has no usage reading until the user declares its windows (#1862). */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { CONFIG_FILE, loadConfig } from "../src/config.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import { type UsageBucket, VirtualUsageLedger, type VirtualUsagePersisted } from "../src/virtual-usage.ts";
import { CONSUMER_COLLECTORS } from "./fixtures/consumer-collectors.ts";
import { CachedUsage, Clock } from "./fixtures/router.ts";

const ULTRA = { provider: "google-ai-ultra", id: "gemini-4-neon" };
const SONNET = { provider: "anthropic", id: "claude-sonnet-5-5" };
/** A pay-per-token key: never a subscription, so it never has a usage reading either. */
const API_KEY = { provider: "google", id: "gemini-4-neon" };
const ALLOWANCE = "429 You have reached your monthly allowance. Resets in 2h.";

/** A real extension over a config file on disk, with the unmeasured subscription first in two of three chains. */
async function router(providers?: Record<string, unknown>) {
	const dir = makeTestTempDir("router-unmeasured-", onTestFinished);
	const chainOf = (...entries: (typeof ULTRA)[]) =>
		entries.map((entry) => ({ model: `${entry.provider}/${entry.id}` }));
	const chain = chainOf(ULTRA, API_KEY, SONNET);
	await writeFile(
		join(dir, CONFIG_FILE),
		JSON.stringify({
			auto: true,
			...(providers ? { providers } : {}),
			profiles: {
				legacy: { consumerCollectors: CONSUMER_COLLECTORS, strategy: "balanced", chain },
				policy: { chain, policy: { version: 1, kind: "diversity-balanced" } },
				keyfirst: { strategy: "balanced", chain: chainOf(API_KEY, ULTRA, SONNET) },
			},
		}),
	);
	const config = await loadConfig(dir);
	let saved: VirtualUsagePersisted | undefined;
	const store = {
		load: () => undefined,
		save: (state: VirtualUsagePersisted) => {
			saved = state;
		},
	};
	const clock = new Clock();
	const usage = new CachedUsage(clock);
	const { pi, commands, handlers } = createRecordingPi({ overrides: { registerVirtualModel: vi.fn() } });
	await createSubscriptionRouter({
		config,
		usage,
		virtualUsage: new VirtualUsageLedger(store, clock.now),
		now: clock.now,
	})(pi);
	const models = [ULTRA, API_KEY, SONNET].map((entry) => ({ ...entry, api: "test" }) as unknown as Model<Api>);
	const notify = vi.fn();
	const ctx = {
		scopedModels: [],
		ui: { notify },
		modelRegistry: {
			getAvailable: () => models,
			find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
			hasConfiguredAuth: () => true,
			isUsingOAuth: (model: Model<Api>) => model.provider !== API_KEY.provider,
			getProvider: (provider: string) =>
				provider === API_KEY.provider ? undefined : { auth: { oauth: { isSubscription: true } } },
		},
	} as unknown as ExtensionCommandContext;
	await handlers.get("session_start")?.[0]?.({ type: "session_start" }, ctx);
	return {
		usage,
		buckets: (): UsageBucket[] => saved?.groups["google-ai-ultra"]?.buckets ?? [],
		/** The profile's `/router status` lines: its pick, then one row per chain entry. */
		status: async (profile: string): Promise<string[]> => {
			await commands.get("router")?.handler("status", ctx);
			const lines = String(notify.mock.calls.at(-1)?.[0]).split("\n");
			const start = lines.findIndex((line) => line.startsWith(`router/${profile} `));
			return lines.slice(start, start + 4);
		},
		turn: async (fields: Record<string, unknown>) => {
			const message = { ...fauxAssistantMessage("ok"), provider: ULTRA.provider, model: ULTRA.id, ...fields };
			await handlers.get("message_end")?.[0]?.({ type: "message_end", message }, ctx);
		},
	};
}

const ROW = "  google-ai-ultra/gemini-4-neon: fallback: usage missing";
const KEY_ROW = "  google/gemini-4-neon: fallback: usage missing";

describe("a subscription without a collector or declared windows", () => {
	it("has no usage reading and ranks after a measured provider, with headroom or nearly exhausted", async () => {
		const h = await router();
		for (const [used, legacy, policy] of [
			[50, "0.500", "0.500 (x spread 1.000 = 0.500)"],
			// 5% left; with no dispatch heat the policy's spread leaves it as it is.
			[95, "0.050", "0.050 (x spread 1.000 = 0.050)"],
		] as const) {
			h.usage.set("anthropic", used);
			expect(await h.status("legacy")).toEqual([
				"router/legacy (balanced) -> anthropic/claude-sonnet-5-5",
				ROW,
				KEY_ROW,
				`  anthropic/claude-sonnet-5-5: score ${legacy}, limiting weekly`,
			]);
			expect(await h.status("policy")).toEqual([
				"router/policy (diversity-balanced) -> anthropic/claude-sonnet-5-5",
				ROW,
				KEY_ROW,
				`  anthropic/claude-sonnet-5-5: score ${policy}, limiting weekly`,
			]);
		}
	});

	it("ties with a pay-per-token key, so chain order decides between them", async () => {
		const h = await router();
		expect(await h.status("legacy")).toEqual([
			"router/legacy (balanced) -> google-ai-ultra/gemini-4-neon",
			ROW,
			KEY_ROW,
			"  anthropic/claude-sonnet-5-5: fallback: usage missing",
		]);
		expect((await h.status("policy"))[0]).toBe("router/policy (diversity-balanced) -> google-ai-ultra/gemini-4-neon");
		expect((await h.status("keyfirst")).slice(0, 3)).toEqual([
			"router/keyfirst (balanced) -> google/gemini-4-neon",
			KEY_ROW,
			ROW,
		]);
	});

	it("still ledgers its usage and still blocks on a recognised limit error", async () => {
		const h = await router();
		const usage = { input: 1_000, output: 200, cacheRead: 0, cacheWrite: 30, cost: { total: 0.5 } };
		await h.turn({ usage, timestamp: h.usage.clock.now() });
		expect(h.buckets()).toMatchObject([{ m: "gemini-4-neon", r: 1, k: 1_230, u: 0.5 }]);
		// Recorded usage is not a reading: nothing is assumed about the limit it counts against.
		expect((await h.status("legacy")).slice(0, 2)).toEqual([
			"router/legacy (balanced) -> google-ai-ultra/gemini-4-neon",
			ROW,
		]);

		await h.turn({ stopReason: "error", errorMessage: ALLOWANCE });
		expect(await h.status("legacy")).toEqual([
			"router/legacy (balanced) -> google/gemini-4-neon",
			KEY_ROW,
			"  anthropic/claude-sonnet-5-5: fallback: usage missing",
			"  google-ai-ultra/gemini-4-neon: allowance exhausted",
		]);
	});

	it("scores declared windows from the ledger", async () => {
		const h = await router({
			"google-ai-ultra": {
				windows: [{ name: "5h", kind: "rolling", durationHours: 5, unit: "tokens", scope: "provider", limits: 2_000 }],
			},
		});
		h.usage.set("anthropic", 50);
		expect(await h.status("legacy")).toEqual([
			"router/legacy (balanced) -> google-ai-ultra/gemini-4-neon",
			"  google-ai-ultra/gemini-4-neon: score 1.000, limiting 5h (local)",
			KEY_ROW,
			"  anthropic/claude-sonnet-5-5: score 0.500, limiting weekly",
		]);
		const usage = { input: 1_000, output: 200, cacheRead: 0, cacheWrite: 300, cost: { total: 0 } };
		await h.turn({ usage, timestamp: h.usage.clock.now() });
		expect(await h.status("legacy")).toEqual([
			"router/legacy (balanced) -> anthropic/claude-sonnet-5-5",
			"  google-ai-ultra/gemini-4-neon: score 0.250, limiting 5h (local)",
			KEY_ROW,
			"  anthropic/claude-sonnet-5-5: score 0.500, limiting weekly",
		]);
	});
});

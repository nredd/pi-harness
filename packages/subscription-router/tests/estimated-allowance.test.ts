/** An assumed allowance (#1862) is low, never blocks, and never outranks measured usage. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Profile, WindowConfig } from "../src/config.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import type { PolicyV1 } from "../src/policy.ts";
import { quotaKindRank } from "../src/selection.ts";
import { UsageService, type UsageSnapshot } from "../src/usage.ts";
import { DEFAULT_VIRTUAL_WINDOWS, FileVirtualUsageStore, VirtualUsageLedger } from "../src/virtual-usage.ts";
import { CachedUsage, Clock } from "./fixtures/router.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const ESTIMATED = { provider: "google-ai-ultra", id: "gemini-4-neon" };
const ROOMY = { provider: "anthropic", id: "claude-sonnet-5-5" };
const TIGHT = { provider: "openai-codex", id: "gpt-6-terra" };
const CHAIN = [ESTIMATED, ROOMY, TIGHT];
const ULTRA_WINDOWS = DEFAULT_VIRTUAL_WINDOWS[ESTIMATED.provider] as readonly WindowConfig[];

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

const POLICIES: Record<string, Pick<Profile, "strategy" | "policy">> = {
	ordered: {},
	balanced: { strategy: "balanced" },
	strict: { policy: { version: 1, kind: "strict-priority" } },
	remaining: { policy: { version: 1, kind: "remaining-balanced" } },
	diversity: { policy: { version: 1, kind: "diversity-balanced", switchMargin: 0.2, stickiness: "continuation" } },
	lexicographic: {
		policy: {
			version: 1,
			kind: "lexicographic",
			by: [{ metric: "remaining", window: "binding", direction: "desc" }],
		} satisfies PolicyV1,
	},
};

/** `/router status` over a real extension: one estimated provider first in every chain, two measured peers. */
async function statusFor(declared: boolean, measuredPercents: { roomy?: number; tight?: number }): Promise<string> {
	const clock = new Clock();
	const usage = new CachedUsage(clock);
	if (measuredPercents.roomy !== undefined) usage.set(ROOMY.provider, measuredPercents.roomy);
	if (measuredPercents.tight !== undefined) usage.set(TIGHT.provider, measuredPercents.tight);
	const { pi, commands, handlers } = createRecordingPi({ overrides: { registerVirtualModel: vi.fn() } });
	await createSubscriptionRouter({
		config: {
			ok: true,
			auto: true,
			profiles: Object.entries(POLICIES).map(([id, policy]) => ({ id, name: id, chain: CHAIN, ...policy })),
			...(declared ? { providers: { [ESTIMATED.provider]: { windows: [...ULTRA_WINDOWS] } } } : {}),
		},
		usage,
		now: clock.now,
	})(pi);
	const models = CHAIN.map((entry) => ({ ...entry, api: "test" }) as unknown as Model<Api>);
	const notify = vi.fn();
	const ctx = {
		scopedModels: [],
		ui: { notify },
		modelRegistry: {
			getAvailable: () => models,
			find: (provider: string, id: string) => models.find((model) => model.provider === provider && model.id === id),
			hasConfiguredAuth: () => true,
			isUsingOAuth: (model: Model<Api>) => model.provider === ESTIMATED.provider,
			getProvider: () => ({ auth: { oauth: { isSubscription: true } } }),
		},
	} as unknown as ExtensionCommandContext;
	await handlers.get("session_start")?.[0]?.({ type: "session_start" }, ctx);
	await commands.get("router")?.handler("status", ctx);
	return notify.mock.calls.at(-1)?.[0] as string;
}

const chosen = (status: string): Record<string, string> =>
	Object.fromEntries(
		Object.keys(POLICIES).map((id) => [id, status.match(new RegExp(`^router/${id} \\(.*\\) -> (.*)$`, "m"))?.[1]]),
	) as Record<string, string>;

describe("a fresh estimated provider beside measured providers", () => {
	it("never outranks a measured provider with headroom under any ranking policy", async () => {
		const status = await statusFor(false, { roomy: 10, tight: 95 });
		expect(chosen(status)).toEqual({
			// Chain order is the user's explicit priority, not a score.
			ordered: "google-ai-ultra/gemini-4-neon",
			strict: "google-ai-ultra/gemini-4-neon",
			balanced: "anthropic/claude-sonnet-5-5",
			remaining: "anthropic/claude-sonnet-5-5",
			diversity: "anthropic/claude-sonnet-5-5",
			lexicographic: "anthropic/claude-sonnet-5-5",
		});
		// The score is a ranking weight (headroom over time left, times an idle factor of up to 2), not a fraction.
		expect(status).toContain(
			[
				"router/diversity (diversity-balanced) -> anthropic/claude-sonnet-5-5",
				"  google-ai-ultra/gemini-4-neon: ~score 2.000, limiting 5h (estimated, below measured)",
				"  anthropic/claude-sonnet-5-5: score 1.800, limiting weekly",
				"  openai-codex/gpt-6-terra: score 0.100, limiting weekly",
			].join("\n"),
		);
		expect(status).toContain(
			[
				"router/balanced (balanced) -> anthropic/claude-sonnet-5-5",
				"  google-ai-ultra/gemini-4-neon: ~score 1.000, limiting 5h (estimated, below measured)",
				"  anthropic/claude-sonnet-5-5: score 0.900, limiting weekly",
			].join("\n"),
		);
	});

	it("stays below a measured provider whose headroom is nearly gone", async () => {
		const status = await statusFor(false, { roomy: 99.5, tight: 99.9 });
		expect(chosen(status)).toMatchObject({
			balanced: "anthropic/claude-sonnet-5-5",
			remaining: "anthropic/claude-sonnet-5-5",
			diversity: "anthropic/claude-sonnet-5-5",
			lexicographic: "anthropic/claude-sonnet-5-5",
		});
	});

	it("takes the route once every measured provider is exhausted or unread", async () => {
		const exhausted = chosen(await statusFor(false, { roomy: 100, tight: 100 }));
		const unread = chosen(await statusFor(false, {}));
		for (const picks of [exhausted, unread]) {
			expect(new Set(Object.values(picks))).toEqual(new Set(["google-ai-ultra/gemini-4-neon"]));
		}
	});

	it("competes on the measured scale once the user declares the same windows", async () => {
		const status = await statusFor(true, { roomy: 10, tight: 95 });
		expect(new Set(Object.values(chosen(status)))).toEqual(new Set(["google-ai-ultra/gemini-4-neon"]));
		expect(status).toContain("  google-ai-ultra/gemini-4-neon: score 2.000, limiting 5h (local)");
	});

	it("orders knowledge as measured, then estimated, then unknown", () => {
		expect(quotaKindRank("measured")).toBeGreaterThan(quotaKindRank("measured", "inferred"));
		expect(quotaKindRank("measured", "observed")).toBe(quotaKindRank("measured"));
		expect(quotaKindRank("measured", "inferred")).toBeGreaterThan(quotaKindRank("fallback"));
		expect(quotaKindRank("unknown", "inferred")).toBe(quotaKindRank("fallback"));
	});
});

describe("assumed allowances", () => {
	it("pins every assumed limit to the documented table", () => {
		const table = Object.fromEntries(
			Object.entries(DEFAULT_VIRTUAL_WINDOWS).map(([provider, windows]) => [
				provider,
				windows.map((window) => `${window.name} ${String(window.limits)} ${window.unit}`),
			]),
		);
		expect(table).toEqual({
			"google-ai-ultra": ["5h 200000 tokens", "30d 200 requests"],
			xai: ["5h 10 requests", "24h 400000 tokens"],
			"github-copilot": ["5h 15 requests", "30d 150 requests"],
			openai: ["5h 200000 tokens", "7d 1500000 tokens"],
		});
	});

	it("grows to a soft cap that never blocks, blocks on a terminal allowance error, and recovers at the reset", () => {
		let now = Date.parse("2030-01-01T00:00:00Z");
		const ledger = new VirtualUsageLedger(undefined, () => now);
		const decider = new UsageService({ now: () => now, fetch: vi.fn(), getAccessToken: async () => "unused" });
		const read = () => {
			const snapshot = ledger.snapshotFor({
				provider: ESTIMATED.provider,
				quotaGroup: ESTIMATED.provider,
				defaultWindows: DEFAULT_VIRTUAL_WINDOWS[ESTIMATED.provider],
				now,
			}) as UsageSnapshot;
			return {
				percents: snapshot.windows.map((window) => window.usedPercent),
				resets: snapshot.windows.map((window) => window.resetAt),
				block: decider.decisionFor(ESTIMATED, snapshot).block,
			};
		};
		expect(read()).toEqual({ percents: [0, 0], resets: [undefined, undefined], block: false });

		// One request of 50,000 billable tokens is a quarter of the assumed 5-hour allowance.
		ledger.record({ quotaGroup: ESTIMATED.provider, modelId: ESTIMATED.id, requests: 1, tokens: 50_000 });
		expect(read()).toMatchObject({ percents: [25, 0.5], block: false });

		// Far past both assumed limits the estimate saturates at 99% and still does not block.
		now += MINUTE;
		ledger.record({ quotaGroup: ESTIMATED.provider, modelId: ESTIMATED.id, requests: 400, tokens: 5_000_000 });
		expect(read()).toMatchObject({ percents: [99, 99], block: false });

		// Only the provider's own terminal allowance error blocks, until the reset it names.
		ledger.clamp(ESTIMATED.provider, now, now + 2 * HOUR);
		expect(read()).toEqual({ percents: [100, 100], resets: [now + 2 * HOUR, now + 2 * HOUR], block: true });
		now += 2 * HOUR;
		expect(read()).toMatchObject({ percents: [99, 99], block: false });

		// The 5-hour usage ages out; the 30-day request count remains.
		now += 5 * HOUR;
		expect(read()).toMatchObject({ percents: [0, 99], block: false });
	});

	it("reads a ledger file written before the limits changed against the new limits", () => {
		const agentDir = makeTestTempDir("pi-router-ledger-", (cleanup) => cleanups.push(cleanup));
		const now = Date.parse("2030-01-01T00:00:00Z");
		const file = join(agentDir, "router-state", "v1", "virtual-usage.json");
		mkdirSync(join(agentDir, "router-state", "v1"), { recursive: true });
		// The file never stored limits: 100,000 tokens was 5% of the old 5-hour assumption and is 50% of the new one.
		writeFileSync(
			file,
			JSON.stringify({
				version: 1,
				groups: {
					"google-ai-ultra": {
						buckets: [
							{ t: now - 10 * MINUTE, m: "gemini-4-neon", r: 19, k: 100_000, u: 0 },
							{ t: now - 10 * MINUTE, m: "gemini-4-hydrogen", r: 1, k: 0, u: 0 },
						],
					},
				},
			}),
		);
		const ledger = new VirtualUsageLedger(new FileVirtualUsageStore(agentDir), () => now);
		const windows = ledger.snapshotFor({
			provider: ESTIMATED.provider,
			quotaGroup: ESTIMATED.provider,
			defaultWindows: DEFAULT_VIRTUAL_WINDOWS[ESTIMATED.provider],
			now,
		})?.windows;
		expect(windows?.map((window) => [window.name, window.usedPercent, window.quantity])).toEqual([
			["5h", 50, { unit: "tokens", used: 100_000, limit: 200_000, remaining: 100_000 }],
			["30d", 10, { unit: "requests", used: 20, limit: 200, remaining: 180 }],
		]);

		ledger.record({ quotaGroup: ESTIMATED.provider, modelId: ESTIMATED.id, requests: 1, tokens: 20_000 });
		const saved = JSON.parse(readFileSync(file, "utf-8"));
		expect(saved.version).toBe(1);
		expect(saved.groups["google-ai-ultra"].buckets).toEqual([
			{ t: now - 10 * MINUTE, m: "gemini-4-neon", r: 19, k: 100_000, u: 0 },
			{ t: now - 10 * MINUTE, m: "gemini-4-hydrogen", r: 1, k: 0, u: 0 },
			{ t: now, m: "gemini-4-neon", r: 1, k: 20_000, u: 0 },
		]);
	});
});

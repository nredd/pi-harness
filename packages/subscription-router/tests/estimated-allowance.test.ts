/** An assumed allowance (#1862) is low, never blocks, and ranks at a discount on the measured scale. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Profile, WindowConfig } from "../src/config.ts";
import { DEFAULT_HALF_LIFE_MS, type DiversityState, diversityScore } from "../src/diversity.ts";
import { createSubscriptionRouter } from "../src/index.ts";
import { compilePolicy, evaluatePolicy, type PolicyV1 } from "../src/policy.ts";
import { ESTIMATE_CONFIDENCE, quotaKindRank, rankedHeadroom, scoreQuota } from "../src/selection.ts";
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

const ESTIMATE = "google-ai-ultra/gemini-4-neon";
const MEASURED = "anthropic/claude-sonnet-5-5";
const RANKING = ["balanced", "remaining", "diversity", "lexicographic"] as const;
/** A fresh estimate as `/router status` prints it: the whole discount and nothing else. */
const FRESH = `~score ${ESTIMATE_CONFIDENCE.toFixed(3)}`;
const DISCOUNT = `(estimated, x${String(ESTIMATE_CONFIDENCE)})`;
const scoreLines = (status: string, id: string): string[] => {
	const lines = status.split("\n");
	const start = lines.findIndex((line) => line.startsWith(`router/${id} (`));
	return lines.slice(start, start + 4);
};

describe("a fresh estimated provider beside measured providers", () => {
	it.each([
		{ headroom: "high", used: 10, winner: MEASURED, measured: ["0.900", "1.800"] },
		{ headroom: "medium", used: 50, winner: MEASURED, measured: ["0.500", "1.000"] },
		{ headroom: "modest", used: 80, winner: MEASURED, measured: ["0.200", "0.400"] },
		{ headroom: "low", used: 96, winner: ESTIMATE, measured: ["0.040", "0.080"] },
	])("ranks at a tenth of its headroom beside $headroom measured headroom", async ({ used, winner, measured }) => {
		const status = await statusFor(false, { roomy: used, tight: 97 });
		const picks = chosen(status);
		// Chain order is the user's explicit priority, not a score.
		expect([picks.ordered, picks.strict]).toEqual([ESTIMATE, ESTIMATE]);
		expect(RANKING.map((id) => picks[id])).toEqual(RANKING.map(() => winner));
		// The printed estimate is the number that ranked: 1.0 remaining x the discount, with no idle or reset-pace bonus.
		expect(scoreLines(status, "balanced")).toEqual([
			`router/balanced (balanced) -> ${winner}`,
			`  ${ESTIMATE}: ${FRESH}, limiting 5h ${DISCOUNT}`,
			`  ${MEASURED}: score ${measured[0]}, limiting weekly`,
			"  openai-codex/gpt-6-terra: score 0.030, limiting weekly",
		]);
		// A never-routed measured provider doubles (idle factor 2); the estimate does not.
		expect(scoreLines(status, "diversity")).toEqual([
			`router/diversity (diversity-balanced) -> ${winner}`,
			`  ${ESTIMATE}: ${FRESH}, limiting 5h ${DISCOUNT}`,
			`  ${MEASURED}: score ${measured[1]}, limiting weekly`,
			"  openai-codex/gpt-6-terra: score 0.060, limiting weekly",
		]);
		for (const id of ["remaining", "lexicographic"]) {
			expect(scoreLines(status, id)[1]).toBe(`  ${ESTIMATE}: ${FRESH}, limiting 5h,30d ${DISCOUNT}`);
		}
	});

	it("takes the route once every measured provider is exhausted or unread", async () => {
		const exhausted = chosen(await statusFor(false, { roomy: 100, tight: 100 }));
		const unread = chosen(await statusFor(false, {}));
		for (const picks of [exhausted, unread]) {
			expect(new Set(Object.values(picks))).toEqual(new Set([ESTIMATE]));
		}
	});

	it("competes undiscounted once the user declares the same windows", async () => {
		const status = await statusFor(true, { roomy: 10, tight: 95 });
		expect(new Set(Object.values(chosen(status)))).toEqual(new Set([ESTIMATE]));
		expect(status).toContain(`  ${ESTIMATE}: score 2.000, limiting 5h (local)`);
		expect(scoreLines(status, "balanced")[1]).toBe(`  ${ESTIMATE}: score 1.000, limiting 5h (local)`);
	});

	it("keeps two knowledge ranks: an estimate is measured data, above unknown", () => {
		expect(quotaKindRank("measured")).toBeGreaterThan(quotaKindRank("fallback"));
		expect(quotaKindRank("unknown")).toBe(quotaKindRank("fallback"));
		// The one literal pin of the discount and of the status text it prints; the rest derive from the constant.
		expect(ESTIMATE_CONFIDENCE).toBe(0.1);
		expect(`${FRESH} ${DISCOUNT}`).toBe("~score 0.100 (estimated, x0.1)");
		expect(rankedHeadroom({ basis: "inferred" }, 0.8, 0.1)).toEqual({
			remaining: 0.8 * ESTIMATE_CONFIDENCE,
			timeLeft: 1,
		});
		for (const basis of ["observed", "reported", undefined]) {
			expect(rankedHeadroom({ basis }, 0.8, 0.1)).toEqual({ remaining: 0.8, timeLeft: 0.1 });
		}
	});

	it("earns no reset-pace or idle bonus as its assumed window ages, only a heat penalty", () => {
		const now = Date.parse("2030-01-01T00:00:00Z");
		const ledger = new VirtualUsageLedger(undefined, () => now);
		// Usage from 4h45m ago: the assumed 5-hour window "resets" in 15 minutes, which would pace a measured one x20.
		ledger.record({
			quotaGroup: ESTIMATED.provider,
			modelId: ESTIMATED.id,
			at: now - 285 * MINUTE,
			requests: 1,
			tokens: 100_000,
		});
		const snapshot = ledger.snapshotFor({
			provider: ESTIMATED.provider,
			quotaGroup: ESTIMATED.provider,
			defaultWindows: ULTRA_WINDOWS,
			now,
		}) as UsageSnapshot;
		expect(snapshot.windows[0]).toMatchObject({ name: "5h", usedPercent: 50, resetAt: now + 15 * MINUTE });
		const half = 0.5 * ESTIMATE_CONFIDENCE;
		expect(scoreQuota(ESTIMATED, snapshot, now, true)).toMatchObject({ score: half, window: "5h" });

		const member = { ref: ESTIMATED, index: 0, filters: [], snapshot, fresh: true };
		const diversity = compilePolicy({ id: "d", name: "d", chain: [ESTIMATED], ...POLICIES.diversity });
		const scoreWith = (state?: DiversityState) =>
			evaluatePolicy(diversity, [member], now, {
				reason: "user",
				...(state ? { diversity: new Map([[ESTIMATED.provider, state]]) } : {}),
			}).members[0]?.metric;
		expect(scoreWith()).toMatchObject({ value: half, limiters: ["5h"], basis: "inferred" });
		expect(scoreWith({ heat: 0, lastRoutedAt: now - HOUR })).toMatchObject({ value: half });
		expect(scoreWith({ heat: 1, lastRoutedAt: now })).toMatchObject({ value: half / 2 });
		expect(diversityScore(half, undefined, now)).toBe(half * 2);
		expect(diversityScore(half, undefined, now, DEFAULT_HALF_LIFE_MS, 1, false)).toBe(half);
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
			"google-ai-ultra": ["5h 200000 tokens", "30d 2000 requests"],
			xai: ["5h 100 requests", "24h 400000 tokens"],
			"github-copilot": ["5h 150 requests", "30d 1500 requests"],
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
		expect(read()).toMatchObject({ percents: [25, 0.05], block: false });

		// Far past both assumed limits the estimate saturates at 99% and still does not block.
		now += MINUTE;
		ledger.record({ quotaGroup: ESTIMATED.provider, modelId: ESTIMATED.id, requests: 4_000, tokens: 5_000_000 });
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
			["30d", 1, { unit: "requests", used: 20, limit: 2_000, remaining: 1_980 }],
		]);

		// Half the assumed 5-hour allowance is left, so the file ranks at half the discount under the current rule.
		expect(
			scoreQuota(
				ESTIMATED,
				ledger.snapshotFor({
					provider: ESTIMATED.provider,
					quotaGroup: ESTIMATED.provider,
					defaultWindows: ULTRA_WINDOWS,
					now,
				}) as UsageSnapshot,
				now,
				true,
			),
		).toMatchObject({ score: 0.5 * ESTIMATE_CONFIDENCE, window: "5h", basis: "inferred" });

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

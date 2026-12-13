/** The curated first-party table: exact identities, exact rates, and every refusal stays unknown. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { estimateTokenCost, type TokenCounts } from "../../src/stats/estimate.ts";
import {
	curatedCost,
	curatedIdentities,
	PRICE_TABLE_CHECKED_AT,
	withCuratedPricing,
} from "../../src/stats/price-table.ts";
import { createValuer, type PricingModel } from "../../src/stats/pricing.ts";
import { call } from "../fixtures/stats/fixtures.ts";

const AS_OF = PRICE_TABLE_CHECKED_AT;
const MILLION = 1_000_000;
/** Below every context tier and bound in the table. */
const SMALL_REQUEST = 50_000;
const stock = (provider: string, id: string, extra: Partial<PricingModel> = {}): PricingModel => ({
	provider,
	id,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	...extra,
});
const price = (provider: string, id: string, tokens: Partial<TokenCounts>, asOf = AS_OF) =>
	estimateTokenCost(
		withCuratedPricing(stock(provider, id)),
		{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...tokens },
		asOf,
	);
const total = (provider: string, id: string, tokens: Partial<TokenCounts>, asOf = AS_OF) =>
	price(provider, id, tokens, asOf).cost?.total;

describe("curated price table", () => {
	it("is dated and every listed identity resolves to a verified or explicitly unknown assessment", () => {
		expect(PRICE_TABLE_CHECKED_AT).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		const identities = curatedIdentities();
		expect(identities.length).toBeGreaterThan(40);
		for (const [provider, id] of identities) {
			const cost = curatedCost(provider, id) as { assessment: { status: string; source?: string; reason?: string } };
			if (cost.assessment.status === "unknown") expect(cost.assessment.reason).toBeTruthy();
			else {
				expect(cost.assessment.source).toMatch(/^https:\/\//);
				// A verified row must price a small plain input request at exactly its input rate.
				const input = (cost as unknown as { input: number }).input;
				expect(total(provider, id, { input: SMALL_REQUEST })).toBeCloseTo((input * SMALL_REQUEST) / MILLION, 9);
			}
		}
	});

	it("returns nothing for unlisted identities, other providers and inherited keys", () => {
		expect(curatedCost("openai", "gpt-5")).toBeUndefined();
		expect(curatedCost("openai", "o3")).toBeUndefined();
		expect(curatedCost("openai-codex", "gpt-6.2-sol")).toBeUndefined();
		expect(curatedCost("amazon-bedrock", "anthropic.claude-opus-5-5")).toBeUndefined();
		expect(curatedCost("openrouter", "anthropic/claude-opus-5-5")).toBeUndefined();
		expect(curatedCost("anthropic", "constructor")).toBeUndefined();
		expect(curatedCost("toString", "x")).toBeUndefined();
	});

	it("prices OpenAI Standard rows and the 272000-token long-context tier", () => {
		expect(total("openai", "gpt-6.2-sol", { input: 90_000, output: 90_000, cacheRead: 90_000 })).toBeCloseTo(
			((2 + 10 + 0.1) * 90_000) / MILLION,
			9,
		);
		expect(total("openai", "gpt-6.2-sol", { input: 272_000 })).toBeCloseTo((2 * 272_000) / MILLION, 9);
		// Above the threshold the whole request, cached input included, uses the long rates.
		expect(total("openai", "gpt-6.2-sol", { input: 100, cacheRead: 272_000, output: MILLION })).toBeCloseTo(
			(4 * 100 + 0.2 * 272_000) / MILLION + 15,
			9,
		);
		expect(
			total("openai", "gpt-6.3-astra", { cacheWrite: 200_000, cacheWrite12h: 80_000, shortCacheWrites: true }),
		).toBeCloseTo((10 * 120_000 + 20 * 80_000) / MILLION, 9);
	});

	it("keeps a published-but-absent rate unknown, never zero", () => {
		expect(price("openai", "gpt-5.5", { cacheWrite: 1, shortCacheWrites: true }).reason).toBe(
			"A consumed token category has no applicable token rate.",
		);
		expect(price("openai", "gpt-5.5-pro", { cacheRead: 1 }).cost).toBeNull();
		expect(price("openai", "gpt-5.2-pro", { cacheRead: 1 }).cost).toBeNull();
		expect(price("cerebras", "gpt-oss-120b", { cacheRead: 1 }).cost).toBeNull();
		expect(total("cerebras", "gpt-oss-120b", { input: MILLION, output: MILLION })).toBeCloseTo(0.35 + 0.75, 9);
		expect(total("cerebras", "qwen-3.8-27b", { input: MILLION, output: MILLION })).toBeCloseTo(0.99 + 1.49, 9);
	});

	it("prices Anthropic rows, lifetimes, tiers and retirement", () => {
		expect(total("anthropic", "claude-fable-5-2", { cacheRead: MILLION })).toBeCloseTo(0.2, 9);
		expect(total("anthropic", "claude-fable-5-2", { cacheWrite: MILLION, cacheWrite1h: MILLION })).toBeCloseTo(16, 9);
		expect(total("anthropic", "claude-sonnet-5", { cacheRead: MILLION })).toBeCloseTo(0.2, 9);
		expect(total("anthropic", "claude-sonnet-5-5", { cacheRead: MILLION })).toBeCloseTo(0.1, 9);
		expect(total("anthropic", "claude-haiku-5-5", { input: 100_000 })).toBeCloseTo(0.01, 9);
		expect(total("anthropic", "claude-haiku-5-5", { input: 100_001 })).toBeCloseTo((0.5 * 100_001) / MILLION, 9);
		expect(total("anthropic", "claude-opus-4-5", { input: SMALL_REQUEST }, "2027-01-21")).toBeCloseTo(0.25, 9);
		expect(price("anthropic", "claude-opus-4-5-20251101", { input: 1 }, "2027-01-22").reason).toBe(
			"Model contract is retired.",
		);
		expect(price("anthropic", "claude-opus-4-5", { input: 300_000 }).reason).toBe(
			"Request context exceeds the verified contract.",
		);
		expect(price("anthropic", "claude-sonnet-4-5", { input: 1 }).reason).toBe("Rates have not been verified.");
	});

	it("prices Gemini rows, honors the time-limited Flash rate and the Pro tier", () => {
		expect(total("google", "gemini-4-carbon", { input: MILLION, output: MILLION })).toBeCloseTo(24, 9);
		expect(total("google", "gemini-4-argon", { cacheRead: MILLION })).toBeCloseTo(0.2, 9);
		expect(price("google", "gemini-4-carbon", { cacheWrite: 1, shortCacheWrites: true }).cost).toBeNull();
		expect(total("google", "gemini-3.8-flash", { input: MILLION }, "2026-12-31")).toBeCloseTo(0.75, 9);
		expect(price("google", "gemini-3.6-flash", { input: 1 }, "2027-01-01").reason).toBe("Model contract is retired.");
		expect(total("google", "gemini-3.1-pro-preview", { input: 200_000 })).toBeCloseTo(0.4, 9);
		expect(total("google", "gemini-3.1-pro-preview-customtools", { input: 200_001 })).toBeCloseTo(
			(4 * 200_001) / MILLION,
			9,
		);
	});

	it("keeps audio-split Google rows and xAI rows explicitly unknown with a reason", () => {
		for (const [provider, id] of [
			["google", "gemini-3-flash-preview"],
			["google", "gemini-3.1-flash-lite"],
			["google", "gemini-2.5-flash-lite"],
			["xai", "grok-4.7"],
		] as const) {
			const result = price(provider, id, { input: 1 });
			expect(result.cost).toBeNull();
			expect(result.reason).toMatch(/audio|long-context/);
		}
	});

	it("expires with the 90-day validity window instead of pricing stale rates", () => {
		expect(price("openai", "gpt-6.2-sol", { input: 1 }, "2027-03-13").cost).not.toBeNull();
		expect(price("openai", "gpt-6.2-sol", { input: 1 }, "2027-03-14").reason).toContain("older than 90 days");
	});
});

describe("withCuratedPricing", () => {
	it("never replaces a cost that carries its own assessment, nor non-chat or unlisted models", () => {
		const own = stock("openai", "gpt-6.2-sol", {
			cost: { input: 9, output: 9, cacheRead: 0, cacheWrite: 0, assessment: { status: "unknown" } },
		});
		expect(withCuratedPricing(own)).toBe(own);
		const image = stock("openai", "gpt-6.2-sol", { type: "image" });
		expect(withCuratedPricing(image)).toBe(image);
		const unlisted = stock("openai", "my-local-model");
		expect(withCuratedPricing(unlisted)).toBe(unlisted);
		const nullCost = stock("openai", "gpt-6.2-sol", { cost: null });
		expect(withCuratedPricing(nullCost).cost).not.toBeNull();
		expect(withCuratedPricing(stock("openai", "gpt-6.2-sol")).cost).toMatchObject({ input: 2, output: 10 });
	});

	afterEach(() => vi.useRealTimers());
	it("flows through the valuer with a labeled basis and leaves unlisted models unpriced", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(`${AS_OF}T12:00:00Z`);
		const value = createValuer([stock("anthropic", "claude-opus-5-5"), stock("anthropic", "claude-unknown-9")]);
		const priced = value({ ...call("2026-12-13", "anthropic", "claude-opus-5-5", 1_000_000), output: 0 });
		expect(priced.cost).toBeCloseTo(4, 9);
		expect(priced.basis).toContain("2026-12-13");
		expect(priced.basis).toContain("usd-per-million-tokens");
		expect(value(call("2026-12-13", "anthropic", "claude-unknown-9", 1)).cost).toBeNull();
	});
});

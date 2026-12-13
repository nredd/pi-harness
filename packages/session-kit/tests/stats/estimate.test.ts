/** Refusal branches of the package-local estimator: every doubtful input is unknown, never zero. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { estimateTokenCost, pricingToday, type TokenCounts } from "../../src/stats/estimate.ts";
import type { PricingModel } from "../../src/stats/pricing.ts";
import { PRICING_ASSESSMENT, PRICING_DATE, PRICING_MODEL, PRICING_RATES } from "../fixtures/stats/pricing.ts";

const tokens: TokenCounts = { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 };
const withCost = (cost: Record<string, unknown>, extra: Partial<PricingModel> = {}): PricingModel => ({
	...PRICING_MODEL,
	...extra,
	cost: { ...(PRICING_MODEL.cost as object), ...cost },
});
const assessed = (assessment: Record<string, unknown>) =>
	withCost({ assessment: { ...PRICING_ASSESSMENT, ...assessment } });

describe("estimateTokenCost refusals", () => {
	it.each<[string, PricingModel | undefined, Partial<TokenCounts>, string, string?]>([
		["missing model", undefined, {}, "Model or exact alias mapping is unavailable."],
		["missing cost", { provider: "p", id: "m", cost: undefined }, {}, "Model or exact alias mapping is unavailable."],
		["image model", { ...PRICING_MODEL, type: "image" }, {}, "Non-token image accounting is unsupported."],
		["no assessment", { provider: "p", id: "m", cost: { ...PRICING_RATES } }, {}, "Rates have not been verified."],
		["unknown status", assessed({ status: "unknown", reason: "why" }), {}, "why"],
		["invalid unknown reason", assessed({ status: "unknown", reason: 42 }), {}, "Invalid pricing assessment."],
		["unknown without reason", assessed({ status: "unknown" }), {}, "Rates have not been verified."],
		["bad status", assessed({ status: "guess" }), {}, "Invalid pricing assessment."],
		["bad unit", assessed({ unit: "usd" }), {}, "Invalid pricing assessment."],
		["empty source", assessed({ source: "" }), {}, "Invalid pricing assessment."],
		["empty conditions", assessed({ conditions: "" }), {}, "Invalid pricing assessment."],
		["bad checkedAt", assessed({ checkedAt: "yesterday" }), {}, "Invalid pricing assessment."],
		["nonexistent checkedAt", assessed({ checkedAt: "2026-02-30" }), {}, "Invalid pricing assessment."],
		[
			"stale price check",
			PRICING_MODEL,
			{},
			"Price check is older than 90 days; list prices may have changed.",
			"2027-02-11",
		],
		["bad unavailable", assessed({ unavailable: ["bogus"] }), {}, "Invalid pricing metadata."],
		["non-array unavailable", assessed({ unavailable: "input" }), {}, "Invalid pricing metadata."],
		["bad tier", withCost({ tiers: [{ ...PRICING_RATES, inputTokensAbove: -1 }] }), {}, "Invalid pricing metadata."],
		["non-array tiers", withCost({ tiers: "x" }), {}, "Invalid pricing metadata."],
		[
			"consumed unavailable",
			assessed({ unavailable: ["output"] }),
			{},
			"A consumed token category has no applicable token rate.",
		],
		["negative counter", PRICING_MODEL, { input: -1 }, "Invalid token counters."],
		["fractional counter", PRICING_MODEL, { cacheWrite1h: 0.5 }, "Invalid token counters."],
		["unsafe sum", PRICING_MODEL, { input: Number.MAX_SAFE_INTEGER, output: 1 }, "Invalid token counters."],
		["bad context limit", assessed({ maxContextTokens: 0 }), {}, "Invalid pricing metadata."],
		["bad output limit", assessed({ maxOutputTokens: 1.5 }), {}, "Invalid pricing metadata."],
		["bad retiredOn", assessed({ retiredOn: "2026-13-40" }), {}, "Invalid pricing metadata."],
		["retired", assessed({ retiredOn: PRICING_DATE }), {}, "Model contract is retired.", "2026-11-13"],
		["output over limit", assessed({ maxOutputTokens: 5 }), {}, "Output exceeds the verified contract."],
		["context over limit", assessed({ maxContextTokens: 15 }), {}, "Request context exceeds the verified contract."],
		[
			"lifetime exceeds writes",
			PRICING_MODEL,
			{ cacheWrite: 1, cacheWrite1h: 2 },
			"Cache lifetime counters exceed total writes.",
		],
		["unknown lifetime", PRICING_MODEL, { cacheWrite: 1 }, "Cache-write lifetime is unavailable."],
		[
			"missing 1h price",
			withCost({ cacheWrite1h: undefined, tiers: undefined }),
			{ cacheWrite: 1, cacheWrite1h: 1 },
			"Cache-write lifetime price is unavailable.",
		],
		["negative rate", withCost({ input: -1 }), {}, "Invalid or inconsistent price metadata."],
		["free with price", assessed({ status: "free" }), {}, "Invalid or inconsistent price metadata."],
		["bad evaluation date", PRICING_MODEL, {}, "Invalid evaluation date.", "soon"],
		["before price check", PRICING_MODEL, {}, "Evaluation date precedes the verified price check.", "2026-01-01"],
	])("%s", (_name, model, counts, reason, asOf) => {
		expect(estimateTokenCost(model, { ...tokens, ...counts }, asOf ?? PRICING_DATE)).toEqual({ cost: null, reason });
	});
	it("prices on the last day of the validity window and refuses the next", () => {
		expect(estimateTokenCost(PRICING_MODEL, tokens, "2027-02-10").cost).not.toBeNull();
		expect(estimateTokenCost(PRICING_MODEL, tokens, "2027-02-11").cost).toBeNull();
	});
	afterEach(() => {
		vi.useRealTimers();
	});
	it("defaults the evaluation date to today (UTC)", () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(`${PRICING_DATE}T23:59:59Z`);
		expect(pricingToday()).toBe(PRICING_DATE);
		expect(pricingToday()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		expect(estimateTokenCost(PRICING_MODEL, tokens).cost).not.toBeNull();
	});
});

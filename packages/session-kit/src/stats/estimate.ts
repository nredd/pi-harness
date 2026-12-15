/**
 * Package-local offline token-cost estimator.
 *
 * Ported unchanged in behaviour from the pinned fork's `estimateTokenCost` (MIT, same author and
 * repository), because stock `@earendil-works/pi-ai` 1.9 does not export it. It reads only the
 * pricing `assessment` that a model's `cost` carries. Stock catalog rows have no `assessment`; the
 * curated table (`./price-table.ts`) supplies one for exactly the identities verified against
 * first-party pages, everything else stays explicitly unknown, never zero and never an unverified
 * guess. An assessment is also refused when its `checkedAt` is not a real date or is older than
 * {@link MAX_ASSESSMENT_AGE_DAYS} at the evaluation date, so stale prices are never labeled current.
 */
import type { PricingModel } from "./pricing.ts";

/** Token counters of one physical request; the cache lifetime fields are optional. */
export interface TokenCounts {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** Subset of `cacheWrite` written with one-hour retention. */
	cacheWrite1h?: number;
	/** Subset of `cacheWrite` written with twelve-hour retention. */
	cacheWrite12h?: number;
	/** Caller asserts every remaining write used the default short lifetime. */
	shortCacheWrites?: boolean;
}

/** Estimated total, or an explanation when the price is unknown. */
export type TokenEstimate = { cost: { total: number } | null; reason?: string };

interface Rates {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
	cacheWrite12h?: number;
}
interface Tier extends Rates {
	inputTokensAbove: number;
}
interface Cost extends Rates {
	tiers?: Tier[];
	assessment?: Assessment;
}
interface Assessment {
	status?: string;
	reason?: string;
	unit?: string;
	source?: string;
	conditions?: string;
	checkedAt?: string;
	unavailable?: string[];
	maxContextTokens?: number;
	maxOutputTokens?: number;
	retiredOn?: string;
}

const CATEGORIES = ["input", "output", "cacheRead", "cacheWrite"] as const;
const PER_MILLION = 1_000_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MS_PER_DAY = 86_400_000;
/** A verified assessment is only trusted this long after its `checkedAt`; list prices drift. */
export const MAX_ASSESSMENT_AGE_DAYS = 90;

/** Whole days from `from` to `to`, both valid `YYYY-MM-DD` dates. */
function ageDays(from: string, to: string): number {
	return (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / MS_PER_DAY;
}

function validDate(date: string): boolean {
	return (
		DATE.test(date) &&
		!Number.isNaN(Date.parse(`${date}T00:00:00Z`)) &&
		new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date
	);
}

/** Today as a UTC `YYYY-MM-DD` date, the unit `retiredOn` is expressed in. */
export function pricingToday(): string {
	return new Date().toISOString().slice(0, 10);
}

/** Select the request-wide tier using all input, including cached input. */
function costRates(cost: Cost, inputTokens: number): Rates {
	let rates: Rates = cost;
	let threshold = -1;
	for (const tier of cost.tiers ?? []) {
		if (inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > threshold) {
			rates = tier;
			threshold = tier.inputTokensAbove;
		}
	}
	return rates;
}

const unknown = (reason: string): TokenEstimate => ({ cost: null, reason });

/** Validate host-supplied pricing metadata before treating it as a cost. */
function readCost(value: unknown, invalid: (field: string) => void): Cost | undefined {
	const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
	const fail = (field: string): false => {
		invalid(field);
		return false;
	};
	const rates = (v: Record<string, unknown>, path: string): v is Record<string, unknown> & Rates => {
		for (const key of CATEGORIES) {
			const rate = v[key];
			if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0) return fail(`${path}.${key}`);
		}
		for (const key of ["cacheWrite1h", "cacheWrite12h"]) {
			const rate = v[key];
			if (rate !== undefined && (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0))
				return fail(`${path}.${key}`);
		}
		return true;
	};
	const assessment = (v: unknown): v is Assessment => {
		if (!object(v)) return fail("assessment");
		for (const key of ["status", "reason", "unit", "source", "conditions", "checkedAt", "retiredOn"]) {
			if (v[key] !== undefined && typeof v[key] !== "string") return fail(`assessment.${key}`);
		}
		for (const key of ["maxContextTokens", "maxOutputTokens"]) {
			if (v[key] !== undefined && typeof v[key] !== "number") return fail(`assessment.${key}`);
		}
		if (
			v.unavailable !== undefined &&
			(!Array.isArray(v.unavailable) || v.unavailable.some((x) => typeof x !== "string"))
		)
			return fail("assessment.unavailable");
		return true;
	};
	const cost = (v: unknown): v is Cost => {
		if (!object(v)) return fail("cost");
		if (!rates(v, "cost")) return false;
		if (v.assessment !== undefined && !assessment(v.assessment)) return false;
		if (v.tiers !== undefined) {
			if (!Array.isArray(v.tiers)) return fail("cost.tiers");
			for (const tier of v.tiers) {
				if (!object(tier)) return fail("cost.tiers");
				if (!rates(tier, "cost.tiers")) return false;
				if (typeof tier.inputTokensAbove !== "number") return fail("cost.tiers.inputTokensAbove");
			}
		}
		return true;
	};
	return cost(value) ? value : undefined;
}

/** Offline current-list-price estimate; `null` cost plus a reason means unknown, never zero. */
export function estimateTokenCost(
	model: PricingModel | undefined,
	tokens: TokenCounts,
	asOf: string = pricingToday(),
): TokenEstimate {
	if (!model || model.cost === undefined) return unknown("Model or exact alias mapping is unavailable.");
	let invalidField = "cost";
	const cost = readCost(model.cost, (field) => {
		invalidField = field;
	});
	if (!cost) return unknown(`Invalid pricing metadata: ${invalidField}.`);
	if (model.type === "image") return unknown("Non-token image accounting is unsupported.");
	const assessment = cost.assessment;
	if (!assessment || assessment.status === "unknown")
		return unknown(assessment?.reason ?? "Rates have not been verified.");
	const invalid = (field: string): TokenEstimate => unknown(`Invalid pricing metadata: ${field}.`);
	if (assessment.status !== "verified" && assessment.status !== "free") return invalid("assessment.status");
	if (assessment.unit !== "usd-per-million-tokens") return invalid("assessment.unit");
	if (!assessment.source) return invalid("assessment.source");
	if (!assessment.conditions) return invalid("assessment.conditions");
	if (!assessment.checkedAt || !validDate(assessment.checkedAt)) return invalid("assessment.checkedAt");
	if (assessment.unavailable?.some((field) => !(CATEGORIES as readonly string[]).includes(field)))
		return invalid("assessment.unavailable");
	if (cost.tiers?.some((tier) => !Number.isSafeInteger(tier.inputTokensAbove) || tier.inputTokensAbove < 0))
		return invalid("cost.tiers.inputTokensAbove");
	if (assessment.unavailable?.some((field) => tokens[field as (typeof CATEGORIES)[number]] > 0))
		return unknown("A consumed token category has no applicable token rate.");
	const oneHour = tokens.cacheWrite1h ?? 0;
	const twelveHour = tokens.cacheWrite12h ?? 0;
	const counts = [tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite, oneHour, twelveHour];
	if (
		counts.some((count) => !Number.isSafeInteger(count) || count < 0) ||
		!Number.isSafeInteger(tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite)
	)
		return unknown("Invalid token counters.");
	if (!validDate(asOf)) return unknown("Invalid evaluation date.");
	if (asOf < assessment.checkedAt) return unknown("Evaluation date precedes the verified price check.");
	if (ageDays(assessment.checkedAt, asOf) > MAX_ASSESSMENT_AGE_DAYS)
		return unknown(`Price check is older than ${MAX_ASSESSMENT_AGE_DAYS} days; list prices may have changed.`);
	for (const key of ["maxContextTokens", "maxOutputTokens"] as const) {
		const limit = assessment[key];
		if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) return invalid(`assessment.${key}`);
	}
	if (assessment.retiredOn !== undefined && !validDate(assessment.retiredOn)) return invalid("assessment.retiredOn");
	if (assessment.retiredOn && asOf >= assessment.retiredOn) return unknown("Model contract is retired.");
	if (assessment.maxOutputTokens !== undefined && tokens.output > assessment.maxOutputTokens)
		return unknown("Output exceeds the verified contract.");
	if (
		assessment.maxContextTokens !== undefined &&
		tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output > assessment.maxContextTokens
	)
		return unknown("Request context exceeds the verified contract.");
	if (oneHour + twelveHour > tokens.cacheWrite) return unknown("Cache lifetime counters exceed total writes.");
	if (tokens.cacheWrite > oneHour + twelveHour && !tokens.shortCacheWrites)
		return unknown("Cache-write lifetime is unavailable.");
	const rates = costRates(cost, tokens.input + tokens.cacheRead + tokens.cacheWrite);
	if ((oneHour > 0 && rates.cacheWrite1h === undefined) || (twelveHour > 0 && rates.cacheWrite12h === undefined))
		return unknown("Cache-write lifetime price is unavailable.");
	const values = [cost, ...(cost.tiers ?? [])].flatMap((rate) => [
		rate.input,
		rate.output,
		rate.cacheRead,
		rate.cacheWrite,
		rate.cacheWrite1h ?? 0,
		rate.cacheWrite12h ?? 0,
	]);
	if (assessment.status === "free" && values.some((rate) => rate !== 0))
		return invalid("assessment.status (free with nonzero rates)");
	const short = tokens.cacheWrite - oneHour - twelveHour;
	// Same component order and rounding as the fork, so totals match it bit for bit.
	const input = (rates.input / PER_MILLION) * tokens.input;
	const output = (rates.output / PER_MILLION) * tokens.output;
	const cacheRead = (rates.cacheRead / PER_MILLION) * tokens.cacheRead;
	const cacheWrite =
		(rates.cacheWrite * short + (rates.cacheWrite1h ?? 0) * oneHour + (rates.cacheWrite12h ?? 0) * twelveHour) /
		PER_MILLION;
	const total = input + output + cacheRead + cacheWrite;
	return { cost: { total } };
}

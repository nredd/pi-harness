/** Offline valuation of immutable usage records through the package-local estimator. */
import { sanitize } from "../diff/view.ts";
import { tokensOf } from "./aggregate.ts";
import { estimateTokenCost } from "./estimate.ts";
import { money } from "./format.ts";
import type { Call } from "./load.ts";
import { withCuratedPricing } from "./price-table.ts";

/** Structural boundary: a model without verified pricing metadata is unknown, not zero. */
export interface PricingModel {
	provider: string;
	id: string;
	cost: unknown;
	type?: string;
}
export type Estimate = (
	model: PricingModel | undefined,
	tokens: Call,
) => { cost: { total: number } | null; reason?: string };
export type ValueCall = (call: Call) => { cost: number | null; reason?: string; basis?: string };

/**
 * Capture only already-loaded models. This function never refreshes catalogs or resolves authentication.
 * The default estimator is package-local (`./estimate.ts`): stock pi-ai exports none, and its models carry
 * no pricing `assessment`, so each loaded model first gets the curated first-party rates for its exact
 * identity (`./price-table.ts`) unless it already carries its own assessment. Only verified, fresh
 * assessments are priced.
 */
export function createValuer(
	models: readonly PricingModel[],
	estimate: Estimate | null | undefined = estimateTokenCost,
): ValueCall {
	const byId = new Map(models.map((model) => [JSON.stringify([model.provider, model.id]), withCuratedPricing(model)]));
	return (call) => {
		if (!estimate) return { cost: null, reason: "Host has no verified pricing estimator." };
		const model = byId.get(JSON.stringify([call.provider, call.model]));
		const result = estimate(model, call);
		if (result.cost === null) return { cost: null, reason: result.reason ?? "Price unavailable." };
		if (!Number.isFinite(result.cost.total) || result.cost.total < 0)
			return { cost: null, reason: "Invalid estimate." };
		const cost = model?.cost;
		const assessment = typeof cost === "object" && cost !== null && "assessment" in cost ? cost.assessment : undefined;
		const basis =
			typeof assessment === "object" && assessment !== null
				? ["source", "checkedAt", "unit", "conditions"]
						.map((key) => Reflect.get(assessment, key))
						.filter((v): v is string => typeof v === "string")
						.join("; ")
				: undefined;
		return { cost: result.cost.total, basis };
	};
}

export interface Valuation {
	/** Null when nothing is priced. A partial sum is explicitly a priced subset, never a full total. */
	cost: number | null;
	pricedEvents: number;
	unpricedEvents: number;
	pricedTokens: number;
	unpricedTokens: number;
	reasons: Map<string, number>;
	bases: Set<string>;
}

/** Value each physical event before summing; never price aggregated tokens across context tiers. */
export function valuation(calls: readonly Call[], value: ValueCall): Valuation {
	const out: Valuation = {
		cost: null,
		pricedEvents: 0,
		unpricedEvents: 0,
		pricedTokens: 0,
		unpricedTokens: 0,
		reasons: new Map(),
		bases: new Set(),
	};
	for (const call of calls) {
		const result = value(call);
		if (result.cost === null) {
			out.unpricedEvents++;
			out.unpricedTokens += tokensOf(call);
			const reason = result.reason ?? "Price unavailable.";
			out.reasons.set(reason, (out.reasons.get(reason) ?? 0) + 1);
		} else {
			if (result.basis) out.bases.add(result.basis);
			out.pricedEvents++;
			out.pricedTokens += tokensOf(call);
			out.cost = (out.cost ?? 0) + result.cost;
		}
	}
	return out;
}

/** Headline lines (estimate and coverage) shown outside the Machines tab. */
const SUMMARY_LINES = 2;
/** Distinct price bases, and distinct unpriced reasons, listed before the rest collapse into `+N more`. */
const MAX_DETAIL = 5;

/** Labels are deliberately separate from recorded cost and subscription cash charges. Every line is sanitized: basis and reasons come from loaded model metadata such as a custom `models.json`. */
export function valuationLines(calls: readonly Call[], value: ValueCall): string[] {
	return valuationText(valuation(calls, value));
}

/** Text lines for an already computed valuation. */
export function valuationText(out: Valuation): string[] {
	return [
		`Current-rate API-equivalent estimate: ${out.cost === null ? "unknown" : money(out.cost)}${out.unpricedEvents ? " (priced subset only)" : ""}`,
		`Pricing coverage: ${out.pricedEvents} priced / ${out.unpricedEvents} unpriced events; ${out.pricedTokens} priced / ${out.unpricedTokens} unpriced tokens`,
		"Assumes loaded catalog list-price conditions, not request-date billing or subscription spend; missing cache TTL stays unknown.",
		...Array.from(out.bases)
			.slice(0, MAX_DETAIL)
			.map((basis) => `Price basis: ${basis}`),
		...(out.bases.size > MAX_DETAIL ? [`Price basis: +${out.bases.size - MAX_DETAIL} more`] : []),
		...Array.from(out.reasons)
			.slice(0, MAX_DETAIL)
			.map(([reason, count]) => `Unpriced: ${count} events: ${reason}`),
		...(out.reasons.size > MAX_DETAIL
			? [
					`Unpriced: +${out.reasons.size - MAX_DETAIL} more reasons, ${Array.from(out.reasons.values())
						.slice(MAX_DETAIL)
						.reduce((n, c) => n + c, 0)} events`,
				]
			: []),
	].map(sanitize);
}

/** The Overview and Models tabs show only the estimate and coverage, then point at Machines. */
export function briefValueLines(lines: readonly string[]): string[] {
	return [...lines.slice(0, SUMMARY_LINES), "Pricing details: Machines tab."];
}

/** Compact estimate and coverage for a stat cell; a partial sum says `subset`, never a bare total. */
export function valueCells(out: Valuation): { estimate: string; coverage: string } {
	return {
		estimate: out.cost === null ? "unknown" : `${money(out.cost)}${out.unpricedEvents ? " subset" : ""}`,
		coverage: `${out.pricedEvents} of ${out.pricedEvents + out.unpricedEvents} events priced`,
	};
}

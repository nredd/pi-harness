/**
 * fallback-flag.ts -- the ONE compact indicator for "this agent ran on another
 * model than configured", shared by every renderer that shows model info.
 *
 * Rows are `label + stats` clamped from the right, so anything appended after
 * unbounded text (a description, an error, a canonical model id) is the first
 * thing a narrow terminal cuts. The flag is therefore always rendered FIRST and
 * the rest is truncated around it. Renderers must use these helpers rather than
 * building their own marker; `test/fallback-flag-renderers.test.ts` walks every
 * renderer and fails the ones that do not.
 */
import { stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { TierDisclosure } from "../model-tiers.ts";

/** Minimal theme surface, so this module has no dependency on the widgets that use it. */
interface FlagTheme {
	fg(color: string, text: string): string;
}

/** Anything that can carry the fallback: a record, details or notice details. */
export interface FallbackCarrier {
	modelFallback?: unknown;
	modelNote?: string;
	modelTier?: TierDisclosure;
}

/** Whether this tier's answer differs from the member/profile admitted for it. */
function switchedWithinTier(tier: TierDisclosure): boolean {
	if (tier.kind !== "routed" && tier.kind !== "static") return false;
	const baseline = tier.kind === "routed" ? tier.admitted : tier.member;
	return baseline !== undefined && tier.answered !== undefined && tier.answered !== baseline;
}

/** Whether `carrier` needs an actionable fallback warning, not merely tier identity. */
export const hasFallback = (carrier: FallbackCarrier | undefined): boolean => {
	if (carrier?.modelFallback !== undefined) return true;
	const tier = carrier?.modelTier;
	if (!tier) return carrier?.modelNote !== undefined;
	return tier.kind === "unmapped" || tier.kind === "unavailable" || switchedWithinTier(tier);
};

/** Plain tier identity/outcome flag, or `[fallback]`; group counts retain the same identity. */
export function fallbackFlagText(count = 1, carrier?: FallbackCarrier): string {
	const tier = carrier?.modelTier;
	const suffix = count > 1 ? ` x${count}` : "";
	return tier
		? `[@${tier.tier}${tier.kind !== "routed" && tier.kind !== "static" ? ` ${tier.kind}` : ""}${suffix}]`
		: `[fallback${suffix}]`;
}

/** Count equal flags together, keeping healthy routes separate from substitutions. */
export function groupFallbackFlags(
	carriers: readonly FallbackCarrier[],
): { carrier: FallbackCarrier; count: number }[] {
	const groups = new Map<string, { carrier: FallbackCarrier; count: number }>();
	for (const carrier of carriers) {
		const warning = hasFallback(carrier);
		if (!carrier.modelTier && !warning) continue;
		const key = `${warning}:${fallbackFlagText(1, carrier)}`;
		const group = groups.get(key);
		if (group) group.count++;
		else groups.set(key, { carrier, count: 1 });
	}
	return [...groups.values()];
}

/** The themed tier identity or actionable fallback flag for `carrier`. */
export function fallbackFlag(theme: FlagTheme, carrier: FallbackCarrier | undefined, count = 1): string {
	if (carrier?.modelTier) return theme.fg(hasFallback(carrier) ? "warning" : "dim", fallbackFlagText(count, carrier));
	return hasFallback(carrier) ? theme.fg("warning", fallbackFlagText(count, carrier)) : "";
}

/** What a flag degrades to when even it does not fit; plain so it cannot depend on a theme. */
const MINIMAL_FLAGS = ["[fb]", "!"] as const;

/**
 * Wrap control text into a fixed row budget while preserving both its opening
 * and final diagnosis around an explicit omitted-rows marker. The budget is at
 * least three rows: one each for the opening, the marker and the diagnosis.
 * A non-finite `maxRows` gets that floor rather than poisoning the slices.
 */
export function boundedWrappedRows(text: string, width: number, maxRows: number, marker: string): string[] {
	const rows = wrapTextWithAnsi(text, width);
	const budget = Number.isFinite(maxRows) ? Math.max(3, Math.trunc(maxRows)) : 3;
	if (rows.length <= budget) return rows;

	// Reserve a row for the omission marker and favor the final rows: fallback
	// diagnoses live at the end, while the first row still names the control text.
	// At least two rows are omitted, so the marker never replaces a single row.
	const firstCount = Math.max(1, Math.floor((budget - 1) / 2));
	const lastCount = budget - firstCount - 1;
	const omitted = rows.length - firstCount - lastCount;
	const omission = stripTerminalSequences(truncateToWidth(`${marker} ${omitted} more lines`, width, ""));
	return [...rows.slice(0, firstCount), omission, ...rows.slice(-lastCount)];
}

/** Policy for a leading flag in {@link withLeadingFlag}. */
export interface LeadingFlagPolicy {
	/** Carrier whose fallback status decides whether the flag warns or is a healthy tier identity. Defaults to warning. */
	carrier?: FallbackCarrier;
	/** Minimum columns `rest` must keep beside a non-warning flag; if fewer remain, the flag is dropped. Default 0. */
	minRest?: number;
}

/**
 * `prefix + flag + rest`, never wider than `width`, and the flag is never cut.
 *
 * Normal case: the prefix and the flag are reserved first and `rest` (a string,
 * or a function of the width left for it) is truncated to what remains.
 *
 * Narrow case, when `prefix + flag + " "` exceeds `width`: the prefix and then
 * the rest are dropped before the flag is. If the flag alone still does not
 * fit, it degrades to a plain `[fb]`, then `!`. Only a zero width renders
 * nothing. An empty string `rest` renders no separator after the flag, so a
 * caller sizing the flag alone gets just the flag.
 *
 * Only a warning degrades. When `policy.carrier` is a healthy route (see
 * {@link hasFallback}), the flag is dropped whole whenever it does not leave at
 * least `policy.minRest` columns (default 0), and the row is laid out without
 * it, because `[fb]` would report a fallback that never happened.
 */
/** Clip `rest` to `inner` columns using `…` when fewer than 3 columns remain so a clip never ends in a lone dot. */
function clipLeadingRest(rest: string, inner: number): string {
	return truncateToWidth(rest, inner, inner >= 3 ? "..." : "…");
}

export function withLeadingFlag(
	prefix: string,
	flag: string,
	rest: string | ((inner: number) => string),
	width: number,
	policy?: LeadingFlagPolicy,
): string {
	const warning = policy?.carrier ? hasFallback(policy.carrier) : true;
	const minRest = policy?.minRest ?? 0;
	const lead = flag ? `${prefix}${flag}${rest === "" ? "" : " "}` : prefix;
	const leadWidth = visibleWidth(lead);
	if (flag && !warning && leadWidth + minRest > width) {
		return withLeadingFlag(prefix, "", rest, width);
	}
	if (!flag || leadWidth <= width) {
		const inner = Math.max(0, width - leadWidth);
		const body = typeof rest === "function" ? rest(inner) : clipLeadingRest(rest, inner);
		return truncateToWidth(lead + body, width, width >= 3 ? "..." : "…");
	}
	const flagWidth = visibleWidth(flag);
	if (flagWidth <= width) {
		const inner = width - flagWidth - 1;
		if (inner < 1 || rest === "") return flag;
		const body = typeof rest === "function" ? rest(inner) : clipLeadingRest(rest, inner);
		return truncateToWidth(`${flag} ${body}`, width, width >= 3 ? "..." : "…");
	}
	return MINIMAL_FLAGS.find((m) => visibleWidth(m) <= width) ?? "";
}

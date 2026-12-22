/**
 * Human-readable forms of a routing decision for `/router status` and `/router explain`. Every renderer reads a
 * `Decision` or its `router:decision` record and computes nothing: each number printed is a field of that record,
 * rounded. `formatUnobserved` and `formatLearned` do the same for the ledger's view of a provider that states no
 * limit. Never injected into the prompt.
 */
import { refKey } from "./model-ref.ts";
import type { DecisionCause, SpreadBasis } from "./policy.ts";
import { type Candidate, type Decision, isoSeconds, type RouteDecision } from "./router.ts";
import type { QuotaScore } from "./selection.ts";
import type { Quantity, UsageSpanSource, UsageWindow } from "./usage.ts";
import type { SentUsage } from "./virtual-usage.ts";

const KEPT = {
	continuation: "continuations stay",
	direct: "direct requests stay",
	session: "this session stays",
} as const;

/** A score's figure alone, or why it has none. */
function figure(quota: QuotaScore): string {
	return quota.kind === "measured" ? quota.score.toFixed(3) : `fallback: ${quota.reason}`;
}

/**
 * One member's unspread score. A member whose usage cannot rank prints its reason and no number. Under a spread
 * metric the decision's `spread` follows in brackets: the heat factor and the spread value it leaves.
 */
export function formatScore(
	candidate: Pick<Candidate, "score" | "spread"> | Pick<RouteDecision["candidates"][number], "quota" | "spread">,
): string {
	const quota = "quota" in candidate ? candidate.quota : candidate.score;
	const { spread } = candidate;
	if (quota.kind === "fallback") return `fallback: ${quota.reason}`;
	const prefix = quota.basis === "inferred" ? "~" : "";
	const basis = quota.basis === "inferred" ? " (estimated)" : quota.basis === "observed" ? " (local)" : "";
	const stale = quota.stale === undefined ? "" : `, stale ${Math.floor(quota.stale / 60_000)}m`;
	const readings = spread ? ` (x spread ${spread.factor.toFixed(3)} = ${spread.value.toFixed(3)})` : "";
	return `${prefix}score ${quota.score.toFixed(3)}${readings}, limiting ${quota.window}${basis}${stale}`;
}

/** A placement heat moved off the best: its score, the best's and what the best had to exceed to exclude it. */
function spreadText({ chosen, best, threshold }: SpreadBasis): string {
	return `spread inside the switch margin (${figure(chosen)} against ${figure(best)}, out above ${threshold.toFixed(3)})`;
}

/**
 * Why a decision chose its model, from its `cause` alone: ranked first, spread off the best inside the switch
 * margin, switched, kept by which rule, or kept by the switch margin with the incumbent's score, the best
 * challenger's and the threshold it had to exceed. Every figure is an unspread score.
 */
export function formatCause(cause: DecisionCause): string {
	if (cause.kind === "exhausted") return "every model is unavailable";
	if (cause.kind === "ranked-first") return "ranked first";
	if (cause.kind === "spread") return spreadText(cause);
	if (cause.kind === "switched") return `switched: ${cause.spread ? spreadText(cause.spread) : "ranked first"}`;
	if (cause.by !== "margin") return `kept: ${KEPT[cause.by]} on the model that last answered`;
	const threshold = cause.threshold === undefined ? "" : `, moves above ${cause.threshold.toFixed(3)}`;
	return `kept: within the switch margin (${figure(cause.incumbent)} against ${figure(cause.best)}${threshold})`;
}

/** Multi-line form of one `router:decision` record for `/router status`. */
export function formatDecision(decision: RouteDecision): string {
	const lines = [
		`${isoSeconds(decision.at)} router/${decision.profile} ${decision.reason} -> ${decision.chosen} (${decision.strategy}; ${formatCause(decision.cause)})`,
	];
	for (const c of decision.candidates) {
		const age = c.ageMs === undefined ? "no data" : `data ${Math.floor(c.ageMs / 60_000)}m old`;
		lines.push(`    ${c.model}: ${formatScore(c)}, ${age}`);
	}
	for (const b of decision.blocked) lines.push(`    ${b.model}: ${b.reason}`);
	return lines.join("\n");
}

/** The `/router status` lines of a profile's fresh-dispatch decision: its route, then every chain member. */
export function formatProfile(decision: Decision): string[] {
	const { chosen } = decision;
	return [
		`router/${decision.profile} (${decision.strategy}) -> ${chosen ? refKey(chosen.entry) : "exhausted"}`,
		...decision.candidates.map((candidate) => `  ${refKey(candidate.entry)}: ${formatScore(candidate)}`),
		...decision.blocked.map((block) => `  ${refKey(block.entry)}: ${block.reason}`),
	];
}

/** A count as status prints it: whole below a thousand, then `300k`, then `1.2M`. */
function compact(count: number): string {
	if (count < 1_000) return String(Math.round(count));
	return count < 999_500 ? `${Math.round(count / 1_000)}k` : `${(count / 1_000_000).toFixed(1)}M`;
}

/**
 * The `/router status` text of a provider that states no limit and has never refused: what it was sent, and no
 * limit, percentage or window.
 */
export function formatUnobserved(sent: SentUsage): string {
	const requests = `${sent.requests} request${sent.requests === 1 ? "" : "s"}`;
	return `limit not observed; ${requests}, ${compact(sent.tokens)} tokens in ${sent.span}`;
}

const LEARNED_ON = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

const LEVEL = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/** A window the ledger learned: `learnedAt` comes with the level as `quantity.limit`, counted in `quantity.unit`. */
export type LearnedWindow = Pick<UsageWindow<UsageSpanSource>, "name" | "usedPercent" | "blocks"> & {
	learnedAt: number;
	quantity: Pick<Quantity, "unit"> & { limit: number };
};

/**
 * Whether `window` is one the ledger learned and can be printed as such: it says when a refusal set its level and
 * what that level is. A window with a `learnedAt` and no `quantity.limit` is not: nothing would print for its level.
 */
export function isLearnedWindow<W extends Pick<UsageWindow<UsageSpanSource>, "learnedAt" | "quantity">>(
	window: W,
): window is W & LearnedWindow {
	return window.learnedAt !== undefined && window.quantity?.limit !== undefined;
}

/**
 * The `/router status` text of one learned window. While its limit blocks: its share used, its period and the UTC
 * day a refusal last confirmed it. Once it only ranks (`blocks: false`): the level as a lower bound, and no share.
 */
export function formatLearned(window: LearnedWindow): string {
	if (window.blocks === false)
		return `at least ${LEVEL.format(window.quantity.limit)} ${window.quantity.unit}/${window.name}, re-checking`;
	return `~${Math.round(window.usedPercent)}% of ${window.name} (learned ${LEARNED_ON.format(window.learnedAt)})`;
}

/** Where a session's next request would route, and why, for `/router status`. Absent `chosen` means exhausted. */
export interface SessionForecast {
	chosen?: string;
	why: string;
}

/** The forecast a decision makes for the request it answers (#1861): its route and its cause. */
export function forecastOf(decision: Decision): SessionForecast {
	const { chosen, cause } = decision;
	return { ...(chosen ? { chosen: refKey(chosen.entry) } : {}), why: formatCause(cause) };
}

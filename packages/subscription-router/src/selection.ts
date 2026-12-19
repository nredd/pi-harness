/** Pure reset-aware ranking. Eligibility and quota confirmation remain the router's job. */
import type { Strategy } from "./config.ts";
import type { ModelRef } from "./model-ref.ts";
import { modelMatchesFamily, type UsageSnapshot } from "./usage.ts";

/** A score is diagnostic only: it never blocks quota or refreshes usage. */
export type QuotaScore =
	| {
			kind: "measured";
			score: number;
			window: string;
			roundoff?: number;
			stale?: number;
			basis?: "observed" | "inferred";
	  }
	| { kind: "fallback"; reason: string };

type MeasuredScore = Extract<QuotaScore, { kind: "measured" }>;

/**
 * How long past `retrievedAt` a snapshot that has outlived its cache TTL still
 * counts as measured data (15 min, three TTLs). Usage only drifts slowly, and
 * routing never reads the network, so a just-expired read is a far better
 * signal than "unknown". Without this a new child whose first route races the
 * background refresh always saw its peers as fallback and picked chain[0].
 * Reduced trust means: marked `stale` in the score and decision log. It is not
 * discounted numerically, which would re-bias the ranking.
 */
export const STALE_GRACE_MS = 15 * 60_000;

/** Precedence rank shared by legacy balanced selection and v1 policies: measured > fallback/unknown. */
export function quotaKindRank(kind: QuotaScore["kind"] | "unknown"): number {
	return kind === "measured" ? 1 : 0;
}

/**
 * Confidence in a window whose limit the router assumed (`basis: "inferred"`), as a share of its remaining
 * quota (#1862). An assumption, not a measurement: an estimate ranks on the same scale as reported usage but
 * counts a quarter of its headroom, with no reset-pace or idle bonus, so a fresh estimate scores at most this
 * and wins only over providers whose own score is below it.
 */
export const ESTIMATE_CONFIDENCE = 0.25;

/**
 * Remaining quota (`0..1`) and share of the window left (`0.05..1`) as every ranking policy weighs them: an
 * estimated window is discounted by `ESTIMATE_CONFIDENCE` and its assumed reset earns no pace bonus.
 */
export function rankedHeadroom(
	window: { basis?: string },
	remaining: number,
	timeLeft: number,
): { remaining: number; timeLeft: number } {
	return window.basis === "inferred"
		? { remaining: remaining * ESTIMATE_CONFIDENCE, timeLeft: 1 }
		: { remaining, timeLeft };
}

/**
 * Rank applicable windows by the tightest remaining quota per time left; fresh, or stale within `STALE_GRACE_MS`.
 * `fresh` is the caller's freshness observation (`isFreshReading`, or `wallFresh` for standalone timestamp-only
 * snapshots), captured once at its boundary; scoring never consults a clock for it.
 */
export function scoreQuota(
	model: ModelRef,
	snapshot: UsageSnapshot | undefined,
	now: number,
	fresh: boolean,
): QuotaScore {
	if (!snapshot) return { kind: "fallback", reason: "usage missing" };
	if (snapshot.status !== "available" && snapshot.status !== "stale") {
		return { kind: "fallback", reason: `usage ${snapshot.status}` };
	}
	const age = Math.max(0, now - snapshot.retrievedAt);
	const expired = !fresh;
	if (expired && age > STALE_GRACE_MS) return { kind: "fallback", reason: "usage stale" };
	let limiting: MeasuredScore | undefined;
	for (const window of snapshot.windows) {
		if (window.scope === "model" && !window.families?.some((family) => modelMatchesFamily(model.id, family))) continue;
		if (window.resetAt !== undefined && Number.isFinite(window.resetAt) && window.resetAt <= now) continue;
		if (!Number.isFinite(window.usedPercent) || window.usedPercent < 0) continue;
		const duration = window.durationMs;
		const { remaining, timeLeft } = rankedHeadroom(
			window,
			1 - Math.min(window.usedPercent, 100) / 100,
			window.resetAt !== undefined &&
				Number.isFinite(window.resetAt) &&
				duration !== undefined &&
				Number.isFinite(duration) &&
				duration > 0
				? Math.max(0.05, Math.min(1, (window.resetAt - now) / duration))
				: 1,
		);
		const score = remaining / timeLeft;
		// Subtracting utilization from one has absolute error even when remaining quota is tiny.
		if (!limiting || score < limiting.score) {
			const basis = window.basis === "observed" || window.basis === "inferred" ? window.basis : undefined;
			limiting = {
				kind: "measured",
				score,
				window: window.name,
				roundoff: (Number.EPSILON * 4) / timeLeft,
				...(basis ? { basis } : {}),
			};
		}
	}
	if (!limiting) {
		if (!expired && snapshot.credits?.unlimited) {
			return { kind: "measured", score: 1, window: "unlimited" };
		}
		return { kind: "fallback", reason: "no applicable active windows" };
	}
	return expired ? { ...limiting, stale: age } : limiting;
}

/** Strict ordering: measured, fallback; equal values retain chain order. */
function better(a: QuotaScore, b: QuotaScore): boolean {
	const diff = quotaKindRank(a.kind) - quotaKindRank(b.kind);
	if (diff !== 0) return diff > 0;
	return a.kind === "measured" && b.kind === "measured" && a.score > b.score;
}

/** Keep a mathematical 20% tie sticky despite quota-percentage floating-point roundoff. */
function beatsHysteresis(challenger: MeasuredScore, incumbent: MeasuredScore): boolean {
	if (incumbent.score === 0) return challenger.score > 0;
	const threshold = incumbent.score * 1.2;
	const roundoff =
		(Math.abs(challenger.score) + Math.abs(threshold)) * Number.EPSILON * 4 +
		(challenger.roundoff ?? 0) +
		(incumbent.roundoff ?? 0) * 1.2;
	return challenger.score - threshold > roundoff;
}

/** Select an eligible candidate index, optionally preserving a new prompt's incumbent. */
export function selectCandidate(
	scores: readonly QuotaScore[],
	strategy: Strategy = "ordered",
	incumbent?: number,
): number {
	const first = scores[0];
	if (!first) return -1;
	if (strategy === "ordered") return 0;
	let best = 0;
	let challenger = first;
	for (const [i, score] of scores.entries()) {
		if (better(score, challenger)) {
			best = i;
			challenger = score;
		}
	}
	const current = incumbent === undefined ? undefined : scores[incumbent];
	if (current && incumbent !== undefined && quotaKindRank(current.kind) === quotaKindRank(challenger.kind)) {
		if (current.kind !== "measured" || !beatsHysteresis(challenger as MeasuredScore, current)) return incumbent;
	}
	return best;
}

/** Human-readable status, deliberately never injected into the prompt. */
export function formatScore(score: QuotaScore): string {
	if (score.kind === "fallback") return `fallback: ${score.reason}`;
	const prefix = score.basis === "inferred" ? "~" : "";
	const basis =
		score.basis === "inferred" ? ` (estimated, x${ESTIMATE_CONFIDENCE})` : score.basis === "observed" ? " (local)" : "";
	const stale = score.stale === undefined ? "" : `, stale ${Math.floor(score.stale / 60_000)}m`;
	return `${prefix}score ${score.score.toFixed(3)}, limiting ${score.window}${basis}${stale}`;
}

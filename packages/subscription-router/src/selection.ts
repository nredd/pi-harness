/** Pure reset-aware ranking. Eligibility and quota confirmation remain the router's job. */
import type { Strategy } from "./config.ts";
import type { ModelRef } from "./model-ref.ts";
import { modelMatchesFamily, type UsageSnapshot } from "./usage.ts";

/** A score is diagnostic only: it never blocks quota or refreshes usage. */
export type QuotaScore =
	| { kind: "unlimited" }
	| { kind: "unmeasured-subscription" }
	| { kind: "measured"; score: number; window: string; roundoff?: number; stale?: number }
	| { kind: "fallback"; reason: string };

type MeasuredScore = Extract<QuotaScore, { kind: "measured" }>;

/**
 * How long past `retrievedAt` a snapshot that has outlived its cache TTL still
 * counts as measured data (15 min, three TTLs). Usage only drifts slowly, and
 * routing never reads the network, so a just-expired read is a far better
 * signal than "unknown". Without this a new child whose first route races the
 * background refresh always saw its peers as fallback and picked chain[0].
 * Reduced trust means: marked `stale` in the score and decision log, and never
 * unlimited. It is not discounted numerically, which would re-bias the ranking.
 */
export const STALE_GRACE_MS = 15 * 60_000;

/** Whether `snapshot` leaves an unmeasured subscription with no collector data to score. */
export function isUnmeasuredSubscriptionSnapshot(
	unmeasuredSubscription: boolean | undefined,
	snapshot: UsageSnapshot | undefined,
): boolean {
	return Boolean(unmeasuredSubscription && (!snapshot || snapshot.status === "unavailable"));
}

/** Precedence rank shared by legacy balanced selection and v1 policies: unlimited > unmeasured-subscription > measured > fallback/unknown. */
export function quotaKindRank(kind: QuotaScore["kind"] | "unknown"): number {
	switch (kind) {
		case "unlimited":
			return 3;
		case "unmeasured-subscription":
			return 2;
		case "measured":
			return 1;
		case "fallback":
		case "unknown":
			return 0;
	}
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
	unmeasuredSubscription = false,
): QuotaScore {
	if (isUnmeasuredSubscriptionSnapshot(unmeasuredSubscription, snapshot)) {
		return { kind: "unmeasured-subscription" };
	}
	if (!snapshot) return { kind: "fallback", reason: "usage missing" };
	if (snapshot.status !== "available" && snapshot.status !== "stale") {
		return { kind: "fallback", reason: `usage ${snapshot.status}` };
	}
	const age = Math.max(0, now - snapshot.retrievedAt);
	const expired = !fresh;
	if (expired && age > STALE_GRACE_MS) return { kind: "fallback", reason: "usage stale" };
	if (!expired && snapshot.credits?.unlimited) return { kind: "unlimited" };
	let limiting: MeasuredScore | undefined;
	for (const window of snapshot.windows) {
		if (window.scope === "model" && !window.families?.some((family) => modelMatchesFamily(model.id, family))) continue;
		if (window.resetAt !== undefined && Number.isFinite(window.resetAt) && window.resetAt <= now) continue;
		if (!Number.isFinite(window.usedPercent) || window.usedPercent < 0) continue;
		const duration = window.durationMs;
		const timeLeft =
			window.resetAt !== undefined &&
			Number.isFinite(window.resetAt) &&
			duration !== undefined &&
			Number.isFinite(duration) &&
			duration > 0
				? Math.max(0.05, Math.min(1, (window.resetAt - now) / duration))
				: 1;
		const score = (1 - Math.min(window.usedPercent, 100) / 100) / timeLeft;
		// Subtracting utilization from one has absolute error even when remaining quota is tiny.
		if (!limiting || score < limiting.score)
			limiting = { kind: "measured", score, window: window.name, roundoff: (Number.EPSILON * 4) / timeLeft };
	}
	if (!limiting) return { kind: "fallback", reason: "no applicable active windows" };
	return expired ? { ...limiting, stale: age } : limiting;
}

/** Strict ordering: unlimited, unmeasured subscription, measured, fallback; equal values retain chain order. */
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
	if (score.kind === "unlimited") return "unlimited";
	if (score.kind === "unmeasured-subscription") return "unmeasured subscription (preferred)";
	const stale = score.stale === undefined ? "" : `, stale ${Math.floor(score.stale / 60_000)}m`;
	return `score ${score.score.toFixed(3)}, limiting ${score.window}${stale}`;
}

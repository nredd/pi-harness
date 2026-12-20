/** Pure reset-aware ranking. Eligibility and quota confirmation remain the router's job. */
import type { Strategy } from "./config.ts";
import type { ModelRef } from "./model-ref.ts";
import { type Knowledge, type Measurement, toKnowledge } from "./observation.ts";
import type { UsageSnapshot } from "./usage.ts";

export { STALE_GRACE_MS } from "./observation.ts";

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

/** Precedence rank shared by legacy balanced selection and v1 policies: measured > fallback/unknown. */
export function quotaKindRank(kind: QuotaScore["kind"] | "unknown"): number {
	return kind === "measured" ? 1 : 0;
}

/** The `basis` a legacy score or metric serializes for a window's measurement; a reported figure carries none. */
export function basisOf(measurement: Measurement): "observed" | "inferred" | undefined {
	return measurement === "declared" ? "observed" : measurement === "estimated" ? "inferred" : undefined;
}

/** Rank observed windows by the tightest remaining quota per time left at `at`, the instant they were observed. */
export function scoreKnowledge(knowledge: Knowledge, at: number): QuotaScore {
	if (knowledge.unknown !== undefined) return { kind: "fallback", reason: knowledge.unknown };
	let limiting: MeasuredScore | undefined;
	for (const window of knowledge.windows) {
		if (!window.active || window.used === null) continue;
		const timeLeft =
			window.resetAt !== null && window.durationMs !== null && window.durationMs > 0
				? Math.max(0.05, Math.min(1, (window.resetAt - at) / window.durationMs))
				: 1;
		const score = (1 - Math.min(window.used, 100) / 100) / timeLeft;
		// Subtracting utilization from one has absolute error even when remaining quota is tiny.
		if (!limiting || score < limiting.score) {
			const basis = basisOf(window.measurement);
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
		if (knowledge.unlimited) return { kind: "measured", score: 1, window: "unlimited" };
		return { kind: "fallback", reason: "no applicable active windows" };
	}
	return knowledge.staleMs === undefined ? limiting : { ...limiting, stale: knowledge.staleMs };
}

/**
 * `scoreKnowledge` of one snapshot; fresh, or stale within `STALE_GRACE_MS`. `fresh` is the caller's freshness
 * observation (`isFreshReading`, or `wallFresh` for standalone timestamp-only snapshots), captured once at its
 * boundary; scoring never consults a clock for it.
 */
export function scoreQuota(
	model: ModelRef,
	snapshot: UsageSnapshot | undefined,
	now: number,
	fresh: boolean,
): QuotaScore {
	return scoreKnowledge(toKnowledge(snapshot, model.id, now, fresh), now);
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
	const basis = score.basis === "inferred" ? " (estimated)" : score.basis === "observed" ? " (local)" : "";
	const stale = score.stale === undefined ? "" : `, stale ${Math.floor(score.stale / 60_000)}m`;
	return `${prefix}score ${score.score.toFixed(3)}, limiting ${score.window}${basis}${stale}`;
}

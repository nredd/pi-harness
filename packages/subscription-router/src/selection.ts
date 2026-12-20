/** Pure ranking: the one score, the one comparator and the legacy score shape. Eligibility stays the router's job. */
import type { Strategy } from "./config.ts";
import { DEFAULTS } from "./defaults.ts";
import type { DiversityState } from "./diversity.ts";
import type { ModelRef } from "./model-ref.ts";
import { type Knowledge, type Measurement, toKnowledge } from "./observation.ts";
import type { UsageSnapshot } from "./usage.ts";

export { STALE_GRACE_MS } from "./observation.ts";

/** Which windows a `remaining` metric reads: every applicable one, or those of one name. */
export type WindowSelector = "binding" | { name: string };

/**
 * What a policy ranks by. `chain` is chain order alone. `remaining` is the least remaining fraction of the selected
 * windows. `pace` is the least remaining fraction per share of the window's time left, optionally capped, and with
 * `spread` weighted by its quota group's idle time and dispatch heat.
 */
export type RankMetric =
	| { kind: "chain" }
	| { kind: "remaining"; window: WindowSelector }
	| { kind: "pace"; cap?: number; spread?: { halfLifeMs: number } };

/** The uncapped, unspread pace: the legacy `balanced` rank, and the diagnostic score every candidate carries. */
export const PACE: RankMetric & { kind: "pace" } = { kind: "pace" };

/**
 * One member's standing under one metric. `base` is the limiting window's figure and `value` is `base` weighted by
 * `spread` (1 without one); `limiter` names the window or tied windows that set `base`, `measurement` says where
 * their figure came from, and `roundoff` bounds the absolute error of `base`. A member whose usage cannot rank is
 * unknown, with the reason and nothing else.
 */
export type Score =
	| {
			kind: "measured";
			value: number;
			base: number;
			limiter: string[];
			measurement: Measurement;
			spread: number;
			roundoff: number;
	  }
	| { kind: "unknown"; reason: string };

/** The legacy serialized score. Diagnostic only: it never blocks quota or refreshes usage. */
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

/** `1 - used / 100` is off by up to this much however little quota is left. */
const ROUNDOFF = 4 * Number.EPSILON;
/** Least to most indirect; tied `remaining` limiters report the most indirect. */
const INDIRECTION: readonly Measurement[] = ["reported", "declared", "estimated"];

/** The `basis` a legacy score or metric serializes for a window's measurement; a reported figure carries none. */
export function basisOf(measurement: Measurement): "observed" | "inferred" | undefined {
	return measurement === "declared" ? "observed" : measurement === "estimated" ? "inferred" : undefined;
}

/**
 * The one score: `knowledge` under `metric` at `at`, the instant it was observed. `heat` is the member's quota group
 * in the dispatch-heat snapshot; only a `spread` metric reads it. Pure.
 */
export function score(
	metric: Exclude<RankMetric, { kind: "chain" }>,
	knowledge: Knowledge,
	at: number,
	heat?: DiversityState,
): Score {
	if (knowledge.unknown !== undefined) return { kind: "unknown", reason: knowledge.unknown };
	const paced = metric.kind === "pace";
	const cap = paced && metric.cap !== undefined ? metric.cap : Number.POSITIVE_INFINITY;
	// Kept bytes: the uncapped pace carries its true bound, scaled by time left and absent when unlimited. Every
	// other metric keeps the flat bound its margin always allowed.
	const scaled = paced && metric.cap === undefined;
	let limiting: Pick<Extract<Score, { kind: "measured" }>, "base" | "limiter" | "measurement" | "roundoff"> | undefined;
	for (const window of knowledge.windows) {
		if (!window.active || window.used === null) continue;
		if (metric.kind === "remaining" && metric.window !== "binding" && window.name !== metric.window.name) continue;
		const timeLeft =
			paced && window.resetAt !== null && window.durationMs !== null && window.durationMs > 0
				? Math.max(DEFAULTS.timeLeftFloor, Math.min(1, (window.resetAt - at) / window.durationMs))
				: 1;
		const base = Math.min(cap, (1 - Math.min(window.used, 100) / 100) / timeLeft);
		if (!limiting || base < limiting.base) {
			const roundoff = scaled ? ROUNDOFF / timeLeft : ROUNDOFF;
			limiting = { base, limiter: [window.name], measurement: window.measurement, roundoff };
		} else if (!paced && base === limiting.base) {
			// Only `remaining` names every tied window; a pace keeps the first.
			limiting.limiter.push(window.name);
			if (INDIRECTION.indexOf(window.measurement) > INDIRECTION.indexOf(limiting.measurement))
				limiting.measurement = window.measurement;
		}
	}
	if (!limiting) {
		if (!knowledge.unlimited) return { kind: "unknown", reason: "no applicable active windows" };
		limiting = { base: 1, limiter: ["unlimited"], measurement: "reported", roundoff: scaled ? 0 : ROUNDOFF };
	}
	const { base } = limiting;
	if (!paced || !metric.spread) return { kind: "measured", value: base, ...limiting, spread: 1 };
	const [busy, idle] = DEFAULTS.idleRange;
	const idleFactor =
		heat?.lastRoutedAt === undefined
			? idle
			: idle - (idle - busy) * 2 ** (-Math.max(0, at - heat.lastRoutedAt) / metric.spread.halfLifeMs);
	const load = 1 + DEFAULTS.heatWeight * (heat?.heat ?? 0);
	// No headroom stays exactly zero whatever the heat.
	return {
		kind: "measured",
		value: base <= 0 ? 0 : (base * idleFactor) / load,
		...limiting,
		spread: idleFactor / load,
	};
}

/** Rank order: measured before unknown, then the higher `by`. Zero leaves the tie to chain order. */
export function compareScores(a: Score, b: Score, by: "value" | "base" = "value"): number {
	if (a.kind === "measured" && b.kind === "measured") return b[by] - a[by];
	return Number(b.kind === "measured") - Number(a.kind === "measured");
}

/**
 * The one margin comparator: whether `incumbent` holds against `best`, the first-ranked member. It holds unless
 * `best` is measured and it is not, or `best` exceeds `(1 + margin) * incumbent` by more than the two scores'
 * roundoff. A zero incumbent yields to any positive score.
 */
export function keepsIncumbent(incumbent: Score, best: Score, margin: number, by: "value" | "base" = "value"): boolean {
	if (best.kind !== "measured") return true;
	if (incumbent.kind !== "measured") return false;
	if (incumbent[by] === 0) return best[by] === 0;
	const threshold = (1 + margin) * incumbent[by];
	const error =
		ROUNDOFF * (Math.abs(best[by]) + Math.abs(threshold)) + best.roundoff + (1 + margin) * incumbent.roundoff;
	return best[by] - threshold <= error;
}

/** The legacy serialized shape of an uncapped `pace` score; `staleMs` is its knowledge's. */
export function toQuotaScore(scored: Score, staleMs?: number): QuotaScore {
	if (scored.kind === "unknown") return { kind: "fallback", reason: scored.reason };
	const basis = basisOf(scored.measurement);
	return {
		kind: "measured",
		score: scored.value,
		window: scored.limiter.join(","),
		...(scored.roundoff ? { roundoff: scored.roundoff } : {}),
		...(basis ? { basis } : {}),
		...(staleMs === undefined ? {} : { stale: staleMs }),
	};
}

/**
 * The legacy score of one snapshot; fresh, or stale within `DEFAULTS.staleGraceMs`. `fresh` is the caller's
 * freshness observation (`isFreshReading`, or `wallFresh` for standalone timestamp-only snapshots), captured once at
 * its boundary; scoring never consults a clock for it. Kept for tests and callers that hold a raw snapshot.
 */
export function scoreQuota(
	model: ModelRef,
	snapshot: UsageSnapshot | undefined,
	now: number,
	fresh: boolean,
): QuotaScore {
	const knowledge = toKnowledge(snapshot, model.id, now, fresh);
	return toQuotaScore(score(PACE, knowledge, now), knowledge.staleMs);
}

/**
 * Legacy index selection over serialized scores: the first-ranked index, or `incumbent` while it holds the default
 * margin. Routing ranks in `evaluateObservation`; this stays because the frozen differential property compares it
 * with the oracle, which proves the one comparator against the legacy one.
 */
export function selectCandidate(
	scores: readonly QuotaScore[],
	strategy: Strategy = "ordered",
	incumbent?: number,
): number {
	if (!scores.length) return -1;
	if (strategy === "ordered") return 0;
	const parsed = scores.map(
		(quota): Score =>
			quota.kind === "fallback"
				? { kind: "unknown", reason: quota.reason }
				: {
						kind: "measured",
						value: quota.score,
						base: quota.score,
						limiter: [quota.window],
						measurement: "reported",
						spread: 1,
						roundoff: quota.roundoff ?? 0,
					},
	);
	let best = 0;
	for (const [index, candidate] of parsed.entries())
		if (compareScores(candidate, parsed[best] as Score) < 0) best = index;
	const current = incumbent === undefined ? undefined : parsed[incumbent];
	return current && keepsIncumbent(current, parsed[best] as Score, DEFAULTS.switchMargin)
		? (incumbent as number)
		: best;
}

/** Human-readable status, deliberately never injected into the prompt. */
export function formatScore(quota: QuotaScore): string {
	if (quota.kind === "fallback") return `fallback: ${quota.reason}`;
	const prefix = quota.basis === "inferred" ? "~" : "";
	const basis = quota.basis === "inferred" ? " (estimated)" : quota.basis === "observed" ? " (local)" : "";
	const stale = quota.stale === undefined ? "" : `, stale ${Math.floor(quota.stale / 60_000)}m`;
	return `${prefix}score ${quota.score.toFixed(3)}, limiting ${quota.window}${basis}${stale}`;
}

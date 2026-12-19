/**
 * Provider-diversity scoring and decaying dispatch heat queue.
 *
 * Weights damped reset-aware headroom by idle-time freshness and decaying dispatch
 * heat per `quotaGroup` so fresh sessions and parallel fan-outs spread across healthy
 * providers without thrashing active-session KV caches.
 */

/** Default exponential heat half-life (5 minutes). */
export const DEFAULT_HALF_LIFE_MS = 5 * 60_000;
/** Active-session warm window: user turns within this span stay KV-cache sticky on unpenalized headroom. */
export const WARM_SESSION_MS = 5 * 60_000;
/** Default heat penalty coefficient `eta` in `D_i(t) = S_i(t) * A_g(t) / (1 + eta * h_g(t))`. */
export const DEFAULT_HEAT_WEIGHT = 1;

/** Read-only diversity snapshot for one `quotaGroup` at evaluation time. */
export interface DiversityState {
	readonly heat: number;
	readonly lastRoutedAt?: number;
	readonly seq?: number;
}

/**
 * Damped reset-aware headroom `S_i(t)` in `[0, 5]`: linear in remaining quota per clamped time left
 * (`remaining / clamp(timeLeft, 0.05, 1)`) and capped at `5` so imminent resets do not monopolize
 * parallel fan-outs while preserving weekly expiry draining, and strictly `0` when remaining is `0`.
 */
export function dampedHeadroom(remaining: number, timeLeft: number): number {
	if (remaining <= 0) return 0;
	const clamped = Math.max(0.05, Math.min(1, timeLeft));
	return Math.min(5, remaining / clamped);
}

/**
 * Diversity-weighted score `D_i(t) = S_i(t) * A_g(t) / (1 + eta * h_g(t))`.
 *
 * `A_g(t) in [1, 2]` grows with idle time since `lastRoutedAt` (2 when never routed), or stays `1` when
 * `idleBonus` is off (estimated headroom earns none).
 * Zero headroom always yields `0`.
 */
export function diversityScore(
	headroom: number,
	state: DiversityState | undefined,
	now: number,
	halfLifeMs = DEFAULT_HALF_LIFE_MS,
	eta = DEFAULT_HEAT_WEIGHT,
	idleBonus = true,
): number {
	if (headroom <= 0) return 0;
	const idleFactor = !idleBonus
		? 1
		: state?.lastRoutedAt === undefined
			? 2
			: 2 - 2 ** (-Math.max(0, now - state.lastRoutedAt) / halfLifeMs);
	const heat = state?.heat ?? 0;
	return (headroom * idleFactor) / (1 + eta * heat);
}

interface HeatEntry {
	heat: number;
	updatedAt: number;
	lastRoutedAt: number;
	seq: number;
}

/** Clock-injected, in-process decaying dispatch heat queue keyed by `quotaGroup`. */
export class DiversityQueue {
	private readonly entries = new Map<string, HeatEntry>();
	private seq = 0;

	constructor(
		private readonly now: () => number = Date.now,
		private readonly defaultHalfLifeMs = DEFAULT_HALF_LIFE_MS,
	) {}

	/** Decayed dispatch heat `h_g(t) = h_g(t_0) * 2^(-dt / H)` at `now`. */
	heatAt(quotaGroup: string, at = this.now(), halfLifeMs = this.defaultHalfLifeMs): number {
		const entry = this.entries.get(quotaGroup);
		if (!entry) return 0;
		const dt = Math.max(0, at - entry.updatedAt);
		return entry.heat * 2 ** (-dt / halfLifeMs);
	}

	/** Timestamp of the most recent recorded dispatch to `quotaGroup`, or `undefined`. */
	lastRoutedAt(quotaGroup: string): number | undefined {
		return this.entries.get(quotaGroup)?.lastRoutedAt;
	}

	/** Record one fresh dispatch to `quotaGroup`, incrementing its decayed heat and monotonic sequence. */
	record(quotaGroup: string, at = this.now(), halfLifeMs = this.defaultHalfLifeMs): void {
		const heat = this.heatAt(quotaGroup, at, halfLifeMs) + 1;
		this.entries.set(quotaGroup, { heat, updatedAt: at, lastRoutedAt: at, seq: ++this.seq });
	}

	/** Refresh `lastRoutedAt` for a steady-state warm user turn without incrementing dispatch heat. */
	touch(quotaGroup: string, at = this.now(), halfLifeMs = this.defaultHalfLifeMs): void {
		const heat = this.heatAt(quotaGroup, at, halfLifeMs);
		const seq = this.entries.get(quotaGroup)?.seq ?? ++this.seq;
		this.entries.set(quotaGroup, { heat, updatedAt: at, lastRoutedAt: at, seq });
	}

	/** Read-only snapshot of every tracked `quotaGroup` at `now` for pure policy evaluation. */
	snapshot(at = this.now(), halfLifeMs = this.defaultHalfLifeMs): ReadonlyMap<string, DiversityState> {
		const result = new Map<string, DiversityState>();
		for (const [group, entry] of this.entries) {
			result.set(group, {
				heat: this.heatAt(group, at, halfLifeMs),
				lastRoutedAt: entry.lastRoutedAt,
				seq: entry.seq,
			});
		}
		return result;
	}

	/** Clear all heat and recency state (called on `/router reset`). */
	clear(): void {
		this.entries.clear();
		this.seq = 0;
	}
}

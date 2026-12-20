/**
 * Decaying dispatch heat per `quotaGroup`. A spread `pace` score (`score`, `src/selection.ts`) reads a snapshot of
 * it so fresh sessions and parallel fan-outs spread across healthy providers without thrashing the KV caches of
 * active sessions.
 */
import { DEFAULTS } from "./defaults.ts";

/** Read-only diversity snapshot for one `quotaGroup` at evaluation time. */
export interface DiversityState {
	readonly heat: number;
	readonly lastRoutedAt?: number;
	readonly seq?: number;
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
		private readonly defaultHalfLifeMs: number = DEFAULTS.halfLifeMs,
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

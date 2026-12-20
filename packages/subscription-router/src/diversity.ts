/**
 * Decaying dispatch heat per `quotaGroup`. A spread `pace` score (`score`, `src/selection.ts`) reads a snapshot of
 * it so fresh sessions and parallel fan-outs spread across the providers inside the band (`settle`,
 * `src/affinity.ts`). Heat never moves a warm session: only `Router.commit` writes it.
 */
import { DEFAULTS } from "./defaults.ts";

/** Read-only diversity snapshot for one `quotaGroup` at evaluation time. */
export interface DiversityState {
	readonly heat: number;
}

interface HeatEntry {
	heat: number;
	updatedAt: number;
}

/** Clock-injected, in-process decaying dispatch heat queue keyed by `quotaGroup`. */
export class DiversityQueue {
	private readonly entries = new Map<string, HeatEntry>();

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

	/** Record one placement on `quotaGroup`, incrementing its decayed heat. */
	record(quotaGroup: string, at = this.now(), halfLifeMs = this.defaultHalfLifeMs): void {
		this.entries.set(quotaGroup, { heat: this.heatAt(quotaGroup, at, halfLifeMs) + 1, updatedAt: at });
	}

	/** Read-only snapshot of every tracked `quotaGroup` at `now` for pure policy evaluation. */
	snapshot(at = this.now(), halfLifeMs = this.defaultHalfLifeMs): ReadonlyMap<string, DiversityState> {
		const result = new Map<string, DiversityState>();
		for (const group of this.entries.keys()) result.set(group, { heat: this.heatAt(group, at, halfLifeMs) });
		return result;
	}

	/** Clear all heat (called on `/router reset`). */
	clear(): void {
		this.entries.clear();
	}
}

/**
 * Confirmed quota exhaustion, per `(provider, family)`.
 *
 * A mark is read-confirmed (a fresh usage read that shows the block); failure-inferred
 * marks and `Router.confirm` were removed (cut D3, #1715). A mark with a known collector reset uses a
 * monotonic-projected deadline. A mark without a reset backs off exponentially,
 * 5 minutes doubling up to 60, keyed on how often the same scope was re-confirmed.
 */

import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { anchorElapsed, type ResetDeadline } from "./reset-deadline.ts";
import {
	COLLECTOR_RESET,
	isFreshReading,
	modelMatchesFamily,
	type UsageDecision,
	type UsageSnapshot,
} from "./usage.ts";

export const PROVIDER_DENIED = "Provider service denied for this credential; explicit reset required.";

const BACKOFF_BASE_MS = 5 * 60_000;
const BACKOFF_CAP_MS = 60 * 60_000;

/** One confirmed block. `families` undefined means the whole provider. */
export interface ExhaustionMark {
	provider: string;
	families?: string[];
	window: string;
	until: number;
	/** Whether `until` came from the provider rather than the backoff. */
	resetKnown: boolean;
	confirmations: number;
}

import type { ModelRef } from "./model-ref.ts";

function scopeKey(provider: string, families: readonly string[] | undefined): string {
	return families?.length ? `${provider}:${[...families].sort().join(",")}` : `${provider}:*`;
}

/** Tracks confirmed exhaustion so routing can skip blocked families without a network read. */
export class ExhaustionTracker {
	/** Isolated trackers and failed persistence writes retain their latch in memory. */
	private readonly localDenials = new Set<string>();
	private warnedStore = false;
	private readonly marks = new Map<string, { mark: ExhaustionMark; deadline?: ResetDeadline }>();
	private readonly listeners = new Set<() => void>();

	constructor(
		private readonly now: () => number = Date.now,
		private readonly monotonicNow: () => number = () => performance.now(),
		private readonly denialDir?: string,
	) {}

	private denialPath(provider: string): string | undefined {
		return this.denialDir && join(this.denialDir, createHash("sha256").update(provider).digest("hex"));
	}

	/** Latches are separate from expiring quota evidence and shared by profiles in this agent directory. */
	isDenied(provider: string): boolean {
		if (this.localDenials.has(provider)) return true;
		const path = this.denialPath(provider);
		try {
			return path !== undefined && statSync(path, { throwIfNoEntry: false }) !== undefined;
		} catch {
			// An unreadable store might contain a marker from another process.
			if (!this.warnedStore) {
				this.warnedStore = true;
				console.warn("subscription-router: denial store unavailable; routing blocked.");
			}
			return true;
		}
	}

	/** Return true only for the first denial; no provider body or credential is stored. */
	deny(provider: string): boolean {
		if (this.localDenials.has(provider)) return false;
		const path = this.denialPath(provider);
		let first = true;
		if (path && this.denialDir) {
			try {
				mkdirSync(this.denialDir, { mode: 0o700, recursive: true });
				try {
					closeSync(openSync(path, "wx", 0o600));
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "EEXIST") first = false;
					else throw error;
				}
			} catch {
				// Storage failure must not make the denied credential usable in this process.
				console.warn("subscription-router: denial marker could not be saved; other processes may not be blocked.");
			}
		}
		this.localDenials.add(provider);
		return first;
	}

	/** Record a confirmed block for the scope of `decision` and return the mark. Nothing in production writes marks since D3; tests do. */
	mark(model: ModelRef, decision: UsageDecision): ExhaustionMark {
		const now = this.now();
		return this.write(model, decision, now, decision[COLLECTOR_RESET]?.(now) ?? decision.resetAt);
	}

	private write(model: ModelRef, decision: UsageDecision, now: number, resetAt: number | undefined): ExhaustionMark {
		const families = decision.scope === "model" ? decision.families : undefined;
		const key = scopeKey(model.provider, families);
		const stored = this.marks.get(key);
		const previous = stored && this.project(stored, now);
		// A block that lifted more than a full backoff cycle ago is a new episode.
		const recent = previous !== undefined && now - previous.until < BACKOFF_CAP_MS;
		const confirmations = (recent ? previous.confirmations : 0) + 1;
		const resetKnown = resetAt !== undefined && resetAt > now;
		const backoff = Math.min(BACKOFF_BASE_MS * 2 ** (confirmations - 1), BACKOFF_CAP_MS);
		const mark: ExhaustionMark = {
			provider: model.provider,
			families,
			window: decision.window ?? "included quota",
			until: resetKnown ? resetAt : now + backoff,
			resetKnown,
			confirmations,
		};
		this.marks.set(key, {
			mark,
			deadline: resetKnown ? decision[COLLECTOR_RESET] : anchorElapsed(backoff, this.monotonicNow(), this.monotonicNow),
		});
		this.notify();
		return mark;
	}

	/** Project a read-confirmed deadline without changing the stored mark or its evidence. */
	private project({ mark, deadline }: { mark: ExhaustionMark; deadline?: ResetDeadline }, now: number): ExhaustionMark {
		const until = deadline?.(now) ?? mark.until;
		return until === mark.until ? mark : { ...mark, until };
	}

	/** The live mark covering `model`, if any. Expired marks are kept so a quick re-confirmation grows the backoff. */
	blocking(model: ModelRef): ExhaustionMark | undefined {
		const now = this.now();
		let first: ExhaustionMark | undefined;
		for (const stored of this.marks.values()) {
			if (stored.mark.provider !== model.provider) continue;
			// Project overlapping marks too, so a later clock rollback cannot revive them.
			const mark = this.project(stored, now);
			if (first || mark.until <= now) continue;
			if (!mark.families || mark.families.some((family) => modelMatchesFamily(model.id, family))) first = mark;
		}
		return first;
	}

	/** Live marks, for status output. */
	active(): ExhaustionMark[] {
		const now = this.now();
		return [...this.marks.values()].map((stored) => this.project(stored, now)).filter((mark) => mark.until > now);
	}

	/**
	 * Reconcile only an exactly matching window/scope from fresh authoritative non-exhausted evidence.
	 */
	reconcile(snapshot: UsageSnapshot): void {
		if (!isFreshReading(snapshot, this.now())) return;
		for (const [key, { mark }] of this.marks) {
			if (mark.provider !== snapshot.provider) continue;
			if (
				snapshot.windows.some(
					(window) =>
						window.name === mark.window &&
						window.usedPercent < 100 &&
						window.scope === (mark.families?.length ? "model" : "provider") &&
						scopeKey(snapshot.provider, window.scope === "model" ? window.families : undefined) ===
							scopeKey(mark.provider, mark.families),
				)
			)
				this.remove(key);
		}
	}

	/** Subscribe to mark additions, updates and removals. */
	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => void this.listeners.delete(listener);
	}

	/** Explicit owner reset. Usage reconciliation can never clear a denial. */
	clear(): void {
		if (this.denialDir) rmSync(this.denialDir, { recursive: true, force: true });
		this.localDenials.clear();
		for (const key of this.marks.keys()) this.remove(key);
	}

	private notify(): void {
		for (const listener of this.listeners) listener();
	}

	private remove(key: string): void {
		this.marks.delete(key);
		this.notify();
	}
}

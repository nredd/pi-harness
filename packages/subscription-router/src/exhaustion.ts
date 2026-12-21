/**
 * Provider denial latch, shared by every profile in this agent directory.
 *
 * Confirmed-quota marks, their backoff and the failure-inferred evidence behind them were removed
 * (cuts D3 and D4, #1715): nothing in the extension ever wrote a mark, so only denials remain.
 */

import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { anchorElapsed, anchorReset, type ResetDeadline } from "./reset-deadline.ts";

export const PROVIDER_DENIED = "Provider service denied for this credential; explicit reset required.";
/** Fallback elapsed cooldown when an allowance response has no usable reset. */
export const DEFAULT_ALLOWANCE_COOLDOWN_MS = 15 * 60_000;

/**
 * Whether a refusal ending at `target` replaces a cooldown or clamp still held until `held`: the later end wins, and
 * a stated reset (`hasReset`) wins a tie. The one rule of `AllowanceCooldown.record` and `VirtualUsageLedger.clamp`,
 * so the two never name different times for one process's refusals.
 */
export function replacesHeld(held: number | undefined, target: number, hasReset: boolean): boolean {
	return held === undefined || target > held || (target === held && hasReset);
}

type CooldownEntry = { deadline: ResetDeadline; hasReset: boolean };

/** Process-local monotonic cooldown for unmeasured providers after an observed allowance 429. */
export class AllowanceCooldown {
	private readonly entries = new Map<string, CooldownEntry>();

	constructor(private readonly monotonicNow: () => number = () => performance.now()) {}

	/**
	 * Cool down `provider` until `resetAt` (anchored monotonically), else for the default elapsed budget. A cooldown
	 * still running keeps the later end, and a stated reset wins a tie (`replacesHeld`).
	 */
	record(provider: string, now: number, resetAt?: number): void {
		const monotonic = this.monotonicNow();
		const hasReset = resetAt !== undefined && resetAt > now;
		const target = hasReset ? resetAt : now + DEFAULT_ALLOWANCE_COOLDOWN_MS;
		const held = this.entries.get(provider)?.deadline(now);
		if (!replacesHeld(held, target, hasReset)) return;
		this.entries.set(provider, {
			deadline: hasReset
				? anchorReset(resetAt, now, monotonic, this.monotonicNow)
				: anchorElapsed(DEFAULT_ALLOWANCE_COOLDOWN_MS, monotonic, this.monotonicNow),
			hasReset,
		});
	}

	/** Active cooldown for `provider` at `now`, or undefined once expired. */
	blocking(provider: string, now: number): { resetAt?: number } | undefined {
		const entry = this.entries.get(provider);
		if (!entry) return undefined;
		const projected = entry.deadline(now);
		if (projected <= now) {
			this.entries.delete(provider);
			return undefined;
		}
		return entry.hasReset ? { resetAt: projected } : {};
	}

	/** Active cooldowns at `now` in deterministic provider order, pruning expired entries. */
	active(now: number): { provider: string; resetAt?: number }[] {
		const active: { provider: string; resetAt?: number }[] = [];
		for (const provider of [...this.entries.keys()].sort()) {
			const blocking = this.blocking(provider, now);
			if (blocking) active.push({ provider, ...blocking });
		}
		return active;
	}

	/** Clear cooldown state for one provider, or for every provider on `/router reset`. */
	clear(provider?: string): void {
		if (provider !== undefined) this.entries.delete(provider);
		else this.entries.clear();
	}
}

/** Tracks terminal provider denials so routing never reaches a denied credential. */
export class ProviderDenialLatch {
	/** Isolated trackers and failed persistence writes retain their latch in memory. */
	private readonly localDenials = new Set<string>();
	private warnedStore = false;
	private readonly diagnostics = new Set<string>();
	private readonly reporters = new Set<(message: string) => void>();

	constructor(private readonly denialDir?: string) {}

	/** Attach a live surface and deliver any diagnostics raised before one existed. */
	reportTo(report: (message: string) => void): () => void {
		this.reporters.add(report);
		this.flushDiagnostics();
		return () => {
			this.reporters.delete(report);
		};
	}

	private diagnostic(message: string): void {
		this.diagnostics.add(message);
		this.flushDiagnostics();
	}

	private flushDiagnostics(): void {
		const report = [...this.reporters].at(-1);
		if (!report) return;
		for (const message of this.diagnostics) {
			try {
				report(message);
				this.diagnostics.delete(message);
			} catch {
				// A broken surface must neither lose the warning nor change the fail-closed decision.
				return;
			}
		}
	}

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
				this.diagnostic("subscription-router: denial store unavailable; routing blocked.");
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
				this.diagnostic("subscription-router: denial marker could not be saved; other processes may not be blocked.");
			}
		}
		this.localDenials.add(provider);
		return first;
	}

	/** Explicit owner reset. Usage reconciliation can never clear a denial. */
	clear(): void {
		if (this.denialDir) rmSync(this.denialDir, { recursive: true, force: true });
		this.localDenials.clear();
	}
}

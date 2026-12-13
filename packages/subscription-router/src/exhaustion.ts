/**
 * Provider denial latch, shared by every profile in this agent directory.
 *
 * Confirmed-quota marks, their backoff and the failure-inferred evidence behind them were removed
 * (cuts D3 and D4, #1715): nothing in the extension ever wrote a mark, so only denials remain.
 */

import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

export const PROVIDER_DENIED = "Provider service denied for this credential; explicit reset required.";

/** Legacy name retained for existing external callers; new code uses `ProviderDenialLatch`. */
export { ProviderDenialLatch as ExhaustionTracker };

/** Tracks terminal provider denials so routing never reaches a denied credential. */
export class ProviderDenialLatch {
	/** Isolated trackers and failed persistence writes retain their latch in memory. */
	private readonly localDenials = new Set<string>();
	private warnedStore = false;

	constructor(private readonly denialDir?: string) {}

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

	/** Explicit owner reset. Usage reconciliation can never clear a denial. */
	clear(): void {
		if (this.denialDir) rmSync(this.denialDir, { recursive: true, force: true });
		this.localDenials.clear();
	}
}

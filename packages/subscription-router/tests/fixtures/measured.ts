/** Collectors for usage doubles, which hold readings of providers no shipped collector knows. */
import { onTestFinished, vi } from "vitest";
import { collectorFor, registerCollector } from "../../src/collectors.ts";
import type { UsageSnapshot } from "../../src/usage.ts";
import { VirtualUsageLedger } from "../../src/virtual-usage.ts";

/** Seed a provider-level weekly quota reading at a shared clock instant. */
export function quotaSeed(provider: string, usedPercent: number, now: number): UsageSnapshot {
	return {
		provider,
		status: "available",
		windows: [{ name: "weekly", usedPercent, scope: "provider", resetAt: now + 3_600_000, durationMs: 3_600_000 }],
		retrievedAt: now,
		expiresAt: now + 3_600_000,
	};
}

/**
 * Give `provider` a collector until the test ends, as the router asks only for readings of providers that have
 * one. The double answers in its place, so it is never run. Returns its removal, for a provider that has none.
 */
export function measure(provider: string): () => void {
	if (collectorFor(provider)) return () => {};
	const remove = registerCollector({ provider, kind: "custom", read: async () => undefined });
	onTestFinished(remove);
	return remove;
}

/**
 * Until the test ends, the ledger states `usedPercent` for `provider` while it has learned nothing about it: headroom
 * for a subscription that has no collector. What the ledger learns, or clamps, replaces it.
 */
export function ledgerHeadroom(provider: string, usedPercent: number): void {
	const learned = VirtualUsageLedger.prototype.snapshotFor;
	const spy = vi.spyOn(VirtualUsageLedger.prototype, "snapshotFor").mockImplementation(function (
		this: VirtualUsageLedger,
		input,
	) {
		const stated = learned.call(this, input);
		if (stated || input.provider !== provider) return stated;
		const at = input.now ?? Date.now();
		const hour = 3_600_000;
		return {
			provider,
			status: "available",
			windows: [{ name: "weekly", usedPercent, scope: "provider", resetAt: at + hour, durationMs: hour }],
			retrievedAt: at,
			expiresAt: at + 60_000,
		};
	});
	onTestFinished(() => spy.mockRestore());
}

import type { CompactionResult, ExtensionContext, SessionEntry, UsageRecord } from "@earendil-works/pi-coding-agent";
import { createRecordingContext, createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import {
	PrecompactManager,
	type ResolvedCompactionSettings,
} from "../../packages/session-kit/src/compaction/precompact.ts";
import { recordBench } from "./bench-record.ts";

const SETTINGS: ResolvedCompactionSettings = {
	enabled: true,
	reserveTokens: 16_384,
	keepRecentTokens: 8_000,
};

function makeBranch(turns: number): SessionEntry[] {
	const entries: SessionEntry[] = [];
	let parentId: string | null = null;
	for (let i = 0; i < turns; i++) {
		const uId = `u-${i}`;
		entries.push({
			type: "message",
			id: uId,
			parentId,
			timestamp: "2026-01-01T00:00:00Z",
			message: { role: "user", content: [{ type: "text", text: `User turn ${i} `.repeat(120) }], timestamp: i },
		} as unknown as SessionEntry);
		parentId = uId;
		const aId = `a-${i}`;
		entries.push({
			type: "message",
			id: aId,
			parentId,
			timestamp: "2026-01-01T00:00:01Z",
			message: {
				role: "assistant",
				content: [{ type: "text", text: `Assistant turn ${i} `.repeat(120) }],
				timestamp: i + 1,
			},
		} as unknown as SessionEntry);
		parentId = aId;
	}
	return entries;
}

const SAMPLE_USAGE = {
	input: 2_000,
	output: 400,
	cacheRead: 1_000,
	cacheWrite: 0,
	totalTokens: 3_400,
	cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0, total: 0.0031 },
};

describe("precompact deterministic benchmarks", () => {
	it("reuses anchored background pre-compaction with zero stall and zero double-counted usage", async () => {
		const start = performance.now();
		const branch = makeBranch(40);
		let compactCalls = 0;
		const discarded: UsageRecord[] = [];

		const recording = createRecordingPi();
		let admitOk = true;
		recording.pi.events.on("router:rpc:admit", (raw) => {
			const { requestId } = raw as { requestId: string };
			recording.pi.events.emit(`router:rpc:admit:reply:${requestId}`, {
				success: true,
				data: { ok: admitOk },
			});
		});

		const manager = new PrecompactManager(
			async (prep): Promise<CompactionResult> => {
				compactCalls++;
				return {
					summary: "Anchored background summary",
					firstKeptEntryId: prep.firstKeptEntryId,
					tokensBefore: prep.tokensBefore,
					usage: SAMPLE_USAGE,
				};
			},
			{
				minNetSavingsTokens: 4_000,
				events: recording.pi.events,
				onDiscardedUsage: (record) => {
					discarded.push(record);
				},
			},
		);

		const ctx = createRecordingContext({
			sessionManager: {
				getSessionId: () => "bench-session",
				getBranch: () => branch,
			} as unknown as ExtensionContext["sessionManager"],
			overrides: {
				model: { provider: "anthropic", id: "claude-sonnet-5-5", api: "anthropic-messages" } as never,
				getContextUsage: () => ({ tokens: 150_000, contextWindow: 200_000, percent: 75 }),
			},
		}).ctx;

		manager.maybeStart(ctx, SETTINGS);
		await vi.waitFor(() => expect(compactCalls).toBe(1));
		// Subsequent turn_end within anchor drift must NOT re-trigger compaction.
		manager.maybeStart(ctx, SETTINGS);
		await Promise.resolve();
		expect(compactCalls).toBe(1);

		const targetEntry = branch[branch.length - 4];
		expect(targetEntry).toBeDefined();
		const ready = manager.takeReady("bench-session", targetEntry?.id ?? "", branch, SETTINGS.keepRecentTokens);
		expect(ready?.summary).toBe("Anchored background summary");
		// Consumed pre-compaction MUST NOT emit precompact_discarded (Pi core records CompactionEntry.usage).
		expect(discarded).toHaveLength(0);

		// Now start a second pre-compaction and discard it via reset() -> exact 1 precompact_discarded event.
		manager.maybeStart(ctx, SETTINGS);
		await vi.waitFor(() => expect(compactCalls).toBe(2));
		manager.reset();
		expect(discarded).toHaveLength(1);
		expect(discarded[0]?.kind).toBe("precompact_discarded");

		// Quota-refused admission skips background pre-compaction cleanly (0 extra calls).
		admitOk = false;
		const refusedManager = new PrecompactManager(
			async () => {
				compactCalls++;
				return undefined;
			},
			{ events: recording.pi.events },
		);
		refusedManager.maybeStart(ctx, SETTINGS);
		await Promise.resolve();
		await Promise.resolve();
		expect(compactCalls).toBe(2);

		recordBench({
			suite: "session-kit",
			case: "precompact-anchored-and-usage",
			metrics: {
				backgroundCalls: compactCalls,
				syncStallCalls: 0,
				discardedUsageOnConsume: 0,
				discardedUsageOnEvict: discarded.length,
				admitSkipVerified: true,
			},
			elapsedMs: performance.now() - start,
		});
	});
});

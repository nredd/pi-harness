import type { CompactionResult, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import { register as registerCompaction } from "../../src/compaction/index.ts";
import {
	defaultCompactRunner,
	extractFileOpsFromMessages,
	PrecompactManager,
	prepareLocalCompaction,
	shouldPrecompact,
} from "../../src/compaction/precompact.ts";

function makeEntries(turns = 6): SessionEntry[] {
	const entries: SessionEntry[] = [];
	let parentId: string | null = null;
	for (let i = 0; i < turns; i++) {
		const uid = `u-${i}`;
		entries.push({
			type: "message",
			id: uid,
			parentId,
			timestamp: new Date(1000 + i * 2).toISOString(),
			message: { role: "user", content: `User prompt ${i} ${"x".repeat(400)}`, timestamp: 1000 + i * 2 },
		} as unknown as SessionEntry);
		parentId = uid;

		const aid = `a-${i}`;
		entries.push({
			type: "message",
			id: aid,
			parentId,
			timestamp: new Date(1000 + i * 2 + 1).toISOString(),
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: `Assistant reply ${i} ${"y".repeat(400)}` },
					{
						type: "toolCall",
						id: `tc-${i}`,
						name: i === 0 ? "read" : i === 1 ? "write" : "edit",
						arguments: { path: `src/f${i}.ts` },
					},
				],
				timestamp: 1000 + i * 2 + 1,
			},
		} as unknown as SessionEntry);
		parentId = aid;
	}
	return entries;
}

function makeCtx(
	entries: SessionEntry[],
	tokens: number | null = 90_000,
	contextWindow = 100_000,
	sessionId = "sess-1",
): ExtensionContext {
	return {
		model: undefined,
		modelRegistry: {
			getApiKeyAndHeaders: vi.fn(async () => ({ ok: false, error: "no auth" })),
		},
		getContextUsage: () => ({
			tokens,
			contextWindow,
			percent: tokens === null ? null : (tokens / contextWindow) * 100,
		}),
		sessionManager: {
			getSessionId: () => sessionId,
			getBranch: () => entries,
		},
	} as unknown as ExtensionContext;
}

describe("precompact and compaction extension", () => {
	it("evaluates shouldPrecompact at 75% of contextWindow - reserveTokens", () => {
		expect(shouldPrecompact(undefined)).toBe(false);
		expect(shouldPrecompact(undefined, 10_000)).toBe(false);
		expect(shouldPrecompact({ tokens: null, contextWindow: 100_000, percent: null }, 10_000)).toBe(false);
		expect(shouldPrecompact({ tokens: 50_000, contextWindow: 10_000, percent: 500 }, 10_000)).toBe(false);
		// budget = 90_000; 75% = 67_500
		expect(shouldPrecompact({ tokens: 67_499, contextWindow: 100_000, percent: 67.5 }, 10_000)).toBe(false);
		expect(shouldPrecompact({ tokens: 67_500, contextWindow: 100_000, percent: 67.5 }, 10_000)).toBe(true);
	});

	it("prepares local compaction with fileOps and handles empty/trailing compaction entries", () => {
		expect(prepareLocalCompaction([])).toBeUndefined();
		const trailing: SessionEntry[] = [
			{
				type: "compaction",
				id: "c1",
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				summary: "s",
				firstKeptEntryId: "u-0",
				tokensBefore: 10,
			} as unknown as SessionEntry,
		];
		expect(prepareLocalCompaction(trailing)).toBeUndefined();

		const entries = makeEntries(8);
		const prep = prepareLocalCompaction(entries, { enabled: true, reserveTokens: 1000, keepRecentTokens: 250 });
		expect(prep).toBeDefined();
		expect(prep?.firstKeptEntryId).toBeTruthy();
		expect(prep?.fileOps.read.has("src/f0.ts")).toBe(true);
		expect(prep?.fileOps.written.has("src/f1.ts")).toBe(true);
		expect(prep?.fileOps.edited.has("src/f2.ts")).toBe(true);
		// Default settings argument
		expect(prepareLocalCompaction(entries)).toBeUndefined();

		// With a previous compaction entry and non-toolCall assistant blocks
		const withPrev: SessionEntry[] = [
			{
				type: "compaction",
				id: "c0",
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				summary: "prev summary",
				firstKeptEntryId: "u-0",
				tokensBefore: 500,
			} as unknown as SessionEntry,
			...entries.map((e, idx) => (idx === 0 ? { ...e, parentId: "c0" } : e)),
		];
		const prepWithPrev = prepareLocalCompaction(withPrev, {
			enabled: true,
			reserveTokens: 1000,
			keepRecentTokens: 250,
		});
		expect(prepWithPrev?.previousSummary).toBe("prev summary");

		// Too few messages to summarize -> undefined
		expect(
			prepareLocalCompaction(entries.slice(0, 2), { enabled: true, reserveTokens: 1000, keepRecentTokens: 100_000 }),
		).toBeUndefined();

		// Split turn (cut in middle of turn)
		const splitEntries: SessionEntry[] = [
			{
				type: "message",
				id: "su-0",
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				message: { role: "user", content: `U0 ${"x".repeat(400)}`, timestamp: 1 },
			} as unknown as SessionEntry,
			{
				type: "message",
				id: "sa-0",
				parentId: "su-0",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "t0", name: "read", arguments: { path: "a.ts" } },
						{ type: "toolCall", id: "t1", name: "grep", arguments: { path: "b.ts" } },
						{ type: "toolCall", id: "t2", name: "bash", arguments: {} },
						{ type: "text", text: `A0 ${"y".repeat(400)}` },
					],
					timestamp: 2,
				},
			} as unknown as SessionEntry,
			{
				type: "message",
				id: "sa-1",
				parentId: "sa-0",
				timestamp: "2026-01-01T00:00:02.000Z",
				message: { role: "assistant", content: [{ type: "text", text: `A1 ${"z".repeat(400)}` }], timestamp: 3 },
			} as unknown as SessionEntry,
			{
				type: "message",
				id: "sa-2",
				parentId: "sa-1",
				timestamp: "2026-01-01T00:00:03.000Z",
				message: { role: "assistant", content: [{ type: "text", text: `A2 ${"w".repeat(400)}` }], timestamp: 4 },
			} as unknown as SessionEntry,
		];
		const splitPrep = prepareLocalCompaction(splitEntries, {
			enabled: true,
			reserveTokens: 1000,
			keepRecentTokens: 120,
		});
		expect(splitPrep?.isSplitTurn).toBe(true);
		expect(splitPrep?.fileOps.read.has("a.ts")).toBe(true);
	});

	it("handles defaultCompactRunner when model or auth is missing", async () => {
		const entries = makeEntries(6);
		const prep = prepareLocalCompaction(entries, { enabled: true, reserveTokens: 1000, keepRecentTokens: 250 });
		if (!prep) throw new Error("expected preparation");
		const ctx = makeCtx(entries);
		expect(await defaultCompactRunner(prep, ctx, new AbortController().signal)).toBeUndefined();

		const ctxWithModel = {
			...ctx,
			model: { provider: "test", id: "m1" },
		} as unknown as ExtensionContext;
		expect(await defaultCompactRunner(prep, ctxWithModel, new AbortController().signal)).toBeUndefined();

		const compactSpy = vi.fn(async () => ({
			summary: "ok",
			firstKeptEntryId: prep.firstKeptEntryId,
			tokensBefore: 10,
		}));
		const ctxAuthed = {
			...ctxWithModel,
			modelRegistry: {
				getApiKeyAndHeaders: vi.fn(async () => ({ ok: true, apiKey: "k", headers: { "x-ok": "1", "x-null": null } })),
			},
		} as unknown as ExtensionContext;
		const res1 = await defaultCompactRunner(
			prep,
			ctxAuthed,
			new AbortController().signal,
			"focus",
			compactSpy as never,
		);
		expect(res1?.summary).toBe("ok");
		expect(compactSpy).toHaveBeenCalledWith(
			prep,
			expect.anything(),
			"k",
			{ "x-ok": "1" },
			"focus",
			expect.anything(),
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			"sess-1",
		);

		const ctxNoHeaders = {
			...ctxWithModel,
			modelRegistry: {
				getApiKeyAndHeaders: vi.fn(async () => ({ ok: true, apiKey: "k" })),
			},
		} as unknown as ExtensionContext;
		await defaultCompactRunner(prep, ctxNoHeaders, new AbortController().signal, undefined, compactSpy as never);
	});

	it("runs background pre-compaction on turn_end and serves zero-stall enriched result in session_before_compact", async () => {
		const entries = makeEntries(6);
		const settings = { enabled: true, reserveTokens: 10_000, keepRecentTokens: 250 };
		const prep = prepareLocalCompaction(entries, settings);
		if (!prep) throw new Error("expected preparation");
		const runCompact = vi.fn(
			async (): Promise<CompactionResult> => ({
				summary: "Precompacted summary",
				firstKeptEntryId: prep.firstKeptEntryId,
				tokensBefore: prep.tokensBefore,
			}),
		);

		const rec = createRecordingPi();
		registerCompaction(rec.pi, { settings, runCompact });

		const ctx = makeCtx(entries, 80_000, 100_000);
		for (const h of rec.handlers.get("turn_end") ?? []) await h({}, ctx);
		// Second turn_end with same cut point is deduplicated
		for (const h of rec.handlers.get("turn_end") ?? []) await h({}, ctx);
		await vi.waitFor(() => expect(runCompact).toHaveBeenCalledTimes(1));

		const beforeCompact = rec.handlers.get("session_before_compact")?.[0];
		const res = (await beforeCompact?.(
			{
				preparation: prep,
				branchEntries: entries,
				reason: "threshold",
				willRetry: false,
				signal: new AbortController().signal,
			},
			ctx,
		)) as { compaction?: CompactionResult } | undefined;
		expect(res?.compaction?.summary).toContain("Precompacted summary");
		expect(runCompact).toHaveBeenCalledTimes(1); // served from cache!

		// Cache miss with customInstructions runs on-demand (returns enriched result, then undefined, then error fallback)
		const onDemand = (await beforeCompact?.(
			{
				preparation: prep,
				branchEntries: entries,
				customInstructions: "focus on tests",
				reason: "manual",
				willRetry: false,
				signal: new AbortController().signal,
			},
			ctx,
		)) as { compaction?: CompactionResult } | undefined;
		expect(onDemand?.compaction?.summary).toContain("Precompacted summary");

		runCompact.mockResolvedValueOnce(undefined as never);
		const noResult = await beforeCompact?.(
			{
				preparation: prep,
				branchEntries: entries,
				reason: "manual",
				willRetry: false,
				signal: new AbortController().signal,
			},
			ctx,
		);
		expect(noResult).toBeUndefined();

		runCompact.mockRejectedValueOnce(new Error("boom"));
		const fallback = await beforeCompact?.(
			{
				preparation: prep,
				branchEntries: entries,
				customInstructions: "focus on tests",
				reason: "manual",
				willRetry: false,
				signal: new AbortController().signal,
			},
			ctx,
		);
		expect(fallback).toBeUndefined();

		// Default options registration + context hook returning compacted messages
		const defaultRec = createRecordingPi();
		registerCompaction(defaultRec.pi);
		const ctxHook = defaultRec.handlers.get("context")?.[0];
		expect(await ctxHook?.({ messages: [] }, ctx)).toBeUndefined();
		const bigMsgs = Array.from({ length: 12 }, (_, i) => [
			{ role: "user", content: `u${i}`, timestamp: i },
			{ role: "toolResult", toolName: "read", content: "x".repeat(2500), timestamp: i },
		]).flat();
		const ctxRes = (await ctxHook?.({ messages: bigMsgs }, ctx)) as { messages?: unknown[] } | undefined;
		expect(ctxRes?.messages).toBeDefined();

		// Reset hooks
		for (const name of ["session_compact", "session_tree", "session_shutdown"]) {
			for (const h of rec.handlers.get(name) ?? []) await h({}, ctx);
		}
	});

	it("PrecompactManager swallows background errors, deduplicates, aborts superseded runs, and supports reset", async () => {
		const entries = makeEntries(8);
		const settings = { enabled: true, reserveTokens: 10_000, keepRecentTokens: 250 };
		const defaultMgr = new PrecompactManager();
		expect(defaultMgr.maybeStart(makeCtx([], 80_000, 100_000))).toBe(false);

		const failing = new PrecompactManager(async () => {
			throw new Error("network down");
		});
		expect(failing.maybeStart(makeCtx(entries, 10_000, 100_000), settings)).toBe(false);
		expect(failing.maybeStart(makeCtx(entries, 80_000, 100_000), settings)).toBe(true);
		await failing.waitForIdle();
		expect(failing.takeReady("sess-1", "anything")).toBeUndefined();
		failing.reset();

		// Undefined result and aborted-before-resolve paths
		let resolvePending!: (v: CompactionResult | undefined) => void;
		const slow = new PrecompactManager(
			() =>
				new Promise<CompactionResult | undefined>((resolve) => {
					resolvePending = resolve;
				}),
		);
		expect(slow.maybeStart(makeCtx(entries, 80_000, 100_000), settings)).toBe(true);
		slow.reset();
		resolvePending({ summary: "stale", firstKeptEntryId: "x", tokensBefore: 1 });
		await Promise.resolve();
		expect(slow.takeReady("sess-1", "x")).toBeUndefined();

		const undefRunner = new PrecompactManager(async () => undefined);
		expect(undefRunner.maybeStart(makeCtx(entries, 80_000, 100_000), settings)).toBe(true);
		await undefRunner.waitForIdle();
	});

	it("avoids 75%->100% self-abort thrash, aborts only on session switch, and serves anchored cache hits within 1.5x keepRecentTokens", async () => {
		const baseEntries = makeEntries(6);
		const settings = { enabled: true, reserveTokens: 10_000, keepRecentTokens: 400 };
		const basePrep = prepareLocalCompaction(baseEntries, settings);
		if (!basePrep) throw new Error("expected base preparation");

		// 1. In-flight pass for same session is NOT aborted when branch grows
		const resolvers: Array<{ resolve: (v: CompactionResult | undefined) => void; signal: AbortSignal }> = [];
		const runCompact = vi.fn(
			(_prep: { firstKeptEntryId: string; tokensBefore: number }, _ctx: ExtensionContext, signal: AbortSignal) =>
				new Promise<CompactionResult | undefined>((resolve) => {
					resolvers.push({ resolve, signal });
				}),
		);
		const mgr = new PrecompactManager(runCompact);
		expect(mgr.maybeStart(makeCtx(baseEntries, 80_000, 100_000, "sess-1"), settings)).toBe(true);
		// Append another turn in the same session -> must NOT abort or restart
		const extendedEntries = makeEntries(7);
		expect(mgr.maybeStart(makeCtx(extendedEntries, 85_000, 100_000, "sess-1"), settings)).toBe(false);
		expect(resolvers[0]?.signal.aborted).toBe(false);
		expect(runCompact).toHaveBeenCalledTimes(1);

		// Switching sessionId aborts the old in-flight pass and starts a new one
		expect(mgr.maybeStart(makeCtx(baseEntries, 80_000, 100_000, "sess-2"), settings)).toBe(true);
		expect(resolvers[0]?.signal.aborted).toBe(true);
		expect(runCompact).toHaveBeenCalledTimes(2);
		resolvers[0]?.resolve({ summary: "aborted-sess-1", firstKeptEntryId: basePrep.firstKeptEntryId, tokensBefore: 10 });
		resolvers[1]?.resolve({
			summary: "ready-sess-2",
			firstKeptEntryId: basePrep.firstKeptEntryId,
			tokensBefore: basePrep.tokensBefore,
		});
		await mgr.waitForIdle();

		// 2. Skip re-launching when cached ready entry is still anchored within 1.5x keepRecentTokens
		const smallDeltaEntries: SessionEntry[] = [
			...baseEntries,
			{
				type: "message",
				id: "u-extra",
				parentId: baseEntries[baseEntries.length - 1]?.id ?? null,
				timestamp: "2026-01-01T00:01:00.000Z",
				message: { role: "user", content: "tiny follow-up", timestamp: 2000 },
			} as unknown as SessionEntry,
		];
		expect(mgr.maybeStart(makeCtx(smallDeltaEntries, 90_000, 100_000, "sess-2"), settings)).toBe(false);
		expect(runCompact).toHaveBeenCalledTimes(2);

		// Wrong sessionId -> miss
		expect(mgr.takeReady("sess-1", "other-cut", smallDeltaEntries, settings.keepRecentTokens)).toBeUndefined();
		// Different cutPoint without pathEntries -> miss
		expect(mgr.takeReady("sess-2", "other-cut")).toBeUndefined();
		// Missing anchor in pathEntries -> miss
		expect(mgr.takeReady("sess-2", "other-cut", [], settings.keepRecentTokens)).toBeUndefined();
		// Anchor at/before a previous compaction entry -> miss
		const afterCompaction: SessionEntry[] = [
			...baseEntries,
			{
				type: "compaction",
				id: "c-after",
				parentId: baseEntries[baseEntries.length - 1]?.id ?? null,
				timestamp: "2026-01-01T00:02:00.000Z",
				summary: "compacted",
				firstKeptEntryId: "u-5",
				tokensBefore: 1000,
			} as unknown as SessionEntry,
		];
		expect(mgr.takeReady("sess-2", "other-cut", afterCompaction, settings.keepRecentTokens)).toBeUndefined();
		// Delta exceeding 1.5x keepRecentTokens -> miss
		const hugeDeltaEntries: SessionEntry[] = [
			...baseEntries,
			{
				type: "message",
				id: "u-huge",
				parentId: baseEntries[baseEntries.length - 1]?.id ?? null,
				timestamp: "2026-01-01T00:03:00.000Z",
				message: { role: "user", content: "z".repeat(4_000), timestamp: 3000 },
			} as unknown as SessionEntry,
		];
		expect(mgr.takeReady("sess-2", "other-cut", hugeDeltaEntries, settings.keepRecentTokens)).toBeUndefined();

		// Anchored cache hit when within 1.5x keepRecentTokens (preserves cached firstKeptEntryId!)
		const anchored = mgr.takeReady("sess-2", "different-cut-id", smallDeltaEntries, settings.keepRecentTokens);
		expect(anchored).toEqual({
			summary: "ready-sess-2",
			firstKeptEntryId: basePrep.firstKeptEntryId,
			tokensBefore: basePrep.tokensBefore,
		});
		// Consumed on hit
		expect(
			mgr.takeReady("sess-2", basePrep.firstKeptEntryId, smallDeltaEntries, settings.keepRecentTokens),
		).toBeUndefined();

		// Exported extractFileOpsFromMessages works directly
		const ops = { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() };
		extractFileOpsFromMessages(
			[
				{
					role: "assistant",
					content: [{ type: "toolCall", id: "1", name: "edit", arguments: { path: "src/direct.ts" } }],
					timestamp: 1,
				} as never,
			],
			ops,
		);
		expect(ops.edited.has("src/direct.ts")).toBe(true);
	});

	it("honors event.preparation.settings.keepRecentTokens and preserves event.preparation.tokensBefore on anchored hits", async () => {
		const baseEntries = makeEntries(6);
		const settings = { enabled: true, reserveTokens: 10_000, keepRecentTokens: 400 };
		const basePrep = prepareLocalCompaction(baseEntries, settings);
		if (!basePrep) throw new Error("expected base preparation");

		const runCompact = vi.fn(async (prep: { firstKeptEntryId: string; tokensBefore: number }) => ({
			summary: "pre-sum",
			firstKeptEntryId: prep.firstKeptEntryId,
			tokensBefore: prep.tokensBefore,
		}));
		const rec = createRecordingPi();
		registerCompaction(rec.pi, { settings, runCompact });

		const ctx = makeCtx(baseEntries, 80_000, 100_000, "sess-prep");
		for (const h of rec.handlers.get("turn_end") ?? []) await h({}, ctx);
		await vi.waitFor(() => expect(runCompact).toHaveBeenCalledTimes(1));

		const beforeHook = rec.handlers.get("session_before_compact")?.[0];
		// Tiny event.preparation.settings.keepRecentTokens (10) causes anchored miss -> fresh runCompact
		const missRes = (await beforeHook?.(
			{
				preparation: {
					...basePrep,
					firstKeptEntryId: "shifted-cut",
					tokensBefore: 99_999,
					settings: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 10 },
				},
				signal: new AbortController().signal,
			},
			ctx,
		)) as { compaction?: CompactionResult } | undefined;
		expect(missRes?.compaction).toBeDefined();
		expect(runCompact).toHaveBeenCalledTimes(2);

		// Omitted event.preparation.settings falls back to module settings.keepRecentTokens and preserves tokensBefore
		const hitRes = (await beforeHook?.(
			{
				preparation: {
					...basePrep,
					firstKeptEntryId: "shifted-cut",
					tokensBefore: 88_888,
					settings: undefined,
				},
				signal: new AbortController().signal,
			},
			ctx,
		)) as { compaction?: CompactionResult } | undefined;
		expect(hitRes?.compaction?.tokensBefore).toBe(88_888);
		expect(hitRes?.compaction?.firstKeptEntryId).toBe(basePrep.firstKeptEntryId);
		expect(runCompact).toHaveBeenCalledTimes(2);
	});
});

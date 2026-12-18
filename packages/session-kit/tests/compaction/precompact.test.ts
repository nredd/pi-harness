import type { CompactionResult, ExtensionContext, SessionEntry, UsageRecord } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import { register as registerCompaction } from "../../src/compaction/index.ts";
import {
	defaultCompactRunner,
	extractFileOpsFromMessages,
	hasSufficientNetSavings,
	PrecompactManager,
	prepareLocalCompaction,
	resolveCompactionModel,
	shouldPrecompact,
} from "../../src/compaction/precompact.ts";
import { DEFAULT_COMPACTION_CONFIG } from "../../src/config.ts";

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
		registerCompaction(rec.pi, {
			settings,
			compaction: { ...DEFAULT_COMPACTION_CONFIG, minNetSavingsTokens: 0 },
			runCompact,
		});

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

		const failing = new PrecompactManager(
			async () => {
				throw new Error("network down");
			},
			{ minNetSavingsTokens: 0 },
		);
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
			{ minNetSavingsTokens: 0 },
		);
		expect(slow.maybeStart(makeCtx(entries, 80_000, 100_000), settings)).toBe(true);
		slow.reset();
		resolvePending({ summary: "stale", firstKeptEntryId: "x", tokensBefore: 1 });
		await Promise.resolve();
		expect(slow.takeReady("sess-1", "x")).toBeUndefined();

		const undefRunner = new PrecompactManager(async () => undefined, { minNetSavingsTokens: 0 });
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
		const mgr = new PrecompactManager(runCompact, { minNetSavingsTokens: 0 });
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

		// Wrong sessionId -> miss (does not evict sess-2)
		expect(mgr.takeReady("sess-1", "other-cut", smallDeltaEntries, settings.keepRecentTokens)).toBeUndefined();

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

		// Stale misses evict ready entry cleanly
		const makeReady = async () => {
			const m = new PrecompactManager(
				async () => ({
					summary: "ready-sess-2",
					firstKeptEntryId: basePrep.firstKeptEntryId,
					tokensBefore: basePrep.tokensBefore,
				}),
				{ minNetSavingsTokens: 0 },
			);
			m.maybeStart(makeCtx(baseEntries, 80_000, 100_000, "sess-2"), settings);
			await m.waitForIdle();
			return m;
		};
		// Different cutPoint without pathEntries -> miss
		expect((await makeReady()).takeReady("sess-2", "other-cut")).toBeUndefined();
		// Missing anchor in pathEntries -> miss
		expect((await makeReady()).takeReady("sess-2", "other-cut", [], settings.keepRecentTokens)).toBeUndefined();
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
		expect(
			(await makeReady()).takeReady("sess-2", "other-cut", afterCompaction, settings.keepRecentTokens),
		).toBeUndefined();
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
		expect(
			(await makeReady()).takeReady("sess-2", "other-cut", hugeDeltaEntries, settings.keepRecentTokens),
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
		registerCompaction(rec.pi, {
			settings,
			compaction: { ...DEFAULT_COMPACTION_CONFIG, minNetSavingsTokens: 0 },
			runCompact,
		});

		const ctx = makeCtx(baseEntries, 80_000, 100_000, "sess-prep");
		for (const h of rec.handlers.get("turn_end") ?? []) await h({}, ctx);
		await vi.waitFor(() => expect(runCompact).toHaveBeenCalledTimes(1));

		const beforeHook = rec.handlers.get("session_before_compact")?.[0];
		// Tiny event.preparation.settings.keepRecentTokens (10) causes anchored miss (evicts stale) -> fresh runCompact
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

		// Re-populate background pre-compaction, then test omitted event.preparation.settings fallback + tokensBefore preservation
		for (const h of rec.handlers.get("turn_end") ?? []) await h({}, ctx);
		await vi.waitFor(() => expect(runCompact).toHaveBeenCalledTimes(3));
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
		expect(runCompact).toHaveBeenCalledTimes(3);
	});

	it("resolves compaction.model (@<tier> and provider/id), fixes pi-virtual compaction streamFn, and emits router:outcome", async () => {
		const entries = makeEntries(6);
		const prep = prepareLocalCompaction(entries, { enabled: true, reserveTokens: 1000, keepRecentTokens: 250 });
		if (!prep) throw new Error("expected preparation");
		const fallbackModel = { provider: "anthropic", id: "claude-sonnet-4-6" };
		const virtualModel = { provider: "router", id: "fast", api: "pi-virtual" };
		const authedPhysical = { provider: "openai-codex", id: "gpt-6-luna" };
		const unauthedPhysical = { provider: "work", id: "locked" };

		const getApiKeyAndHeaders = vi.fn(async () => ({ ok: true as const, apiKey: "k" }));
		const streamResult = vi.fn(async () => ({
			provider: "openai-codex",
			model: "gpt-6-luna",
			stopReason: "stop",
		}));
		const streamSimple = vi.fn(() => ({ result: streamResult }));
		const ctx = {
			...makeCtx(entries),
			model: fallbackModel,
			modelRegistry: {
				find: (provider: string, id: string) => {
					if (provider === "router" && id === "fast") return virtualModel;
					if (provider === "openai-codex" && id === "gpt-6-luna") return authedPhysical;
					if (provider === "work" && id === "locked") return unauthedPhysical;
					return undefined;
				},
				hasConfiguredAuth: (m: { provider: string; id: string }) => m.provider === "openai-codex",
				getApiKeyAndHeaders,
				streamSimple,
			},
		} as unknown as ExtensionContext;

		expect(resolveCompactionModel(ctx, "@fast")).toBe(virtualModel);
		expect(resolveCompactionModel(ctx, "openai-codex/gpt-6-luna")).toBe(authedPhysical);
		expect(resolveCompactionModel(ctx, "work/locked")).toBe(fallbackModel);
		expect(resolveCompactionModel(ctx, "invalid-ref")).toBe(fallbackModel);
		expect(resolveCompactionModel(ctx, "missing/model")).toBe(fallbackModel);

		// Virtual model: skips getApiKeyAndHeaders, passes apiKey=undefined, headers=undefined, and wrapped streamFn
		const rec = createRecordingPi();
		const outcomes: unknown[] = [];
		rec.pi.events.on("router:outcome", (p) => outcomes.push(p));
		const compactSpy = vi.fn(
			async (
				_p: unknown,
				m: unknown,
				apiKey: unknown,
				headers: unknown,
				_ci: unknown,
				_sig: unknown,
				_tl: unknown,
				streamFn?: (model: unknown, context: unknown, opts: unknown) => unknown,
			) => {
				expect(apiKey).toBeUndefined();
				expect(headers).toBeUndefined();
				expect(streamFn).toBeTypeOf("function");
				streamFn?.(m, { messages: [] }, {});
				return { summary: "virtual-ok", firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: 100 };
			},
		);
		const vRes = await defaultCompactRunner(prep, ctx, new AbortController().signal, undefined, compactSpy as never, {
			compactionModel: "@fast",
			events: rec.pi.events,
		});
		expect(vRes?.summary).toBe("virtual-ok");
		expect(getApiKeyAndHeaders).not.toHaveBeenCalled();
		await vi.waitFor(() =>
			expect(outcomes).toEqual([{ provider: "openai-codex", model: "gpt-6-luna", stopReason: "stop" }]),
		);

		// Virtual model without events + rejected stream.result() swallowed cleanly
		streamResult.mockRejectedValueOnce(new Error("stream boom"));
		await defaultCompactRunner(prep, ctx, new AbortController().signal, undefined, compactSpy as never, {
			compactionModel: "@fast",
			events: rec.pi.events,
		});
		await defaultCompactRunner(prep, ctx, new AbortController().signal, undefined, compactSpy as never, {
			compactionModel: "@fast",
		});

		// Physical model with events & streamSimple wraps streamFn
		const physCompactSpy = vi.fn(
			async (
				_p: unknown,
				m: unknown,
				apiKey: unknown,
				_headers: unknown,
				_ci: unknown,
				_sig: unknown,
				_tl: unknown,
				streamFn?: (model: unknown, context: unknown, opts: unknown) => unknown,
			) => {
				expect(apiKey).toBe("k");
				expect(streamFn).toBeTypeOf("function");
				streamFn?.(m, { messages: [] }, {});
				return { summary: "phys-ok", firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: 100 };
			},
		);
		const pRes = await defaultCompactRunner(
			prep,
			ctx,
			new AbortController().signal,
			undefined,
			physCompactSpy as never,
			{ compactionModel: "openai-codex/gpt-6-luna", events: rec.pi.events },
		);
		expect(pRes?.summary).toBe("phys-ok");
		expect(getApiKeyAndHeaders).toHaveBeenCalledTimes(1);
	});

	it("enforces minNetSavingsTokens, router admit preflight, discard-only appendUsage, and pre-TTL idle pre-compaction", async () => {
		expect(hasSufficientNetSavings(0, 1000, 4000)).toBe(true);
		expect(hasSufficientNetSavings(1000, 500, 0)).toBe(true);
		// 5000 - 1000 = 4000 < 4000 + ceil(150) = 4150 -> false
		expect(hasSufficientNetSavings(5_000, 1_000, 4_000)).toBe(false);
		expect(hasSufficientNetSavings(5_150, 1_000, 4_000)).toBe(true);

		const entries = makeEntries(6);
		const settings = { enabled: true, reserveTokens: 10_000, keepRecentTokens: 250 };
		const prep = prepareLocalCompaction(entries, settings);
		if (!prep) throw new Error("expected preparation");
		const usage = {
			input: 100,
			output: 50,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 150,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};

		// Default minNetSavingsTokens (4000) skips small branch (~1200 tokens)
		const runDefault = vi.fn(async () => ({
			summary: "s",
			firstKeptEntryId: prep.firstKeptEntryId,
			tokensBefore: prep.tokensBefore,
			usage,
		}));
		const guarded = new PrecompactManager(runDefault);
		expect(guarded.maybeStart(makeCtx(entries, 80_000, 100_000), settings)).toBe(false);
		expect(runDefault).not.toHaveBeenCalled();

		// Router admit preflight: denied skips runCompact; aborted during preflight skips runCompact; allowed runs
		const rec = createRecordingPi();
		let admitOk = false;
		let holdAdmit: (() => void) | undefined;
		rec.pi.events.on("router:rpc:admit", (raw) => {
			const req = raw as { requestId: string };
			const reply = () =>
				rec.pi.events.emit(`router:rpc:admit:reply:${req.requestId}`, { success: true, data: { ok: admitOk } });
			if (holdAdmit) {
				const prev = holdAdmit;
				holdAdmit = () => {
					prev();
					reply();
				};
				return;
			}
			reply();
		});
		const modelCtx = {
			...makeCtx(entries, 80_000, 100_000),
			model: { provider: "anthropic", id: "claude-haiku-5-5" },
		} as unknown as ExtensionContext;

		const discarded: UsageRecord[] = [];
		const runAdmitted = vi.fn(async () => ({
			summary: "cached",
			firstKeptEntryId: prep.firstKeptEntryId,
			tokensBefore: prep.tokensBefore,
			usage,
		}));
		const mgr = new PrecompactManager(runAdmitted, {
			events: rec.pi.events,
			minNetSavingsTokens: 0,
			onDiscardedUsage: (r) => discarded.push(r),
		});
		// Denied -> skips runCompact
		expect(mgr.maybeStart(modelCtx, settings)).toBe(true);
		await mgr.waitForIdle();
		expect(runAdmitted).not.toHaveBeenCalled();

		// Aborted during preflight -> skips runCompact
		admitOk = true;
		holdAdmit = () => {};
		expect(mgr.maybeStart(modelCtx, settings)).toBe(true);
		mgr.reset();
		holdAdmit();
		holdAdmit = undefined;
		await mgr.waitForIdle();
		expect(runAdmitted).not.toHaveBeenCalled();

		// Allowed -> runs and caches; exact takeReady consumes WITHOUT calling onDiscardedUsage
		expect(mgr.maybeStart(modelCtx, settings)).toBe(true);
		await mgr.waitForIdle();
		expect(runAdmitted).toHaveBeenCalledTimes(1);
		expect(mgr.takeReady("sess-1", prep.firstKeptEntryId)).toBeDefined();
		expect(discarded).toHaveLength(0);

		// Stale-evicted on takeReady -> calls onDiscardedUsage once
		expect(mgr.maybeStart(modelCtx, settings)).toBe(true);
		await mgr.waitForIdle();
		expect(mgr.takeReady("sess-1", "stale-cut", [], settings.keepRecentTokens)).toBeUndefined();
		expect(discarded).toEqual([
			{
				kind: "precompact_discarded",
				provider: "anthropic",
				model: "claude-haiku-5-5",
				usage,
				note: "evicted unconsumed pre-compaction",
			},
		]);

		// Dropped on reset() -> calls onDiscardedUsage
		expect(mgr.maybeStart(modelCtx, settings)).toBe(true);
		await mgr.waitForIdle();
		mgr.reset();
		expect(discarded).toHaveLength(2);

		// Replaced by newer pre-compaction (different session) -> evicts previous ready and calls onDiscardedUsage
		expect(mgr.maybeStart(modelCtx, settings)).toBe(true);
		await mgr.waitForIdle();
		const otherSessionCtx = {
			...makeCtx(entries, 80_000, 100_000, "sess-other"),
			model: { provider: "anthropic", id: "claude-haiku-5-5" },
		} as unknown as ExtensionContext;
		expect(mgr.maybeStart(otherSessionCtx, settings)).toBe(true);
		await mgr.waitForIdle();
		expect(discarded).toHaveLength(3);

		// Pre-TTL idle pre-compaction via registerCompaction + FakeClock
		const clock = new FakeClock(1_000);
		const idleRec = createRecordingPi();
		const idleRunner = vi.fn(async () => ({
			summary: "idle-cached",
			firstKeptEntryId: prep.firstKeptEntryId,
			tokensBefore: prep.tokensBefore,
			usage,
		}));
		registerCompaction(idleRec.pi, {
			settings,
			compaction: {
				idlePrecompactMs: 60_000,
				idleThresholdPercent: 50,
				minNetSavingsTokens: 0,
			},
			clock,
			runCompact: idleRunner,
		});

		// Below threshold (40%) -> does not schedule
		const lowCtx = {
			...makeCtx(entries, 40_000, 100_000),
			model: { provider: "anthropic", id: "claude-haiku-5-5" },
		} as unknown as ExtensionContext;
		for (const h of idleRec.handlers.get("agent_end") ?? []) await h({}, lowCtx);
		clock.advance(60_000);
		expect(idleRunner).not.toHaveBeenCalled();

		// Above idle threshold (55%) -> schedules; agent_start cancels it before firing
		const midCtx = {
			...makeCtx(entries, 55_000, 100_000),
			model: { provider: "anthropic", id: "claude-haiku-5-5" },
		} as unknown as ExtensionContext;
		for (const h of idleRec.handlers.get("agent_end") ?? []) await h({}, midCtx);
		for (const h of idleRec.handlers.get("agent_start") ?? []) await h({}, midCtx);
		clock.advance(60_000);
		expect(idleRunner).not.toHaveBeenCalled();

		// Schedules again and fires after idlePrecompactMs
		for (const h of idleRec.handlers.get("agent_end") ?? []) await h({}, midCtx);
		clock.advance(60_000);
		await vi.waitFor(() => expect(idleRunner).toHaveBeenCalledTimes(1));

		// Reset on session_shutdown reports discarded usage via pi.appendUsage
		for (const h of idleRec.handlers.get("session_shutdown") ?? []) await h({}, midCtx);
		expect(idleRec.usages).toEqual([
			{
				kind: "precompact_discarded",
				provider: "anthropic",
				model: "claude-haiku-5-5",
				usage,
				note: "evicted unconsumed pre-compaction",
			},
		]);

		// idlePrecompactMs === 0 disables idle pre-compaction; null/undefined usage skips
		const disabledMgr = new PrecompactManager(idleRunner, { clock, minNetSavingsTokens: 0 });
		expect(disabledMgr.scheduleIdle(midCtx, settings, 0, 50)).toBe(false);
		expect(disabledMgr.scheduleIdle(makeCtx(entries, null, 100_000), settings, 1000, 50)).toBe(false);
		expect(disabledMgr.maybeStart(makeCtx(entries, null, 100_000), settings, { thresholdPercent: 50 })).toBe(false);

		// Default compaction runner wired inside registerCompaction (invoked on session_before_compact)
		const wiredRec = createRecordingPi();
		registerCompaction(wiredRec.pi);
		const wiredBefore = wiredRec.handlers.get("session_before_compact")?.[0];
		expect(
			await wiredBefore?.(
				{
					preparation: prep,
					branchEntries: entries,
					customInstructions: "force-default-runner",
					signal: new AbortController().signal,
				},
				makeCtx(entries),
			),
		).toBeUndefined();
	});
});

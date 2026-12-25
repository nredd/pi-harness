import {
	type CompactionResult,
	DEFAULT_COMPACTION_SETTINGS,
	type ExtensionContext,
	type SessionEntry,
	type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import { register as registerCompaction } from "../../src/compaction/index.ts";
import {
	defaultCompactRunner,
	extractFileOpsFromMessages,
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
			getSessionFile: () => undefined,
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
		for (const h of rec.handlers.get("turn_end") ?? []) await h({ message: {}, entries: [] }, ctx);
		// Second turn_end with same cut point is deduplicated
		for (const h of rec.handlers.get("turn_end") ?? []) await h({ message: {}, entries: [] }, ctx);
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

		// Default options leave outgoing history alone
		const defaultRec = createRecordingPi();
		registerCompaction(defaultRec.pi);
		expect(defaultRec.handlers.get("context")).toBeUndefined();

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
		expect(failing.take("sess-1", entries)).toBeUndefined();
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
		expect(slow.take("sess-1", entries)).toBeUndefined();

		const undefRunner = new PrecompactManager(async () => undefined, { minNetSavingsTokens: 0 });
		expect(undefRunner.maybeStart(makeCtx(entries, 80_000, 100_000), settings)).toBe(true);
		await undefRunner.waitForIdle();
	});

	it("keeps one summary per session: not restarted while in flight or ready, aborted on a session switch", async () => {
		const entries = makeEntries(6);
		const settings = { enabled: true, reserveTokens: 10_000, keepRecentTokens: 400 };
		const prep = prepareLocalCompaction(entries, settings);
		if (!prep) throw new Error("expected preparation");
		const resolvers: Array<{ resolve: (v: CompactionResult | undefined) => void; signal: AbortSignal }> = [];
		const runCompact = vi.fn(
			(_prep: unknown, _ctx: ExtensionContext, signal: AbortSignal) =>
				new Promise<CompactionResult | undefined>((resolve) => {
					resolvers.push({ resolve, signal });
				}),
		);
		const mgr = new PrecompactManager(runCompact, { minNetSavingsTokens: 0 });
		const result = { summary: "s", firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: prep.tokensBefore };
		expect(mgr.maybeStart(makeCtx(entries, 80_000, 100_000, "sess-1"), settings)).toBe(true);
		expect(mgr.maybeStart(makeCtx(makeEntries(7), 85_000, 100_000, "sess-1"), settings)).toBe(false);
		expect(resolvers[0]?.signal.aborted).toBe(false);

		expect(mgr.maybeStart(makeCtx(entries, 80_000, 100_000, "sess-2"), settings)).toBe(true);
		expect(resolvers[0]?.signal.aborted).toBe(true);
		resolvers[0]?.resolve(result);
		resolvers[1]?.resolve(result);
		await mgr.waitForIdle();
		expect(mgr.maybeStart(makeCtx(makeEntries(12), 95_000, 100_000, "sess-2"), settings)).toBe(false);
		expect(runCompact).toHaveBeenCalledTimes(2);

		// Another session's summary is neither taken nor dropped.
		expect(mgr.take("sess-1", entries)).toBeUndefined();
		// However far the branch has moved on, the summary still keeps from its own anchor.
		expect(mgr.take("sess-2", makeEntries(40))?.result).toEqual(result);
		expect(mgr.take("sess-2", entries)).toBeUndefined();
	});

	it("drops a summary the branch has left, and one that is on the branch already", async () => {
		const entries = makeEntries(6);
		const settings = { enabled: true, reserveTokens: 10_000, keepRecentTokens: 250 };
		const prep = prepareLocalCompaction(entries, settings);
		if (!prep) throw new Error("expected preparation");
		const usage = {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const discarded: UsageRecord[] = [];
		const ctx = { ...makeCtx(entries, 80_000), model: { provider: "p", id: "m" } } as unknown as ExtensionContext;
		const makeReady = async () => {
			const mgr = new PrecompactManager(
				async () => ({ summary: "s", firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: 1, usage }),
				{ minNetSavingsTokens: 0, onDiscardedUsage: (record) => discarded.push(record) },
			);
			mgr.maybeStart(ctx, settings);
			await mgr.waitForIdle();
			return mgr;
		};
		const compaction = (firstKeptEntryId: string) =>
			({
				type: "compaction",
				id: "c-new",
				parentId: entries.at(-1)?.id ?? null,
				timestamp: "2026-01-01T00:02:00.000Z",
				summary: "compacted",
				firstKeptEntryId,
				tokensBefore: 1000,
			}) as unknown as SessionEntry;

		// Its own entry went in: nothing was wasted.
		const swapped = await makeReady();
		expect(swapped.current("sess-1", [...entries, compaction(prep.firstKeptEntryId)])).toBeUndefined();
		expect(discarded).toHaveLength(0);
		// Another compaction came first.
		expect((await makeReady()).current("sess-1", [...entries, compaction("u-5")])).toBeUndefined();
		expect(discarded).toHaveLength(1);
		// The anchor is on another branch.
		expect((await makeReady()).current("sess-1", [])).toBeUndefined();
		expect(discarded).toHaveLength(2);
		// Still usable, and looking doesn't consume it.
		const kept = await makeReady();
		expect(kept.current("sess-1", entries)).toBeDefined();
		expect(kept.current("sess-1", entries)).toBeDefined();
		kept.reset();
		expect(discarded).toHaveLength(3);
	});

	it.each([200_000, 400_000, 1_000_000])("writes one summary per compaction on a %i window", async (window) => {
		// 5,000 tokens a turn, up to where Pi's trigger compacts.
		const grow = (turns: number) =>
			Array.from({ length: turns }, (_, i) => ({
				type: "message",
				id: `m-${i}`,
				parentId: i ? `m-${i - 1}` : null,
				timestamp: new Date(i).toISOString(),
				message: { role: "user", content: "x".repeat(20_000), timestamp: i },
			})) as unknown as SessionEntry[];
		const runCompact = vi.fn(async (prep: { firstKeptEntryId: string }) => ({
			summary: "s",
			firstKeptEntryId: prep.firstKeptEntryId,
			tokensBefore: 1,
		}));
		const mgr = new PrecompactManager(runCompact);
		const end = Math.floor((window - DEFAULT_COMPACTION_SETTINGS.reserveTokens) / 5_000);
		for (let turns = 1; turns <= end; turns++) {
			mgr.maybeStart(makeCtx(grow(turns), turns * 5_000, window));
			await mgr.waitForIdle();
		}
		expect(mgr.take("sess-1", grow(end))).toBeDefined();
		expect(runCompact).toHaveBeenCalledTimes(1);
	});

	// `compact()` would ask for a summary of an empty conversation otherwise, and put the answer in for good.
	it.each([
		["a first turn", [], undefined],
		[
			"the turn after a compaction",
			[{ type: "compaction", summary: "earlier", firstKeptEntryId: "c", tokensBefore: 1 }],
			"earlier",
		],
	])("leaves the system prompt out of what gets summarized when %s is split", (_name, before, previous) => {
		const messages = [
			{ role: "system", content: "s".repeat(4_000) },
			{ role: "user", content: "do it" },
			{ role: "assistant", content: [{ type: "toolCall", id: "t", name: "read", arguments: { path: "a.ts" } }] },
			{ role: "toolResult", toolCallId: "t", toolName: "read", content: [{ type: "text", text: "r".repeat(4_000) }] },
			{ role: "assistant", content: [{ type: "text", text: "done ".repeat(200) }] },
		];
		const all = [...before, ...messages.map((message) => ({ type: "message", message }))] as object[];
		const branch = all.map((entry, i) => ({
			...entry,
			id: i === 0 ? "c" : `e-${i}`,
			parentId: i === 0 ? null : i === 1 ? "c" : `e-${i - 1}`,
			timestamp: new Date(i).toISOString(),
		})) as unknown as SessionEntry[];
		const prep = prepareLocalCompaction(branch, { enabled: true, reserveTokens: 1_000, keepRecentTokens: 100 });
		expect(prep?.isSplitTurn).toBe(true);
		expect(prep?.previousSummary).toBe(previous);
		expect(prep?.messagesToSummarize).toEqual([]);
		expect(prep?.turnPrefixMessages.map((message) => (message as { role: string }).role)).toEqual([
			"user",
			"assistant",
			"toolResult",
		]);
	});

	it("counts what a compaction removes, not what it keeps", () => {
		const message = (i: number, chars: number) =>
			({
				type: "message",
				id: `m-${i}`,
				parentId: i ? `m-${i - 1}` : null,
				timestamp: new Date(i).toISOString(),
				message: { role: "user", content: "x".repeat(chars), timestamp: i },
			}) as unknown as SessionEntry;
		const runCompact = vi.fn(async () => undefined);
		const mgr = new PrecompactManager(runCompact);
		const settings = { enabled: true, reserveTokens: 10_000, keepRecentTokens: 100 };
		// The system prompt is carried over, so it doesn't count as removed.
		const system = {
			...message(0, 0),
			message: { role: "system", content: "s".repeat(40_000), timestamp: 0 },
		} as unknown as SessionEntry;
		expect(mgr.maybeStart(makeCtx([system, message(1, 100), message(2, 200_000)], 90_000), settings)).toBe(false);
		// 1,000 tokens go, 50,000 stay.
		const kept = [message(0, 4_000), message(1, 200_000)];
		expect(mgr.maybeStart(makeCtx(kept, 90_000), settings)).toBe(false);
		expect(mgr.maybeStart(makeCtx([...kept, message(2, 4_000)], 90_000), settings)).toBe(true);
	});

	it("doubles the wait after each failed summary and reports the first", async () => {
		const entries = makeEntries(6);
		const settings = { enabled: true, reserveTokens: 10_000, keepRecentTokens: 250 };
		const runCompact = vi.fn(async (): Promise<CompactionResult | undefined> => undefined);
		const reports: string[] = [];
		const mgr = new PrecompactManager(runCompact, {
			minNetSavingsTokens: 0,
			onFirstFailure: (_ctx, reason) => reports.push(reason),
		});
		const start = async (tokens: number) => {
			const started = mgr.maybeStart(makeCtx(entries, tokens), settings);
			await mgr.waitForIdle();
			return started;
		};
		expect(await start(80_000)).toBe(true);
		expect(await start(80_249)).toBe(false);
		runCompact.mockRejectedValueOnce(new Error("boom"));
		expect(await start(80_250)).toBe(true);
		expect(await start(80_749)).toBe(false);
		expect(await start(80_750)).toBe(true);
		expect(await start(81_749)).toBe(false);
		expect(reports).toEqual(["it returned no summary"]);
		// A compaction shrinks the context, which voids the position but not the count.
		mgr.reset();
		expect(await start(80_000)).toBe(true);
		expect(await start(81_999)).toBe(false);
		// Success starts over.
		runCompact.mockResolvedValueOnce({ summary: "s", firstKeptEntryId: "u-4", tokensBefore: 1 });
		expect(await start(82_000)).toBe(true);
		mgr.reset();
		runCompact.mockRejectedValueOnce(new Error("boom"));
		expect(await start(80_000)).toBe(true);
		expect(await start(80_250)).toBe(true);
		expect(reports).toEqual(["it returned no summary", "Error: boom"]);
		// Another session starts over too.
		mgr.forgetFailures();
		expect(await start(90_000)).toBe(true);
		expect(reports).toHaveLength(3);
	});

	it("doesn't back off for a summary that was given up before it failed", async () => {
		const entries = makeEntries(6);
		const settings = { enabled: true, reserveTokens: 10_000, keepRecentTokens: 250 };
		let fail!: (error: Error) => void;
		const mgr = new PrecompactManager(
			() =>
				new Promise<CompactionResult>((_resolve, reject) => {
					fail = reject;
				}),
			{ minNetSavingsTokens: 0 },
		);
		expect(mgr.maybeStart(makeCtx(entries, 80_000), settings)).toBe(true);
		mgr.reset();
		fail(new Error("aborted"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(mgr.maybeStart(makeCtx(entries, 80_000), settings)).toBe(true);
	});

	it("waits for the summary being written when Pi's trigger fires, and stops when that is aborted", async () => {
		const entries = makeEntries(6);
		const settings = { enabled: true, reserveTokens: 10_000, keepRecentTokens: 250 };
		const prep = prepareLocalCompaction(entries, settings);
		if (!prep) throw new Error("expected preparation");
		let resolve!: (value: CompactionResult) => void;
		const runCompact = vi.fn(
			() =>
				new Promise<CompactionResult>((done) => {
					resolve = done;
				}),
		);
		const rec = createRecordingPi();
		registerCompaction(rec.pi, {
			settings,
			compaction: { ...DEFAULT_COMPACTION_CONFIG, minNetSavingsTokens: 0 },
			runCompact,
		});
		const ctx = makeCtx(entries, 80_000);
		const turnEnd = async () => {
			for (const h of rec.handlers.get("turn_end") ?? []) await h({ message: {}, entries: [] }, ctx);
		};
		const beforeCompact = (signal: AbortSignal) =>
			rec.handlers.get("session_before_compact")?.[0]?.(
				{ preparation: { ...prep, tokensBefore: 88_888 }, signal },
				ctx,
			) as Promise<{ compaction?: CompactionResult } | undefined>;

		await turnEnd();
		await vi.waitFor(() => expect(runCompact).toHaveBeenCalledTimes(1));
		const abort = new AbortController();
		const given = beforeCompact(abort.signal);
		abort.abort();
		expect(await given).toBeUndefined();

		const waited = beforeCompact(new AbortController().signal);
		resolve({ summary: "background", firstKeptEntryId: prep.firstKeptEntryId, tokensBefore: 1 });
		expect((await waited)?.compaction).toMatchObject({
			summary: expect.stringContaining("background"),
			tokensBefore: 88_888,
		});
		expect(runCompact).toHaveBeenCalledTimes(1);
	});

	it("counts failures from none again once Pi's trigger got its summary", async () => {
		const entries = makeEntries(6);
		const settings = { enabled: true, reserveTokens: 10_000, keepRecentTokens: 250 };
		const runCompact = vi
			.fn(async () => ({ summary: "s", firstKeptEntryId: "u-4", tokensBefore: 1 }))
			.mockRejectedValueOnce(new Error("boom"));
		const rec = createRecordingPi();
		registerCompaction(rec.pi, {
			settings,
			compaction: { ...DEFAULT_COMPACTION_CONFIG, minNetSavingsTokens: 0 },
			runCompact,
		});
		const ctx = { ...makeCtx(entries, 80_000), ui: { notify: vi.fn() } };
		const turnEnd = async () => {
			for (const h of rec.handlers.get("turn_end") ?? []) await h({ message: {}, entries: [] }, ctx as never);
			// Past the router's admission check, which takes 100 ms to fail open.
			await new Promise((resolve) => setTimeout(resolve, 150));
		};
		await turnEnd();
		await turnEnd();
		expect(runCompact).toHaveBeenCalledTimes(1);
		const event = { preparation: prepareLocalCompaction(entries, settings), signal: new AbortController().signal };
		expect(await rec.handlers.get("session_before_compact")?.[0]?.(event as never, ctx as never)).toHaveProperty(
			"compaction.summary",
		);
		await turnEnd();
		expect(runCompact).toHaveBeenCalledTimes(3);
	});

	it.each([
		["a virtual model", { provider: "router", id: "default", api: "pi-virtual" }],
		["a physical model", { provider: "p", id: "m", api: "anthropic-messages" }],
	])("asks %s for a summary again as Pi's `retry` settings say", async (_name, model) => {
		const entries = makeEntries(6);
		const summarize = async (retry: object) => {
			const answers = [
				{ stopReason: "error", errorMessage: "overloaded_error" },
				{ stopReason: "stop", content: [{ type: "text", text: "SUMMARY" }] },
			].map((answer) => ({ role: "assistant", content: [], usage: { input: 1, output: 1 }, ...answer }));
			const streamSimple = vi.fn(() => {
				const answer = answers.shift();
				return { result: async () => answer };
			});
			const rec = createRecordingPi({ settings: { retry } as never });
			registerCompaction(rec.pi);
			const event = {
				// One request, not a second one for the start of a split turn.
				preparation: {
					...prepareLocalCompaction(entries, { enabled: true, reserveTokens: 10_000, keepRecentTokens: 250 }),
					turnPrefixMessages: [],
					isSplitTurn: false,
				},
				// Skips the background summary, which only waits here.
				customInstructions: "short",
				signal: new AbortController().signal,
			};
			const modelRegistry = { streamSimple, find: () => undefined, getApiKeyAndHeaders: async () => ({ ok: true }) };
			const given = (await rec.handlers.get("session_before_compact")?.[0]?.(
				event as never,
				{ ...makeCtx(entries), model, modelRegistry } as never,
			)) as { compaction?: CompactionResult } | undefined;
			return { summary: given?.compaction?.summary, requests: streamSimple.mock.calls.length };
		};
		expect(await summarize({ baseDelayMs: 1 })).toEqual({ summary: expect.stringContaining("SUMMARY"), requests: 2 });
		expect(await summarize({ enabled: false })).toEqual({ summary: undefined, requests: 1 });
	});

	it("extracts file operations from messages", () => {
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

	it("enforces minNetSavingsTokens, router admit preflight, and discard-only appendUsage", async () => {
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

		// Allowed -> runs and caches; take consumes WITHOUT calling onDiscardedUsage
		expect(mgr.maybeStart(modelCtx, settings)).toBe(true);
		await mgr.waitForIdle();
		expect(runAdmitted).toHaveBeenCalledTimes(1);
		expect(mgr.take("sess-1", entries)).toBeDefined();
		expect(discarded).toHaveLength(0);

		// Left behind by the branch -> calls onDiscardedUsage once
		expect(mgr.maybeStart(modelCtx, settings)).toBe(true);
		await mgr.waitForIdle();
		expect(mgr.take("sess-1", [])).toBeUndefined();
		expect(discarded).toEqual([
			{
				kind: "precompact_discarded",
				provider: "anthropic",
				model: "claude-haiku-5-5",
				usage,
				note: "evicted unconsumed pre-compaction",
			},
		]);

		// Dropped on reset() -> calls onDiscardedUsage, and so does the session shutting down
		expect(mgr.maybeStart(modelCtx, settings)).toBe(true);
		await mgr.waitForIdle();
		mgr.reset();
		expect(discarded).toHaveLength(2);

		// Replaced by a newer one (different session) -> the previous one is reported
		expect(mgr.maybeStart(modelCtx, settings)).toBe(true);
		await mgr.waitForIdle();
		const otherSessionCtx = {
			...makeCtx(entries, 80_000, 100_000, "sess-other"),
			model: { provider: "anthropic", id: "claude-haiku-5-5" },
		} as unknown as ExtensionContext;
		expect(mgr.maybeStart(otherSessionCtx, settings)).toBe(true);
		await mgr.waitForIdle();
		expect(discarded).toHaveLength(3);

		const shutRec = createRecordingPi();
		registerCompaction(shutRec.pi, {
			settings,
			compaction: { ...DEFAULT_COMPACTION_CONFIG, minNetSavingsTokens: 0 },
			runCompact: runAdmitted,
		});
		for (const h of shutRec.handlers.get("turn_end") ?? []) await h({ message: {}, entries: [] }, modelCtx);
		await vi.waitFor(() => expect(runAdmitted).toHaveBeenCalledTimes(6));
		await new Promise((resolve) => setImmediate(resolve));
		for (const h of shutRec.handlers.get("session_shutdown") ?? []) await h({}, modelCtx);
		expect(shutRec.usages).toEqual([expect.objectContaining({ kind: "precompact_discarded" })]);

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

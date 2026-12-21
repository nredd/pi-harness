import { afterEach, describe, expect, it, vi } from "vitest";
import type * as AgentRunnerModule from "../src/agent-runner.ts";
import { runAgent } from "../src/agent-runner.ts";
import {
	COMPLETION_ENTRY_TYPE,
	type CompletionEntryData,
	CompletionPresentationRouter,
	completionEntries,
	isCompletionEntryData,
} from "../src/completion-entry.ts";
import { BLOCK_ROWS_QUERY_EVENT, type BlockRowJoinable, ENTRY_RENDERERS_QUERY_EVENT } from "../src/events.ts";
import subagentsExtension from "../src/index.ts";
import type { NotificationDetails } from "../src/types.ts";
import { bootPi, ctx as makeCtx } from "./fixtures/boot-extension.ts";

vi.mock("../src/agent-runner.ts", async () => {
	const actual = await vi.importActual<typeof AgentRunnerModule>("../src/agent-runner.ts");
	return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

const run = () =>
	({ responseText: "done", session: { dispose: vi.fn() }, aborted: false, steered: false }) as unknown as Awaited<
		ReturnType<typeof runAgent>
	>;

async function boot(
	grouping: boolean,
	count: number,
	options?: {
		mode?: "tui" | "rpc" | "print" | "json";
		isGroupingEnabled?: () => boolean;
		onAppendEntry?: (type: string, data: unknown, callIndex: number) => void;
	},
) {
	vi.useFakeTimers();
	let settle!: () => void;
	const settled = new Promise<void>((r) => {
		settle = r;
	});
	vi.mocked(runAgent).mockImplementation(async () => {
		await settled;
		return run();
	});
	const booted = bootPi();
	if (options?.onAppendEntry) {
		let completionCalls = 0;
		const impl = options.onAppendEntry;
		booted.pi.appendEntry.mockImplementation((type: string, data: unknown) => {
			if (type === COMPLETION_ENTRY_TYPE) {
				impl(type, data, completionCalls++);
			}
		});
	}
	const baseCtx = makeCtx();
	subagentsExtension(booted.pi);
	const notify = vi.fn();
	const sessionCtx = {
		...baseCtx,
		hasUI: true,
		mode: options?.mode ?? "tui",
		signal: undefined,
		isIdle: () => true,
		ui: {
			...baseCtx.ui,
			notify,
			onTerminalInput: vi.fn(() => () => {}),
			addAutocompleteProvider: vi.fn(),
		},
	} as never;
	await booted.handlers.get("session_start")?.({}, sessionCtx);
	let visibleCheck: ((data: unknown) => boolean) | undefined;
	if (grouping) {
		const register = vi.fn();
		booted.busHandlers.get(ENTRY_RENDERERS_QUERY_EVENT)!({
			version: 1,
			register,
			...(options?.isGroupingEnabled ? { isGroupingEnabled: options.isGroupingEnabled } : {}),
		});
		expect(register).toHaveBeenCalledWith(COMPLETION_ENTRY_TYPE, expect.any(Function));
		visibleCheck = register.mock.calls.find(([t]) => t === COMPLETION_ENTRY_TYPE)![1];
		expect(visibleCheck!({})).toBe(false);
	}
	const tool = booted.tools.get("Agent")!;
	const spawned = await Promise.all(
		Array.from({ length: count }, (_, i) =>
			tool.execute(
				`c${i}`,
				{ prompt: "x", description: `child ${i}`, subagent_type: "general-purpose", run_in_background: true },
				undefined,
				undefined,
				sessionCtx,
			),
		),
	);
	if (spawned.some((r: { isError?: boolean }) => r?.isError)) {
		throw new Error(`spawn error: ${JSON.stringify(spawned)}`);
	}
	settle();
	await vi.advanceTimersByTimeAsync(200);
	return { ...booted, visibleCheck, notify };
}

describe("completion presentation entry", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("hides the message and appends one entry per agent, delivery unchanged", async () => {
		const { pi, handlers, entryRenderers } = await boot(true, 2);
		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		const [message, opts] = pi.sendMessage.mock.calls[0];
		expect(opts).toEqual({ deliverAs: "steer", triggerTurn: true });
		expect(message).toMatchObject({ customType: "subagent-notification", display: false });
		expect(message.content).toContain("2 background tasks finished");
		const entries = pi.appendEntry.mock.calls.filter(([t]: [string]) => t === COMPLETION_ENTRY_TYPE);
		expect(entries).toHaveLength(2);
		const data: ReturnType<typeof completionEntries> = entries.map(
			([, d]: [string, unknown]) => d as ReturnType<typeof completionEntries>[number],
		);
		expect(data.map((d) => d.order)).toEqual([0, 1]);
		expect(new Set(data.map((d) => d.completionId)).size).toBe(1);
		expect(data.map((d) => d.summary).sort()).toEqual(["child 0: completed", "child 1: completed"]);
		for (const d of data) expect(isCompletionEntryData(d)).toBe(true);
		const renderer = entryRenderers.get(COMPLETION_ENTRY_TYPE)!;
		expect(renderer({ data: data[0] }, { expanded: false }, {})).toBeDefined();
		expect(renderer({ data: null }, { expanded: false }, {})).toBeUndefined();
		await handlers.get("session_shutdown")?.();
	});

	it("keeps the visible message when grouping is unavailable", async () => {
		const { pi, handlers } = await boot(false, 1);
		expect(pi.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ display: true }), {
			deliverAs: "steer",
			triggerTurn: true,
		});
		expect(pi.appendEntry.mock.calls.filter(([t]: [string]) => t === COMPLETION_ENTRY_TYPE)).toEqual([]);
		await handlers.get("session_shutdown")?.();
	});

	it("splits details and rejects malformed data", () => {
		const d = {
			id: "a",
			description: "d",
			status: "completed",
			others: [{ id: "b", description: "e", status: "error" }],
		};
		const entries = completionEntries("x", d as unknown as NotificationDetails);
		expect(entries.map((e) => [e.agentId, e.order, e.summary])).toEqual([
			["a", 0, "d: completed"],
			["b", 1, "e: error"],
		]);
		expect(entries[0]!.details).not.toHaveProperty("others");
		expect(
			completionEntries("y", { id: "c", description: "solo", status: "completed" } as unknown as NotificationDetails),
		).toMatchObject([{ completionId: "y", agentId: "c", order: 0, summary: "solo: completed" }]);
		for (const bad of [null, 1, {}, { ...entries[0], details: null }]) expect(isCompletionEntryData(bad)).toBe(false);
	});

	it("routes completions into visible Agent rows, invalidates them, and falls back to standalone when none exists", async () => {
		const { pi, handlers, tools, entryRenderers, visibleCheck } = await boot(true, 2);
		const entryCalls = pi.appendEntry.mock.calls.filter(([t]: unknown[]) => t === COMPLETION_ENTRY_TYPE);
		const first = entryCalls[0]![1] as CompletionEntryData;
		const second = entryCalls[1]![1] as CompletionEntryData;
		const agentTool = tools.get("Agent") as {
			renderResult: (result: unknown, opts: unknown, theme: unknown, ctx: unknown) => unknown;
		};
		const renderer = entryRenderers.get(COMPLETION_ENTRY_TYPE)!;
		const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };

		// Probe and export renders do not register a visible row.
		const probeInvalidate = vi.fn();
		agentTool.renderResult(
			{ content: [{ type: "text", text: "" }], details: { agentId: first.agentId, status: "background" } },
			{ expanded: false, isPartial: false },
			theme,
			{ invalidate: probeInvalidate, probe: true, state: {} },
		);
		agentTool.renderResult(
			{ content: [{ type: "text", text: "" }], details: { agentId: first.agentId, status: "background" } },
			{ expanded: false, isPartial: false },
			theme,
			{ invalidate: probeInvalidate, state: { exportSnapshot: true } },
		);
		expect(visibleCheck!(first)).toBe(true);

		// Register a real visible Agent row only for the first agent.
		const rowInvalidate = vi.fn();
		agentTool.renderResult(
			{ content: [{ type: "text", text: "" }], details: { agentId: first.agentId, status: "background" } },
			{ expanded: false, isPartial: false },
			theme,
			{ invalidate: rowInvalidate, state: {} },
		);
		expect(visibleCheck!(first)).toBe(false);
		expect(visibleCheck!(second)).toBe(true);

		// First agent's completion is absorbed by the Agent row (returns undefined + invalidates).
		expect(renderer({ data: first }, { expanded: false }, theme)).toBeUndefined();
		expect(rowInvalidate).toHaveBeenCalledTimes(1);
		expect(probeInvalidate).not.toHaveBeenCalled();

		// Second agent has no visible Agent row -> renders standalone notification block.
		const standalone = renderer({ data: second }, { expanded: false }, theme);
		expect(standalone).toBeDefined();

		// Compaction clears tracked rows so a subsequent render falls back to standalone.
		await handlers.get("session_compact")?.({}, { hasUI: false, sessionManager: { getBranch: () => [] } });
		expect(visibleCheck!(first)).toBe(true);
		expect(renderer({ data: first }, { expanded: false }, theme)).toBeDefined();

		// Session switch also clears tracked rows.
		agentTool.renderResult(
			{ content: [{ type: "text", text: "" }], details: { agentId: first.agentId, status: "background" } },
			{ expanded: false, isPartial: false },
			theme,
			{ invalidate: rowInvalidate, state: {} },
		);
		expect(visibleCheck!(first)).toBe(false);
		await handlers.get("session_before_switch")?.({}, {});
		expect(visibleCheck!(first)).toBe(false);
		await handlers.get("session_shutdown")?.({}, {});
		expect(visibleCheck!(first)).toBe(true);
	});

	it("CompletionPresentationRouter tracks multiple rows per agentId and clears cleanly", () => {
		const router = new CompletionPresentationRouter();
		const inv1 = vi.fn();
		const inv2 = vi.fn();
		const entry: CompletionEntryData = {
			completionId: "c1",
			agentId: "a1",
			summary: "work: completed",
			details: {
				id: "a1",
				description: "work",
				status: "completed",
				toolUses: 0,
				turnCount: 1,
				totalTokens: 0,
				durationMs: 0,
				resultPreview: "",
			},
			order: 0,
		};
		expect(router.hasRow("a1")).toBe(false);
		expect(router.route(entry)).toBe(false);
		expect(router.getCompletion("a1")).toBeUndefined();
		expect(router.isStandaloneEntry(entry)).toBe(true);
		expect(router.isStandaloneEntry(null)).toBe(false);

		router.registerRow("a1", "call-1", inv1);
		router.registerRow("a1", "call-2", inv2);
		// Re-registering the same rowKey during invalidate() must replace, not loop.
		router.registerRow("a1", "call-1", () => {
			inv1();
			router.registerRow("a1", "call-1", vi.fn());
		});
		expect(router.hasRow("a1")).toBe(true);
		expect(router.isStandaloneEntry(entry)).toBe(false);
		expect(router.route(entry)).toBe(true);
		expect(inv1).toHaveBeenCalledTimes(1);
		expect(inv2).toHaveBeenCalledTimes(1);
		expect(router.getCompletion("a1")).toEqual(entry.details);

		router.clear();
		expect(router.hasRow("a1")).toBe(false);
		expect(router.getCompletion("a1")).toBeUndefined();
	});

	it("isolates throwing appendEntry per entry, emits a diagnostic, and falls back to display:true without dropping delivery", async () => {
		const { pi, handlers, notify } = await boot(true, 2, {
			onAppendEntry: (_type, _data, idx) => {
				throw idx === 0 ? new Error("ENOSPC: disk full") : "raw persistence error";
			},
		});
		const completionCalls = pi.appendEntry.mock.calls.filter(([t]: [string]) => t === COMPLETION_ENTRY_TYPE);
		expect(completionCalls).toHaveLength(2);
		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		const [message, opts] = pi.sendMessage.mock.calls[0];
		expect(opts).toEqual({ deliverAs: "steer", triggerTurn: true });
		expect(message).toMatchObject({ customType: "subagent-notification", display: true });
		expect(message.content).toContain("2 background tasks finished");
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("ENOSPC: disk full"), "warning");
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("raw persistence error"), "warning");
		await handlers.get("session_shutdown")?.({ reason: "quit" });
	});

	it("falls back to display:true and completes remaining entries on partial appendEntry write failure", async () => {
		const attempted: unknown[] = [];
		const { pi, handlers, notify } = await boot(true, 2, {
			onAppendEntry: (_type, data, idx) => {
				attempted.push(data);
				if (idx === 0) throw new Error("transient write failure");
			},
		});
		expect(attempted).toHaveLength(2);
		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		const [message, opts] = pi.sendMessage.mock.calls[0];
		expect(opts).toEqual({ deliverAs: "steer", triggerTurn: true });
		expect(message).toMatchObject({ customType: "subagent-notification", display: true });
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("transient write failure"), "warning");
		await handlers.get("session_shutdown")?.({ reason: "quit" });
	});

	it("clears tracked rows on committed session_tree navigation, but preserves live rows across a vetoed session_before_switch", async () => {
		const { pi, handlers, tools, entryRenderers, visibleCheck } = await boot(true, 1);
		const entryCalls = pi.appendEntry.mock.calls.filter(([t]: unknown[]) => t === COMPLETION_ENTRY_TYPE);
		const first = entryCalls[0]![1] as CompletionEntryData;
		const agentTool = tools.get("Agent") as {
			renderResult: (result: unknown, opts: unknown, theme: unknown, ctx: unknown) => unknown;
		};
		const renderer = entryRenderers.get(COMPLETION_ENTRY_TYPE)!;
		const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };

		// Register a live visible Agent row.
		const liveInvalidate = vi.fn();
		agentTool.renderResult(
			{ content: [{ type: "text", text: "" }], details: { agentId: first.agentId, status: "background" } },
			{ expanded: false, isPartial: false },
			theme,
			{ invalidate: liveInvalidate, state: {} },
		);
		expect(visibleCheck!(first)).toBe(false);

		// A vetoed session_before_switch must NOT discard live rows.
		await handlers.get("session_before_switch")?.({});
		expect(visibleCheck!(first)).toBe(false);
		expect(renderer({ data: first }, { expanded: false }, theme)).toBeUndefined();
		expect(liveInvalidate).toHaveBeenCalledTimes(1);

		// Committed branch navigation (session_tree) runs before Pi replays the target branch
		// and must drop stale row callbacks from the previous branch.
		await handlers.get("session_tree")?.({}, { hasUI: false, sessionManager: { getBranch: () => [] } });
		expect(visibleCheck!(first)).toBe(true);
		expect(renderer({ data: first }, { expanded: false }, theme)).toBeDefined();
		expect(liveInvalidate).toHaveBeenCalledTimes(1);

		// Re-register a row, then commit shutdown -> clears router.
		const afterNavInvalidate = vi.fn();
		agentTool.renderResult(
			{ content: [{ type: "text", text: "" }], details: { agentId: first.agentId, status: "background" } },
			{ expanded: false, isPartial: false },
			theme,
			{ invalidate: afterNavInvalidate, state: {} },
		);
		expect(visibleCheck!(first)).toBe(false);
		await handlers.get("session_shutdown")?.({ reason: "switch" });
		expect(visibleCheck!(first)).toBe(true);
	});

	it("rejects malformed details shapes (including details: {}) and ignores them safely during expanded replay", async () => {
		const validDetails: NotificationDetails = {
			id: "a1",
			description: "work",
			status: "completed",
			toolUses: 1,
			turnCount: 1,
			totalTokens: 100,
			durationMs: 500,
			resultPreview: "line 1\nline 2",
		};
		const validEntry = (details: unknown = validDetails) => ({
			completionId: "c1",
			agentId: "a1",
			summary: "work: completed",
			order: 0,
			details,
		});

		expect(isCompletionEntryData(null)).toBe(false);
		expect(isCompletionEntryData(validEntry({}))).toBe(false);
		expect(isCompletionEntryData({ ...validEntry(), order: Number.NaN })).toBe(false);
		expect(isCompletionEntryData(validEntry(null))).toBe(false);
		expect(isCompletionEntryData(validEntry({ ...validDetails, resultPreview: undefined }))).toBe(false);
		expect(isCompletionEntryData(validEntry({ ...validDetails, toolUses: Number.POSITIVE_INFINITY }))).toBe(false);
		expect(isCompletionEntryData({ ...validEntry(), stoppedBy: "other" })).toBe(false);
		expect(isCompletionEntryData(validEntry({ ...validDetails, maxTurns: "3" }))).toBe(false);
		expect(isCompletionEntryData(validEntry({ ...validDetails, totalCost: Number.NaN }))).toBe(false);
		expect(isCompletionEntryData(validEntry({ ...validDetails, outputFile: 123 }))).toBe(false);
		expect(isCompletionEntryData(validEntry({ ...validDetails, error: 123 }))).toBe(false);
		expect(isCompletionEntryData(validEntry({ ...validDetails, resumeHint: 123 }))).toBe(false);
		expect(isCompletionEntryData(validEntry({ ...validDetails, modelNote: 123 }))).toBe(false);
		expect(isCompletionEntryData(validEntry({ ...validDetails, modelTier: "bad" }))).toBe(false);
		expect(isCompletionEntryData(validEntry({ ...validDetails, modelTier: { kind: "bogus", tier: "fast" } }))).toBe(
			false,
		);
		expect(
			isCompletionEntryData(validEntry({ ...validDetails, modelTier: { kind: "routed", tier: "fast", admitted: 1 } })),
		).toBe(false);
		expect(isCompletionEntryData(validEntry({ ...validDetails, modelTier: { kind: "static", tier: "fast" } }))).toBe(
			false,
		);
		expect(isCompletionEntryData(validEntry({ ...validDetails, deferredTodos: "bad" }))).toBe(false);
		expect(isCompletionEntryData(validEntry({ ...validDetails, deferredTodos: [null] }))).toBe(false);
		expect(
			isCompletionEntryData(validEntry({ ...validDetails, deferredTodos: [{ id: 1, subject: "x", reason: 2 }] })),
		).toBe(false);
		expect(isCompletionEntryData(validEntry({ ...validDetails, others: "bad" }))).toBe(false);
		expect(isCompletionEntryData(validEntry({ ...validDetails, others: [{}] }))).toBe(false);
		expect(
			isCompletionEntryData(validEntry({ ...validDetails, others: [{ ...validDetails, others: [validDetails] }] })),
		).toBe(false);

		// Valid optional shapes are accepted.
		expect(
			isCompletionEntryData({
				...validEntry({
					...validDetails,
					maxTurns: 10,
					totalCost: 0.01,
					outputFile: "/tmp/out.jsonl",
					error: "err",
					resumeHint: "resume",
					modelNote: "note",
					modelTier: { kind: "routed", tier: "fast", admitted: "a", answered: "b" },
					deferredTodos: [{ id: 1, subject: "follow up", reason: "later" }],
					others: [validDetails],
				}),
				stoppedBy: "parent",
			}),
		).toBe(true);
		expect(
			isCompletionEntryData(
				validEntry({ ...validDetails, modelTier: { kind: "static", tier: "fast", member: "m", answered: "m" } }),
			),
		).toBe(true);
		expect(isCompletionEntryData(validEntry({ ...validDetails, modelTier: { kind: "unmapped", tier: "fast" } }))).toBe(
			true,
		);

		// Entry renderer ignores malformed details: {} on expanded replay without throwing.
		const { entryRenderers, handlers } = await boot(true, 1);
		const renderer = entryRenderers.get(COMPLETION_ENTRY_TYPE)!;
		const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
		expect(() => renderer({ data: validEntry({}) }, { expanded: true }, theme)).not.toThrow();
		expect(renderer({ data: validEntry({}) }, { expanded: true }, theme)).toBeUndefined();
		await handlers.get("session_shutdown")?.({ reason: "quit" });
	});

	it("partial presentation write fallback renders only completions without a usable entry, live and on replay", async () => {
		const persisted: CompletionEntryData[] = [];
		const { pi, handlers, entryRenderers } = await boot(true, 2, {
			onAppendEntry: (_type, data, callIndex) => {
				if (callIndex === 1) throw new Error("disk full");
				persisted.push(data as CompletionEntryData);
			},
		});
		const msgRendererCall = pi.registerMessageRenderer.mock.calls.find(
			([type]: unknown[]) => type === "subagent-notification",
		);
		const msgRenderer = msgRendererCall?.[1] as (
			msg: { details?: unknown; content?: unknown },
			opts: { expanded: boolean },
			theme: unknown,
		) => { render(w: number): string[] } | undefined;
		const entryRenderer = entryRenderers.get(COMPLETION_ENTRY_TYPE);
		expect(msgRenderer).toBeDefined();
		expect(entryRenderer).toBeDefined();
		expect(persisted).toHaveLength(1);

		// Exactly one full model delivery with both completions in details and display: true.
		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		const [sent] = pi.sendMessage.mock.calls[0] as [
			{ content: string; display: boolean; details: NotificationDetails },
		];
		expect(sent.display).toBe(true);
		expect(sent.details.others).toHaveLength(1);
		const succeededDesc = persisted[0]!.details.description;
		const failedDesc = sent.details.others![0]!.description;

		const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };

		// Live: fallback subagent-notification renders ONLY the failed completion (no duplicate for succeeded).
		const liveFallback = msgRenderer({ details: sent.details, content: sent.content }, { expanded: false }, theme);
		const liveText = liveFallback?.render(120).join("\n") ?? "";
		expect(liveText).not.toContain(succeededDesc);
		expect(liveText).toContain(failedDesc);

		// Multi-failure batch (3 items, 1 succeeded, 2 failed) keeps both unpresented items.
		const extraFailed = { ...sent.details.others![0]!, id: "c-fail", description: "third-failed" };
		const multiFallback = msgRenderer(
			{ details: { ...sent.details, others: [...sent.details.others!, extraFailed] } },
			{ expanded: false },
			theme,
		);
		const multiText = multiFallback?.render(120).join("\n") ?? "";
		expect(multiText).not.toContain(succeededDesc);
		expect(multiText).toContain(failedDesc);
		expect(multiText).toContain("third-failed");

		// When all items in a message were already presented, fallback returns undefined.
		expect(msgRenderer({ details: persisted[0]!.details }, { expanded: false }, theme)).toBeUndefined();

		// Replay: session_switch clears live state; persisted entry renders first, then message renders only the failed item.
		await handlers.get("session_switch")?.({ reason: "new" });
		const replayEntry = entryRenderer?.({ data: persisted[0] }, { expanded: false }, theme);
		expect(replayEntry?.render(120).join("\n")).toContain(succeededDesc);
		const replayFallback = msgRenderer({ details: sent.details, content: sent.content }, { expanded: false }, theme);
		const replayText = replayFallback?.render(120).join("\n") ?? "";
		expect(replayText).not.toContain(succeededDesc);
		expect(replayText).toContain(failedDesc);

		await handlers.get("session_shutdown")?.({ reason: "quit" });
	});

	it("renders standalone fallback when boundary compaction drops the Agent launch row without session_compact", async () => {
		const { pi, handlers, tools, entryRenderers, visibleCheck } = await boot(true, 1);
		const entryCalls = pi.appendEntry.mock.calls.filter(([t]: unknown[]) => t === COMPLETION_ENTRY_TYPE);
		const completion = entryCalls[0]![1] as CompletionEntryData;
		const agentTool = tools.get("Agent") as {
			renderResult: (result: unknown, opts: unknown, theme: unknown, ctx: unknown) => unknown;
		};
		const renderer = entryRenderers.get(COMPLETION_ENTRY_TYPE)!;
		const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };

		// Register visible rows for two tool calls: call-dropped (before compaction) and call-kept (after compaction).
		const droppedInvalidate = vi.fn();
		const keptInvalidate = vi.fn();
		agentTool.renderResult(
			{ content: [{ type: "text", text: "" }], details: { agentId: completion.agentId, status: "background" } },
			{ expanded: false, isPartial: false },
			theme,
			{ invalidate: droppedInvalidate, toolCallId: "call-dropped", state: {} },
		);

		// Simulate a boundary compaction entry in sessionManager.getBranch() without firing session_compact.
		let branch: unknown[] = [
			{
				id: "e1",
				type: "message",
				message: { role: "assistant", content: [{ type: "toolCall", id: "call-dropped" }] },
			},
			{
				id: "e2",
				type: "message",
				message: { role: "toolResult", toolCallId: "call-dropped", details: { agentId: completion.agentId } },
			},
			{ id: "e3", type: "message", message: { role: "user", content: "next" } },
			{ id: "c1", type: "compaction", firstKeptEntryId: "e3" },
		];
		const baseCtx = makeCtx();
		await handlers.get("session_start")?.(
			{},
			{
				...baseCtx,
				hasUI: true,
				mode: "tui",
				ui: {
					...baseCtx.ui,
					onTerminalInput: vi.fn(() => () => {}),
					addAutocompleteProvider: vi.fn(),
				},
				sessionManager: { ...baseCtx.sessionManager, getBranch: () => branch },
			},
		);
		// Re-register row after session_start (which clears router) to simulate live row registered before boundary compaction.
		agentTool.renderResult(
			{ content: [{ type: "text", text: "" }], details: { agentId: completion.agentId, status: "background" } },
			{ expanded: false, isPartial: false },
			theme,
			{ invalidate: droppedInvalidate, toolCallId: "call-dropped", state: {} },
		);

		// Because call-dropped is before firstKeptEntryId ("e3"), visibility predicate reports standalone AND renderer draws standalone.
		expect(visibleCheck?.(completion)).toBe(true);
		const standalone = renderer({ data: completion }, { expanded: false }, theme);
		expect(standalone).toBeDefined();
		expect(droppedInvalidate).not.toHaveBeenCalled();

		// When a launch row IS retained after firstKeptEntryId (via assistant toolCall or toolResult), routing still absorbs.
		branch = [
			{ id: "c1", type: "compaction", firstKeptEntryId: "missing-id" },
			{ id: "e4", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call-kept" }] } },
		];
		agentTool.renderResult(
			{ content: [{ type: "text", text: "" }], details: { agentId: completion.agentId, status: "background" } },
			{ expanded: false, isPartial: false },
			theme,
			{ invalidate: keptInvalidate, toolCallId: "call-kept", state: {} },
		);
		expect(visibleCheck?.(completion)).toBe(false);
		expect(renderer({ data: completion }, { expanded: false }, theme)).toBeUndefined();
		expect(keptInvalidate).toHaveBeenCalledTimes(1);

		// Also retained via toolResult match (both toolCallId and details.agentId), non-message entries skipped, non-matching assistant blocks skipped, null firstKeptEntryId, and no-compaction branch.
		branch = [
			{ id: "c1", type: "compaction", firstKeptEntryId: null },
			{ id: "x1", type: "custom", customType: "other" },
			{ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } },
			{
				id: "e5",
				type: "message",
				message: { role: "toolResult", toolCallId: "other-call", details: { agentId: completion.agentId } },
			},
		];
		expect(visibleCheck?.(completion)).toBe(false);

		branch = [{ id: "e1", type: "message", message: { role: "user", content: "no compaction yet" } }];
		expect(visibleCheck?.(completion)).toBe(false);

		// Also cover completionEntries with stoppedByForId returning "parent" and router.getCompletion returning stoppedBy.
		const withStop = completionEntries("c-parent", completion.details, () => "parent");
		expect(withStop[0]?.stoppedBy).toBe("parent");
		const stopRouter = new CompletionPresentationRouter();
		stopRouter.registerRow(completion.agentId, "row-1", vi.fn());
		expect(stopRouter.route(withStop[0]!)).toBe(true);
		expect(stopRouter.getCompletion(completion.agentId)?.stoppedBy).toBe("parent");

		await handlers.get("session_shutdown")?.({ reason: "quit" });
	});

	it("keeps stoppedBy out of NotificationDetails while rendering parent-stop wording in TUI", async () => {
		const { pi, handlers, entryRenderers } = await boot(true, 1);
		const msgRendererCall = pi.registerMessageRenderer.mock.calls.find(
			([type]: unknown[]) => type === "subagent-notification",
		);
		const msgRenderer = msgRendererCall?.[1] as (
			msg: { details?: unknown; content?: unknown },
			opts: { expanded: boolean },
			theme: unknown,
		) => { render(w: number): string[] } | undefined;
		const entryRenderer = entryRenderers.get(COMPLETION_ENTRY_TYPE)!;
		const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };

		const stoppedDetails: NotificationDetails = {
			id: "stop-parent-1",
			description: "parent-stopped-job",
			status: "stopped",
			toolUses: 1,
			turnCount: 1,
			totalTokens: 100,
			durationMs: 1000,
			resultPreview: "",
		};
		const userStoppedDetails: NotificationDetails = {
			...stoppedDetails,
			id: "stop-user-1",
			description: "user-stopped-job",
		};
		const content = [
			"<task-notification>",
			"<task-id>stop-parent-1</task-id>",
			'<summary>Agent "parent-stopped-job" stopped (stopped by the parent with stop_subagent before completion — output is partial; the task was NOT finished)</summary>',
			"</task-notification>",
			"<task-notification>",
			"<task-id>stop-user-1</task-id>",
			'<summary>Agent "user-stopped-job" stopped (STOPPED BY THE USER before completion — output is partial; the task was NOT finished)</summary>',
			"</task-notification>",
		].join("\n");

		// subagent-notification derives parent vs user stop from XML content without mutating details.
		const singleRendered = msgRenderer({ details: stoppedDetails, content }, { expanded: false }, theme);
		expect(singleRendered?.render(120).join("\n")).toContain("stopped by parent (stop_subagent)");
		const userRendered = msgRenderer({ details: userStoppedDetails, content }, { expanded: false }, theme);
		expect(userRendered?.render(120).join("\n")).toContain("stopped by user");
		// Non-string content or content without <task-id> tag handled gracefully.
		expect(
			msgRenderer({ details: stoppedDetails, content: undefined }, { expanded: false }, theme)?.render(120).join("\n"),
		).toContain("stopped by user");
		expect(
			msgRenderer(
				{ details: stoppedDetails, content: "stopped by the parent with stop_subagent" },
				{ expanded: false },
				theme,
			)
				?.render(120)
				.join("\n"),
		).toContain("stopped by parent (stop_subagent)");
		expect(
			msgRenderer(
				{
					details: stoppedDetails,
					content: "<task-id>stop-parent-1</task-id> stopped by the parent with stop_subagent",
				},
				{ expanded: false },
				theme,
			)
				?.render(120)
				.join("\n"),
		).toContain("stopped by parent (stop_subagent)");
		// Standalone subagents:completion entry with top-level stoppedBy: "parent" renders parent-stop wording.
		const entryRendered = entryRenderer(
			{
				data: {
					completionId: "c-stop",
					agentId: "stop-parent-1",
					summary: "parent-stopped-job: stopped",
					details: stoppedDetails,
					stoppedBy: "parent",
					order: 0,
				},
			},
			{ expanded: false },
			theme,
		);
		expect(entryRendered?.render(120).join("\n")).toContain("stopped by parent (stop_subagent)");

		await handlers.get("session_shutdown")?.({ reason: "quit" });
	});

	it("answers BLOCK_ROWS_QUERY_EVENT with a joinable predicate for Agent", async () => {
		const { busHandlers, handlers } = await boot(true, 1);
		const listener = busHandlers.get(BLOCK_ROWS_QUERY_EVENT);
		expect(listener).toBeDefined();

		// Invalid query payloads are ignored.
		listener?.(null);
		listener?.("bad");
		listener?.({ version: 2 });

		const registered = new Map<string, BlockRowJoinable>();
		listener?.({
			version: 1,
			register: (toolName: string, joinable: BlockRowJoinable) => registered.set(toolName, joinable),
		});
		const joinable = registered.get("Agent");
		expect(joinable).toBeDefined();
		expect(joinable?.({ toolName: "Agent", isError: false })).toBe(true);
		expect(joinable?.({ toolName: "Agent", isError: false, expanded: false })).toBe(true);
		expect(joinable?.({ toolName: "Agent", isError: false, expanded: true })).toBe(false);
		expect(joinable?.({ toolName: "Agent", isError: true })).toBe(false);
		expect(joinable?.({ toolName: "Agent", isError: false, state: { exportSnapshot: true } })).toBe(false);
		expect(joinable?.({ toolName: "Agent", isError: false, result: { details: { status: "completed" } } })).toBe(true);
		expect(
			joinable?.({ toolName: "Agent", isError: false, expanded: true, result: { details: { status: "completed" } } }),
		).toBe(false);
		expect(joinable?.({ toolName: "Agent", isError: false, result: { details: { status: "error" } } })).toBe(false);
		expect(joinable?.({ toolName: "Agent", isError: false, result: { details: { status: "aborted" } } })).toBe(false);
		expect(
			joinable?.({
				toolName: "Agent",
				isError: false,
				state: { agentRowDetails: { status: "error" } },
			}),
		).toBe(false);

		await handlers.get("session_shutdown")?.({ reason: "quit" });
	});

	it("rejects malformed replay AgentDetails so expanded renderResult never throws", async () => {
		const { handlers, tools } = await boot(true, 1);
		const agentTool = tools.get("Agent");
		expect(agentTool?.renderResult).toBeDefined();
		const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s, bg: (_c: string, s: string) => s };
		const malformedDetails: unknown[] = [
			null,
			["not", "an", "object"],
			{ status: "completed", tags: 42 },
			{ status: "completed", tags: [123] },
			{ status: "completed", backgroundHint: "yes" },
			{ status: "completed", displayName: 99 },
			{ status: "completed", durationMs: "bad" },
			{ status: "completed", durationMs: Number.NaN },
		];
		for (const details of malformedDetails) {
			const component = agentTool?.renderResult?.(
				{ content: [{ type: "text", text: "fallback text" }], details },
				{ expanded: true, isPartial: false },
				theme,
				{ expanded: true, isError: false, isPartial: false, state: {}, invalidate() {} },
			);
			expect(() => component?.render(80)).not.toThrow();
			expect(component?.render(80).join("\n")).toContain("fallback text");
		}
		await handlers.get("session_shutdown")?.({ reason: "quit" });
	});
});

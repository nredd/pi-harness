import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.ts";
import type * as AgentRunnerModule from "../src/agent-runner.ts";
import { resumeAgent, runAgent } from "../src/agent-runner.ts";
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

const worktreeGate = vi.hoisted(() => ({ release: undefined as undefined | (() => void), pending: false }));
vi.mock("../src/worktree.ts", async () => {
	const actual = await vi.importActual<typeof import("../src/worktree.ts")>("../src/worktree.ts");
	return {
		...actual,
		isWorktreeIsolationEnabled: () => true,
		createWorktree: async () => ({ path: "/wt/a", branch: "b", baseSha: "x", repoRoot: "/repo", workPath: "/wt/a" }),
		cleanupWorktree: async () => {
			if (!worktreeGate.pending) return { hasChanges: false };
			await new Promise<void>((resolve) => {
				worktreeGate.release = resolve;
			});
			return { hasChanges: false };
		},
	};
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
		/** Render a retained background row per launch before it finishes (default true). */
		rows?: boolean;
		rowCount?: number;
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
	// The retained projection: every completion entry whose append succeeded.
	const appendEntry = booted.pi.appendEntry.getMockImplementation();
	const retained: unknown[] = [];
	booted.pi.appendEntry.mockImplementation((customType: string, data: unknown) => {
		appendEntry?.(customType, data);
		retained.push({ type: "custom", customType, data });
	});
	const sessionCtx = {
		...baseCtx,
		sessionManager: { ...baseCtx.sessionManager, buildContextEntries: () => retained },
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
	if (options?.rows !== false) {
		const theme = { fg: (_c: string, text: string) => text, bold: (text: string) => text };
		spawned.forEach((result: { details?: { agentId?: string } }, i: number) => {
			if (i >= (options?.rowCount ?? count)) return;
			(tool as { renderResult: (...a: unknown[]) => unknown }).renderResult(
				{
					content: [{ type: "text", text: "" }],
					details: { agentId: result.details?.agentId, status: "background", displayName: "agent" },
				},
				{ expanded: false, isPartial: false },
				theme,
				{ invalidate: vi.fn(), state: {}, toolCallId: `c${i}` },
			);
		});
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
		// Each completion carries its launching tool call and is absorbed by that retained row.
		expect(data.map((d) => d.toolCallId).sort()).toEqual(["c0", "c1"]);
		expect(renderer({ data: data[0] }, { expanded: false }, {})).toBeUndefined();
		expect(renderer({ data: { ...data[0], toolCallId: undefined } }, { expanded: false }, {})).toBeDefined();
		expect(renderer({ data: null }, { expanded: false }, {})).toBeUndefined();
		await handlers.get("session_shutdown")?.();
	});

	it("ignores a malformed entry-renderer query", async () => {
		const { busHandlers, handlers } = await boot(false, 1);
		const register = vi.fn();
		const query = busHandlers.get(ENTRY_RENDERERS_QUERY_EVENT)!;
		for (const malformed of [null, register, { version: 2, register }, { version: 1 }]) query(malformed);
		expect(register).not.toHaveBeenCalled();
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
		// Drop the rows the launches registered: this test registers its own.
		await handlers.get("session_tree")?.({}, { hasUI: false, sessionManager: { getBranch: () => [] } });
		const agentTool = tools.get("Agent") as {
			renderResult: (result: unknown, opts: unknown, theme: unknown, ctx: unknown) => unknown;
		};
		const renderer = entryRenderers.get(COMPLETION_ENTRY_TYPE)!;
		const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };

		// Probe and export renders do not register a visible row.
		const probeInvalidate = vi.fn();
		agentTool.renderResult(
			{
				content: [{ type: "text", text: "" }],
				details: { agentId: first.agentId, status: "background", displayName: "agent" },
			},
			{ expanded: false, isPartial: false },
			theme,
			{ invalidate: probeInvalidate, probe: true, state: {}, toolCallId: "c0" },
		);
		agentTool.renderResult(
			{
				content: [{ type: "text", text: "" }],
				details: { agentId: first.agentId, status: "background", displayName: "agent" },
			},
			{ expanded: false, isPartial: false },
			theme,
			{ invalidate: probeInvalidate, state: { exportSnapshot: true }, toolCallId: "c0" },
		);
		expect(visibleCheck!(first)).toBe(true);

		// Register a real visible Agent row only for the first agent.
		const rowInvalidate = vi.fn();
		agentTool.renderResult(
			{
				content: [{ type: "text", text: "" }],
				details: { agentId: first.agentId, status: "background", displayName: "agent" },
			},
			{ expanded: false, isPartial: false },
			theme,
			{ invalidate: rowInvalidate, state: {}, toolCallId: "c0" },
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
			{
				content: [{ type: "text", text: "" }],
				details: { agentId: first.agentId, status: "background", displayName: "agent" },
			},
			{ expanded: false, isPartial: false },
			theme,
			{ invalidate: rowInvalidate, state: {}, toolCallId: "c0" },
		);
		expect(visibleCheck!(first)).toBe(false);
		await handlers.get("session_before_switch")?.({}, {});
		expect(visibleCheck!(first)).toBe(false);
		await handlers.get("session_shutdown")?.({}, {});
		expect(visibleCheck!(first)).toBe(true);
	});

	it("CompletionPresentationRouter keys rows and completions by tool call, not agent id", () => {
		const router = new CompletionPresentationRouter();
		const inv1 = vi.fn();
		const inv2 = vi.fn();
		const mk = (toolCallId: string | undefined, preview: string): CompletionEntryData => ({
			completionId: `c-${preview}`,
			agentId: "a1",
			...(toolCallId ? { toolCallId } : {}),
			summary: "work: completed",
			details: {
				id: "a1",
				description: "work",
				status: "completed",
				toolUses: 0,
				turnCount: 1,
				totalTokens: 0,
				durationMs: 0,
				resultPreview: preview,
			},
			order: 0,
		});
		const first = mk("call-1", "first");
		const second = mk("call-2", "second");
		expect(router.hasRow("call-1")).toBe(false);
		expect(router.hasRow(undefined)).toBe(false);
		expect(router.route(first)).toBe(false);
		expect(router.getCompletion("call-1")).toBeUndefined();
		expect(router.getCompletion(undefined)).toBeUndefined();
		expect(router.isStandaloneEntry(first)).toBe(true);
		expect(router.isStandaloneEntry(null)).toBe(false);

		router.registerRow("call-1", inv1);
		// Re-registering the same rowKey during invalidate() must replace, not loop.
		router.registerRow("call-1", () => {
			inv1();
			router.registerRow("call-1", vi.fn());
		});
		router.registerRow("call-2", inv2);
		expect(router.isStandaloneEntry(first)).toBe(false);
		// An entry without a launching tool call never finds a row, even though the agent id matches.
		expect(router.route(mk(undefined, "handle"))).toBe(false);
		expect(router.isStandaloneEntry(mk(undefined, "handle"))).toBe(true);
		expect(router.route(first)).toBe(true);
		expect(inv1).toHaveBeenCalledTimes(1);
		expect(inv2).not.toHaveBeenCalled();
		expect(router.route(second)).toBe(true);
		expect(router.getCompletion("call-1")?.resultPreview).toBe("first");
		expect(router.getCompletion("call-2")?.resultPreview).toBe("second");

		router.clear();
		expect(router.hasRow("call-1")).toBe(false);
		expect(router.getCompletion("call-1")).toBeUndefined();
	});

	it("drops a row the retention check no longer keeps", () => {
		const retained = new Set(["call-1"]);
		const router = new CompletionPresentationRouter((key) => retained.has(key));
		router.registerRow("call-1", vi.fn());
		expect(router.hasRow("call-1")).toBe(true);
		retained.clear();
		expect(router.hasRow("call-1")).toBe(false);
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
			{
				content: [{ type: "text", text: "" }],
				details: { agentId: first.agentId, status: "background", displayName: "agent" },
			},
			{ expanded: false, isPartial: false },
			theme,
			{ invalidate: liveInvalidate, state: {}, toolCallId: "c0" },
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
			{
				content: [{ type: "text", text: "" }],
				details: { agentId: first.agentId, status: "background", displayName: "agent" },
			},
			{ expanded: false, isPartial: false },
			theme,
			{ invalidate: afterNavInvalidate, state: {}, toolCallId: "c0" },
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
		expect(isCompletionEntryData(validEntry({ ...validDetails, tags: 42 }))).toBe(false);
		expect(isCompletionEntryData(validEntry({ ...validDetails, tags: [42] }))).toBe(false);
		expect(isCompletionEntryData(validEntry({ ...validDetails, tags: ["ok"] }))).toBe(true);
		for (const modelTier of [123, {}, { kind: "unavailable", tier: "fast" }]) {
			expect(isCompletionEntryData(validEntry({ ...validDetails, modelTier }))).toBe(false);
		}
		for (const field of ["toolUses", "turnCount", "totalTokens", "durationMs", "totalCost", "maxTurns"]) {
			for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
				expect(isCompletionEntryData(validEntry({ ...validDetails, [field]: value }))).toBe(false);
			}
		}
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
					modelTier: {
						kind: "routed",
						tier: "fast",
						profile: "router/fast",
						model: { provider: "p", id: "m", name: "m", api: "a" },
						admitted: "a",
						answered: "b",
					},
					deferredTodos: [{ id: 1, subject: "follow up", reason: "later" }],
					others: [validDetails],
				}),
				stoppedBy: "parent",
			}),
		).toBe(true);
		expect(
			isCompletionEntryData(
				validEntry({
					...validDetails,
					modelTier: {
						kind: "static",
						tier: "fast",
						member: "m",
						model: { provider: "p", id: "m", name: "m", api: "a" },
						skipped: [],
						quotaSignal: false,
						answered: "m",
					},
				}),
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

		// The fully presented original delivery is suppressed, but not a later identical one.
		expect(
			msgRenderer(
				{ details: { ...persisted[0]!.details, presentationId: persisted[0]!.completionId } },
				{ expanded: false },
				theme,
			),
		).toBeUndefined();
		const later = { ...persisted[0]!.details, presentationId: "later-delivery" };
		expect(msgRenderer({ details: later }, { expanded: false }, theme)?.render(120).join("\n")).toContain(
			succeededDesc,
		);

		// Replay: session_switch clears live state; persisted entry renders first, then message renders only the failed item.
		await handlers.get("session_tree")?.({}, { hasUI: false, sessionManager: { getBranch: () => [] } });
		const replayEntry = entryRenderer?.({ data: persisted[0] }, { expanded: false }, theme);
		expect(replayEntry?.render(120).join("\n")).toContain(succeededDesc);
		const replayFallback = msgRenderer({ details: sent.details, content: sent.content }, { expanded: false }, theme);
		const replayText = replayFallback?.render(120).join("\n") ?? "";
		expect(replayText).not.toContain(succeededDesc);
		expect(replayText).toContain(failedDesc);

		await handlers.get("session_shutdown")?.({ reason: "quit" });
	});

	it("does not duplicate routed details in a mixed routed and unrouted batch", async () => {
		const { pi, handlers, entryRenderers } = await boot(true, 2, { rowCount: 1 });
		const [sent] = pi.sendMessage.mock.calls[0] as [
			{ details: NotificationDetails; content: string; display: boolean },
		];
		const entry = pi.appendEntry.mock.calls.find(
			([type]: [string]) => type === COMPLETION_ENTRY_TYPE,
		)![1] as CompletionEntryData;
		expect(sent.display).toBe(true);
		const renderer = pi.registerMessageRenderer.mock.calls.find(
			([type]: [string]) => type === "subagent-notification",
		)![1];
		const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
		const text = renderer(sent, { expanded: true }, theme).render(120).join("\n") as string;
		expect(text).not.toContain(entry.details.description);
		expect(text).toContain(sent.details.others![0]!.description);
		expect(entryRenderers.get(COMPLETION_ENTRY_TYPE)!({ data: entry }, { expanded: true }, theme)).toBeUndefined();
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
			{
				content: [{ type: "text", text: "" }],
				details: { agentId: completion.agentId, status: "background", displayName: "agent" },
			},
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
			{
				content: [{ type: "text", text: "" }],
				details: { agentId: completion.agentId, status: "background", displayName: "agent" },
			},
			{ expanded: false, isPartial: false },
			theme,
			{ invalidate: droppedInvalidate, toolCallId: "call-dropped", state: {} },
		);

		const droppedData = { ...completion, toolCallId: "call-dropped" };
		const keptData = { ...completion, toolCallId: "call-kept" };
		// Because call-dropped is before firstKeptEntryId ("e3"), visibility predicate reports standalone AND renderer draws standalone.
		expect(visibleCheck?.(droppedData)).toBe(true);
		const standalone = renderer({ data: droppedData }, { expanded: false }, theme);
		expect(standalone).toBeDefined();
		expect(droppedInvalidate).not.toHaveBeenCalled();

		// When a launch row IS retained after firstKeptEntryId (via assistant toolCall or toolResult), routing still absorbs.
		branch = [
			{ id: "c1", type: "compaction", firstKeptEntryId: "missing-id" },
			{ id: "e4", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call-kept" }] } },
		];
		agentTool.renderResult(
			{
				content: [{ type: "text", text: "" }],
				details: { agentId: completion.agentId, status: "background", displayName: "agent" },
			},
			{ expanded: false, isPartial: false },
			theme,
			{ invalidate: keptInvalidate, toolCallId: "call-kept", state: {} },
		);
		expect(visibleCheck?.(keptData)).toBe(false);
		expect(renderer({ data: keptData }, { expanded: false }, theme)).toBeUndefined();
		expect(keptInvalidate).toHaveBeenCalledTimes(1);

		// Also retained via toolResult match (both toolCallId and details.agentId), non-message entries skipped, non-matching assistant blocks skipped, null firstKeptEntryId, and no-compaction branch.
		branch = [
			{ id: "c1", type: "compaction", firstKeptEntryId: null },
			{ id: "x1", type: "custom", customType: "other" },
			{ id: "a1", type: "message", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } },
			{
				id: "e5",
				type: "message",
				message: { role: "toolResult", toolCallId: "call-kept" },
			},
		];
		expect(visibleCheck?.(keptData)).toBe(false);

		// Another run of the same agent (same id, other tool call) never keeps this row alive.
		branch = [
			{ id: "c1", type: "compaction", firstKeptEntryId: null },
			{
				id: "e6",
				type: "message",
				message: { role: "toolResult", toolCallId: "other-call", details: { agentId: completion.agentId } },
			},
		];
		expect(visibleCheck?.(keptData)).toBe(true);

		// The stale row was dropped above; a re-registered row on a branch without compaction is retained.
		branch = [{ id: "e1", type: "message", message: { role: "user", content: "no compaction yet" } }];
		agentTool.renderResult(
			{
				content: [{ type: "text", text: "" }],
				details: { agentId: completion.agentId, status: "background", displayName: "agent" },
			},
			{ expanded: false, isPartial: false },
			theme,
			{ invalidate: keptInvalidate, toolCallId: "call-kept", state: {} },
		);
		expect(visibleCheck?.(keptData)).toBe(false);

		// Also cover completionEntries with stoppedByForId returning "parent" and router.getCompletion returning stoppedBy.
		const withStop = completionEntries(
			"c-parent",
			completion.details,
			() => "parent",
			() => "row-1",
		);
		expect(withStop[0]?.stoppedBy).toBe("parent");
		const stopRouter = new CompletionPresentationRouter();
		stopRouter.registerRow("row-1", vi.fn());
		expect(stopRouter.route(withStop[0]!)).toBe(true);
		expect(stopRouter.getCompletion("row-1")?.stoppedBy).toBe("parent");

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
		).toContain("stopped by user");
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
		).toContain("stopped by user");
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
		const { busHandlers, handlers, pi, entryRenderers, tools } = await boot(true, 1);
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
		const entry = pi.appendEntry.mock.calls.find(
			([type]: [string]) => type === COMPLETION_ENTRY_TYPE,
		)![1] as CompletionEntryData;
		expect(entry.toolCallId).toBe("c0");
		const tool = tools.get("Agent") as { renderResult: (...args: any[]) => unknown };
		tool.renderResult(
			{ details: { agentId: entry.agentId, status: "background", displayName: "agent" }, content: [] },
			{ expanded: false, isPartial: false },
			{ fg: (_c: string, s: string) => s, bold: (s: string) => s },
			{ invalidate: vi.fn(), state: {}, toolCallId: "c0" },
		);
		entryRenderers.get(COMPLETION_ENTRY_TYPE)!(
			{ data: { ...entry, details: { ...entry.details, status: "error" } } },
			{ expanded: false },
			{},
		);
		expect(
			joinable?.({
				toolName: "Agent",
				toolCallId: "c0",
				isError: false,
				result: { details: { agentId: entry.agentId, status: "background", displayName: "agent" } },
			}),
		).toBe(false);
		expect(
			joinable?.({
				toolName: "Agent",
				isError: false,
				result: { details: { status: "completed", displayName: "agent" } },
			}),
		).toBe(true);
		expect(
			joinable?.({
				toolName: "Agent",
				isError: false,
				expanded: true,
				result: { details: { status: "completed", displayName: "agent" } },
			}),
		).toBe(false);
		expect(
			joinable?.({ toolName: "Agent", isError: false, result: { details: { status: "error", displayName: "agent" } } }),
		).toBe(false);
		expect(
			joinable?.({
				toolName: "Agent",
				isError: false,
				result: { details: { status: "aborted", displayName: "agent" } },
			}),
		).toBe(false);
		expect(
			joinable?.({
				toolName: "Agent",
				isError: false,
				state: { agentRowDetails: { status: "error", displayName: "agent" } },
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
		const valid = {
			status: "completed",
			displayName: "agent",
			description: "work",
			subagentType: "test",
			toolUses: 1,
			tokens: "1",
			durationMs: 1,
		};
		malformedDetails.push(
			{ ...valid, displayName: undefined },
			...["bad", 1, {}, { kind: "unavailable", tier: "fast" }].map((modelTier) => ({ ...valid, modelTier })),
			{ ...valid, tags: 42 },
			{ ...valid, backgroundHint: "bad" },
			...["toolUses", "durationMs", "turnCount", "maxTurns", "cost", "spinnerFrame"].flatMap((field) =>
				[-1, Number.NaN, Number.POSITIVE_INFINITY].map((value) => ({ ...valid, [field]: value })),
			),
			{ ...valid, tokens: 42 },
		);
		for (const details of malformedDetails) {
			for (const expanded of [false, true]) {
				const component = agentTool?.renderResult?.(
					{ content: [{ type: "text", text: "fallback text" }], details },
					{ expanded, isPartial: false },
					theme,
					{ expanded, isError: false, isPartial: false, state: {}, invalidate() {} },
				);
				expect(() => component?.render(80)).not.toThrow();
				expect(component?.render(80).join("\n")).toContain("fallback text");
				const live = agentTool?.renderResult?.(
					{ content: [{ type: "text", text: "fallback text" }] },
					{ expanded, isPartial: false },
					theme,
					{ expanded, isError: false, isPartial: false, state: { agentRowDetails: details }, invalidate() {} },
				);
				expect(() => live?.render(80)).not.toThrow();
				expect(live?.render(80).join("\n")).toContain("fallback text");
			}
		}
		await handlers.get("session_shutdown")?.({ reason: "quit" });
	});

	describe("resumed runs of one agent id", () => {
		const theme = {
			fg: (_c: string, text: string) => text,
			bg: (_c: string, text: string) => text,
			bold: (text: string) => text,
		};

		async function bootResumable() {
			vi.useFakeTimers();
			vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
				const session = {
					dispose: vi.fn(),
					subscribe: vi.fn(() => vi.fn()),
					messages: [],
					sessionManager: { getSessionFile: () => "/tmp/subagent-session.jsonl" },
				};
				options.onSessionCreated?.(session as never);
				return { responseText: "FIRST-RUN-OUTPUT", session, aborted: false, steered: false } as never;
			});
			vi.mocked(resumeAgent).mockImplementation(
				async () => ({ text: "SECOND-RUN-OUTPUT", aborted: false, steered: false }) as never,
			);
			const booted = bootPi();
			const baseCtx = makeCtx();
			subagentsExtension(booted.pi);
			const sessionCtx = {
				...baseCtx,
				hasUI: true,
				mode: "tui",
				signal: undefined,
				isIdle: () => true,
				ui: {
					...baseCtx.ui,
					notify: vi.fn(),
					onTerminalInput: vi.fn(() => () => {}),
					addAutocompleteProvider: vi.fn(),
				},
			} as never;
			await booted.handlers.get("session_start")?.({}, sessionCtx);
			booted.busHandlers.get(ENTRY_RENDERERS_QUERY_EVENT)!({ version: 1, register: vi.fn() });
			const tool = booted.tools.get("Agent")! as unknown as {
				execute: (...a: unknown[]) => Promise<{ details?: { agentId?: string }; content: unknown[] }>;
				renderResult: (...a: unknown[]) => { render(w: number): string[] };
			};
			const entries = () =>
				booted.pi.appendEntry.mock.calls
					.filter(([t]: unknown[]) => t === COMPLETION_ENTRY_TYPE)
					.map(([, d]: unknown[]) => d as CompletionEntryData);
			const row = (agentId: string, toolCallId: string, expanded = true) => {
				const invalidate = vi.fn();
				const view = tool.renderResult(
					{ content: [{ type: "text", text: "" }], details: { agentId, status: "background", displayName: "agent" } },
					{ expanded, isPartial: false },
					theme,
					{ invalidate, state: {}, toolCallId },
				);
				return { invalidate, text: () => view.render(120).join("\n") };
			};
			const launch = async (toolCallId: string, extra: Record<string, unknown>) => {
				const result = await tool.execute(
					toolCallId,
					{ prompt: "x", description: "child", subagent_type: "general-purpose", run_in_background: true, ...extra },
					undefined,
					undefined,
					sessionCtx,
				);
				// The row renders when the launch result lands, before the run finishes.
				const agentId = result.details!.agentId!;
				const rendered = row(agentId, toolCallId);
				await vi.advanceTimersByTimeAsync(200);
				return { agentId, row: rendered };
			};
			return { ...booted, tool, entries, row, launch, sessionCtx };
		}

		it("keeps resumed runs on their own rows, live and on replay", async () => {
			const { entryRenderers, launch, row, entries, handlers } = await bootResumable();
			const { agentId, row: firstRow } = await launch("call-1", {});
			const renderer = entryRenderers.get(COMPLETION_ENTRY_TYPE)!;
			renderer({ data: entries()[0]! }, { expanded: false }, theme);
			const original = firstRow.text();
			vi.mocked(resumeAgent).mockRejectedValueOnce(new Error("SECOND-RUN-FAILURE"));

			const { row: secondRow } = await launch("call-2", { resume: agentId });
			const [one, two] = [entries()[0]!, entries()[1]!];
			expect(entries()).toHaveLength(2);
			expect(one.agentId).toBe(two.agentId);
			expect([one.toolCallId, two.toolCallId]).toEqual(["call-1", "call-2"]);

			// Live: each completion only repaints its own row.
			firstRow.invalidate.mockClear();
			secondRow.invalidate.mockClear();
			expect(renderer({ data: one }, { expanded: false }, theme)).toBeUndefined();
			expect(renderer({ data: two }, { expanded: false }, theme)).toBeUndefined();
			expect(firstRow.invalidate).toHaveBeenCalledTimes(1);
			expect(secondRow.invalidate).toHaveBeenCalledTimes(1);
			expect(row(agentId, "call-1").text()).toContain("FIRST-RUN-OUTPUT");
			expect(row(agentId, "call-1").text()).toBe(original);
			expect(row(agentId, "call-2").text()).toContain("SECOND-RUN-FAILURE");

			// Replay: a fresh session replays both rows and entries; each row still shows its own run.
			await handlers.get("session_tree")?.({}, { hasUI: false, sessionManager: { getBranch: () => [] } });
			row(agentId, "call-1");
			row(agentId, "call-2");
			renderer({ data: two }, { expanded: false }, theme);
			renderer({ data: one }, { expanded: false }, theme);
			expect(row(agentId, "call-1").text()).toContain("FIRST-RUN-OUTPUT");
			expect(row(agentId, "call-1").text()).toBe(original);
			expect(row(agentId, "call-2").text()).toContain("SECOND-RUN-FAILURE");
			expect(row(agentId, "call-2").text()).not.toContain("FIRST-RUN-OUTPUT");
		});

		it("does not apply a resumed run's saved failure to an earlier row without an entry", async () => {
			const { launch, row, handlers, sessionCtx } = await bootResumable();
			const { agentId } = await launch("call-1", {});
			vi.mocked(resumeAgent).mockRejectedValueOnce(new Error("SECOND-RUN-FAILURE"));
			await launch("call-2", { resume: agentId });
			await handlers.get("session_tree")?.({}, { hasUI: false, sessionManager: { getBranch: () => [] } });
			vi.spyOn(AgentManager.prototype, "getRecord").mockReturnValue(undefined);
			const saved = vi.spyOn(AgentManager.prototype, "getEvictedNote").mockReturnValue({
				id: agentId,
				toolCallId: "call-2",
				type: "general-purpose",
				description: "child",
				status: "error",
				error: "SECOND-RUN-FAILURE",
				evictedAfterMin: 0,
			});
			expect(row(agentId, "call-1").text()).not.toContain("SECOND-RUN-FAILURE");
			expect(row(agentId, "call-2").text()).toContain("SECOND-RUN-FAILURE");
			const manager = (sessionCtx as { sessionManager: { getBranch: ReturnType<typeof vi.fn> } }).sessionManager;
			manager.getBranch.mockReturnValue(
				["call-1", "call-2"].map((toolCallId) => ({
					type: "message",
					message: { role: "toolResult", toolName: "Agent", toolCallId, details: { agentId } },
				})),
			);
			saved.mockReturnValue({
				id: agentId,
				type: "general-purpose",
				description: "child",
				status: "error",
				evictedAfterMin: 0,
				error: "LEGACY-FAILURE",
			});
			expect(row(agentId, "call-1").text()).not.toContain("LEGACY-FAILURE");
		});

		it("replays a rowless @handle failure without attributing it to the only Agent row", async () => {
			const first = await bootResumable();
			const { agentId } = await first.launch("call-1", {});
			vi.mocked(resumeAgent).mockRejectedValueOnce(new Error("ROWLESS-FAILURE"));
			await first.handlers.get("input")!(
				{ type: "input", text: "@general-purpose again", source: "interactive" },
				first.sessionCtx,
			);
			await vi.advanceTimersByTimeAsync(200);
			const records = first.pi.appendEntry.mock.calls.filter(([type]: unknown[]) => type === "subagents:record");
			const latest = records.at(-1)![1];
			expect(latest).toMatchObject({ id: agentId, error: expect.stringContaining("ROWLESS-FAILURE") });
			const replay = await bootResumable();
			const manager = (replay.sessionCtx as { sessionManager: { getBranch: ReturnType<typeof vi.fn> } }).sessionManager;
			manager.getBranch.mockReturnValue([
				{
					type: "message",
					message: { role: "toolResult", toolName: "Agent", toolCallId: "call-1", details: { agentId } },
				},
				{ type: "custom", customType: "subagents:record", data: { ...latest, sessionFile: undefined } },
			]);
			await replay.handlers.get("session_start")?.({}, replay.sessionCtx);
			expect(replay.row(agentId, "call-1").text()).not.toContain("ROWLESS-FAILURE");
		});

		it("replays a fresh foreground launch on its own Agent row", async () => {
			const first = await bootResumable();
			const result = await first.tool.execute(
				"fg-call",
				{
					prompt: "x",
					description: "child",
					subagent_type: "general-purpose",
					run_in_background: false,
				},
				undefined,
				undefined,
				first.sessionCtx,
			);
			const latest = first.pi.appendEntry.mock.calls
				.filter(([type]: unknown[]) => type === "subagents:record")
				.at(-1)![1];
			expect(latest).toMatchObject({ id: result.details!.agentId, toolCallId: "fg-call" });
			const replay = await bootResumable();
			const manager = (replay.sessionCtx as { sessionManager: { getBranch: ReturnType<typeof vi.fn> } }).sessionManager;
			manager.getBranch.mockReturnValue([
				{ type: "custom", customType: "subagents:record", data: { ...latest, sessionFile: undefined } },
			]);
			await replay.handlers.get("session_start")?.({}, replay.sessionCtx);
			expect(replay.row(result.details!.agentId!, "fg-call").text()).toContain("done");
		});

		it("replays a foreground resume on its own Agent row", async () => {
			const first = await bootResumable();
			const { agentId } = await first.launch("call-1", {});
			const response = await first.tool.execute(
				"call-2",
				{
					prompt: "again",
					description: "child",
					subagent_type: "general-purpose",
					resume: agentId,
					run_in_background: false,
				},
				undefined,
				undefined,
				first.sessionCtx,
			);
			expect(response.content).toEqual(
				expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining("SECOND-RUN-OUTPUT") })]),
			);
			const latest = first.pi.appendEntry.mock.calls
				.filter(([type]: unknown[]) => type === "subagents:record")
				.at(-1)![1];
			expect(latest).toMatchObject({ id: agentId, toolCallId: "call-2", result: "SECOND-RUN-OUTPUT" });
			const replay = await bootResumable();
			const manager = (replay.sessionCtx as { sessionManager: { getBranch: ReturnType<typeof vi.fn> } }).sessionManager;
			manager.getBranch.mockReturnValue([
				{ type: "custom", customType: "subagents:record", data: { ...latest, sessionFile: undefined } },
			]);
			await replay.handlers.get("session_start")?.({}, replay.sessionCtx);
			expect(replay.row(agentId, "call-1").text()).not.toContain("done");
			expect(replay.row(agentId, "call-2").text()).toContain("done");
		});

		it("keeps the saved call id when a foreground resume is refused during worktree cleanup", async () => {
			const booted = await bootResumable();
			worktreeGate.pending = true;
			onTestFinished(() => {
				worktreeGate.pending = false;
			});
			const { agentId } = await booted.launch("call-1", { isolation: "worktree" });
			// The run settled, but cleanup is held: resultFinalizing still refuses a resume.
			const refused = await booted.tool.execute(
				"call-2",
				{
					prompt: "again",
					description: "child",
					subagent_type: "general-purpose",
					resume: agentId,
					run_in_background: false,
				},
				undefined,
				undefined,
				booted.sessionCtx,
			);
			expect(JSON.stringify(refused.content)).toContain("Failed to resume");
			worktreeGate.release!();
			await vi.advanceTimersByTimeAsync(200);
			const latest = booted.pi.appendEntry.mock.calls
				.filter(([type]: unknown[]) => type === "subagents:record")
				.at(-1)![1];
			expect(latest).toMatchObject({ id: agentId, toolCallId: "call-1" });
		});

		it("replays an unambiguous legacy saved verdict", async () => {
			const replay = await bootResumable();
			const agentId = "legacy-agent";
			const manager = (replay.sessionCtx as { sessionManager: { getBranch: ReturnType<typeof vi.fn> } }).sessionManager;
			manager.getBranch.mockReturnValue([
				{
					type: "message",
					message: { role: "toolResult", toolName: "Agent", toolCallId: "call-1", details: { agentId } },
				},
				{
					type: "custom",
					customType: "subagents:record",
					data: {
						id: agentId,
						type: "general-purpose",
						description: "child",
						status: "error",
						error: "LEGACY-FAILURE",
					},
				},
			]);
			await replay.handlers.get("session_start")?.({}, replay.sessionCtx);
			expect(replay.row(agentId, "call-1").text()).toContain("LEGACY-FAILURE");
		});

		it("paints an @handle resume standalone and keeps its model message visible", async () => {
			const { entryRenderers, launch, row, entries, pi, handlers, sessionCtx } = await bootResumable();
			const { agentId, row: firstRow } = await launch("call-1", {});
			firstRow.invalidate.mockClear();
			const firstNotice = pi.sendMessage.mock.calls[0]![0] as { details: NotificationDetails };
			pi.sendMessage.mockClear();

			// No tool call: resumed by `@handle`, so no row exists for the run.
			const input = handlers.get("input")!;
			await input({ type: "input", text: "@general-purpose again please", source: "interactive" }, sessionCtx);
			await vi.advanceTimersByTimeAsync(200);
			// No retained row exists for this run, so no TUI-only entry is written and nothing is absorbed.
			expect(entries()).toHaveLength(1);
			expect(entryRenderers.get(COMPLETION_ENTRY_TYPE)).toBeDefined();
			// The first row, sharing the agent id, is neither repainted nor given the second run.
			expect(firstRow.invalidate).not.toHaveBeenCalled();
			expect(row(agentId, "call-1").text()).not.toContain("SECOND-RUN-OUTPUT");
			expect(pi.sendMessage).toHaveBeenCalledTimes(1);
			const notice = pi.sendMessage.mock.calls[0]![0];
			for (const key of ["id", "status", "durationMs", "totalTokens", "turnCount", "toolUses"] as const) {
				expect(notice.details[key]).toEqual(firstNotice.details[key]);
			}
			expect(notice).toMatchObject({ customType: "subagent-notification", display: true });
			const renderMessage = pi.registerMessageRenderer.mock.calls.find(
				([type]: [string]) => type === "subagent-notification",
			)![1];
			expect(renderMessage(notice, { expanded: true }, theme)?.render(120).join("\n")).toContain("SECOND-RUN-OUTPUT");
		});
	});
});

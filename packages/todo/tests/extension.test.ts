import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AgentBeforeSettleEvent,
	DefaultResourceLoader,
	type ExtensionAPI,
	SettingsManager,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, expect, it, vi } from "vitest";
import registerSteps, {
	COMMAND_ALIAS,
	COMMAND_NAME,
	COMPACTION_REMINDER_MESSAGE_TYPE,
	LEGACY_STATE_ENTRY_TYPE,
	PLAN_APPROVED_EVENT,
	SETTLE_REMINDER_MARKER,
	SETTLE_REMINDER_MESSAGE_TYPE,
	STEPS_CHANGED_EVENT,
	STEPS_QUERY_EVENT,
	STEPS_STATE_ENTRY_TYPE,
	type StepsSnapshot,
	SUBAGENT_COMPLETED_EVENT,
	SUBAGENT_FAILED_EVENT,
	SUBAGENT_STARTED_EVENT,
	TASKS_QUERY_EVENT,
	type TasksQueryPayload,
	TOOL_NAME,
	UI_OPEN_EVENT,
} from "../src/index.ts";
import { openInspector } from "../src/inspector-client.ts";

type EventListener = (data: unknown) => void;
type HookHandler = (event: unknown, ctx: unknown) => unknown;

interface RegisteredTool {
	name: string;
	execute: (
		toolCallId: string,
		params: { steps: unknown },
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: ReturnType<typeof makeCtx>,
	) => Promise<{ content: { type: string; text: string }[]; details: unknown; isError?: boolean }>;
	renderCall: (args: unknown, theme: Theme, ctx: unknown) => { render(width: number): string[] };
	renderResult: (
		result: { details?: unknown; content?: { type: string; text?: string }[] },
		options: { expanded: boolean; isPartial: boolean },
		theme: Theme,
		ctx: { isError?: boolean },
	) => { render(width: number): string[] };
}

interface RegisteredCommand {
	description: string;
	handler: (args: string, ctx: ReturnType<typeof makeCtx>) => Promise<void>;
}

const mockTheme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
} as unknown as Theme;

function createMockPi() {
	const tools = new Map<string, RegisteredTool>();
	const commands = new Map<string, RegisteredCommand>();
	const hooks = new Map<string, HookHandler[]>();
	const bus = new Map<string, EventListener[]>();
	const appendedEntries: { customType: string; data: unknown }[] = [];

	const pi = {
		registerTool(tool: RegisteredTool) {
			tools.set(tool.name, tool);
		},
		registerCommand(name: string, command: RegisteredCommand) {
			commands.set(name, command);
		},
		appendEntry(customType: string, data: unknown) {
			appendedEntries.push({ customType, data });
		},
		on(event: string, handler: HookHandler) {
			const list = hooks.get(event) ?? [];
			list.push(handler);
			hooks.set(event, list);
		},
		events: {
			on(channel: string, listener: EventListener) {
				const list = bus.get(channel) ?? [];
				list.push(listener);
				bus.set(channel, list);
			},
			emit(channel: string, data: unknown) {
				for (const listener of bus.get(channel) ?? []) {
					listener(data);
				}
			},
		},
	};

	return {
		pi: pi as unknown as ExtensionAPI,
		tools,
		commands,
		appendedEntries,
		busEmit: (channel: string, data: unknown) => pi.events.emit(channel, data),
		busOn: (channel: string, listener: EventListener) => pi.events.on(channel, listener),
		fireHook: (event: string, payload: unknown, ctx: unknown) => {
			let lastResult: unknown;
			for (const handler of hooks.get(event) ?? []) {
				lastResult = handler(payload, ctx);
			}
			return lastResult;
		},
	};
}

function makeCtx(sessionId: string, options: { branch?: unknown[]; hasUI?: boolean } = {}) {
	const notifications: { message: string; type?: string }[] = [];
	return {
		hasUI: options.hasUI ?? true,
		sessionManager: {
			getSessionId: () => sessionId,
			getBranch: () => options.branch ?? [],
		},
		ui: {
			notify: (message: string, type?: string) => {
				notifications.push({ message, type });
			},
		},
		notifications,
	};
}

function makeSettleEvent(
	contextMessages: unknown[],
	outcome: AgentBeforeSettleEvent["outcome"] = "completed",
): AgentBeforeSettleEvent {
	return {
		outcome,
		entries: [],
		context: { contextMessages },
	} as unknown as AgentBeforeSettleEvent;
}

describe("registerSteps extension", () => {
	it("registers update_steps, /steps, and /todos without any setWidget call", async () => {
		const mock = createMockPi();
		registerSteps(mock.pi);

		expect(mock.tools.has(TOOL_NAME)).toBe(true);
		expect(mock.commands.has(COMMAND_NAME)).toBe(true);
		expect(mock.commands.has(COMMAND_ALIAS)).toBe(true);

		const ctx = makeCtx("s1");
		const changed: StepsSnapshot[] = [];
		mock.busOn(STEPS_CHANGED_EVENT, (data) => changed.push(data as StepsSnapshot));

		mock.fireHook("session_start", { reason: "startup" }, ctx);
		expect(changed).toHaveLength(1);
		expect(changed[0]?.steps).toEqual([]);

		const tool = mock.tools.get(TOOL_NAME)!;
		const ok = await tool.execute(
			"call-1",
			{
				steps: [
					{ title: "  Read code ", status: "done" },
					{ title: "Implement tool", status: "in_progress" },
				],
			},
			undefined,
			undefined,
			ctx,
		);
		expect(ok.isError).toBeUndefined();
		expect(ok.content[0]?.text).toBe("Updated 2 steps (1/2 done).");
		expect(mock.appendedEntries).toHaveLength(1);
		expect(mock.appendedEntries[0]?.customType).toBe(STEPS_STATE_ENTRY_TYPE);
		expect(changed).toHaveLength(2);
		expect(changed[1]?.steps).toEqual([
			{ title: "Read code", status: "done" },
			{ title: "Implement tool", status: "in_progress" },
		]);

		// Render callbacks work through tool definition
		expect(
			tool
				.renderCall({ steps: [{ title: "A", status: "pending" }] }, mockTheme, {})
				.render(120)[0]
				?.trimEnd(),
		).toBe("update_steps (1 step)");
		expect(
			tool.renderResult(ok, { expanded: false, isPartial: false }, mockTheme, { isError: false }).render(120)[0],
		).toContain("✓ Read code · ● Implement tool [1/2]");

		// Single step summary & clear
		const single = await tool.execute(
			"call-2",
			{ steps: [{ title: "Only", status: "done" }] },
			undefined,
			undefined,
			ctx,
		);
		expect(single.content[0]?.text).toBe("Updated 1 step (1/1 done).");

		const cleared = await tool.execute("call-3", { steps: [] }, undefined, undefined, ctx);
		expect(cleared.content[0]?.text).toBe("Cleared steps.");

		// Validation error leaves state untouched and returns isError: true
		const bad = await tool.execute(
			"call-4",
			{ steps: [{ title: "   ", status: "pending" }] },
			undefined,
			undefined,
			ctx,
		);
		expect(bad.isError).toBe(true);
		expect(bad.content[0]?.text).toContain("must not be blank");
	});

	it("handles /steps and /todos commands in interactive and headless sessions", async () => {
		const mock = createMockPi();
		registerSteps(mock.pi);

		const headless = makeCtx("s-headless", { hasUI: false });
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			await mock.commands.get(COMMAND_NAME)!.handler("", headless);
			expect(stderr).toHaveBeenCalledWith("Steps command requires an interactive session.\n");
			expect(headless.notifications).toEqual([]);
		} finally {
			stderr.mockRestore();
		}

		const ctx = makeCtx("s1");
		mock.fireHook("session_start", { reason: "startup" }, ctx);
		await mock.commands.get(COMMAND_NAME)!.handler("", ctx);
		expect(ctx.notifications.at(-1)).toEqual({ message: "No active steps.", type: "info" });

		await mock.tools
			.get(TOOL_NAME)!
			.execute("c1", { steps: [{ title: "Verify", status: "in_progress" }] }, undefined, undefined, ctx);
		await mock.commands.get(COMMAND_ALIAS)!.handler("", ctx);
		expect(ctx.notifications.at(-1)?.message).toContain("● Verify (in_progress)");

		// When a UI listener claims pi-harness:ui:v1:open, /steps skips both inspector and ctx.ui.notify fallback
		const openEvents: { version: number; sessionId: string; target: string }[] = [];
		const inspectorEvents: unknown[] = [];
		mock.busOn(UI_OPEN_EVENT, (data) => {
			const payload = data as { version: number; sessionId: string; target: string; handled: () => void };
			openEvents.push({ version: payload.version, sessionId: payload.sessionId, target: payload.target });
			payload.handled();
		});
		mock.busOn("pi-harness:inspector:v1:open", (data) => {
			inspectorEvents.push(data);
		});
		const notifyCountBefore = ctx.notifications.length;
		await mock.commands.get(COMMAND_NAME)!.handler("", ctx);
		expect(openEvents).toEqual([{ version: 1, sessionId: "s1", target: "steps" }]);
		expect(inspectorEvents).toHaveLength(0);
		expect(ctx.notifications).toHaveLength(notifyCountBefore);
	});

	it("does not request inspectors without UI or in RPC mode", () => {
		const mock = createMockPi();
		const report = { title: "Long report", body: "line\n".repeat(200) };
		const claimed: unknown[] = [];
		mock.busOn("pi-harness:inspector:v1:open", (data) => {
			claimed.push(data);
			(data as { claim: (handle: unknown) => void }).claim({
				update: () => {},
				close: () => {},
				closed: Promise.resolve(),
			});
		});
		expect(openInspector(mock.pi, { hasUI: false } as never, report)).toBeUndefined();
		expect(openInspector(mock.pi, { hasUI: true, mode: "rpc" } as never, report)).toBeUndefined();
		expect(claimed).toHaveLength(0);
	});

	it("opens an inspector for the unclaimed checklist without painting a notification", async () => {
		const mock = createMockPi();
		registerSteps(mock.pi);
		const ctx = makeCtx("inspector");
		const reports: { title: string; body: string }[] = [];
		mock.busOn("pi-harness:inspector:v1:open", (data) => {
			const request = data as { title: string; body: string; claim: (handle: unknown) => void };
			reports.push({ title: request.title, body: request.body });
			request.claim({ update: () => {}, close: () => {}, closed: Promise.resolve() });
			request.claim({ update: () => {}, close: () => {}, closed: Promise.resolve() });
		});
		await mock.commands.get(COMMAND_NAME)!.handler("", ctx);
		expect(reports).toEqual([{ title: "Steps checklist", body: "No active steps." }]);
		expect(ctx.notifications).toHaveLength(0);
	});

	it("answers pi-harness:steps:v1:query synchronously for active and explicit sessions", async () => {
		const mock = createMockPi();
		registerSteps(mock.pi);

		// Malformed query payload ignored
		mock.busEmit(STEPS_QUERY_EVENT, { version: 2 });

		// Before any session starts -> undefined
		const replyBefore = vi.fn();
		mock.busEmit(STEPS_QUERY_EVENT, { version: 1, reply: replyBefore });
		expect(replyBefore).toHaveBeenCalledWith(undefined);

		const ctx = makeCtx("s1");
		mock.fireHook("session_start", { reason: "startup" }, ctx);
		await mock.tools
			.get(TOOL_NAME)!
			.execute("c1", { steps: [{ title: "Ship", status: "pending" }] }, undefined, undefined, ctx);

		// Omitted sessionId returns active session
		let received: StepsSnapshot | undefined;
		mock.busEmit(STEPS_QUERY_EVENT, {
			version: 1,
			reply: (snap: StepsSnapshot | undefined) => {
				received = snap;
			},
		});
		expect(received?.sessionId).toBe("s1");
		expect(received?.steps).toEqual([{ title: "Ship", status: "pending" }]);

		// Explicit unknown sessionId returns undefined
		let unknown: StepsSnapshot | undefined = received;
		mock.busEmit(STEPS_QUERY_EVENT, {
			version: 1,
			sessionId: "other",
			reply: (snap: StepsSnapshot | undefined) => {
				unknown = snap;
			},
		});
		expect(unknown).toBeUndefined();
	});

	it("seeds from pi-plan-mode:plan-approved, deduplicates by planId, and buffers pre-start approvals", async () => {
		const mock = createMockPi();
		registerSteps(mock.pi);

		// Malformed payload ignored
		mock.busEmit(PLAN_APPROVED_EVENT, { version: 1, planId: "" });

		// Buffered before session_start
		mock.busEmit(PLAN_APPROVED_EVENT, {
			version: 1,
			planId: "plan-1",
			plan: "# Plan\n## Summary\n- skip\n## Work\n- Build feature\n- Add tests",
			sessionId: "s1",
		});

		const changed: StepsSnapshot[] = [];
		mock.busOn(STEPS_CHANGED_EVENT, (data) => changed.push(data as StepsSnapshot));

		const ctx = makeCtx("s1");
		mock.fireHook("session_start", { reason: "startup" }, ctx);
		expect(changed.at(-1)?.steps).toEqual([
			{ title: "Build feature", status: "pending" },
			{ title: "Add tests", status: "pending" },
		]);

		// Duplicate planId is a no-op
		const countBefore = mock.appendedEntries.length;
		mock.busEmit(PLAN_APPROVED_EVENT, {
			version: 1,
			planId: "plan-1",
			plan: "# Plan\n## Work\n- Different text",
			sessionId: "s1",
		});
		expect(mock.appendedEntries).toHaveLength(countBefore);

		// Preserves planId when model updates steps via tool
		await mock.tools
			.get(TOOL_NAME)!
			.execute("c1", { steps: [{ title: "Build feature", status: "done" }] }, undefined, undefined, ctx);
		expect((mock.appendedEntries.at(-1)?.data as { planId?: string } | undefined)?.planId).toBe("plan-1");

		// Plan with zero extractable steps is a no-op
		const countBeforeEmpty = mock.appendedEntries.length;
		mock.busEmit(PLAN_APPROVED_EVENT, {
			version: 1,
			planId: "plan-empty",
			plan: "## Summary\nNothing actionable",
			sessionId: "s1",
		});
		expect(mock.appendedEntries).toHaveLength(countBeforeEmpty);
	});

	it("replays legacy rpiv-todo-state on resume, tree, and compaction and handles stale ctx errors", () => {
		const mock = createMockPi();
		registerSteps(mock.pi);

		const legacyBranch = [
			{
				type: "custom",
				customType: LEGACY_STATE_ENTRY_TYPE,
				data: {
					tasks: [
						{ id: 1, subject: "Old done", status: "completed" },
						{ id: 2, subject: "Old deferred", status: "deferred" },
						{ id: 3, subject: "Old deleted", status: "deleted" },
						{ id: 4, subject: "Old active", status: "in_progress" },
					],
				},
			},
		];

		const ctx = makeCtx("s-legacy", { branch: legacyBranch });
		const changed: StepsSnapshot[] = [];
		mock.busOn(STEPS_CHANGED_EVENT, (data) => changed.push(data as StepsSnapshot));

		mock.fireHook("session_start", { reason: "resume" }, ctx);
		expect(changed.at(-1)?.steps).toEqual([
			{ title: "Old done", status: "done" },
			{ title: "Old deferred", status: "skipped" },
			{ title: "Old active", status: "in_progress" },
		]);

		mock.fireHook("session_tree", {}, ctx);
		expect(changed).toHaveLength(2);

		// Stale ctx error is swallowed across lifecycle hooks; non-stale errors rethrow
		const staleCtx = {
			hasUI: true,
			sessionManager: {
				getSessionId: () => {
					throw new Error("Context is stale after session replacement");
				},
				getBranch: () => [],
			},
		};
		expect(() => mock.fireHook("session_start", { reason: "startup" }, staleCtx)).not.toThrow();
		expect(() => mock.fireHook("session_compact", {}, staleCtx)).not.toThrow();
		expect(() => mock.fireHook("session_shutdown", {}, staleCtx)).not.toThrow();

		const brokenCtx = {
			hasUI: true,
			sessionManager: {
				getSessionId: () => {
					throw new Error("Unexpected boom");
				},
				getBranch: () => [],
			},
		};
		expect(() => mock.fireHook("session_start", { reason: "startup" }, brokenCtx)).toThrow("Unexpected boom");
		expect(() => mock.fireHook("session_shutdown", {}, brokenCtx)).toThrow("Unexpected boom");

		// Secondary headless session does not steal activeSessionId, and its shutdown leaves activeSessionId intact
		const bgCtx = makeCtx("s-bg", { hasUI: false });
		mock.fireHook("session_start", { reason: "startup" }, bgCtx);
		let activeAfterBg: StepsSnapshot | undefined;
		mock.busEmit(STEPS_QUERY_EVENT, {
			version: 1,
			reply: (snap: StepsSnapshot | undefined) => {
				activeAfterBg = snap;
			},
		});
		expect(activeAfterBg?.sessionId).toBe("s-legacy");
		mock.fireHook("session_shutdown", {}, bgCtx);

		// Shutdown clears active session
		mock.fireHook("session_shutdown", {}, ctx);
		const reply = vi.fn();
		mock.busEmit(STEPS_QUERY_EVENT, { version: 1, reply });
		expect(reply).toHaveBeenCalledWith(undefined);
	});

	it("injects one ephemeral hidden compaction reminder on first non-Plan request", async () => {
		const mock = createMockPi();
		registerSteps(mock.pi);

		const ctx = makeCtx("s1");
		mock.fireHook("session_start", { reason: "startup" }, ctx);
		await mock.tools.get(TOOL_NAME)!.execute(
			"c1",
			{
				steps: [
					{ title: "Done step", status: "done" },
					{ title: "Open step", status: "pending" },
				],
			},
			undefined,
			undefined,
			ctx,
		);

		// Simulate branch carrying persisted entry on compaction
		const compactedCtx = makeCtx("s1", {
			branch: [
				{
					type: "custom",
					customType: STEPS_STATE_ENTRY_TYPE,
					data: mock.appendedEntries.at(-1)?.data,
				},
			],
		});
		mock.fireHook("session_compact", {}, compactedCtx);

		// While in Plan Mode, compaction reminder is deferred
		const planModeCtx = makeCtx("s1", {
			branch: [{ type: "custom", customType: "plan-mode-state", data: { enabled: true } }],
		});
		expect(mock.fireHook("context", { messages: [{ role: "user", content: "hi" }] }, planModeCtx)).toBeUndefined();

		// First non-Plan request receives the ephemeral reminder
		const res = mock.fireHook("context", { messages: [{ role: "user", content: "continue" }] }, ctx) as {
			messages: { role: string; customType?: string; content: string; display?: boolean }[];
		};
		expect(res.messages).toHaveLength(2);
		expect(res.messages[1]?.customType).toBe(COMPACTION_REMINDER_MESSAGE_TYPE);
		expect(res.messages[1]?.display).toBe(false);
		expect(res.messages[1]?.content).toContain("Open step");

		// Subsequent request does not receive it again
		expect(mock.fireHook("context", { messages: [{ role: "user", content: "next" }] }, ctx)).toBeUndefined();

		// Compaction entry that already embeds <orchestration_state> + Steps: skips duplicate reminder
		const spineCompactedCtx = makeCtx("s1", {
			branch: [
				{
					type: "custom",
					customType: STEPS_STATE_ENTRY_TYPE,
					data: mock.appendedEntries.at(-1)?.data,
				},
				{
					type: "compaction",
					summary: "<orchestration_state>\nSteps:\n- [ ] Open step\n</orchestration_state>",
				},
			],
		});
		mock.fireHook("session_compact", {}, spineCompactedCtx);
		expect(mock.fireHook("context", { messages: [{ role: "user", content: "after spine" }] }, ctx)).toBeUndefined();
	});

	it("reminds after a compaction that fired no session_compact, once, and only when the summary lost its steps", async () => {
		const mock = createMockPi();
		registerSteps(mock.pi);
		const cut = {
			type: "compaction",
			id: "cut",
			summary: "<orchestration_state>\nPlan: ...\n...[truncated]\n</orchestration_state>",
		};
		const branch: unknown[] = [];
		const ctx = makeCtx("s-swap", { branch });
		mock.fireHook("session_start", { reason: "startup" }, ctx);
		await mock.tools
			.get(TOOL_NAME)!
			.execute("c1", { steps: [{ title: "Open step", status: "pending" }] }, undefined, undefined, ctx);
		// As the real branch holds them, which `session_compact` and a navigation replay.
		branch.push({ type: "custom", customType: STEPS_STATE_ENTRY_TYPE, data: mock.appendedEntries.at(-1)?.data });
		const reminded = () => mock.fireHook("context", { messages: [{ role: "user", content: "go" }] }, ctx) !== undefined;
		const turn = () => mock.fireHook("turn_start", {}, ctx);

		turn();
		expect(reminded()).toBe(false);
		branch.push(cut);
		turn();
		expect(reminded()).toBe(true);
		turn();
		expect(reminded()).toBe(false);
		// One that kept the steps says nothing.
		branch.push({
			type: "compaction",
			id: "kept",
			summary: "<orchestration_state>\nSteps:\n- x\n</orchestration_state>",
		});
		turn();
		expect(reminded()).toBe(false);
		// `session_compact` and the turn after it remind once between them.
		branch.push({ ...cut, id: "cut-by-pi" });
		mock.fireHook("session_compact", {}, ctx);
		expect(reminded()).toBe(true);
		turn();
		expect(reminded()).toBe(false);
		// A resumed or navigated branch brings no news.
		for (const event of ["session_start", "session_tree"]) {
			mock.fireHook(event, {}, ctx);
			turn();
			expect(reminded()).toBe(false);
		}
		const staleCtx = {
			sessionManager: {
				getSessionId: () => {
					throw new Error("Context is stale after session replacement");
				},
			},
		};
		expect(() => mock.fireHook("turn_start", {}, staleCtx)).not.toThrow();
		expect(() => mock.fireHook("session_tree", {}, staleCtx)).not.toThrow();
		const brokenCtx = {
			sessionManager: {
				getSessionId: () => {
					throw new Error("Unexpected boom");
				},
			},
		};
		expect(() => mock.fireHook("turn_start", {}, brokenCtx)).toThrow("Unexpected boom");
		// A branch from before any compaction has none to look at.
		branch.length = 0;
		turn();
		expect(reminded()).toBe(false);
	});

	it("emits lightweight settle reminder once per prompt when idle with in_progress steps", async () => {
		const mock = createMockPi();
		registerSteps(mock.pi);

		// Subagent events before any session starts are ignored safely
		mock.busEmit(SUBAGENT_STARTED_EVENT, { id: "orphan" });
		mock.busEmit(SUBAGENT_STARTED_EVENT, null);

		const ctx = makeCtx("s1");
		mock.fireHook("session_start", { reason: "startup" }, ctx);
		await mock.tools
			.get(TOOL_NAME)!
			.execute("c1", { steps: [{ title: "Finish patch", status: "in_progress" }] }, undefined, undefined, ctx);

		// Before any subagent ever starts, idle settle with assistant message emits reminder (covers undefined subagent set & non-user message)
		const initialSettle = mock.fireHook(
			"agent_before_settle",
			makeSettleEvent([
				{ role: "user", content: "start" },
				{ role: "assistant", content: "halfway" },
			]),
			ctx,
		) as { entries: { customType: string }[]; continue: boolean };
		expect(initialSettle.continue).toBe(true);
		expect(initialSettle.entries[0]?.customType).toBe(SETTLE_REMINDER_MESSAGE_TYPE);

		// Non-completed outcome does not remind
		expect(mock.fireHook("agent_before_settle", makeSettleEvent([], "aborted"), ctx)).toBeUndefined();

		// Plan Mode does not remind
		const planCtx = makeCtx("s1", {
			branch: [{ type: "custom", customType: "plan-mode-state", data: { enabled: true } }],
		});
		expect(mock.fireHook("agent_before_settle", makeSettleEvent([]), planCtx)).toBeUndefined();

		// Running subagent suppresses reminder until completed/failed
		mock.busEmit(SUBAGENT_STARTED_EVENT, { id: "agent-1" });
		expect(mock.fireHook("agent_before_settle", makeSettleEvent([]), ctx)).toBeUndefined();
		mock.busEmit(SUBAGENT_COMPLETED_EVENT, { id: "agent-1" });

		// Subagent with explicit sessionId + failed event
		mock.busEmit(SUBAGENT_STARTED_EVENT, { id: "agent-2", sessionId: "s1" });
		expect(mock.fireHook("agent_before_settle", makeSettleEvent([]), ctx)).toBeUndefined();
		mock.busEmit(SUBAGENT_FAILED_EVENT, { id: "agent-2", sessionId: "s1" });
		mock.busEmit(SUBAGENT_FAILED_EVENT, null);

		// External running/matched task via pi-harness:tasks:v1:query suppresses reminder
		let externalStatus: "running" | "matched" | "completed" = "running";
		mock.busOn(TASKS_QUERY_EVENT, (data) => {
			const payload = data as TasksQueryPayload;
			payload.reply({ version: 1, sessionId: "s1", tasks: [{ status: externalStatus }] });
		});
		expect(mock.fireHook("agent_before_settle", makeSettleEvent([]), ctx)).toBeUndefined();
		externalStatus = "matched";
		expect(mock.fireHook("agent_before_settle", makeSettleEvent([]), ctx)).toBeUndefined();

		// Also safe when a listener replies undefined
		externalStatus = "completed";
		mock.busOn(TASKS_QUERY_EVENT, (data) => {
			(data as TasksQueryPayload).reply(undefined);
		});

		// Now idle with in_progress step -> emits continuation reminder
		const settleRes = mock.fireHook(
			"agent_before_settle",
			makeSettleEvent([{ role: "user", content: "do it" }, null]),
			ctx,
		) as { entries: { customType: string; content: string; display: boolean }[]; continue: boolean };
		expect(settleRes.continue).toBe(true);
		expect(settleRes.entries[0]?.customType).toBe(SETTLE_REMINDER_MESSAGE_TYPE);
		expect(settleRes.entries[0]?.content).toBe(SETTLE_REMINDER_MARKER);

		// Already reminded since last user prompt -> suppressed
		expect(
			mock.fireHook(
				"agent_before_settle",
				makeSettleEvent([
					{ role: "user", content: "do it" },
					{ role: "custom", customType: SETTLE_REMINDER_MESSAGE_TYPE, content: SETTLE_REMINDER_MARKER },
				]),
				ctx,
			),
		).toBeUndefined();

		// Context hook expands the trailing settle marker into live in_progress steps
		const expanded = mock.fireHook(
			"context",
			{
				messages: [
					{ role: "user", content: "do it" },
					{ role: "custom", customType: SETTLE_REMINDER_MESSAGE_TYPE, content: SETTLE_REMINDER_MARKER },
				],
			},
			ctx,
		) as { messages: { content: string }[] };
		expect(expanded.messages[1]?.content).toContain("Finish patch");

		// Once marked done, settle does not remind and context does not swap marker
		await mock.tools
			.get(TOOL_NAME)!
			.execute("c2", { steps: [{ title: "Finish patch", status: "done" }] }, undefined, undefined, ctx);
		expect(
			mock.fireHook("agent_before_settle", makeSettleEvent([{ role: "user", content: "next" }]), ctx),
		).toBeUndefined();
		expect(
			mock.fireHook(
				"context",
				{
					messages: [{ role: "custom", customType: SETTLE_REMINDER_MESSAGE_TYPE, content: SETTLE_REMINDER_MARKER }],
				},
				ctx,
			),
		).toBeUndefined();
	});

	it("loads standalone in stock Pi DefaultResourceLoader with zero errors or warnings", async () => {
		const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
		const { dir, remove } = makeOwnedTempDir("pi-todo-standalone-");
		try {
			const loader = new DefaultResourceLoader({
				cwd: dir,
				agentDir: join(dir, "agent"),
				noContextFiles: true,
				settingsManager: SettingsManager.inMemory({ packages: [pkgDir] }),
			});
			await loader.reload();
			const { extensions, errors, warnings } = loader.getExtensions();
			expect(errors).toEqual([]);
			expect(warnings).toEqual([]);
			expect(extensions).toHaveLength(1);
			expect(extensions[0]?.tools.has(TOOL_NAME)).toBe(true);
			expect(extensions[0]?.commands.has(COMMAND_NAME)).toBe(true);
			expect(extensions[0]?.commands.has(COMMAND_ALIAS)).toBe(true);
		} finally {
			remove();
		}
	});
});

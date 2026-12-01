import { afterEach, describe, expect, it, vi } from "vitest";
import type * as AgentRunnerModule from "../src/agent-runner.ts";
import { resumeAgent, runAgent } from "../src/agent-runner.ts";
import subagentsExtension from "../src/index.ts";
import { CHILD_DEFERRED_FLAG, readChildDeferredTodos, TODO_STATE_ENTRY_TYPE } from "../src/status-note.ts";
import { bootPi } from "./fixtures/boot-extension.ts";

vi.mock("../src/agent-runner.ts", async () => {
	const actual = await vi.importActual<typeof AgentRunnerModule>("../src/agent-runner.ts");
	return {
		...actual,
		runAgent: vi.fn(),
		resumeAgent: vi.fn(),
	};
});

interface RegisteredTool {
	name: string;
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		onUpdate: undefined,
		ctx: ReturnType<typeof makeHeadlessCtx>,
	) => Promise<unknown>;
}

function makeHeadlessCtx() {
	return {
		hasUI: false,
		ui: {
			setStatus: vi.fn(),
			setWidget: vi.fn(),
			notify: vi.fn(),
		},
		cwd: "/tmp",
		model: undefined,
		modelRegistry: {
			find: vi.fn(),
			getAvailable: vi.fn(() => []),
		},
		sessionManager: {
			getSessionId: vi.fn(() => "session-1"),
			getBranch: vi.fn(() => []),
		},
		getSystemPrompt: vi.fn(() => "parent prompt"),
	} as never;
}

function completedRun() {
	return {
		responseText: "done",
		session: { dispose: vi.fn() },
		aborted: false,
		steered: false,
	} as unknown as Awaited<ReturnType<typeof runAgent>>;
}

async function spawnBackground(tool: RegisteredTool, toolCallId: string, description: string): Promise<void> {
	await tool.execute(
		toolCallId,
		{
			prompt: "reply done",
			description,
			subagent_type: "general-purpose",
			run_in_background: true,
		},
		undefined,
		undefined,
		makeHeadlessCtx(),
	);
}

describe("background completion notification wiring", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it("requests steering for an individual completion after the result-consumption hold", async () => {
		vi.useFakeTimers();
		vi.mocked(runAgent).mockResolvedValue(completedRun());

		const { pi, tools, handlers } = bootPi();
		subagentsExtension(pi);

		await spawnBackground(tools.get("Agent")!, "individual-call", "individual child");
		await vi.advanceTimersByTimeAsync(200); // result-consumption hold

		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		expect(pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: "subagent-notification",
				content: expect.stringContaining("individual child"),
			}),
			{ deliverAs: "steer", triggerTurn: true },
		);

		await handlers.get("session_shutdown")?.();
	});

	it("sends completions that land together as one steering message, not a message each", async () => {
		vi.useFakeTimers();
		// Both runs settle after their spawns return, as real runs do.
		let settleRuns!: () => void;
		const runsSettled = new Promise<void>((resolve) => {
			settleRuns = resolve;
		});
		vi.mocked(runAgent).mockImplementation(async () => {
			await runsSettled;
			return completedRun();
		});

		const { pi, tools, handlers } = bootPi();
		subagentsExtension(pi);
		const agentTool = tools.get("Agent")!;

		await Promise.all([
			spawnBackground(agentTool, "batch-call-1", "first batched child"),
			spawnBackground(agentTool, "batch-call-2", "second batched child"),
		]);
		settleRuns();
		await vi.advanceTimersByTimeAsync(200); // result-consumption hold

		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		expect(pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: "subagent-notification",
				content: expect.stringContaining("2 background tasks finished"),
				details: expect.objectContaining({
					description: "first batched child",
					others: [expect.objectContaining({ description: "second batched child" })],
				}),
			}),
			{ deliverAs: "steer", triggerTurn: true },
		);

		await handlers.get("session_shutdown")?.();
	});

	it("delivers runs that settle while their Agent calls start up exactly once", async () => {
		vi.useFakeTimers();
		// Settled before the tool's awaitStartup continues — the spawn-time batch
		// used to notify each alone, then again in their group.
		vi.mocked(runAgent).mockResolvedValue(completedRun());

		const { pi, tools, handlers } = bootPi();
		subagentsExtension(pi);
		const agentTool = tools.get("Agent")!;

		await Promise.all([
			spawnBackground(agentTool, "instant-call-1", "first instant child"),
			spawnBackground(agentTool, "instant-call-2", "second instant child"),
		]);
		await vi.advanceTimersByTimeAsync(1_000);

		expect(pi.sendMessage).toHaveBeenCalledTimes(1);

		await handlers.get("session_shutdown")?.();
	});

	// #456: a transient credential-helper failure ends the child's turn as an
	// `error` but leaves its session intact, so the notice must say it can be
	// resumed and name the agent to resume.
	it("marks a failed agent whose session survived as resumable, naming its id", async () => {
		vi.useFakeTimers();
		const failure =
			"API key auth failed for provider fake_provider: Failed to resolve API key from shell command: fake-secret-helper get (command exited with code 1; failed 3 attempts)";
		vi.mocked(runAgent).mockResolvedValue({ ...completedRun(), responseText: "", failure });

		const { pi, tools, handlers } = bootPi();
		subagentsExtension(pi);

		await spawnBackground(tools.get("Agent")!, "auth-call", "auth child");
		await vi.advanceTimersByTimeAsync(200); // result-consumption hold

		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		const [message] = vi.mocked(pi.sendMessage).mock.calls[0] as [
			{ content: string; details: { id: string; resumeHint?: string } },
		];
		const id = message.details.id;
		const hint = `transcript intact; resume agent ${id} to continue`;
		expect(message.content).toContain(`<task-id>${id}</task-id>`);
		expect(message.content).toContain(`<summary>Agent "auth child" error (${hint})</summary>`);
		expect(message.content).toContain(failure);
		expect(message.details.resumeHint).toBe(hint);

		await handlers.get("session_shutdown")?.();
	});

	it("does not offer a resume when the run never produced a session", async () => {
		vi.useFakeTimers();
		vi.mocked(runAgent).mockRejectedValue(new Error("model registry unavailable"));

		const { pi, tools, handlers } = bootPi();
		subagentsExtension(pi);

		await spawnBackground(tools.get("Agent")!, "rejected-call", "rejected child");
		await vi.advanceTimersByTimeAsync(200); // result-consumption hold

		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		const [message] = vi.mocked(pi.sendMessage).mock.calls[0] as [
			{ content: string; details: { resumeHint?: string } },
		];
		expect(message.content).toContain("model registry unavailable");
		expect(message.content).not.toContain("resume agent");
		expect(message.details.resumeHint).toBeUndefined();

		await handlers.get("session_shutdown")?.();
	});

	it("flags deferred-by-child and lists non-plan deferred todos + reasons on completion notices", async () => {
		vi.useFakeTimers();
		vi.mocked(runAgent).mockResolvedValue({
			responseText: "x".repeat(20_000),
			aborted: false,
			steered: false,
			session: {
				dispose: vi.fn(),
				sessionManager: {
					getBranch: () => [
						{
							type: "custom",
							customType: TODO_STATE_ENTRY_TYPE,
							data: {
								tasks: [
									{
										id: 1,
										subject: "Fix\u001b[31m linter",
										status: "deferred",
										reason: "needs\n<user> decision",
									},
									{ id: 2, subject: "Plan item", status: "deferred", source: "plan", reason: "descoped" },
									{ id: 3, subject: "Completed item", status: "completed", evidence: "done" },
								],
								nextId: 4,
							},
						},
					],
				},
			} as never,
		});

		const { pi, tools, handlers } = bootPi();
		subagentsExtension(pi);

		await spawnBackground(tools.get("Agent")!, "defer-call", "worker child");
		await vi.advanceTimersByTimeAsync(200);

		expect(pi.sendMessage).toHaveBeenCalledTimes(1);
		const [message] = vi.mocked(pi.sendMessage).mock.calls[0] as [
			{ content: string; details: { deferredTodos?: unknown[] } },
		];
		expect(message.content).toContain(`[${CHILD_DEFERRED_FLAG}]`);
		expect(message.content).toContain(
			"<deferred-by-child>\n- #1 Fix linter: needs &lt;user&gt; decision\n</deferred-by-child>",
		);
		expect(message.content).not.toContain("Plan item");
		expect(message.content).not.toContain("Completed item");
		expect(message.details.deferredTodos).toEqual([
			{ id: 1, subject: "Fix\u001b[31m linter", reason: "needs\n<user> decision" },
		]);

		await handlers.get("session_shutdown")?.();
	});

	it("omits deferred-by-child when a child clears or finishes deferred todos before settling", async () => {
		vi.useFakeTimers();
		vi.mocked(runAgent).mockResolvedValue({
			responseText: "all fixed",
			aborted: false,
			steered: false,
			session: {
				dispose: vi.fn(),
				sessionManager: {
					getBranch: () => [
						{
							type: "custom",
							customType: TODO_STATE_ENTRY_TYPE,
							data: { tasks: [{ id: 1, subject: "Write tests", status: "deferred", reason: "later" }] },
						},
						{
							type: "custom",
							customType: TODO_STATE_ENTRY_TYPE,
							data: { tasks: [{ id: 1, subject: "Write tests", status: "completed", evidence: "ok" }] },
						},
					],
				},
			} as never,
		});

		const { pi, tools, handlers } = bootPi();
		subagentsExtension(pi);

		await spawnBackground(tools.get("Agent")!, "resolved-call", "clean child");
		await vi.advanceTimersByTimeAsync(200);

		const [message] = vi.mocked(pi.sendMessage).mock.calls[0] as [
			{ content: string; details: { deferredTodos?: unknown[] } },
		];
		expect(message.content).not.toContain(CHILD_DEFERRED_FLAG);
		expect(message.details.deferredTodos).toBeUndefined();

		await handlers.get("session_shutdown")?.();
	});

	it("surfaces deferred-by-child on get_subagent_result, foreground runs, and clears stale flags after resume", async () => {
		vi.useFakeTimers();
		let tasks: Record<string, unknown>[] = [
			{ id: 1, subject: "Follow up", status: "deferred", reason: "missing secret" },
		];
		const childSession = {
			dispose: vi.fn(),
			messages: [],
			sessionManager: {
				getBranch: () => [{ type: "custom", customType: TODO_STATE_ENTRY_TYPE, data: { tasks } }],
			},
		};
		let nextFailure: string | undefined;
		vi.mocked(runAgent).mockImplementation(async () => ({
			responseText: "handed back",
			failure: nextFailure,
			aborted: false,
			steered: false,
			session: childSession as never,
		}));
		vi.mocked(resumeAgent).mockImplementation(async () => {
			tasks = [{ id: 1, subject: "Follow up", status: "completed", evidence: "done" }];
			return {
				text: "finished after resume",
				failure: nextFailure,
				aborted: false,
				steered: false,
			};
		});

		const { pi, tools, handlers } = bootPi();
		subagentsExtension(pi);

		// Polled get_subagent_result suppresses the completion notice and still reports deferred-by-child.
		const bg = (await tools
			.get("Agent")!
			.execute(
				"bg-call",
				{ prompt: "work", description: "polled child", subagent_type: "general-purpose", run_in_background: true },
				undefined,
				undefined,
				makeHeadlessCtx(),
			)) as { details: { agentId: string } };
		await vi.advanceTimersByTimeAsync(0);
		const fetched = (await tools
			.get("get_subagent_result")!
			.execute("get-call", { agent_id: bg.details.agentId, wait: true }, undefined, undefined, makeHeadlessCtx())) as {
			content: { text: string }[];
		};
		expect(fetched.content[0]!.text).toContain("[deferred-by-child]\n- #1 Follow up: missing secret");

		// Background resume that resolves the deferred todo clears deferred-by-child on the new notice.
		await tools.get("Agent")!.execute(
			"resume-call",
			{
				resume: bg.details.agentId,
				prompt: "finish it",
				description: "polled child",
				subagent_type: "general-purpose",
				run_in_background: true,
			},
			undefined,
			undefined,
			makeHeadlessCtx(),
		);
		await vi.advanceTimersByTimeAsync(200);
		const [resumedNotice] = vi.mocked(pi.sendMessage).mock.calls[0] as [{ content: string }];
		expect(resumedNotice.content).not.toContain(CHILD_DEFERRED_FLAG);

		// Foreground run also surfaces deferred-by-child inline (both normal and error outcomes).
		tasks = [{ id: 2, subject: "Fg task", status: "deferred", reason: "needs approval" }];
		const fg = (await tools
			.get("Agent")!
			.execute(
				"fg-call",
				{ prompt: "work", description: "fg child", subagent_type: "general-purpose", run_in_background: false },
				undefined,
				undefined,
				makeHeadlessCtx(),
			)) as { content: { text: string }[] };
		expect(fg.content[0]!.text).toContain("[deferred-by-child]\n- #2 Fg task: needs approval");

		nextFailure = "auth failed";
		const fgErr = (await tools
			.get("Agent")!
			.execute(
				"fg-err-call",
				{ prompt: "work", description: "fg err", subagent_type: "general-purpose", run_in_background: false },
				undefined,
				undefined,
				makeHeadlessCtx(),
			)) as { content: { text: string }[] };
		expect(fgErr.content[0]!.text).toContain("[deferred-by-child]\n- #2 Fg task: needs approval");
		expect(fgErr.content[0]!.text).toContain("Agent failed: auth failed");
		nextFailure = undefined;

		// Foreground resume also surfaces deferred-by-child (normal and error) and clears when resolved.
		let resumedTasks: Record<string, unknown>[] = [
			{ id: 3, subject: "Fg resumed", status: "deferred", reason: "needs signoff" },
		];
		const resumedSession = {
			dispose: vi.fn(),
			messages: [],
			sessionManager: {
				getBranch: () => [{ type: "custom", customType: TODO_STATE_ENTRY_TYPE, data: { tasks: resumedTasks } }],
			},
		};
		vi.mocked(runAgent).mockResolvedValueOnce({
			responseText: "initial",
			aborted: false,
			steered: false,
			session: resumedSession as never,
		});
		const seeded = (await tools
			.get("Agent")!
			.execute(
				"fg-seed",
				{ prompt: "work", description: "seed", subagent_type: "general-purpose", run_in_background: true },
				undefined,
				undefined,
				makeHeadlessCtx(),
			)) as { details: { agentId: string } };
		await vi.advanceTimersByTimeAsync(0);
		vi.mocked(resumeAgent).mockImplementationOnce(async () => ({
			text: "resumed fg ok",
			aborted: false,
			steered: false,
		}));
		const fgResume = (await tools.get("Agent")!.execute(
			"fg-res-ok",
			{
				resume: seeded.details.agentId,
				prompt: "next",
				description: "seed",
				subagent_type: "general-purpose",
				run_in_background: false,
			},
			undefined,
			undefined,
			makeHeadlessCtx(),
		)) as { content: { text: string }[] };
		expect(fgResume.content[0]!.text).toContain("[deferred-by-child]\n- #3 Fg resumed: needs signoff");

		resumedTasks = [{ id: 3, subject: "Fg resumed", status: "deferred", reason: "still blocked" }];
		vi.mocked(resumeAgent).mockImplementationOnce(async () => ({
			text: "partial",
			failure: "resume boom",
			aborted: false,
			steered: false,
		}));
		const fgResumeErr = (await tools.get("Agent")!.execute(
			"fg-res-err",
			{
				resume: seeded.details.agentId,
				prompt: "retry",
				description: "seed",
				subagent_type: "general-purpose",
				run_in_background: false,
			},
			undefined,
			undefined,
			makeHeadlessCtx(),
		)) as { content: { text: string }[] };
		expect(fgResumeErr.content[0]!.text).toContain("[deferred-by-child]\n- #3 Fg resumed: still blocked");
		expect(fgResumeErr.content[0]!.text).toContain("Agent failed: resume boom");

		await handlers.get("session_shutdown")?.();
	});

	it("ignores malformed or non-matching branch entries when reading child deferred todos", () => {
		expect(readChildDeferredTodos(undefined)).toBeUndefined();
		expect(
			readChildDeferredTodos({
				sessionManager: {
					getBranch: () => [
						null,
						[],
						"bad",
						{ type: "message", message: {} },
						{ type: "custom", customType: "other", data: { tasks: [] } },
						{ type: "custom", customType: TODO_STATE_ENTRY_TYPE, data: null },
						{ type: "custom", customType: TODO_STATE_ENTRY_TYPE, data: { tasks: "bad" } },
						{
							type: "custom",
							customType: TODO_STATE_ENTRY_TYPE,
							data: {
								tasks: [
									null,
									{ status: "deferred", id: "bad", subject: "x" },
									{ status: "deferred", id: 1, subject: 123 },
									{ status: "deferred", id: 2, subject: "No reason", reason: "   " },
								],
							},
						},
					],
				},
			}),
		).toEqual([{ id: 2, subject: "No reason" }]);
	});
});

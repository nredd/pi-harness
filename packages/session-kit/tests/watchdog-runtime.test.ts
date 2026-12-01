import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DefaultResourceLoader, type ExtensionAPI, SettingsManager } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import {
	createHarness,
	createTestUiContext,
	fauxAssistantMessage,
	fauxToolCall,
	getMessageText,
	type Harness,
} from "@nredd/pi-test-lib/harness";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionKit } from "../src/index.ts";
import { PLAN_STATE_ENTRY } from "../src/shared.ts";
import { configFor, spoken } from "./fixtures/session.ts";

describe("watchdog runtime", () => {
	let cleanup: (() => void) | undefined;
	let h: Harness | undefined;
	let events: ExtensionAPI["events"];
	let extensionApi: ExtensionAPI;
	let notify: ReturnType<typeof vi.fn<(message: string, type?: "error" | "info" | "warning") => void>>;
	let clock: FakeClock;

	async function start(
		options: { template?: boolean; sessionName?: string; mode?: "rpc" | "tui" | "print"; useRealClock?: boolean } = {},
	): Promise<Harness> {
		const { template = true, sessionName, mode = "rpc", useRealClock = false } = options;
		clock = new FakeClock();
		notify = vi.fn<(message: string, type?: "error" | "info" | "warning") => void>();
		const root = makeTestTempDir("watchdog-runtime-", (fn) => {
			cleanup = fn;
		});
		const agentDir = join(root, "agent");
		mkdirSync(join(agentDir, "prompts"), { recursive: true });
		if (template) writeFileSync(join(agentDir, "prompts", "orchestrator.md"), "Drive the queue: $ARGUMENTS\n");
		const loader = new DefaultResourceLoader({
			cwd: root,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			noSkills: true,
			noThemes: true,
			noContextFiles: true,
			extensionFactories: [
				createSessionKit({
					config: configFor("watchdog"),
					agentDir,
					...(useRealClock ? {} : { clock }),
				}),
				(pi) => {
					extensionApi = pi;
					events = pi.events;
				},
			],
		});
		await loader.reload();
		h = await createHarness({
			cwd: root,
			resourceLoader: loader,
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
		});
		if (sessionName) h.session.sessionManager.appendSessionInfo(sessionName);
		await h.session.bindExtensions({ mode, uiContext: createTestUiContext({ notify }) });
		return h;
	}

	async function advance(ms = 4_000): Promise<void> {
		clock.advance(ms);
		for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
		await h?.session.waitForIdle();
	}

	function reconcileTurn(result: "actionable" | "owner_wait" | "external_wait" | "complete") {
		return [
			fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { action: "status" })], { stopReason: "toolUse" }),
			(ctx: { messages: readonly { role: string; toolName?: string }[] }) => {
				const message = ctx.messages
					.filter((m) => m.role === "toolResult" && m.toolName === "orchestrator_checkpoint")
					.at(-1);
				const { assignment, epoch } = JSON.parse(getMessageText(message as never)) as {
					assignment: string;
					epoch: number;
				};
				return fauxAssistantMessage(
					[fauxToolCall("orchestrator_checkpoint", { action: "reconcile", assignment, epoch, result })],
					{ stopReason: "toolUse" },
				);
			},
		];
	}

	afterEach(async () => {
		await h?.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		h?.cleanup();
		h = undefined;
		cleanup?.();
		cleanup = undefined;
	});

	it("arms only a real expanded template, including zero arguments", async () => {
		const session = await start({ useRealClock: true });
		session.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("nudge")]);
		await session.session.prompt("/orchestrator");
		expect(spoken(session)).toEqual(["first", "nudge"]);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("orchestrator watchdog stalled"), "warning");
	});

	it("does not arm an unknown command or non-interactive mode", async () => {
		const session = await start({ template: false });
		// Material events, quota parking and provider errors with no active assignment are no-ops.
		events.emit("subagents:completed", { id: "idle-worker", wakesParent: true, settleSeq: 1 });
		events.emit("subagents:scheduled", {
			type: "added",
			job: { id: "q0", quotaParked: true, enabled: true, lastStatus: "pending" },
		});
		events.emit("subagents:scheduled", { type: "removed", jobId: "q0" });
		session.setResponses([
			fauxAssistantMessage("error without assignment", { stopReason: "error", errorMessage: "boom" }),
			fauxAssistantMessage("first"),
			fauxAssistantMessage("unexpected"),
		]);
		await session.session.prompt("trigger error");
		await session.session.prompt("/orchestrator");
		expect(spoken(session)).toEqual(["error without assignment", "first"]);

		await session.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenCalledWith("no orchestrator assignment", "info");
	});

	it("processes actual terminal payload once even while another worker is running, and filters other sessions", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("waiting"),
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("checked"),
			fauxAssistantMessage("monitor stopped"),
		]);
		await session.session.prompt("/orchestrator queue");
		events.emit("session-kit:monitor:stopped", { id: "foreign", sessionId: "different" });
		events.emit("subagents:completed", { id: "fg", wakesParent: false, settleSeq: 1 });
		await advance();
		expect(spoken(session)).toEqual(["waiting"]);
		events.emit("subagents:created", { id: "running", wakesParent: true });
		const completion = { id: "finished", wakesParent: true, settleSeq: 42, status: "done" };
		events.emit("subagents:completed", completion);
		events.emit("subagents:completed", completion);
		// Second distinct event before timer fires coalesces onto the pending wake timer.
		events.emit("subagents:completed", { id: "second", wakesParent: true, settleSeq: 43, status: "done" });
		await advance();
		expect(spoken(session)).toEqual(["waiting", "checked"]);
		// Same-session monitor stop event wakes once.
		events.emit("session-kit:monitor:stopped", { id: "local-mon", sessionId: session.sessionManager.getSessionId() });
		await advance();
		expect(spoken(session)).toEqual(["waiting", "checked", "monitor stopped"]);
		await advance();
		expect(spoken(session)).toHaveLength(3);
	});

	it("tracks monitor custom messages (running match and exit) and session_tree disarm", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("external_wait"),
			fauxAssistantMessage("waiting"),
			...reconcileTurn("external_wait"),
			fauxAssistantMessage("after match"),
			...reconcileTurn("complete"),
			fauxAssistantMessage("done"),
		]);
		await session.session.prompt("/orchestrator queue");
		expect(spoken(session)).toEqual(["waiting"]);

		// Inspect status without suspending the active assignment.
		await session.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenCalledWith("orchestrator watchdog: active, epoch 0", "info");

		// Monitor match message advances the epoch.
		await session.session.extensionRunner.emit({
			type: "message_end",
			message: {
				role: "custom",
				customType: "session-kit:monitor",
				content: "matched",
				display: true,
				timestamp: 1,
				details: { id: "m1", firstLine: 1, lastLine: 2, status: "running" },
			},
		} as never);
		await advance();
		expect(spoken(session)).toEqual(["waiting", "after match"]);

		// Monitor exit message advances the epoch; root reconciles complete and disarms.
		await session.session.extensionRunner.emit({
			type: "message_end",
			message: {
				role: "custom",
				customType: "session-kit:monitor",
				content: "exited",
				display: true,
				timestamp: 2,
				details: { id: "m1", firstLine: 3, lastLine: 3, status: "exited" },
			},
		} as never);
		await advance();
		expect(spoken(session)).toEqual(["waiting", "after match", "done"]);

		// Completed assignment cannot be resumed.
		await session.session.prompt("/orchestrator-watchdog resume");
		expect(notify).toHaveBeenCalledWith("cannot resume watchdog", "error");

		// session_tree disarms an active assignment cleanly.
		session.setResponses([...reconcileTurn("owner_wait"), fauxAssistantMessage("re-armed")]);
		await session.session.prompt("/orchestrator second");
		const leaf = session.sessionManager.getLeafId();
		await session.session.extensionRunner.emit({
			type: "session_tree",
			newLeafId: leaf,
			oldLeafId: leaf,
		});
		await session.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenLastCalledWith("no orchestrator assignment", "info");
	});

	it("nudges on actionable receipt, surfaces stall, and supports stop and explicit resume", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("actionable"),
			fauxAssistantMessage("actionable yield"),
			fauxAssistantMessage("ignored nudge"),
			fauxAssistantMessage("resumed"),
		]);
		await session.session.prompt("/orchestrator queue");
		expect(spoken(session)).toEqual(["actionable yield", "ignored nudge"]);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("orchestrator watchdog stalled"), "warning");

		await session.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenLastCalledWith("orchestrator watchdog: active, epoch 0, stalled", "info");

		await session.session.prompt("/orchestrator-watchdog resume");
		expect(notify).toHaveBeenLastCalledWith("orchestrator watchdog resumed", "info");
		await advance();
		expect(spoken(session)).toEqual(["actionable yield", "ignored nudge", "resumed"]);

		await session.session.prompt("/orchestrator-watchdog stop");
		expect(notify).toHaveBeenLastCalledWith("orchestrator watchdog stopped", "info");
	});

	it("suspends on human input, quota parking, provider error, and blocks resume in plan mode", async () => {
		const session = await start();
		session.setResponses([
			...reconcileTurn("owner_wait"),
			fauxAssistantMessage("waiting"),
			fauxAssistantMessage("human reply"),
			fauxAssistantMessage("after resume"),
		]);
		await session.session.prompt("/orchestrator queue");

		// Human input suspends automatic wakes.
		await session.session.prompt("check something else");
		await session.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenLastCalledWith("orchestrator watchdog: suspended, epoch 0", "info");

		// Quota parking blocks resume until cleared.
		events.emit("subagents:scheduled", {
			type: "added",
			job: { id: "q1", quotaParked: true, enabled: true, lastStatus: "pending" },
		});
		await session.session.prompt("/orchestrator-watchdog resume");
		expect(notify).toHaveBeenLastCalledWith("cannot resume watchdog", "error");

		// Clear quota, enter plan mode: still cannot resume.
		events.emit("subagents:scheduled", { type: "removed", jobId: "q1" });
		extensionApi.appendEntry(PLAN_STATE_ENTRY, { enabled: true });
		await session.session.prompt("/orchestrator-watchdog resume");
		expect(notify).toHaveBeenLastCalledWith("cannot resume watchdog", "error");

		// Exit plan mode and resume.
		extensionApi.appendEntry(PLAN_STATE_ENTRY, { enabled: false });
		await session.session.prompt("/orchestrator-watchdog resume");
		expect(notify).toHaveBeenLastCalledWith("orchestrator watchdog resumed", "info");
		await advance();
		expect(spoken(session)).toEqual(["waiting", "human reply"]);

		// Provider error suspends active assignment.
		session.setResponses([fauxAssistantMessage("provider failed", { stopReason: "error", errorMessage: "boom" })]);
		events.emit("subagents:completed", { id: "w1", wakesParent: true, settleSeq: 1 });
		await advance();
		await session.session.prompt("/orchestrator-watchdog");
		expect(notify).toHaveBeenLastCalledWith("orchestrator watchdog: suspended, epoch 1", "info");
	});

	it("rejects checkpoint calls without an active assignment or with stale/suspended state", async () => {
		const session = await start();
		session.setResponses([
			fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { action: "status" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("no assignment"),
		]);
		await session.session.prompt("just chatting");
		const noAssignment = session.eventsOfType("tool_execution_end").at(-1);
		expect(noAssignment?.isError).toBe(true);

		session.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("orchestrator_checkpoint", {
						action: "reconcile",
						assignment: "wrong",
						epoch: 0,
						result: "owner_wait",
					}),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("stale"),
			fauxAssistantMessage("nudged"),
		]);
		await session.session.prompt("/orchestrator queue");
		const stale = session.eventsOfType("tool_execution_end").at(-1);
		expect(stale?.isError).toBe(true);
	});

	it("handles array user message content, skips wake when already reconciled, and stays inactive in child sessions", async () => {
		const session = await start();
		session.setResponses([...reconcileTurn("owner_wait"), fauxAssistantMessage("waiting")]);
		await session.session.prompt("/orchestrator queue");

		// Arm timer via material event, then enter plan mode before timer fires so wake() skips.
		events.emit("subagents:completed", { id: "w2", wakesParent: true, settleSeq: 2 });
		extensionApi.appendEntry(PLAN_STATE_ENTRY, { enabled: true });
		await advance();
		expect(spoken(session)).toEqual(["waiting"]);
		extensionApi.appendEntry(PLAN_STATE_ENTRY, { enabled: false });

		// Emit extension-sourced input and message_start with both string and array content blocks.
		await session.session.extensionRunner.emitInput("extension-injected", undefined, "extension");
		await session.session.extensionRunner.emit({
			type: "message_start",
			message: { role: "user", content: "plain string", timestamp: 2 },
		});
		await session.session.extensionRunner.emit({
			type: "message_start",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "expanded text" },
					{ type: "image", data: "", mimeType: "image/png" },
				],
				timestamp: 3,
			},
		});
		await session.session.extensionRunner.emit({
			type: "agent_before_settle",
			outcome: "completed",
			continue: true,
			entries: [],
			context: { pendingMessages: [] },
		} as never);
		expect(spoken(session)).toEqual(["waiting"]);

		// Child session ignores watchdog commands and cannot arm or call checkpoint.
		await session.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		session.cleanup();
		h = undefined;
		cleanup?.();
		cleanup = undefined;

		const child = await start({ sessionName: "worker#deadbeef" });
		child.setResponses([
			fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { action: "status" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("child done"),
		]);
		await child.session.prompt("/orchestrator child");
		await child.session.prompt("/orchestrator-watchdog");
		expect(notify).not.toHaveBeenCalled();
		const leaf = child.sessionManager.getLeafId();
		await child.session.extensionRunner.emit({ type: "session_tree", newLeafId: leaf, oldLeafId: leaf });
		expect(spoken(child)).toEqual(["child done"]);
	});
});

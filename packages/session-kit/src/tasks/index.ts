/**
 * Unified Task Engine extension module:
 * - Extended `bash` tool with `waitMsBeforeAsync`, `isDaemon`, `notificationTimeoutSeconds`,
 *   `wakePattern`, `pty`, `toolSummary`, Plan Mode enforcement, and `ctrl+b` foreground backgrounding
 * - `manage_task` tool (`list`, `status`, `send_input`, `kill`) with Plan Mode read-only admission
 * - `schedule` tool (one-shot timers + 5-field cron schedules, `timerCondition` early cancellation)
 * - Unified Reactive Wakeup Outbox (`pi-harness:wakeup:v1:enqueue`)
 * - Unified task publication (`pi-harness:tasks:v1:changed` and `pi-harness:tasks:v1:query`)
 */

import type { ExtensionAPI, ExtensionContext, ToolInfo } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { isChildSession, registerChildIdentity, registerParentTool } from "../child.ts";
import type { Clock } from "../clock.ts";
import {
	TASKS_CHANGED_EVENT,
	TASKS_QUERY_EVENT,
	type TasksChangedPayload,
	UI_OPEN_EVENT,
	type UiOpenPayload,
} from "../contracts.ts";
import { isChildWakeAllowed, MONITOR_STOP_ALL_EVENT } from "../monitor/index.ts";
import { boundTail } from "../monitor/output.ts";
import { ensureRoot, rootDir } from "../monitor/pidfiles.ts";
import type { MonitorProcess, SpawnOptions } from "../monitor/process.ts";
import { report, reportDiagnostic } from "../report.ts";
import { coordination } from "../shared.ts";
import { readPersistedSchedules, SCHEDULE_STATE_ENTRY_TYPE, TaskEngine } from "./engine.ts";
import { checkPlanModeBash, checkPlanModeManageTask } from "./plan-guard.ts";
import { WAKEUP_MESSAGE_TYPE, WakeupOutbox } from "./wakeup-outbox.ts";
import { renderWakeupMessage } from "./wakeup-view.ts";

/** Runtime overrides for testing the tasks module. */
export interface TasksRuntimeOptions {
	monitorRoot?: string;
	clock?: Clock;
	coalesceMs?: number;
	spawnProcess?: (argv: readonly string[], options: SpawnOptions) => Promise<MonitorProcess>;
}

const NOT_AVAILABLE = "task engine is not available in this session";

function textResult(out: string, details?: unknown, isError = false) {
	return { content: [{ type: "text" as const, text: out }], details, isError };
}

/**
 * What Pi's `bash` tool, which this one replaces, puts into a command's environment about its session.
 * Values this process inherited describe the session that started it, so they never pass through.
 */
function sessionEnv(ctx: ExtensionContext): NodeJS.ProcessEnv {
	const { PI_SESSION_ID, PI_SESSION_FILE, PI_PROVIDER, PI_MODEL, PI_REASONING_LEVEL, ...env } = process.env;
	const file = ctx.sessionManager.getSessionFile();
	return {
		...env,
		PI_SESSION_ID: ctx.sessionManager.getSessionId(),
		...(file ? { PI_SESSION_FILE: file } : {}),
		...(ctx.model ? { PI_PROVIDER: ctx.model.provider, PI_MODEL: ctx.model.id } : {}),
		...(ctx.thinkingLevel ? { PI_REASONING_LEVEL: ctx.thinkingLevel } : {}),
	};
}

/** Register the unified task engine, extended `bash`, `manage_task`, `schedule`, and wakeup outbox. */
export function register(pi: ExtensionAPI, runtime: TasksRuntimeOptions = {}): void {
	registerChildIdentity(pi);
	pi.registerMessageRenderer(WAKEUP_MESSAGE_TYPE, renderWakeupMessage);
	const shared = coordination(pi);
	let engine: TaskEngine | undefined;
	let activeSessionId = "";

	const outbox = new WakeupOutbox(pi, {
		clock: runtime.clock,
		coalesceMs: runtime.coalesceMs,
		onNotice: (notice) => {
			engine?.cancelMatchingTimers(notice);
		},
		canDeliver: (sessionId) => !isChildSession(pi) || isChildWakeAllowed(pi, sessionId),
	});

	const teardown = async (): Promise<void> => {
		const old = engine;
		engine = undefined;
		activeSessionId = "";
		shared.attachMonitorManager = undefined;
		shared.publishTasks = undefined;
		// The outgoing inspector is closing too, so teardown diagnostics must outlive it.
		outbox.setDiagnostic((message) => process.stderr.write(`${message}\n`));
		outbox.unbind();
		await old?.dispose();
	};

	pi.on("session_start", async (_event, ctx: ExtensionContext) => {
		await teardown();
		// The outbox only listens while bound, so a context always exists when it reports.
		outbox.setDiagnostic((message) => reportDiagnostic(pi, ctx, "Wakeups", message, "warning"));
		const sessionId = ctx.sessionManager.getSessionId();
		const root = runtime.monitorRoot ?? rootDir();
		try {
			ensureRoot(root);
		} catch (error) {
			if (!isChildSession(pi)) {
				ctx.ui.notify(`tasks: cannot create ${root}: ${(error as Error).message}`, "warning");
			}
			return;
		}
		activeSessionId = sessionId;
		outbox.bind(sessionId);
		const next = new TaskEngine({
			sessionId,
			root,
			clock: runtime.clock,
			spawnProcess: runtime.spawnProcess,
			onWakeup: (notice) => outbox.enqueue(notice),
			onPublish: (payload) => pi.events.emit(TASKS_CHANGED_EVENT, payload),
			onPersistSchedules: (state) => pi.appendEntry(SCHEDULE_STATE_ENTRY_TYPE, state),
		});
		engine = next;
		shared.attachMonitorManager = (mgr) => next.attachMonitorManager(mgr);
		shared.publishTasks = () => next.publish();
		if (shared.pendingMonitorManager) {
			next.attachMonitorManager(shared.pendingMonitorManager);
		} else {
			next.publish();
		}
		const persisted = readPersistedSchedules(ctx.sessionManager.getBranch());
		if (persisted.length > 0) {
			next.restoreSchedules(persisted);
		}
	});

	pi.on("session_tree", (_event, ctx: ExtensionContext) => {
		if (!engine) return;
		engine.restoreSchedules(readPersistedSchedules(ctx.sessionManager.getBranch()));
	});

	pi.on("session_shutdown", teardown);

	pi.on("turn_start", () => {
		outbox.setInTurn(true);
	});
	pi.on("turn_end", () => {
		outbox.setInTurn(false);
	});
	pi.on("agent_settled", () => {
		outbox.setInTurn(false);
	});

	pi.events.on(TASKS_QUERY_EVENT, (raw) => {
		if (!engine || typeof raw !== "object" || raw === null) return;
		const query = raw as { version?: unknown; sessionId?: unknown; reply?: unknown };
		if (query.version !== 1 || typeof query.reply !== "function") return;
		if (query.sessionId !== undefined && query.sessionId !== activeSessionId) return;
		(query.reply as (state: TasksChangedPayload | undefined) => void)(engine.payload());
	});

	pi.events.on(MONITOR_STOP_ALL_EVENT, (raw) => {
		if (!engine || !raw || typeof raw !== "object") return;
		const { sessionId, register: registerWork } = raw as { sessionId?: unknown; register?: unknown };
		if (sessionId !== activeSessionId || typeof registerWork !== "function") return;
		(registerWork as (work: Promise<unknown>) => void)(engine.stopAll());
	});

	pi.registerTool({
		name: "bash",
		label: "Bash",
		description:
			"Execute a shell command in the workspace. Supports synchronous execution (with `ctrl+b` to move to background), " +
			"optional `waitMsBeforeAsync` (500..60000ms) for automatic backgrounding, `isDaemon`, `notificationTimeoutSeconds`, " +
			"`wakePattern` (regex wakeup), `pty` (stdin pipe for `manage_task` `send_input`), and `toolSummary`.",
		promptSnippet: "Run a shell command synchronously or as a managed background task",
		parameters: Type.Object({
			command: Type.String({ description: "Shell command to execute" }),
			timeout: Type.Optional(Type.Number({ minimum: 1, description: "Optional kill timeout in seconds" })),
			waitMsBeforeAsync: Type.Optional(
				Type.Number({
					minimum: 500,
					maximum: 60_000,
					description: "Wait up to this many ms before returning a running background task handle",
				}),
			),
			isDaemon: Type.Optional(
				Type.Boolean({ description: "Long-running daemon process; suppresses notificationTimeoutSeconds alerts" }),
			),
			notificationTimeoutSeconds: Type.Optional(
				Type.Number({
					minimum: 1,
					description: "Enqueue a wakeup notice if still running after this many seconds without killing it",
				}),
			),
			wakePattern: Type.Optional(Type.String({ description: "JS regex; matching output lines enqueue a wakeup" })),
			pty: Type.Optional(Type.Boolean({ description: "Enable writable stdin pipe for interactive send_input" })),
			toolSummary: Type.Optional(Type.String({ description: "Short human-readable label for the Tasks view" })),
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
		async execute(_id, params, signal, onUpdate, ctx) {
			const toolInfo: ToolInfo | undefined = pi.getAllTools().find((t) => t.name === "bash");
			const refusal = checkPlanModeBash(
				pi,
				params.command,
				ctx.cwd,
				{ isDaemon: params.isDaemon, pty: params.pty },
				toolInfo,
			);
			if (refusal) return textResult(refusal, undefined, true);
			if (!engine) return textResult(NOT_AVAILABLE, undefined, true);

			let sawProgress = false;
			let handle: Awaited<ReturnType<TaskEngine["startCommand"]>>;
			try {
				handle = await engine.startCommand(
					{
						command: params.command,
						cwd: ctx.cwd,
						env: sessionEnv(ctx),
						timeoutSeconds: params.timeout,
						waitMsBeforeAsync: params.waitMsBeforeAsync,
						isDaemon: params.isDaemon,
						notificationTimeoutSeconds: params.notificationTimeoutSeconds,
						wakePattern: params.wakePattern,
						pty: params.pty,
						toolSummary: params.toolSummary,
						onProgress: onUpdate
							? (tail, taskId) => {
									sawProgress = true;
									onUpdate({
										content: [{ type: "text", text: tail }],
										details: { taskId, canBackground: ctx.hasUI },
									});
								}
							: undefined,
					},
					signal,
				);
			} catch (error) {
				return textResult((error as Error).message, undefined, true);
			}
			if (onUpdate && !sawProgress && !signal?.aborted) {
				onUpdate({
					content: [{ type: "text", text: "" }],
					details: { taskId: handle.taskId, canBackground: ctx.hasUI },
				});
			}

			const detachInput = ctx.hasUI
				? ctx.ui.onTerminalInput((data) => {
						if (isKeyRelease(data) || !matchesKey(data, "ctrl+b")) return undefined;
						return handle.backgroundNow() ? { consume: true } : undefined;
					})
				: undefined;

			try {
				const outcome = await handle.outcome;
				if (outcome.backgrounded) {
					const preview = outcome.outputPreview ? `\nOutput preview:\n${outcome.outputPreview}` : "";
					return textResult(`Command moved to background as task ${outcome.taskId} (pid ${outcome.pid}).${preview}`, {
						taskId: outcome.taskId,
						status: outcome.status,
						pid: outcome.pid,
						outputPreview: outcome.outputPreview,
					});
				}
				const bounded = await boundTail(outcome.output, outcome.taskId);
				const failed = outcome.exitCode !== 0 || outcome.timedOut || outcome.aborted;
				const statusSuffix = outcome.timedOut
					? "\n[command timed out]"
					: outcome.aborted
						? "\n[command aborted]"
						: outcome.signal
							? `\n[terminated by ${outcome.signal}]`
							: outcome.exitCode !== 0
								? `\n[exited with code ${outcome.exitCode ?? "?"}]`
								: "";
				const body = `${bounded.text || "(no output)"}${statusSuffix}`;
				return textResult(
					body,
					{
						taskId: outcome.taskId,
						exitCode: outcome.exitCode,
						signal: outcome.signal,
						timedOut: outcome.timedOut,
						aborted: outcome.aborted,
						fullOutputPath: bounded.fullOutputPath,
					},
					failed,
				);
			} finally {
				detachInput?.();
			}
		},
	});

	pi.registerTool({
		name: "manage_task",
		label: "Manage Task",
		description:
			"Inspect or control background tasks (commands, monitors, schedules): list all tasks, check status and recent output, send stdin input to PTY tasks, or kill/cancel a task.",
		promptSnippet: "List, inspect, send input to, or kill background tasks",
		parameters: Type.Object({
			action: Type.Union([
				Type.Literal("list"),
				Type.Literal("status"),
				Type.Literal("send_input"),
				Type.Literal("kill"),
			]),
			taskId: Type.Optional(Type.String({ description: "Target task id (required for status, send_input, kill)" })),
			input: Type.Optional(Type.String({ description: "Input text to write to stdin (required for send_input)" })),
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const refusal = checkPlanModeManageTask(pi, ctx, params.action);
			if (refusal) return textResult(refusal, undefined, true);
			if (!engine) return textResult(NOT_AVAILABLE, undefined, true);

			if (params.action === "list") {
				const tasks = engine.listSnapshots();
				if (tasks.length === 0) return textResult("No tasks.", { tasks });
				const lines = tasks.map((t) => `${t.id} [${t.kind}] (${t.status}) ${t.title} — ${t.summary}`);
				return textResult(lines.join("\n"), { tasks });
			}

			if (!params.taskId) {
				return textResult(`taskId is required for action "${params.action}"`, undefined, true);
			}

			if (params.action === "status") {
				const snap = engine.getSnapshot(params.taskId);
				const controls = engine.getControls(params.taskId);
				if (!snap || !controls) return textResult(`No task "${params.taskId}"`, undefined, true);
				const output = controls.readOutput(50);
				const header = `${snap.id} [${snap.kind}] (${snap.status}) ${snap.title} — ${snap.summary}`;
				const body = output.lines.length > 0 ? `${header}\n${output.lines.join("\n")}` : `${header}\n(no output)`;
				return textResult(body, { task: snap, lines: output.lines });
			}

			if (params.action === "send_input") {
				if (params.input === undefined) {
					return textResult('input is required for action "send_input"', undefined, true);
				}
				const res = engine.sendInput(params.taskId, params.input);
				if (!res.ok) return textResult(res.error, undefined, true);
				return textResult(`Sent input to ${params.taskId}.`, { taskId: params.taskId });
			}

			const killed = await engine.killTask(params.taskId);
			if (!killed) return textResult(`No task "${params.taskId}"`, undefined, true);
			return textResult(`Stopped ${killed.id} (${killed.status}).`, { task: killed });
		},
	});

	registerParentTool(pi, {
		name: "schedule",
		label: "Schedule",
		description:
			"Schedule a one-shot timer (`durationSeconds`) or recurring 5-field cron job (`cronExpression`) that enqueues a wakeup prompt. Cancel with `manage_task({ action: 'kill', taskId })`.",
		promptSnippet: "Schedule a one-shot timer or recurring cron wakeup",
		parameters: Type.Object({
			prompt: Type.String({ description: "Prompt delivered as a wakeup notice when the schedule fires" }),
			durationSeconds: Type.Optional(
				Type.Number({ minimum: 1, description: "One-shot delay in seconds (mutually exclusive with cronExpression)" }),
			),
			cronExpression: Type.Optional(
				Type.String({ description: "5-field cron expression (mutually exclusive with durationSeconds)" }),
			),
			timerCondition: Type.Optional(
				Type.String({
					description: 'One-shot timer early cancellation: "never" (default), "any", or a senderId',
				}),
			),
			maxIterations: Type.Optional(
				Type.Integer({ minimum: 1, description: "Maximum number of cron firings before stopping" }),
			),
			isDaemon: Type.Optional(Type.Boolean({ description: "Mark schedule as a background daemon" })),
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		async execute(_id, params) {
			if (!engine) return textResult(NOT_AVAILABLE, undefined, true);
			try {
				const snap = engine.createSchedule(params);
				return textResult(`Scheduled ${snap.id}: ${snap.summary}`, { task: snap });
			} catch (error) {
				return textResult((error as Error).message, undefined, true);
			}
		},
	});

	pi.registerCommand("tasks", {
		description: "Open or inspect background tasks, or `/tasks stop <id>`",
		async handler(args, ctx) {
			if (isChildSession(pi)) return;
			if (!engine) {
				ctx.ui.notify(`/tasks: ${NOT_AVAILABLE}`, "warning");
				return;
			}
			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts[0] === "stop") {
				const id = parts[1];
				if (!id) {
					ctx.ui.notify("usage: /tasks stop <id>", "warning");
					return;
				}
				const stopped = await engine.killTask(id);
				ctx.ui.notify(
					stopped ? `Stopped ${stopped.id} (${stopped.status}).` : `No task "${id}"`,
					stopped ? "info" : "error",
				);
				return;
			}
			const id = parts[0];
			if (ctx.hasUI) {
				let claimed = false;
				const payload: UiOpenPayload = {
					version: 1,
					sessionId: activeSessionId,
					target: id ? "task" : "tasks",
					...(id ? { taskId: id } : {}),
					handled: () => {
						claimed = true;
					},
				};
				pi.events.emit(UI_OPEN_EVENT, payload);
				if (claimed) return;
			}
			if (id) {
				const snap = engine.getSnapshot(id);
				const controls = engine.getControls(id);
				if (!snap || !controls) {
					ctx.ui.notify(`No task "${id}"`, "error");
					return;
				}
				const output = controls.readOutput(20);
				const header = `${snap.id} [${snap.kind}] (${snap.status}) ${snap.title} — ${snap.summary}`;
				const body = output.lines.length > 0 ? `${header}\n${output.lines.join("\n")}` : `${header}\n(no output)`;
				report(pi, ctx, `Task ${id}`, body, "info", { headless: "stderr" });
				return;
			}
			const tasks = engine.listSnapshots();
			if (tasks.length === 0) {
				report(pi, ctx, "Tasks", "No tasks.", "info", { headless: "stderr" });
				return;
			}
			const lines = tasks.map((t) => `${t.id} [${t.kind}] (${t.status}) ${t.title} — ${t.summary}`);
			report(pi, ctx, "Tasks", lines.join("\n"), "info", { headless: "stderr" });
		},
	});
}

/**
 * `/monitor`: background process watchers the model can start, read and stop.
 *
 * - `monitor_start` / `monitor_read` / `monitor_stop` tools and a `/monitor` command (list, stop)
 * - publishes monitor state through `pi-harness:tasks:v1:changed` / `pi-harness:tasks:v1:query`
 *   (bridged through `TaskEngine` when enabled, or directly when `monitor` runs standalone)
 * - output is coalesced for 2s in each monitor's ring buffer; only `match`, exit/timeout or
 *   `wake: true` emits a compact custom wake, while passive output stays out of the session
 * - a run that settles with monitors running gets an info notice naming what each is armed to wake on,
 *   unless something at the prompt already counts them (`pi-harness:tasks:v1:shown`)
 * - every child dies on `session_shutdown`, which pi fires for quit AND for /new, /resume, /fork
 *   and /reload (a reload replaces the extension runtime, so a monitor could not be reattached
 *   anyway). A SIGKILLed pi leaves pidfiles; the next session sweeps only dead owners' files
 * - plan mode: only `monitor_read` carries `readOnlyHint`, so `@nredd/pi-plan-mode` admits just
 *   that. `monitor_start` runs arbitrary argv and goes through the normal `tool_call` guards
 */

import { isAbsolute } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { isChildSession, registerChildIdentity } from "../child.ts";
import type { KitConfig } from "../config.ts";
import {
	TASKS_CHANGED_EVENT,
	TASKS_QUERY_EVENT,
	TASKS_SHOWN_EVENT,
	type TasksChangedPayload,
	WAKEUP_ENQUEUE_EVENT,
	type WakeupNotice,
} from "../contracts.ts";
import { notify, report } from "../report.ts";
import { sessionEnv } from "../session-env.ts";
import { coordination } from "../shared.ts";
import { type ManagerOptions, MonitorError, MonitorManager, snapshotParams } from "./manager.ts";
import { formatDuration, formatPendingMonitors } from "./messages.ts";
import { boundTail } from "./output.ts";
import { ensureRoot, rootDir, sessionDirName, sweepOrphans } from "./pidfiles.ts";
import { createMonitorControls, monitorToTaskSnapshot } from "./snapshot.ts";
import type { MonitorInfo } from "./types.ts";
import { MAX_MONITORS, MAX_TIMEOUT_S, MAX_TODO_LINKS } from "./validate.ts";

export const MESSAGE_TYPE = "session-kit:monitor";
/**
 * Lifecycle on `pi.events`, payload `{ sessionId, id, name, wake, match?, todos? }`: `started` once
 * per running monitor, `stopped` once when it exits, times out, is stopped or its session shuts
 * down. `match` is the wake regex source, `wake` is true when every batch wakes, and `todos` are the
 * todo ids the monitor was started for. Lets other extensions (e.g. todo) tell what is armed to wake
 * the parent, and for which work.
 */
export const MONITOR_STARTED_EVENT = "session-kit:monitor:started";
/** Lifecycle event emitted once when a monitor stops. */
export const MONITOR_STOPPED_EVENT = "session-kit:monitor:stopped";
/** Request cleanup for a `sessionId`; `register` synchronously receives the cleanup promise. */
export const MONITOR_STOP_ALL_EVENT = "session-kit:monitor:stop-all";
/** Synchronous child admission / wake-liveness handshake channel (`@nredd/pi-subagents`). */
export const MONITOR_CHILD_GATE_EVENT = "session-kit:monitor:child-gate";
/** Protocol version for {@link MONITOR_CHILD_GATE_EVENT}. */
export const MONITOR_CHILD_GATE_VERSION = 1;

/** The `pi.events` payload of both lifecycle events; optional keys are absent, not undefined. */
export interface LifecyclePayload {
	sessionId: string;
	id: string;
	name: string;
	wake: boolean;
	match?: string;
	todos?: number[];
}

function lifecyclePayload(sessionId: string, info: MonitorInfo): LifecyclePayload {
	const { id, name, wake, match, todos } = info;
	return { sessionId, id, name, wake, ...(match ? { match } : {}), ...(todos ? { todos } : {}) };
}

const NOT_AVAILABLE = "monitors are not available in this session";

type ChildStartDecision = { ok: true; resolvedArgv: string[] } | { ok: false; reason: string };

function queryChildStart(
	pi: Pick<ExtensionAPI, "events">,
	sessionId: string,
	input: unknown,
	cwd: string,
): ChildStartDecision {
	const replies: unknown[] = [];
	pi.events.emit(MONITOR_CHILD_GATE_EVENT, {
		version: MONITOR_CHILD_GATE_VERSION,
		action: "start",
		sessionId,
		input,
		cwd,
		reply: (answer: unknown) => {
			replies.push(answer);
		},
	});
	if (replies.length === 0) return { ok: false, reason: "child monitor admission is unavailable" };
	if (replies.length > 1) return { ok: false, reason: "ambiguous child monitor admission" };
	const answer = replies[0] as
		| { version?: unknown; admitted?: unknown; reason?: unknown; resolvedArgv?: unknown }
		| undefined;
	if (answer?.version !== MONITOR_CHILD_GATE_VERSION || answer.admitted !== true) {
		const reason = typeof answer?.reason === "string" && answer.reason ? answer.reason : "child monitor command denied";
		return { ok: false, reason };
	}
	const resolvedArgv = answer.resolvedArgv;
	if (
		!Array.isArray(resolvedArgv) ||
		resolvedArgv.length === 0 ||
		resolvedArgv.some((part) => typeof part !== "string" || part.includes("\0")) ||
		!isAbsolute(resolvedArgv[0])
	) {
		return { ok: false, reason: "child monitor admission missing resolved argv" };
	}
	return { ok: true, resolvedArgv: [...resolvedArgv] };
}

/** Query the subagent host gate to verify whether a child session is still permitted to emit wakeups. */
export function isChildWakeAllowed(pi: Pick<ExtensionAPI, "events">, sessionId: string): boolean {
	const replies: unknown[] = [];
	pi.events.emit(MONITOR_CHILD_GATE_EVENT, {
		version: MONITOR_CHILD_GATE_VERSION,
		action: "wake",
		sessionId,
		reply: (answer: unknown) => {
			replies.push(answer);
		},
	});
	if (replies.length !== 1) return false;
	const answer = replies[0] as { version?: unknown; allowed?: unknown } | undefined;
	return answer?.version === MONITOR_CHILD_GATE_VERSION && answer.allowed === true;
}

function describeAt(info: MonitorInfo, now: number): string {
	const age = formatDuration((info.endedAt ?? now) - info.startedAt);
	const state =
		info.status === "running"
			? `running ${age}`
			: info.signal
				? `${info.status} (${info.signal}) after ${age}`
				: `${info.status} (code ${info.exitCode ?? "?"}) after ${age}`;
	const extra = [info.match ? `match /${info.match}/` : "", info.wake ? "wake" : ""].filter(Boolean).join(" ");
	return `${info.id} "${info.name}" ${state}, ${info.lines} lines, pid ${info.pid}${extra ? `, ${extra}` : ""}: ${info.argv.join(" ")}`;
}

function text(out: string, details?: unknown, isError = false) {
	return { content: [{ type: "text" as const, text: out }], details, isError };
}

function standalonePayload(sessionId: string, mgr: MonitorManager): TasksChangedPayload {
	return {
		version: 1,
		sessionId,
		tasks: mgr.list().map(monitorToTaskSnapshot),
		getControls: (taskId: string) => createMonitorControls(mgr, taskId),
	};
}

export function register(
	pi: ExtensionAPI,
	_config: KitConfig,
	monitorRoot?: string,
	runtime: Pick<ManagerOptions, "clock" | "spawnMonitor"> = {},
): void {
	registerChildIdentity(pi);
	const shared = coordination(pi);
	const now = (): number => runtime.clock?.now() ?? Date.now();
	const describe = (info: MonitorInfo): string => describeAt(info, now());
	let manager: MonitorManager | undefined;
	// Monitors announced as started and not yet as stopped, by id, for the session `announcedFor`.
	const announced = new Map<string, LifecyclePayload>();
	let announcedFor = "";
	const announce = (running: readonly MonitorInfo[]): void => {
		const live = new Set(running.map((info) => info.id));
		for (const [id, payload] of announced) {
			if (live.has(id)) continue;
			announced.delete(id);
			pi.events.emit(MONITOR_STOPPED_EVENT, payload);
		}
		for (const info of running) {
			if (announced.has(info.id)) continue;
			const payload = lifecyclePayload(announcedFor, info);
			announced.set(info.id, payload);
			pi.events.emit(MONITOR_STARTED_EVENT, payload);
		}
	};

	const publishMonitors = (): void => {
		if (shared.publishTasks) {
			shared.publishTasks();
		} else if (manager && announcedFor) {
			pi.events.emit(TASKS_CHANGED_EVENT, standalonePayload(announcedFor, manager));
		}
	};

	const teardown = async (): Promise<void> => {
		const old = manager;
		manager = undefined;
		shared.pendingMonitorManager = undefined;
		shared.attachMonitorManager?.(undefined);
		await old?.dispose();
		announce([]);
	};

	pi.on("session_start", async (_event, ctx: ExtensionContext) => {
		await teardown();
		const child = isChildSession(pi);
		const sessionId = ctx.sessionManager.getSessionId();
		const root = monitorRoot ?? rootDir();
		try {
			ensureRoot(root);
		} catch (error) {
			if (!child) ctx.ui.notify(`/monitor: cannot create ${root}: ${(error as Error).message}`, "warning");
			return;
		}
		const m: MonitorManager = new MonitorManager({
			...runtime,
			sessionId,
			root,
			// The manager sends only wakes (match, `wake`, exit, timeout); passive output stays in its ring.
			// Child runs must still be live (`isChildWakeAllowed`) so post-settle exits cannot start orphan turns.
			// Emit notify-only on `pi-harness:wakeup:v1:enqueue` (no `handled`) so matching `schedule`
			// `timerCondition` waits cancel early while `session-kit:monitor` retains its `customType` and
			// `details` for `watchdog` `monitorMatch` observation.
			send: (message) => {
				if (child && !isChildWakeAllowed(pi, sessionId)) return;
				const notice: WakeupNotice = {
					version: 1,
					sessionId,
					senderId: message.details.id,
					kind: "monitor",
					timestamp: now(),
					content: message.text,
				};
				pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice });
				pi.sendMessage(
					{ customType: MESSAGE_TYPE, content: message.text, display: false, details: message.details },
					{ triggerTurn: true, deliverAs: "followUp" },
				);
			},
			onChange: () => {
				announce(m.running());
				publishMonitors();
			},
		});
		announcedFor = sessionId;
		manager = m;
		shared.pendingMonitorManager = m;
		if (shared.attachMonitorManager) shared.attachMonitorManager(m);
		else publishMonitors();
		if (child) return;
		// Fire and forget: never delay startup on the sweep, and never let it throw into pi.
		sweepOrphans(root, sessionDirName(sessionId, process.pid))
			.then((result) => {
				if (result.failed.length)
					ctx.ui.notify(`/monitor: retained uncertain or busy orphan records: ${result.failed.join(", ")}`, "warning");
			})
			.catch((error: unknown) => ctx.ui.notify(`/monitor: orphan cleanup failed: ${String(error)}`, "warning"));
	});

	pi.on("session_shutdown", teardown);

	// Answer task queries directly when `monitor` runs without the `tasks` module.
	pi.events.on(TASKS_QUERY_EVENT, (raw) => {
		if (shared.attachMonitorManager || !manager || !announcedFor || typeof raw !== "object" || raw === null) return;
		const query = raw as { version?: unknown; sessionId?: unknown; reply?: unknown };
		if (query.version !== 1 || typeof query.reply !== "function") return;
		if (query.sessionId !== undefined && query.sessionId !== announcedFor) return;
		(query.reply as (state: TasksChangedPayload | undefined) => void)(standalonePayload(announcedFor, manager));
	});

	// Subagent child settle teardown (#1727): stops all running monitors in `sessionId` directly
	// through the manager (keeping completed output readable on `@handle` resume and bypassing
	// tool-call gates during abort or turn-cap teardown).
	pi.events.on(MONITOR_STOP_ALL_EVENT, (raw) => {
		if (!manager || !raw || typeof raw !== "object") return;
		const { sessionId, register: registerWork } = raw as { sessionId?: unknown; register?: unknown };
		if (sessionId !== announcedFor || typeof registerWork !== "function") return;
		(registerWork as (work: Promise<unknown>) => void)(manager.stopAll());
	});

	// A root run that settles with monitors running has not finished its work: say what is armed to wake
	// the parent, instead of leaving a quiet prompt, unless something at the prompt already counts them.
	// Child runs drain their own monitors internally.
	pi.on("agent_settled", (_event, ctx) => {
		if (isChildSession(pi)) return;
		const message = formatPendingMonitors(manager?.running() ?? []);
		if (!message) return;
		let shown = false;
		pi.events.emit(TASKS_SHOWN_EVENT, {
			version: 1,
			shown: () => {
				shown = true;
			},
		});
		if (!shown) notify(ctx, message, "info");
	});

	pi.registerTool({
		name: "monitor_start",
		label: "Monitor start",
		description:
			"Start a long-running background process (log tail, watcher, poller) and get its output as it appears. " +
			'argv is spawned directly with no shell; use ["sh","-c","..."] explicitly for pipes. ' +
			"Output lines are retained in the monitor buffer and read with monitor_read. You are woken only when a line " +
			"matches `match` (JS regex), when the process exits or times out, or on every batch when `wake` is true; " +
			"passive output is not added to the session. Do not use this for commands that finish quickly.",
		promptSnippet: "Start a background process and be woken on matching output or exit",
		parameters: Type.Object({
			argv: Type.Array(Type.String(), { minItems: 1, description: "Command and arguments, no shell" }),
			name: Type.String({ description: "Unique short name, [A-Za-z0-9._-]" }),
			match: Type.Optional(Type.String({ description: "JS regex; a matching line wakes you" })),
			wake: Type.Optional(Type.Boolean({ description: "Wake on every output batch" })),
			todo: Type.Optional(
				Type.Union(
					[
						Type.Integer({ minimum: 1 }),
						Type.Array(Type.Integer({ minimum: 1 }), { minItems: 1, maxItems: MAX_TODO_LINKS }),
					],
					{
						description: "Optional legacy todo id (or ids) associated with this monitor",
					},
				),
			),
			timeout_s: Type.Optional(
				Type.Number({ minimum: 1, maximum: MAX_TIMEOUT_S, description: "Kill after this many seconds (default 3600)" }),
			),
		}),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		async execute(_id, params, _signal, _update, ctx) {
			if (!manager) return text(NOT_AVAILABLE, undefined, true);
			let startParams = snapshotParams(params);
			if (isChildSession(pi)) {
				const decision = queryChildStart(pi, announcedFor, startParams, ctx.cwd);
				if (!decision.ok) return text(decision.reason, undefined, true);
				startParams = { ...startParams, argv: decision.resolvedArgv, wake: false, match: undefined };
			}
			try {
				const info = await manager.start(startParams, ctx.cwd, sessionEnv(ctx));
				const how = info.match
					? `wakes on /${info.match}/`
					: info.wake
						? "wakes on every batch"
						: "passive (wakes on exit)";
				return text(
					`started ${info.id} "${info.name}" (pid ${info.pid}); ${how}; killed after ${formatDuration(info.timeoutMs)}. ` +
						`${MAX_MONITORS} monitors max per session.`,
					info,
				);
			} catch (error) {
				if (error instanceof MonitorError) return text(error.message, undefined, true);
				throw error;
			}
		},
	});

	pi.registerTool({
		name: "monitor_read",
		label: "Monitor read",
		description:
			"Read buffered output (last 2000 lines kept) of a monitor by id or name. `since` is a line number: only " +
			"later lines are returned. The result ends with `next since` to pass on the following call.",
		promptSnippet: "Read output of a running or finished background monitor",
		parameters: Type.Object({
			id: Type.String({ description: "Monitor id (m1) or name" }),
			since: Type.Optional(Type.Number({ minimum: 0, description: "Only lines numbered after this" })),
		}),
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		async execute(_id, params) {
			if (!manager) return text(NOT_AVAILABLE, undefined, true);
			const read = manager.read(params.id, params.since);
			if (!read) return text(`no monitor "${params.id}"; /monitor lists them`, undefined, true);
			const { info } = read;
			const head = [describe(info)];
			if (read.missed > 0) head.push(`${read.missed} older lines were evicted from the 2000-line buffer`);
			const body = read.lines.map((l) => `${l.n}: ${l.text}`).join("\n");
			const bounded = await boundTail(body, `${info.id}-read`);
			const tail = `next since: ${read.lastLine}`;
			return text([...head, bounded.text || "(no new output)", tail].join("\n"), {
				...info,
				lastLine: read.lastLine,
				fullOutputPath: bounded.fullOutputPath,
			});
		},
	});

	pi.registerTool({
		name: "monitor_stop",
		label: "Monitor stop",
		description: "Stop a monitor by id or name: SIGTERM to its process group, SIGKILL after 2s.",
		promptSnippet: "Stop a background monitor",
		parameters: Type.Object({ id: Type.String({ description: "Monitor id (m1) or name" }) }),
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
		async execute(_id, params) {
			if (!manager) return text(NOT_AVAILABLE, undefined, true);
			const info = await manager.stop(params.id);
			if (!info) return text(`no monitor "${params.id}"; /monitor lists them`, undefined, true);
			return text(describe(info), info);
		},
	});

	pi.registerCommand("monitor", {
		description: "List background monitors, or `stop <id|name|all>`",
		getArgumentCompletions: (prefix) =>
			["list", "stop all", ...(manager?.running().map((m) => `stop ${m.id}`) ?? [])]
				.filter((c) => c.startsWith(prefix))
				.map((value) => ({ value, label: value })),
		async handler(args, ctx) {
			if (!manager) {
				notify(ctx, `/monitor: ${NOT_AVAILABLE}`, "warning");
				return;
			}
			const [sub = "list", ...rest] = args.trim().split(/\s+/).filter(Boolean);
			const target = rest.join(" ");
			if (sub === "list" && rest.length === 0) {
				const all = manager.list();
				report(pi, ctx, "Monitors", all.length === 0 ? "no monitors" : all.map(describe).join("\n"), "info");
			} else if (sub === "stop" && target === "all") {
				const stopped = await manager.stopAll();
				notify(
					ctx,
					stopped.length === 0 ? "no running monitors" : `stopped ${stopped.map((m) => m.id).join(", ")}`,
					"info",
				);
			} else if (sub === "stop" && target) {
				const info = await manager.stop(target);
				notify(ctx, info ? `stopped ${describe(info)}` : `no monitor "${target}"`, info ? "info" : "error");
			} else {
				notify(ctx, "usage: /monitor [list] | /monitor stop <id|name|all>", "warning");
			}
		},
	});
}

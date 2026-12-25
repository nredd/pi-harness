/**
 * child-monitors.ts — track a child session's running `session-kit` monitors (#1727).
 *
 * `session-kit` announces monitor lifecycle on the child's own `pi.events` bus
 * (`session-kit:monitor:started` / `session-kit:monitor:stopped`) and triggers follow-up
 * turns via `pi.sendMessage({ triggerTurn: true })`. Because a subagent run otherwise settles
 * as soon as `session.prompt(...)` resolves, this tracker lets `drainBackgroundWakes` keep the
 * child run open while any monitor is running or its follow-up wake turn is active, and stops
 * leftover monitors when the run finishes (settle, abort, turn cap or error) so retained
 * in-memory sessions cannot leak background processes or run unseen turns later.
 */

import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession, AgentSessionEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { abortable } from "./abortable.ts";

/** Mirrors `MONITOR_STARTED_EVENT` / `MONITOR_STOPPED_EVENT` / `MONITOR_STOP_ALL_EVENT` in `@nredd/pi-session-kit`. */
export const CHILD_MONITOR_STARTED_EVENT = "session-kit:monitor:started";
/** Mirror the session-kit monitor stopped event. */
export const CHILD_MONITOR_STOPPED_EVENT = "session-kit:monitor:stopped";
/** Mirror the session-kit session-scoped cleanup request. */
export const CHILD_MONITOR_STOP_ALL_EVENT = "session-kit:monitor:stop-all";
/** Synchronous child admission and wake-liveness handshake channel (`MONITOR_CHILD_GATE_EVENT`). */
export const CHILD_MONITOR_GATE_EVENT = "session-kit:monitor:child-gate";
/** Protocol version for {@link CHILD_MONITOR_GATE_EVENT}. */
export const CHILD_MONITOR_GATE_VERSION = 1;
/** Finite maximum timeout (1 hour) for child `monitor_start` checks. */
export const CHILD_MONITOR_MAX_TIMEOUT_S = 3600;
/** Trusted system directories searched when resolving an approved executable without `$PATH`. */
export const TRUSTED_EXECUTABLE_DIRS = ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"] as const;
/** Repo-owned fixed allowlist of exact local checks permitted in eligible child sessions. */
export const APPROVED_CHILD_MONITOR_CHECKS = [{ executable: "make", args: ["check"] }] as const;

/** Options controlling whether a child `monitor_start` call is admitted. */
export interface ChildMonitorAdmissionOptions {
	liveRun: boolean;
	planning: boolean;
	authorizedCwd: string | undefined;
	callCwd: string | undefined;
	resolveExecutable?: (name: string) => string | undefined;
}

/** Result of evaluating a child `monitor_start` request. */
export type ChildMonitorStartDecision = { ok: true; resolvedArgv: readonly string[] } | { ok: false; reason: string };

/** Resolve `path` via `realpathSync`, returning `undefined` when missing or invalid. */
export function canonicalPath(path: string | undefined): string | undefined {
	if (!path) return undefined;
	try {
		return realpathSync(path);
	} catch {
		return undefined;
	}
}

/**
 * Resolve `name` inside trusted system directories only (never `cwd` or untrusted `$PATH`),
 * preserving the trusted entry's name for multicall shims and symlinks.
 */
export function resolveTrustedExecutable(
	name: string,
	searchDirs: readonly string[] = TRUSTED_EXECUTABLE_DIRS,
): string | undefined {
	for (const dir of searchDirs) {
		const candidate = join(dir, name);
		try {
			if (!statSync(candidate).isFile()) continue;
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// Try the next trusted directory.
		}
	}
	return undefined;
}

/**
 * Fail-closed admission for child `monitor_start`: requires a live run, non-Plan mode,
 * exit-only finite parameters (`wake` unset/false, no `match`, `timeout_s <= 3600`),
 * exact canonical worktree match, and an exact approved command grant (`make check`).
 */
export function evaluateChildMonitorStart(
	input: unknown,
	opts: ChildMonitorAdmissionOptions,
): ChildMonitorStartDecision {
	if (!opts.liveRun) {
		return { ok: false, reason: "Child monitor start denied: subagent run is not active." };
	}
	if (opts.planning) {
		return { ok: false, reason: "Plan mode blocks 'monitor_start' in subagents." };
	}
	if (typeof input !== "object" || input === null || Array.isArray(input)) {
		return { ok: false, reason: "Child monitor start denied: invalid parameters." };
	}
	const { argv, match, wake, timeout_s } = input as Record<string, unknown>;
	if (wake !== undefined && wake !== false) {
		return { ok: false, reason: "Child monitors are exit-only: wake must be omitted or false." };
	}
	if (match !== undefined) {
		return { ok: false, reason: "Child monitors are exit-only: match is not allowed." };
	}
	if (
		timeout_s !== undefined &&
		(typeof timeout_s !== "number" ||
			!Number.isFinite(timeout_s) ||
			timeout_s < 1 ||
			timeout_s > CHILD_MONITOR_MAX_TIMEOUT_S)
	) {
		return {
			ok: false,
			reason: `Child monitors require timeout_s between 1 and ${CHILD_MONITOR_MAX_TIMEOUT_S}.`,
		};
	}
	const authReal = canonicalPath(opts.authorizedCwd);
	const callReal = canonicalPath(opts.callCwd);
	if (!authReal || !callReal || authReal !== callReal) {
		return { ok: false, reason: "Child monitor start denied: working directory is outside the authorized worktree." };
	}
	if (
		!Array.isArray(argv) ||
		argv.length === 0 ||
		argv.some((part) => typeof part !== "string" || part.includes("\0"))
	) {
		return { ok: false, reason: "Child monitor start denied: argv must be a non-empty string array without NUL." };
	}
	const resolveExec = opts.resolveExecutable ?? resolveTrustedExecutable;
	for (const check of APPROVED_CHILD_MONITOR_CHECKS) {
		if (argv.length !== check.args.length + 1) continue;
		if (!check.args.every((arg, index) => argv[index + 1] === arg)) continue;
		const resolved = resolveExec(check.executable);
		if (!resolved) continue;
		const cmd = argv[0] as string;
		if (cmd === check.executable || cmd === resolved) {
			return { ok: true, resolvedArgv: [resolved, ...check.args] };
		}
	}
	return {
		ok: false,
		reason: "Child monitor start denied: only approved exact local checks (`make check`) are permitted.",
	};
}

/** Track and clean up monitors owned by one child session. */
export interface ChildMonitorState {
	/** Whether this child session currently owns a running monitor or pending wake turn. */
	hasActive(): boolean;
	/** Mark the start of a live run/resume with its authorized worktree and Plan state. */
	beginRun(opts: { authorizedCwd?: string; isPlanning: () => boolean }): void;
	/** Synchronously revoke live-run wake/start authority before stopping owned monitors. */
	endRun(): void;
	/** Bind the underlying `AgentSession` so wake delivery tracks turn startup and settlement. */
	bindSession(session: Pick<AgentSession, "isStreaming" | "subscribe">): void;
	/** Evaluate monitor tool admission at the subagent execution boundary. */
	admitToolCall(toolName: string, input: unknown, callCwd: string | undefined): string | undefined;
	/** Wait until a monitor stops, the session starts or finishes a monitor-triggered run, or `signal` aborts. */
	waitForEvent(session: Pick<AgentSession, "subscribe">, signal?: AbortSignal): Promise<void>;
	/** Stop every tracked running or starting monitor in this child session before the run settles. */
	stopActive(): Promise<void>;
}

interface MonitorTracker extends ChildMonitorState {
	bind(ext: Pick<ExtensionAPI, "events">): void;
	/** Whether a run or resume is under way, waits between its turns included. */
	isLive(): boolean;
	setSessionId(sessionId: string | undefined): void;
}

const trackers = new WeakMap<object, ChildMonitorState>();

/** Create a per-child monitor tracker; attach its `bind` hook inside the inline scope extension. */
export function createChildMonitorTracker(): MonitorTracker {
	const active = new Set<string>();
	const waiters = new Set<() => void>();
	let expectedSessionId: string | undefined;
	let events: ExtensionAPI["events"] | undefined;
	let liveRun = false;
	let startAttempted = false;
	let pendingWake = false;
	let wakeSawStreaming = false;
	let authorizedCwd: string | undefined;
	let isPlanning: (() => boolean) | undefined;
	let sessionRef: Pick<AgentSession, "isStreaming" | "subscribe"> | undefined;
	let sessionUnsub: (() => void) | undefined;

	const notify = (): void => {
		for (const wake of [...waiters]) {
			waiters.delete(wake);
			wake();
		}
	};

	const matchesSession = (sessionId: unknown): sessionId is string =>
		typeof sessionId === "string" && (expectedSessionId === undefined || sessionId === expectedSessionId);

	return {
		bind(ext) {
			if (!ext.events) return;
			events = ext.events;
			ext.events.on(CHILD_MONITOR_STARTED_EVENT, (raw) => {
				if (!raw || typeof raw !== "object") return;
				const { sessionId, id } = raw as { sessionId?: unknown; id?: unknown };
				if (!matchesSession(sessionId) || typeof id !== "string" || !id) return;
				if (expectedSessionId === undefined) expectedSessionId = sessionId;
				active.add(id);
				notify();
			});
			ext.events.on(CHILD_MONITOR_STOPPED_EVENT, (raw) => {
				if (!raw || typeof raw !== "object") return;
				const { sessionId, id } = raw as { sessionId?: unknown; id?: unknown };
				if (!matchesSession(sessionId) || typeof id !== "string" || !id) return;
				if (pendingWake && sessionRef?.isStreaming) wakeSawStreaming = true;
				if (active.delete(id)) notify();
			});
			ext.events.on(CHILD_MONITOR_GATE_EVENT, (raw) => {
				if (!raw || typeof raw !== "object") return;
				const msg = raw as {
					version?: unknown;
					action?: unknown;
					sessionId?: unknown;
					input?: unknown;
					cwd?: unknown;
					reply?: unknown;
				};
				if (msg.version !== CHILD_MONITOR_GATE_VERSION || typeof msg.reply !== "function") return;
				const reply = msg.reply as (answer: unknown) => void;
				if (msg.action === "wake") {
					const allowed = liveRun && expectedSessionId !== undefined && msg.sessionId === expectedSessionId;
					if (allowed && sessionRef) {
						pendingWake = true;
						wakeSawStreaming = sessionRef.isStreaming;
						notify();
					}
					reply({ version: CHILD_MONITOR_GATE_VERSION, allowed });
					return;
				}
				if (msg.action !== "start") return;
				if (expectedSessionId === undefined || msg.sessionId !== expectedSessionId) {
					reply({
						version: CHILD_MONITOR_GATE_VERSION,
						admitted: false,
						reason: "Child monitor start denied: session mismatch.",
					});
					return;
				}
				const decision = evaluateChildMonitorStart(msg.input, {
					liveRun,
					planning: isPlanning?.() === true,
					authorizedCwd,
					callCwd: typeof msg.cwd === "string" ? msg.cwd : undefined,
				});
				if (decision.ok) {
					startAttempted = true;
					reply({
						version: CHILD_MONITOR_GATE_VERSION,
						admitted: true,
						resolvedArgv: [...decision.resolvedArgv],
					});
				} else {
					reply({ version: CHILD_MONITOR_GATE_VERSION, admitted: false, reason: decision.reason });
				}
			});
		},
		isLive() {
			return liveRun;
		},
		setSessionId(sessionId) {
			if (sessionId !== undefined) expectedSessionId = sessionId;
		},
		beginRun(opts) {
			liveRun = true;
			pendingWake = false;
			wakeSawStreaming = false;
			if (opts.authorizedCwd !== undefined) authorizedCwd = opts.authorizedCwd;
			isPlanning = opts.isPlanning;
		},
		endRun() {
			liveRun = false;
			pendingWake = false;
			wakeSawStreaming = false;
			notify();
		},
		bindSession(session) {
			sessionRef = session;
			sessionUnsub?.();
			sessionUnsub = session.subscribe((event) => {
				if (!pendingWake) return;
				if (event.type === "agent_start" || event.type === "turn_start") {
					pendingWake = false;
					wakeSawStreaming = false;
					notify();
					return;
				}
				if (event.type === "agent_settled" && (wakeSawStreaming || session.isStreaming)) {
					pendingWake = false;
					wakeSawStreaming = false;
					notify();
				}
			});
		},
		admitToolCall(toolName, input, callCwd) {
			if (toolName === "monitor_start") {
				const decision = evaluateChildMonitorStart(input, {
					liveRun,
					planning: isPlanning?.() === true,
					authorizedCwd,
					callCwd,
				});
				return decision.ok ? undefined : decision.reason;
			}
			if (toolName === "monitor_stop" && isPlanning?.() === true) {
				return "Plan mode blocks 'monitor_stop' in subagents.";
			}
			return undefined;
		},
		hasActive() {
			return active.size > 0 || pendingWake;
		},
		async waitForEvent(session, signal) {
			const cleanup: (() => void)[] = [];
			const changed = new Promise<void>((resolve) => {
				waiters.add(resolve);
				const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
					if (
						event.type === "agent_start" ||
						event.type === "turn_start" ||
						event.type === "agent_settled" ||
						event.type === "turn_end"
					) {
						waiters.delete(resolve);
						resolve();
					}
				});
				cleanup.push(() => {
					waiters.delete(resolve);
					unsubscribe();
				});
			});
			try {
				await abortable(changed, signal);
			} catch {
				// Signal abort ends the wait cleanly; caller checks `mayFollowUp`.
			} finally {
				for (const fn of cleanup) fn();
			}
		},
		async stopActive() {
			const shouldStop = active.size > 0 || startAttempted;
			active.clear();
			startAttempted = false;
			notify();
			if (!shouldStop || !events || expectedSessionId === undefined) return;
			const pending: Promise<unknown>[] = [];
			events.emit(CHILD_MONITOR_STOP_ALL_EVENT, {
				sessionId: expectedSessionId,
				register: (work: Promise<unknown>) => {
					pending.push(work);
				},
			});
			await Promise.all(pending);
		},
	};
}

/** Associate `tracker` with a bound `AgentSession` so `runAgent` and `resumeAgent` share it. */
export function attachChildMonitors(session: AgentSession, tracker: ChildMonitorState): void {
	tracker.bindSession(session);
	trackers.set(session, tracker);
}

/** Retrieve the monitor tracker attached to `session`, if any. */
export function getChildMonitors(session: object): ChildMonitorState | undefined {
	return trackers.get(session);
}

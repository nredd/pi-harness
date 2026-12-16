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

import type { AgentSession, AgentSessionEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { abortable } from "./abortable.ts";

/** Mirrors `MONITOR_STARTED_EVENT` / `MONITOR_STOPPED_EVENT` / `MONITOR_STOP_ALL_EVENT` in `@nredd/pi-session-kit`. */
export const CHILD_MONITOR_STARTED_EVENT = "session-kit:monitor:started";
export const CHILD_MONITOR_STOPPED_EVENT = "session-kit:monitor:stopped";
export const CHILD_MONITOR_STOP_ALL_EVENT = "session-kit:monitor:stop-all";

export interface ChildMonitorState {
	/** Whether this child session currently owns a running monitor. */
	hasActive(): boolean;
	/** Wait until a monitor stops, the session starts or finishes a monitor-triggered run, or `signal` aborts. */
	waitForEvent(session: Pick<AgentSession, "subscribe">, signal?: AbortSignal): Promise<void>;
	/** Stop every tracked running monitor in this child session before the run settles. */
	stopActive(): Promise<void>;
}

interface MonitorTracker extends ChildMonitorState {
	bind(ext: Pick<ExtensionAPI, "events">): void;
	setSessionId(sessionId: string | undefined): void;
}

const trackers = new WeakMap<object, ChildMonitorState>();

/** Create a per-child monitor tracker; attach its `bind` hook inside the inline scope extension. */
export function createChildMonitorTracker(): MonitorTracker {
	const active = new Set<string>();
	const waiters = new Set<() => void>();
	let expectedSessionId: string | undefined;
	let events: ExtensionAPI["events"] | undefined;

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
				if (active.delete(id)) notify();
			});
		},
		setSessionId(sessionId) {
			if (sessionId !== undefined) expectedSessionId = sessionId;
		},
		hasActive() {
			return active.size > 0;
		},
		async waitForEvent(session, signal) {
			const cleanup: (() => void)[] = [];
			const changed = new Promise<void>((resolve) => {
				waiters.add(resolve);
				const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
					if (event.type === "agent_start" || event.type === "agent_settled" || event.type === "turn_end") {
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
			const hadActive = active.size > 0;
			active.clear();
			notify();
			if (!hadActive || !events || expectedSessionId === undefined) return;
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
	trackers.set(session, tracker);
}

/** Retrieve the monitor tracker attached to `session`, if any. */
export function getChildMonitors(session: object): ChildMonitorState | undefined {
	return trackers.get(session);
}

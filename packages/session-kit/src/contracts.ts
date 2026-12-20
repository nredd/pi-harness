/**
 * Frozen cross-package `pi.events` contracts shared across `@nredd/pi-harness` packages.
 *
 * Every query treats zero listeners as `undefined` / no-op so standalone package tests and
 * external consumers never require sibling extensions to be loaded.
 */

/** Step lifecycle status reported by the steps tracker. */
export type StepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

/** One tracked step item in a session. */
export interface StepItem {
	title: string;
	status: StepStatus;
}

/** Snapshot returned by `pi-harness:steps:v1:query`. */
export interface StepsSnapshot {
	version: 1;
	sessionId: string;
	steps: readonly StepItem[];
	updatedAt: number;
}

/** Event channel for querying the current session's step snapshot. */
export const STEPS_QUERY_EVENT = "pi-harness:steps:v1:query";

/**
 * Question the deferred-context engine asks on each synchronize: which tools is their own
 * extension keeping inactive? An owner adds the name to `names` while it withholds the tool.
 */
export interface WithheldToolsQuery {
	version: 1;
	names: Set<string>;
}

/** Event channel for the deferred-context engine's withheld-tools question. */
export const WITHHELD_TOOLS_CHANNEL = "pi-harness:deferred-tools:v1:withheld";

/** Task category exposed through the unified task snapshot contract. */
export type ExternalTaskKind = "command" | "monitor" | "schedule";

/** Lifecycle status of an external task. */
export type ExternalTaskStatus = "running" | "matched" | "completed" | "failed" | "stopped";

/** Snapshot of one background command, monitor, or schedule task. */
export interface ExternalTaskSnapshot {
	id: string;
	kind: ExternalTaskKind;
	title: string;
	status: ExternalTaskStatus;
	isDaemon?: boolean;
	hasPty?: boolean;
	startedAt: number;
	endedAt?: number;
	summary: string;
	stats?: string;
	todoTitles?: readonly string[];
}

/** Interactive controls for reading output, sending stdin, or stopping a task. */
export interface ExternalTaskControls {
	readOutput: (maxLines?: number) => { lines: readonly string[]; status: ExternalTaskStatus; summary: string };
	sendInput?: (data: string) => Promise<void> | void;
	stop: () => Promise<void> | void;
}

/** Payload emitted on `pi-harness:tasks:v1:changed` and returned by `pi-harness:tasks:v1:query`. */
export interface TasksChangedPayload {
	version: 1;
	sessionId: string;
	tasks: readonly ExternalTaskSnapshot[];
	getControls: (taskId: string) => ExternalTaskControls | undefined;
}

/** Event emitted whenever the session's task list or task states change. */
export const TASKS_CHANGED_EVENT = "pi-harness:tasks:v1:changed";

/** Query event answered synchronously with the session's current task snapshot. */
export const TASKS_QUERY_EVENT = "pi-harness:tasks:v1:query";

/** Structured reactive wakeup notice delivered through the unified wakeup outbox. */
export interface WakeupNotice {
	version: 1;
	sessionId: string;
	senderId: string;
	kind: "command" | "monitor" | "schedule" | "subagent";
	priority?: "normal" | "high";
	timestamp: number;
	content: string;
}

/** Event listened to by the unified wakeup outbox. */
export const WAKEUP_ENQUEUE_EVENT = "pi-harness:wakeup:v1:enqueue";

/** Existing Plan Mode state-query handshake channel. */
export const PLAN_MODE_STATE_QUERY_EVENT = "pi-plan-mode:state-query";

/** Plan Mode overview snapshot query channel. */
export const PLAN_MODE_STATE_SNAPSHOT_EVENT = "pi-plan-mode:state-snapshot";

/** Snapshot returned by `pi-plan-mode:state-snapshot`. */
export interface PlanModeStateOverview {
	active: boolean;
	mode: "off" | "manual" | "auto";
	phase: "idle" | "planning" | "executing" | "review";
	planTitle?: string;
	plan?: string;
	replanTriggers?: readonly string[];
}

/** Event channel requesting an interactive TUI view to open for steps or tasks. */
export const UI_OPEN_EVENT = "pi-harness:ui:v1:open";

/** Payload emitted on `pi-harness:ui:v1:open`. */
export interface UiOpenPayload {
	version: 1;
	sessionId?: string;
	target: "steps" | "task" | "tasks";
	taskId?: string;
	handled?: () => void;
}

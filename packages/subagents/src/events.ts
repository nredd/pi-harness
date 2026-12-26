/**
 * events.ts -- the top-level lifecycle channels this extension emits and listens on `pi.events`.
 * `pi-todo` redeclares them (either package installs without the other);
 * todo’s `channels.test.ts` pins the two sets together.
 */

export const SUBAGENT_CREATED_EVENT = "subagents:created";
export const SUBAGENT_STARTED_EVENT = "subagents:started";
export const SUBAGENT_COMPLETED_EVENT = "subagents:completed";
export const SUBAGENT_FAILED_EVENT = "subagents:failed";
/** Asks this extension to re-announce every running background agent that survived a session switch. */
export const SUBAGENT_ANNOUNCE_SURVIVORS_EVENT = "subagents:announce_survivors";
/** A background agent still running for a different session than the one that asked. */
export const SUBAGENT_OTHER_SESSION_SURVIVOR_EVENT = "subagents:other_session_survivor";

/** Channel emitted when the active steps checklist changes. */
export const STEPS_CHANGED_EVENT = "pi-harness:steps:v1:changed";
/** Channel queried to fetch the current steps snapshot. */
export const STEPS_QUERY_EVENT = "pi-harness:steps:v1:query";
/** Channel emitted when the external task roster changes. */
export const TASKS_CHANGED_EVENT = "pi-harness:tasks:v1:changed";
/** Channel queried to fetch the current external tasks snapshot. */
export const TASKS_QUERY_EVENT = "pi-harness:tasks:v1:query";
/** Channel asked with `{ version: 1, shown }` when a run settles with tasks running. Call `shown` if they are on screen. */
export const TASKS_SHOWN_EVENT = "pi-harness:tasks:v1:shown";
/** Channel emitted to hand a completion wakeup notice to session-kit. */
export const WAKEUP_ENQUEUE_EVENT = "pi-harness:wakeup:v1:enqueue";
/** Channel queried by compact-tools for the custom entry types that draw a row. */
export const ENTRY_RENDERERS_QUERY_EVENT = "pi-harness:entry-renderers:v1:query";
/** Payload of {@link ENTRY_RENDERERS_QUERY_EVENT}. Call `register` synchronously. */
export interface EntryRenderersQuery {
	version: 1;
	register: (customType: string, visible: (data: unknown) => boolean) => void;
	/** Optional live predicate reporting whether compact-tools grouping is currently enabled. */
	isGroupingEnabled?: () => boolean;
}

/** Narrow an untrusted bus payload to the entry-renderers query. */
export function isEntryRenderersQuery(value: unknown): value is EntryRenderersQuery {
	if (typeof value !== "object" || value === null) return false;
	const query = value as Partial<Record<keyof EntryRenderersQuery, unknown>>;
	return (
		query.version === 1 &&
		typeof query.register === "function" &&
		(query.isGroupingEnabled === undefined || typeof query.isGroupingEnabled === "function")
	);
}

/**
 * Channel queried by compact-tools to discover custom-rendered tools whose quiet rows can join a
 * painted activity block. Copied verbatim per package to preserve package independence.
 */
export const BLOCK_ROWS_QUERY_EVENT = "pi-harness:block-rows:v1:query";

/** Context passed to a block-row tool's `joinable` predicate, live or during history replay. */
export interface BlockRowJoinContext {
	toolName: string;
	toolCallId?: string;
	args?: unknown;
	isError: boolean;
	isPartial?: boolean;
	expanded?: boolean;
	result?: { content?: readonly unknown[]; details?: unknown };
	state?: unknown;
}

/** Predicate returning `true` only while the tool's row is quiet and may join a block. */
export type BlockRowJoinable = (context: BlockRowJoinContext) => boolean;

/** Payload emitted on {@link BLOCK_ROWS_QUERY_EVENT}. */
export interface BlockRowsQuery {
	version: 1;
	register(toolName: string, joinable: BlockRowJoinable): void;
}

/** Narrow an untrusted bus payload to the v1 {@link BlockRowsQuery}. */
export function isBlockRowsQuery(value: unknown): value is BlockRowsQuery {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Partial<BlockRowsQuery>;
	return candidate.version === 1 && typeof candidate.register === "function";
}

/** Channel emitted to request opening a Fleet Deck overlay or focusing the task drawer. */
export const UI_OPEN_EVENT = "pi-harness:ui:v1:open";

/** Lifecycle status of one step in the active checklist. */
export type StepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

/** One step entry in the checklist snapshot. */
export interface StepItem {
	title: string;
	status: StepStatus;
}

/** Session-scoped snapshot of steps emitted on `pi-harness:steps:v1:changed`. */
export interface StepsSnapshot {
	version: 1;
	sessionId: string;
	steps: readonly StepItem[];
	updatedAt: number;
}

/** Query payload for `pi-harness:steps:v1:query`. */
export interface StepsQueryPayload {
	version: 1;
	sessionId?: string;
	reply: (snapshot: StepsSnapshot | undefined) => void;
}

/** Category of an external task reported by session-kit. */
export type ExternalTaskKind = "command" | "monitor" | "schedule";

/** Lifecycle status of an external task reported by session-kit. */
export type ExternalTaskStatus = "running" | "matched" | "completed" | "failed" | "stopped";

/** Immutable snapshot of one external task. */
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

/** Live inspection and control handle for an external task. */
export interface ExternalTaskControls {
	readOutput: (maxLines?: number) => { lines: readonly string[]; status: ExternalTaskStatus; summary: string };
	sendInput?: (data: string) => Promise<void> | void;
	stop: () => Promise<void> | void;
}

/** Session-scoped payload emitted on `pi-harness:tasks:v1:changed`. */
export interface TasksChangedPayload {
	version: 1;
	sessionId: string;
	tasks: readonly ExternalTaskSnapshot[];
	getControls: (taskId: string) => ExternalTaskControls | undefined;
}

/** Query payload for `pi-harness:tasks:v1:query`. */
export interface TasksQueryPayload {
	version: 1;
	sessionId?: string;
	reply: (state: TasksChangedPayload | undefined) => void;
}

/** Structured wakeup notice emitted on `pi-harness:wakeup:v1:enqueue`. */
export interface WakeupNotice {
	version: 1;
	sessionId: string;
	senderId: string;
	kind: "command" | "monitor" | "schedule" | "subagent";
	priority?: "normal" | "high";
	timestamp: number;
	content: string;
}

/** Envelope emitted on `pi-harness:wakeup:v1:enqueue`. */
export interface WakeupEnqueuePayload {
	notice: WakeupNotice;
	handled?: () => void;
}

/** Target surface requested on `pi-harness:ui:v1:open`. */
export type UiOpenTarget = "steps" | "task" | "tasks";

/** Payload emitted on `pi-harness:ui:v1:open` to open a Fleet Deck overlay or focus tasks. */
export interface UiOpenPayload {
	version: 1;
	sessionId?: string;
	target: UiOpenTarget;
	taskId?: string;
	handled?: () => void;
}

/** Return whether an external task status represents a still-live task (running or matched). */
export function isLiveExternalTaskStatus(status: ExternalTaskStatus): boolean {
	return status === "running" || status === "matched";
}

/** Validate an incoming `pi-harness:steps:v1` payload at the event-bus boundary. */
export function isStepsSnapshot(value: unknown): value is StepsSnapshot {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Partial<StepsSnapshot>;
	return candidate.version === 1 && typeof candidate.sessionId === "string" && Array.isArray(candidate.steps);
}

/** Validate an incoming `pi-harness:tasks:v1` payload at the event-bus boundary. */
export function isTasksChangedPayload(value: unknown): value is TasksChangedPayload {
	if (!value || typeof value !== "object") return false;
	const candidate = value as Partial<TasksChangedPayload>;
	return (
		candidate.version === 1 &&
		typeof candidate.sessionId === "string" &&
		Array.isArray(candidate.tasks) &&
		typeof candidate.getControls === "function"
	);
}

/** Validate an incoming `pi-harness:ui:v1:open` payload at the event-bus boundary. */
export function isUiOpenPayload(raw: unknown): raw is UiOpenPayload {
	if (!raw || typeof raw !== "object") return false;
	const candidate = raw as Partial<UiOpenPayload>;
	if (candidate.version !== 1) return false;
	if (candidate.target !== "steps" && candidate.target !== "task" && candidate.target !== "tasks") return false;
	if (candidate.sessionId !== undefined && typeof candidate.sessionId !== "string") return false;
	if (candidate.taskId !== undefined && typeof candidate.taskId !== "string") return false;
	if (candidate.handled !== undefined && typeof candidate.handled !== "function") return false;
	return true;
}

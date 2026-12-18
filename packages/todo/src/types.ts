import { type Static, Type } from "typebox";

/** Lifecycle status of a single step in the checklist. */
export type StepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

/** A single ordered step item in the checklist. */
export interface StepItem {
	/** Concise imperative step title (1..120 characters, trimmed). */
	title: string;
	/** Current step status. */
	status: StepStatus;
}

/** Versioned cross-package snapshot emitted on the Pi event bus. */
export interface StepsSnapshot {
	/** Schema version. */
	version: 1;
	/** Owning Pi session identifier. */
	sessionId: string;
	/** Ordered checklist items. */
	steps: readonly StepItem[];
	/** Epoch milliseconds when this snapshot was produced. */
	updatedAt: number;
}

/** Event-bus payload for querying the current steps snapshot synchronously. */
export interface StepsQueryPayload {
	/** Schema version. */
	version: 1;
	/** Optional target session identifier; defaults to the active session when omitted. */
	sessionId?: string;
	/** Synchronous callback receiving the matching snapshot or `undefined`. */
	reply: (snapshot: StepsSnapshot | undefined) => void;
}

/** External task state returned by `pi-harness:tasks:v1:query` listeners. */
export interface ExternalTasksState {
	/** Schema version. */
	version: 1;
	/** Owning Pi session identifier. */
	sessionId: string;
	/** External tasks with their current status strings. */
	tasks: readonly { status: string }[];
}

/** Event-bus payload for querying external running tasks synchronously. */
export interface TasksQueryPayload {
	/** Schema version. */
	version: 1;
	/** Optional target session identifier. */
	sessionId?: string;
	/** Synchronous callback receiving the external task state or `undefined`. */
	reply: (state: ExternalTasksState | undefined) => void;
}

/** Event-bus payload emitted by `pi-plan-mode` when a plan is approved. */
export interface PlanApprovedPayload {
	/** Schema version. */
	version: 1;
	/** Unique identifier for the approved plan. */
	planId: string;
	/** Full approved Markdown plan body. */
	plan: string;
	/** Target Pi session identifier. */
	sessionId: string;
}

/** Persisted custom session entry payload for `pi-steps-state`. */
export interface StepsStateEntry {
	/** Schema version. */
	version: 1;
	/** Ordered checklist items. */
	steps: readonly StepItem[];
	/** Epoch milliseconds when persisted. */
	updatedAt: number;
	/** Last seeded plan identifier, used for deduplication across replay. */
	planId?: string;
}

/** Details envelope attached to `update_steps` tool results. */
export interface StepsToolDetails {
	/** Snapshot of active steps after the call. */
	steps: readonly StepItem[];
	/** Validation or execution error message when the call was rejected. */
	error?: string;
}

/** Tool name registered with Pi. */
export const TOOL_NAME = "update_steps";

/** Human-readable tool label displayed in Pi UI. */
export const TOOL_LABEL = "Steps";

/** Primary slash command name. */
export const COMMAND_NAME = "steps";

/** Compatibility slash command alias. */
export const COMMAND_ALIAS = "todos";

/** Custom session entry type for persisted declarative steps. */
export const STEPS_STATE_ENTRY_TYPE = "pi-steps-state";

/** Legacy custom session entry type supported for read-only replay. */
export const LEGACY_STATE_ENTRY_TYPE = "rpiv-todo-state";

/** Event emitted whenever a session's steps change or replay. */
export const STEPS_CHANGED_EVENT = "pi-harness:steps:v1:changed";

/** Event listened to for synchronous snapshot queries. */
export const STEPS_QUERY_EVENT = "pi-harness:steps:v1:query";

/** Event emitted to query running external tasks before settle reminders. */
export const TASKS_QUERY_EVENT = "pi-harness:tasks:v1:query";

/** Event emitted when interactive commands request opening the Steps UI surface. */
export const UI_OPEN_EVENT = "pi-harness:ui:v1:open";

/** Event emitted by `pi-plan-mode` upon plan approval. */
export const PLAN_APPROVED_EVENT = "pi-plan-mode:plan-approved";

/** Subagent lifecycle event indicating a subagent started running. */
export const SUBAGENT_STARTED_EVENT = "subagents:started";

/** Subagent lifecycle event indicating a subagent completed. */
export const SUBAGENT_COMPLETED_EVENT = "subagents:completed";

/** Subagent lifecycle event indicating a subagent failed or stopped. */
export const SUBAGENT_FAILED_EVENT = "subagents:failed";

/** Ephemeral hidden message type injected once after compaction. */
export const COMPACTION_REMINDER_MESSAGE_TYPE = "pi-steps-compaction-reminder";

/** Hidden marker message type used for the once-per-prompt settle continuation reminder. */
export const SETTLE_REMINDER_MESSAGE_TYPE = "pi-steps-settle-reminder";

/** Maximum number of steps allowed in a checklist. */
export const MAX_STEPS = 12;

/** Maximum length (in characters) allowed for a single trimmed step title. */
export const MAX_TITLE_LENGTH = 120;

/** TypeBox parameter schema for the `update_steps` tool. */
export const UpdateStepsParamsSchema = Type.Object({
	steps: Type.Array(
		Type.Object({
			title: Type.String({ minLength: 1 }),
			status: Type.Union([
				Type.Literal("pending"),
				Type.Literal("in_progress"),
				Type.Literal("done"),
				Type.Literal("skipped"),
				Type.Literal("failed"),
			]),
		}),
		{ maxItems: MAX_STEPS },
	),
});

/** Static TypeScript type inferred from {@link UpdateStepsParamsSchema}. */
export type UpdateStepsParams = Static<typeof UpdateStepsParamsSchema>;

/** Result of validating and normalizing an incoming `steps` argument. */
export type NormalizeStepsResult = { ok: true; steps: StepItem[] } | { ok: false; error: string };

const VALID_STATUSES: ReadonlySet<string> = new Set<StepStatus>([
	"pending",
	"in_progress",
	"done",
	"skipped",
	"failed",
]);

/** Type guard for plain non-array objects. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Type guard for {@link StepStatus}. */
export function isStepStatus(value: unknown): value is StepStatus {
	return typeof value === "string" && VALID_STATUSES.has(value);
}

/** Validate and normalize an incoming step list (trim titles, enforce count and length bounds). */
export function normalizeSteps(input: unknown): NormalizeStepsResult {
	if (!Array.isArray(input)) {
		return { ok: false, error: "steps must be an array" };
	}
	if (input.length > MAX_STEPS) {
		return { ok: false, error: `steps may contain at most ${MAX_STEPS} items` };
	}
	const steps: StepItem[] = [];
	for (let i = 0; i < input.length; i++) {
		const raw = input[i];
		if (!isRecord(raw)) {
			return { ok: false, error: `steps[${i}] must be an object` };
		}
		if (typeof raw.title !== "string") {
			return { ok: false, error: `steps[${i}].title must be a string` };
		}
		const title = raw.title.trim();
		if (title.length === 0) {
			return { ok: false, error: `steps[${i}].title must not be blank` };
		}
		if (title.length > MAX_TITLE_LENGTH) {
			return { ok: false, error: `steps[${i}].title must be at most ${MAX_TITLE_LENGTH} characters` };
		}
		if (!isStepStatus(raw.status)) {
			return { ok: false, error: `steps[${i}].status must be one of pending, in_progress, done, skipped, failed` };
		}
		steps.push({ title, status: raw.status });
	}
	return { ok: true, steps };
}

/** Type guard for the versioned `pi-plan-mode:plan-approved` event payload. */
export function isPlanApprovedPayload(value: unknown): value is PlanApprovedPayload {
	if (!isRecord(value)) return false;
	return (
		value.version === 1 &&
		typeof value.planId === "string" &&
		value.planId.length > 0 &&
		typeof value.plan === "string" &&
		typeof value.sessionId === "string" &&
		value.sessionId.length > 0
	);
}

/** Type guard for the versioned `pi-harness:steps:v1:query` event payload. */
export function isStepsQueryPayload(value: unknown): value is StepsQueryPayload {
	if (!isRecord(value)) return false;
	return (
		value.version === 1 &&
		(value.sessionId === undefined || typeof value.sessionId === "string") &&
		typeof value.reply === "function"
	);
}

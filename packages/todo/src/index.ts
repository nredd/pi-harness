import {
	type AgentBeforeSettleEvent,
	type AgentBeforeSettleEventResult,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	getLatestCompactionEntry,
	type SessionBoundaryDraft,
} from "@earendil-works/pi-coding-agent";
import {
	formatCompactionReminder,
	formatSettleReminder,
	formatStepsChecklist,
	renderStepsCall,
	renderStepsResult,
} from "./format.ts";
import { openInspector } from "./inspector-client.ts";
import { extractPlanSteps } from "./plan.ts";
import { hasCompactionStepsSpine, isPlanModeActive, replayStepsFromBranch } from "./replay.ts";
import { evictStepsSession, getStepsSnapshot, getStepsState, setStepsState, sid } from "./store.ts";
import {
	COMMAND_ALIAS,
	COMMAND_NAME,
	COMPACTION_REMINDER_MESSAGE_TYPE,
	type ExternalTasksState,
	isPlanApprovedPayload,
	isRecord,
	isStepsQueryPayload,
	normalizeSteps,
	PLAN_APPROVED_EVENT,
	type PlanApprovedPayload,
	SETTLE_REMINDER_MESSAGE_TYPE,
	STEPS_CHANGED_EVENT,
	STEPS_QUERY_EVENT,
	STEPS_STATE_ENTRY_TYPE,
	type StepItem,
	type StepsSnapshot,
	type StepsStateEntry,
	type StepsToolDetails,
	SUBAGENT_COMPLETED_EVENT,
	SUBAGENT_FAILED_EVENT,
	SUBAGENT_STARTED_EVENT,
	TASKS_QUERY_EVENT,
	type TasksQueryPayload,
	TOOL_LABEL,
	TOOL_NAME,
	UI_OPEN_EVENT,
	UpdateStepsParamsSchema,
} from "./types.ts";

/** One-line prompt snippet registered for the `update_steps` tool. */
export const DEFAULT_PROMPT_SNIPPET = "Replace the active step checklist to track multi-step work";

/** Prompt guidelines matching AGY `update_steps` ergonomics. */
export const DEFAULT_PROMPT_GUIDELINES: readonly string[] = [
	"Use `update_steps` for tasks with 3-12 steps; skip it for 1-2 step asks, quick questions, or open exploration.",
	"Always send the full ordered list on every call (`[]` clears active steps). Titles must be non-blank and at most 120 characters.",
	"Call `update_steps` in parallel with the first real tool call of a step rather than spending a solo turn on checklist bookkeeping.",
	"Mark every step `done` (or `skipped`/`failed` when descoped or blocked) before your final reply.",
];

/** Persisted hidden marker text expanded by the `context` hook on the follow-up request. */
export const SETTLE_REMINDER_MARKER = "[steps] Active steps were still in_progress when this run tried to settle.";

const RUNNING_TASK_STATUSES: ReadonlySet<string> = new Set(["running", "matched", "in_progress", "queued"]);

function isStaleCtxError(error: unknown): boolean {
	return /stale after session replacement/.test(String(error));
}

function hasNonTerminalSteps(steps: readonly StepItem[]): boolean {
	return steps.some((step) => step.status === "pending" || step.status === "in_progress");
}

function remindedSinceLastPrompt(messages: readonly unknown[]): boolean {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (!isRecord(message)) continue;
		if (message.role === "custom" && message.customType === SETTLE_REMINDER_MESSAGE_TYPE) return true;
		if (message.role === "user") return false;
	}
	return false;
}

function formatToolSummary(steps: readonly StepItem[]): string {
	if (steps.length === 0) return "Cleared steps.";
	const doneCount = steps.filter((step) => step.status === "done").length;
	return `Updated ${steps.length} ${steps.length === 1 ? "step" : "steps"} (${doneCount}/${steps.length} done).`;
}

function extractSubagentTarget(
	data: unknown,
	fallbackSessionId: string,
): { id: string; sessionId: string } | undefined {
	if (!isRecord(data) || typeof data.id !== "string" || data.id.length === 0) return undefined;
	const sessionId =
		typeof data.sessionId === "string" && data.sessionId.length > 0 ? data.sessionId : fallbackSessionId;
	if (sessionId.length === 0) return undefined;
	return { id: data.id, sessionId };
}

function hasRunningExternalTasks(pi: ExtensionAPI, sessionId: string): boolean {
	let running = false;
	const payload: TasksQueryPayload = {
		version: 1,
		sessionId,
		reply: (state: ExternalTasksState | undefined) => {
			if (!state || !Array.isArray(state.tasks)) return;
			if (state.tasks.some((task) => RUNNING_TASK_STATUSES.has(task.status))) {
				running = true;
			}
		},
	};
	pi.events.emit(TASKS_QUERY_EVENT, payload);
	return running;
}

/**
 * Register the declarative `update_steps` tool, `/steps` (and `/todos` alias)
 * commands, plan-approval seeding, event-bus snapshot API, post-compaction
 * survival reminder, and lightweight settle reminder.
 */
export default function registerSteps(pi: ExtensionAPI): void {
	const liveSessions = new Set<string>();
	const compactedSessions = new Set<string>();
	/** The newest compaction of each session that was looked at. */
	const seenCompactions = new Map<string, string | undefined>();
	const pendingPlanApprovals = new Map<string, PlanApprovedPayload>();
	const runningSubagents = new Map<string, Set<string>>();
	let activeSessionId = "";

	const emitChanged = (snapshot: StepsSnapshot): void => {
		pi.events.emit(STEPS_CHANGED_EVENT, snapshot);
	};

	const persistAndEmit = (sessionId: string, steps: StepItem[], planId?: string): StepsSnapshot => {
		const updatedAt = Date.now();
		const snapshot = setStepsState(sessionId, {
			steps,
			updatedAt,
			...(planId !== undefined ? { planId } : {}),
		});
		const entry: StepsStateEntry = {
			version: 1,
			steps: snapshot.steps,
			updatedAt,
			...(planId !== undefined ? { planId } : {}),
		};
		pi.appendEntry(STEPS_STATE_ENTRY_TYPE, entry);
		emitChanged(snapshot);
		return snapshot;
	};

	const applyPlanSeed = (payload: PlanApprovedPayload): void => {
		const current = getStepsState(payload.sessionId);
		if (current.planId === payload.planId) return;
		const extracted = extractPlanSteps(payload.plan);
		if (extracted.length === 0) return;
		persistAndEmit(payload.sessionId, extracted, payload.planId);
	};

	pi.registerTool({
		name: TOOL_NAME,
		label: TOOL_LABEL,
		description:
			"Replace the active ordered step checklist for multi-step work (`[]` clears). Each step has a concise imperative `title` (<= 120 chars) and `status` (`pending` | `in_progress` | `done` | `skipped` | `failed`).",
		promptSnippet: DEFAULT_PROMPT_SNIPPET,
		promptGuidelines: [...DEFAULT_PROMPT_GUIDELINES],
		parameters: UpdateStepsParamsSchema,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const sessionId = sid(ctx);
			const current = getStepsState(sessionId);
			const normalized = normalizeSteps(params.steps);
			if (!normalized.ok) {
				const details: StepsToolDetails = { steps: current.steps, error: normalized.error };
				return {
					content: [{ type: "text", text: `Error: ${normalized.error}` }],
					details,
					isError: true,
				};
			}
			const snapshot = persistAndEmit(sessionId, normalized.steps, current.planId);
			const details: StepsToolDetails = { steps: snapshot.steps };
			return {
				content: [{ type: "text", text: formatToolSummary(snapshot.steps) }],
				details,
			};
		},

		renderCall(args, theme) {
			return renderStepsCall(args, theme);
		},

		renderResult(result, options, theme, context) {
			return renderStepsResult(result, { ...options, isError: context.isError }, theme);
		},
	});

	const showStepsCommand = async (_args: string, ctx: ExtensionCommandContext): Promise<void> => {
		const sessionId = sid(ctx);
		if (!ctx.hasUI) {
			// Print and JSON modes: no overlay to claim it, and stock Pi drops notifications.
			process.stderr.write(`${formatStepsChecklist(getStepsState(sessionId).steps)}\n`);
			return;
		}
		let claimed = false;
		pi.events.emit(UI_OPEN_EVENT, {
			version: 1,
			sessionId,
			target: "steps",
			handled: () => {
				claimed = true;
			},
		});
		if (!claimed) {
			const state = getStepsState(sessionId);
			const body = formatStepsChecklist(state.steps);
			const title = "Steps checklist";
			if (openInspector(pi, ctx, { title, body })) return;
			if (ctx.mode === "tui" && ctx.hasUI && body.includes("\n"))
				void ctx.ui.editor(`${title} (inspector unavailable)`, body);
			else ctx.ui.notify(body, "info");
		}
	};

	pi.registerCommand(COMMAND_NAME, {
		description: "Show the current step checklist",
		handler: showStepsCommand,
	});
	pi.registerCommand(COMMAND_ALIAS, {
		description: "Alias for /steps: show the current step checklist",
		handler: showStepsCommand,
	});

	pi.events.on(STEPS_QUERY_EVENT, (data) => {
		if (!isStepsQueryPayload(data)) return;
		const targetSessionId = data.sessionId ?? activeSessionId;
		if (targetSessionId.length === 0 || !liveSessions.has(targetSessionId)) {
			data.reply(undefined);
			return;
		}
		data.reply(getStepsSnapshot(targetSessionId));
	});

	pi.events.on(PLAN_APPROVED_EVENT, (data) => {
		if (!isPlanApprovedPayload(data)) return;
		if (liveSessions.has(data.sessionId)) {
			applyPlanSeed(data);
		} else {
			pendingPlanApprovals.set(data.sessionId, data);
		}
	});

	pi.events.on(SUBAGENT_STARTED_EVENT, (data) => {
		const target = extractSubagentTarget(data, activeSessionId);
		if (!target) return;
		let active = runningSubagents.get(target.sessionId);
		if (!active) {
			active = new Set();
			runningSubagents.set(target.sessionId, active);
		}
		active.add(target.id);
	});

	const handleSubagentFinished = (data: unknown): void => {
		const target = extractSubagentTarget(data, activeSessionId);
		if (!target) return;
		runningSubagents.get(target.sessionId)?.delete(target.id);
	};

	pi.events.on(SUBAGENT_COMPLETED_EVENT, handleSubagentFinished);
	pi.events.on(SUBAGENT_FAILED_EVENT, handleSubagentFinished);

	const replaySession = (ctx: {
		sessionManager: { getSessionId(): string; getBranch(): Iterable<unknown> };
	}): string | undefined => {
		let sessionId: string;
		let snapshot: StepsSnapshot;
		try {
			sessionId = sid(ctx);
			const replayed = replayStepsFromBranch(ctx.sessionManager.getBranch());
			snapshot = setStepsState(sessionId, replayed);
		} catch (error) {
			if (!isStaleCtxError(error)) throw error;
			return undefined;
		}
		emitChanged(snapshot);
		return sessionId;
	};

	const newestCompaction = (ctx: ExtensionContext) => getLatestCompactionEntry(ctx.sessionManager.getBranch())?.id;
	const remindIfStepsAreGone = (sessionId: string, ctx: ExtensionContext) => {
		if (!hasCompactionStepsSpine(ctx.sessionManager.getBranch())) compactedSessions.add(sessionId);
	};

	pi.on("session_start", (_event, ctx) => {
		const sessionId = replaySession(ctx);
		if (sessionId === undefined) return;
		liveSessions.add(sessionId);
		compactedSessions.delete(sessionId);
		// A resumed session's compaction is no news.
		seenCompactions.set(sessionId, newestCompaction(ctx));
		runningSubagents.delete(sessionId);
		if (ctx.hasUI || activeSessionId === "") {
			activeSessionId = sessionId;
		}
		const pending = pendingPlanApprovals.get(sessionId);
		if (pending) {
			pendingPlanApprovals.delete(sessionId);
			applyPlanSeed(pending);
		}
	});

	pi.on("session_compact", (_event, ctx) => {
		const sessionId = replaySession(ctx);
		if (sessionId === undefined) return;
		seenCompactions.set(sessionId, newestCompaction(ctx));
		remindIfStepsAreGone(sessionId, ctx);
	});

	// A compaction an extension returns from `turn_end` fires no `session_compact`.
	pi.on("turn_start", (_event, ctx) => {
		let sessionId: string;
		let latest: string | undefined;
		try {
			sessionId = sid(ctx);
			latest = newestCompaction(ctx);
		} catch (error) {
			if (!isStaleCtxError(error)) throw error;
			return;
		}
		if (latest === seenCompactions.get(sessionId)) return;
		seenCompactions.set(sessionId, latest);
		if (latest) remindIfStepsAreGone(sessionId, ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		const sessionId = replaySession(ctx);
		if (sessionId !== undefined) seenCompactions.set(sessionId, newestCompaction(ctx));
	});

	pi.on("session_shutdown", (_event, ctx) => {
		let sessionId: string;
		try {
			sessionId = sid(ctx);
		} catch (error) {
			if (!isStaleCtxError(error)) throw error;
			return;
		}
		liveSessions.delete(sessionId);
		compactedSessions.delete(sessionId);
		seenCompactions.delete(sessionId);
		runningSubagents.delete(sessionId);
		pendingPlanApprovals.delete(sessionId);
		evictStepsSession(sessionId);
		if (activeSessionId === sessionId) {
			activeSessionId = "";
		}
	});

	pi.on("agent_before_settle", (event: AgentBeforeSettleEvent, ctx): AgentBeforeSettleEventResult | undefined => {
		if (event.outcome !== "completed") return undefined;
		const messages = event.context.contextMessages;
		if (isPlanModeActive(ctx.sessionManager.getBranch(), messages)) return undefined;
		if (remindedSinceLastPrompt(messages)) return undefined;

		const sessionId = sid(ctx);
		const inProgress = getStepsState(sessionId).steps.filter((step) => step.status === "in_progress");
		if (inProgress.length === 0) return undefined;
		if ((runningSubagents.get(sessionId)?.size ?? 0) > 0) return undefined;
		if (hasRunningExternalTasks(pi, sessionId)) return undefined;

		const draft: SessionBoundaryDraft = {
			type: "custom_message",
			customType: SETTLE_REMINDER_MESSAGE_TYPE,
			content: SETTLE_REMINDER_MARKER,
			display: false,
		};
		return { entries: [...event.entries, draft], continue: true };
	});

	pi.on("context", (event, ctx) => {
		const sessionId = sid(ctx);
		if (isPlanModeActive(ctx.sessionManager.getBranch(), event.messages)) return undefined;

		const { steps } = getStepsState(sessionId);
		let messages = event.messages;
		let changed = false;

		const last: unknown = messages.at(-1);
		if (isRecord(last) && last.role === "custom" && last.customType === SETTLE_REMINDER_MESSAGE_TYPE) {
			const inProgress = steps.filter((step) => step.status === "in_progress");
			if (inProgress.length > 0) {
				const expanded = { ...last, content: formatSettleReminder(inProgress) } as (typeof event.messages)[number];
				messages = [...messages.slice(0, -1), expanded];
				changed = true;
			}
		}

		if (compactedSessions.delete(sessionId) && hasNonTerminalSteps(steps)) {
			const reminder = {
				role: "custom" as const,
				customType: COMPACTION_REMINDER_MESSAGE_TYPE,
				content: formatCompactionReminder(steps),
				display: false,
				timestamp: Date.now(),
			} as (typeof event.messages)[number];
			messages = [...messages, reminder];
			changed = true;
		}

		return changed ? { messages } : undefined;
	});
}

export type {
	ExternalTasksState,
	PlanApprovedPayload,
	StepItem,
	StepStatus,
	StepsQueryPayload,
	StepsSnapshot,
	StepsStateEntry,
	StepsToolDetails,
	TasksQueryPayload,
	UpdateStepsParams,
} from "./types.ts";
export {
	COMMAND_ALIAS,
	COMMAND_NAME,
	COMPACTION_REMINDER_MESSAGE_TYPE,
	LEGACY_STATE_ENTRY_TYPE,
	MAX_STEPS,
	MAX_TITLE_LENGTH,
	PLAN_APPROVED_EVENT,
	SETTLE_REMINDER_MESSAGE_TYPE,
	STEPS_CHANGED_EVENT,
	STEPS_QUERY_EVENT,
	STEPS_STATE_ENTRY_TYPE,
	SUBAGENT_COMPLETED_EVENT,
	SUBAGENT_FAILED_EVENT,
	SUBAGENT_STARTED_EVENT,
	TASKS_QUERY_EVENT,
	TOOL_LABEL,
	TOOL_NAME,
	UI_OPEN_EVENT,
	UpdateStepsParamsSchema,
} from "./types.ts";

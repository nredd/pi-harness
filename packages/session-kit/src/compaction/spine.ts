/**
 * Deterministic Orchestration Spine for compaction and `/handoff`.
 *
 * Collects live structured state from `/goal`, `/orchestrator` watchdog, `pi-plan-mode:state-snapshot`,
 * `pi-harness:steps:v1:query`, `pi-harness:tasks:v1:query`, and `CompactionPreparation.fileOps`.
 * Renders a bounded `<orchestration_state>` block prepended to compaction summaries and stored in
 * `CompactionResult.details`.
 */

import type { CompactionResult, ExtensionAPI, ExtensionContext, FileOperations } from "@earendil-works/pi-coding-agent";
import {
	type ExternalTaskSnapshot,
	PLAN_MODE_STATE_SNAPSHOT_EVENT,
	type PlanModeStateOverview,
	STEPS_QUERY_EVENT,
	type StepsSnapshot,
	TASKS_QUERY_EVENT,
	type TasksChangedPayload,
} from "../contracts.ts";
import { type Goal, restoreGoal } from "../goal/state.ts";
import { coordination, orchestratorSkill } from "../shared.ts";
import type { WatchdogState } from "../watchdog/state.ts";

/** Maximum character length of the rendered `<orchestration_state>` block. */
export const MAX_SPINE_CHARS = 4_000;

/**
 * A goal's objective and reason have no limit of their own, and the block is cut from the end, where
 * the steps are.
 */
const MAX_GOAL_TEXT_CHARS = 1_000;

const clipGoalText = (text: string) =>
	text.length > MAX_GOAL_TEXT_CHARS ? `${text.slice(0, MAX_GOAL_TEXT_CHARS)} ...[truncated]` : text;

/** A rendered state block: both tags on lines of their own, and no other one opens in between. */
const STATE_BLOCK_RE =
	/^<orchestration_state>\n(?:(?!^<orchestration_state>\n)[\s\S])*?\n<\/orchestration_state>$\n*/gm;

/** How the line that sends the orchestrator back to its skill opens. The kept tail may still hold the text. */
const REREAD = "You are the orchestrator and a compaction may have summarized your instructions away";

/** How the line that points at the session file opens. */
const HISTORY = "The full history from before this summary, including complete tool output";
const HISTORY_LINE = `${HISTORY}, is in the file named by $PI_SESSION_FILE. Search it for exact values that are missing here. Each entry is one long line, and tools cut long lines, so split the entries first: \`awk '{gsub(/\\\\n/,"\\n")}1' "$PI_SESSION_FILE" | grep NAME\``;

/**
 * The inverse of {@link enrichCompactionResult}: drop the state block and those two lines, or copies of them,
 * from a summary. They hold only for the moment, session and assignment they were rendered for, and only a
 * new render may say them again.
 */
export function withoutRenderedState(summary: string): string {
	return summary.replace(STATE_BLOCK_RE, "").replace(new RegExp(`.*(?:${REREAD}|${HISTORY}).*\\n?`, "g"), "");
}

/** Structured file operations summary included in the spine. */
export interface SpineFileOps {
	read: readonly string[];
	modified: readonly string[];
}

/** Structured orchestration state captured for compaction and handoff. */
export interface OrchestrationSpine {
	version: 1;
	sessionId: string;
	goal?: {
		objective: string;
		status: Goal["status"];
		turns: number;
		maxTurns: number;
		reason?: string;
	};
	watchdog?: {
		assignment: string;
		status: WatchdogState["status"];
		epoch: number;
		receipt?: string;
		stall?: string;
		/** The `orchestrator` skill file, while the assignment isn't stopped. */
		skillPath?: string;
	};
	plan?: PlanModeStateOverview;
	steps?: readonly { title: string; status: string }[];
	tasks?: readonly { id: string; kind: string; title: string; status: string; summary: string }[];
	fileOps?: SpineFileOps;
}

function queryPlanSnapshot(pi: Pick<ExtensionAPI, "events">, sessionId: string): PlanModeStateOverview | undefined {
	let result: PlanModeStateOverview | undefined;
	pi.events.emit(PLAN_MODE_STATE_SNAPSHOT_EVENT, {
		version: 1,
		sessionId,
		reply: (snap: PlanModeStateOverview | undefined) => {
			if (snap && typeof snap === "object") result = snap;
		},
	});
	return result;
}

function queryStepsSnapshot(pi: Pick<ExtensionAPI, "events">, sessionId: string): StepsSnapshot | undefined {
	let result: StepsSnapshot | undefined;
	pi.events.emit(STEPS_QUERY_EVENT, {
		version: 1,
		sessionId,
		reply: (snap: StepsSnapshot | undefined) => {
			if (snap && snap.version === 1 && Array.isArray(snap.steps)) result = snap;
		},
	});
	return result;
}

function queryTasksSnapshot(pi: Pick<ExtensionAPI, "events">, sessionId: string): TasksChangedPayload | undefined {
	let result: TasksChangedPayload | undefined;
	pi.events.emit(TASKS_QUERY_EVENT, {
		version: 1,
		sessionId,
		reply: (state: TasksChangedPayload | undefined) => {
			if (state && state.version === 1 && Array.isArray(state.tasks)) result = state;
		},
	});
	return result;
}

function normalizeFileOps(fileOps: FileOperations | undefined): SpineFileOps | undefined {
	if (!fileOps) return undefined;
	const modifiedSet = new Set<string>([...fileOps.written, ...fileOps.edited]);
	const readOnly = [...fileOps.read].filter((path) => !modifiedSet.has(path)).sort();
	const modified = [...modifiedSet].sort();
	if (readOnly.length === 0 && modified.length === 0) return undefined;
	return { read: readOnly, modified };
}

/** Collect live deterministic orchestration state for the current session. */
export function collectOrchestrationSpine(
	pi: Pick<ExtensionAPI, "events" | "getCommands">,
	ctx: ExtensionContext,
	fileOps?: FileOperations,
): OrchestrationSpine {
	const sessionId = ctx.sessionManager.getSessionId();
	const shared = coordination(pi);
	const goal = shared.getGoal?.() ?? restoreGoal(ctx.sessionManager.getBranch());
	const watchdog = shared.getWatchdog?.();
	const plan = queryPlanSnapshot(pi, sessionId);
	const stepsSnap = queryStepsSnapshot(pi, sessionId);
	const tasksSnap = queryTasksSnapshot(pi, sessionId);
	const normalizedFiles = normalizeFileOps(fileOps);

	const spine: OrchestrationSpine = { version: 1, sessionId };
	if (goal) {
		spine.goal = {
			objective: goal.objective,
			status: goal.status,
			turns: goal.turns,
			maxTurns: goal.maxTurns,
			...(goal.reason ? { reason: goal.reason } : {}),
		};
	}
	if (watchdog) {
		const skillPath = watchdog.status === "stopped" ? undefined : orchestratorSkill(pi)?.sourceInfo.path;
		spine.watchdog = {
			assignment: watchdog.assignment,
			status: watchdog.status,
			epoch: watchdog.epoch,
			...(watchdog.receipt ? { receipt: watchdog.receipt.result } : {}),
			...(watchdog.stall ? { stall: watchdog.stall } : {}),
			...(skillPath ? { skillPath } : {}),
		};
	}
	if (plan && (plan.active || plan.planTitle || plan.plan)) {
		spine.plan = plan;
	}
	if (stepsSnap && stepsSnap.steps.length > 0) {
		spine.steps = stepsSnap.steps.map((s) => ({ title: s.title, status: s.status }));
	}
	if (tasksSnap && tasksSnap.tasks.length > 0) {
		spine.tasks = tasksSnap.tasks.map((t: ExternalTaskSnapshot) => ({
			id: t.id,
			kind: t.kind,
			title: t.title,
			status: t.status,
			summary: t.summary,
		}));
	}
	if (normalizedFiles) {
		spine.fileOps = normalizedFiles;
	}
	return spine;
}

/** Whether the spine contains any active orchestration sections worth rendering. */
export function hasOrchestrationState(spine: OrchestrationSpine): boolean {
	return Boolean(spine.goal || spine.watchdog || spine.plan || spine.steps || spine.tasks || spine.fileOps);
}

/**
 * Render the spine into a bounded `<orchestration_state>...</orchestration_state>` block, or `""` when empty.
 *
 * `compacted` adds the line that sends the root back to its instructions. Only a compaction wants it: a
 * `/handoff` session starts without an assignment.
 */
export function formatOrchestrationSpine(
	spine: OrchestrationSpine,
	maxChars = MAX_SPINE_CHARS,
	compacted = false,
): string {
	if (!hasOrchestrationState(spine)) return "";
	const lines: string[] = [];
	// First, because the block is cut from the end.
	if (compacted && spine.watchdog?.skillPath) {
		lines.push(`${REREAD}, so read \`${spine.watchdog.skillPath}\` before you go on.`);
	}
	if (spine.goal) {
		const reason = spine.goal.reason ? ` (${clipGoalText(spine.goal.reason)})` : "";
		lines.push(
			`Goal: [${spine.goal.status}] ${clipGoalText(spine.goal.objective)} (${spine.goal.turns}/${spine.goal.maxTurns} turns)${reason}`,
		);
	}
	if (spine.watchdog) {
		const extra = [
			spine.watchdog.receipt ? `receipt=${spine.watchdog.receipt}` : "",
			spine.watchdog.stall ? `stall=${spine.watchdog.stall}` : "",
		]
			.filter(Boolean)
			.join(" ");
		lines.push(
			`Orchestrator: [${spine.watchdog.status}] assignment=${spine.watchdog.assignment} epoch=${spine.watchdog.epoch}${extra ? ` ${extra}` : ""}`,
		);
	}
	if (spine.plan) {
		const title = spine.plan.planTitle ? ` "${spine.plan.planTitle}"` : "";
		lines.push(`Plan: mode=${spine.plan.mode} phase=${spine.plan.phase} active=${spine.plan.active}${title}`);
		if (spine.plan.replanTriggers && spine.plan.replanTriggers.length > 0) {
			lines.push(`Replan triggers: ${spine.plan.replanTriggers.join("; ")}`);
		}
		if (spine.plan.plan) {
			lines.push(`Plan summary: ${spine.plan.plan.slice(0, 600)}`);
		}
	}
	if (spine.steps && spine.steps.length > 0) {
		lines.push("Steps:");
		for (const step of spine.steps.slice(0, 20)) {
			lines.push(`- [${step.status}] ${step.title}`);
		}
	}
	if (spine.tasks && spine.tasks.length > 0) {
		lines.push("Tasks:");
		for (const task of spine.tasks.slice(0, 15)) {
			lines.push(`- ${task.id} [${task.kind}/${task.status}] ${task.title}: ${task.summary}`);
		}
	}
	if (spine.fileOps) {
		if (spine.fileOps.modified.length > 0) {
			lines.push(`Modified files: ${spine.fileOps.modified.slice(0, 25).join(", ")}`);
		}
		if (spine.fileOps.read.length > 0) {
			lines.push(`Read files: ${spine.fileOps.read.slice(0, 25).join(", ")}`);
		}
	}
	const open = "<orchestration_state>\n";
	const close = "\n</orchestration_state>";
	const budget = Math.max(0, maxChars - open.length - close.length);
	let body = lines.join("\n");
	if (body.length > budget) {
		body = `${body.slice(0, Math.max(0, budget - 16))}\n...[truncated]`;
	}
	return `${open}${body}${close}`;
}

/**
 * Prepend the `<orchestration_state>` block to `result.summary`, end it with the line that points at the
 * session file, and attach structured metadata in `details`.
 *
 * `sessionFile` is the file of the session that gets the summary. Without one there is no such line.
 */
export function enrichCompactionResult(
	result: CompactionResult,
	spine: OrchestrationSpine,
	sessionFile?: string,
): CompactionResult {
	const existingDetails =
		typeof result.details === "object" && result.details !== null ? (result.details as Record<string, unknown>) : {};
	const block = formatOrchestrationSpine(spine, MAX_SPINE_CHARS, true);
	// A summarizer can copy any of this out of what it read, and Pi copies a previous summary word for word.
	const written = withoutRenderedState(result.summary).trimEnd();
	const body = block ? `${block}\n\n${written}` : written;
	const summary = sessionFile ? `${body}\n\n${HISTORY_LINE}` : body;
	return {
		...result,
		summary,
		details: {
			...existingDetails,
			orchestrationSpine: spine,
		},
	};
}

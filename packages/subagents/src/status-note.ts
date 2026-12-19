/**
 * status-note.ts — Honest framing for an agent result: the parenthetical status
 * note for a non-normal outcome, and the salvaged partial output of a failure.
 *
 * Lives here rather than in an index.ts closure because both entry points need
 * it — the top-level tools and the nested delegation tools, which can't import
 * from index.ts (that is the extension entry, and it already reaches these tools
 * through agent-runner).
 */

import { stripTerminalSequences } from "@earendil-works/pi-tui";
import type { AgentRecord, ChildDeferredTodo } from "./types.ts";

/** Custom session-entry type emitted by `rpiv-todo`; pinned in todo’s `channels.test.ts`. */
export const TODO_STATE_ENTRY_TYPE = "rpiv-todo-state";

/** Flag surfaced to parents when a child session settles with deferred non-plan task todos. */
export const CHILD_DEFERRED_FLAG = "deferred-by-child";

/** Who stopped a `stopped` record: the spawning agent, or (unset) a human. */
type StoppedBy = AgentRecord["stoppedBy"];

/**
 * Explicit parenthetical note for a non-normal terminal outcome, so the parent
 * agent can't mistake partial output for a completed result. Empty string for a
 * clean completion (and any unknown/non-terminal status).
 *
 * `stopped` (a human aborted it) is deliberately distinct from `aborted` (the
 * turn limit was hit) — the parent should treat human intervention differently
 * from a budget cutoff. A stop the parent itself made with `stop_subagent`
 * (`stoppedBy: "parent"`) is stated plainly instead: shouting a human
 * intervention that never happened would misreport its own decision back to it.
 */
export function getStatusNote(status: string, stoppedBy?: StoppedBy): string {
	switch (status) {
		case "stopped":
			return stoppedBy === "parent"
				? " (stopped by the parent with stop_subagent before completion — output is partial; the task was NOT finished)"
				: " (STOPPED BY THE USER before completion — output is partial; the task was NOT finished)";
		case "aborted":
			return " (aborted — hit the turn limit before completion; output may be incomplete)";
		case "steered":
			return " (wrapped up at the turn limit — output may be partial)";
		default:
			return "";
	}
}

/**
 * Foreground variant of `getStatusNote`. A foreground caller is in a different
 * position from a background one, so it needs different text:
 *
 *   - It already holds the agent's ENTIRE output inline, whereas the background
 *     notification carries a 500-char preview. So only here can we truthfully
 *     say there is nothing more to fetch — which is the whole point, because
 *   - it has no agent id. The id travels in the tool result's renderer
 *     `details`, which is never serialized to the model. A parent that reads
 *     "output may be partial" as "truncated, go retrieve the rest" therefore
 *     has nothing valid to call `get_subagent_result` with, and will invent an
 *     id (#174).
 *
 * Only the lead clause varies between the three, and each variation carries
 * information: `wrapped up` vs `aborted` tells the parent whether the output is
 * a considered final answer or a fragment, and `stopped` shouts because a human
 * intervening outranks everything else in the string. Only `steered` hedges on
 * completion — it was told to wrap up and did, so it may well have finished at
 * the limit; an aborted run blew through its grace turns while still working,
 * and `stopped` can only fire on a running agent, so neither ever delivered a
 * final answer. Identical confidence gets identical wording: phrasing one fact
 * two ways invites a hunt for a distinction that isn't there.
 *
 * Every clause is a statement about state, never an instruction to act, and
 * `get_subagent_result` is never named — naming the tool we steer away from only
 * raises its salience. Two instructions were tried here and cut: "re-spawn with
 * a higher max_turns" (pushes a fresh multi-minute run to save one wasted tool
 * call) and, on `stopped`, "ask before restarting it" (restates the lead, and
 * presumes someone is present to ask — false under `pi -p`, in scheduled jobs,
 * and in any background-driven run). Nothing here can measure whether wording
 * improves parent behavior, so removing a false cue (which cannot induce new
 * behavior) and adding an instruction (which can) are not equally safe bets.
 * Don't add either back without a way to measure it.
 */
export function getForegroundOutcomeNote(status: string, stoppedBy?: StoppedBy): string {
	switch (status) {
		case "stopped":
			return stoppedBy === "parent"
				? " (stopped by the parent with stop_subagent — everything the agent produced is above; the task is unfinished)"
				: " (STOPPED BY THE USER — everything the agent produced is above; the task is unfinished)";
		case "aborted":
			return " (aborted at the turn limit — everything the agent produced is above; the task is unfinished)";
		case "steered":
			return " (wrapped up at the turn limit — everything the agent produced is above; the task may be unfinished)";
		default:
			return "";
	}
}

/**
 * For an `error` run whose session survived, the hint that resuming it
 * continues the work, naming the agent; "" otherwise. A provider or auth
 * failure (e.g. a credential helper that failed transiently, #456) ends the
 * turn but keeps the whole transcript, so the parent should resume the agent
 * rather than re-spawn it and repay its context. A run that never got a
 * session has nothing to resume.
 */
export function resumeHint(record: Pick<AgentRecord, "id" | "status" | "session">): string {
	return record.status === "error" && record.session ? `transcript intact; resume agent ${record.id} to continue` : "";
}

/**
 * Salvaged partial output of a failed run, as a labeled suffix for the error
 * surfaces (or "" if the run produced nothing). `record.result` is bounded to
 * the run's own turns, so this is never a stale earlier answer (#144).
 */
export function partialOutputSuffix(record: AgentRecord): string {
	const partial = record.result?.trim();
	return partial ? `\n\nPartial output before the failure:\n${partial}` : "";
}

/** Keep checklist titles and task notes on one terminal-safe line. */
export function cleanTodoText(value: string): string {
	return stripTerminalSequences(value)
		.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function asObjectRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/**
 * Inspect a settled child session's branch for non-plan task todos left in `deferred` status.
 * Reads `rpiv-todo-state` snapshots from `sessionManager.getBranch()`, so todos cleared or completed
 * before settling, as well as `source === "plan"` items, are excluded.
 */
export function readChildDeferredTodos(session: unknown): ChildDeferredTodo[] | undefined {
	const branch = (
		session as { sessionManager?: { getBranch?: () => Iterable<unknown> } } | undefined
	)?.sessionManager?.getBranch?.();
	if (!branch) return undefined;

	let latestTasks: unknown[] | undefined;
	for (const entry of branch) {
		const record = asObjectRecord(entry);
		if (record?.type !== "custom" || record.customType !== TODO_STATE_ENTRY_TYPE) continue;
		const data = asObjectRecord(record.data);
		if (!Array.isArray(data?.tasks)) continue;
		latestTasks = data.tasks;
	}
	if (!latestTasks) return undefined;

	const deferred: ChildDeferredTodo[] = [];
	for (const raw of latestTasks) {
		const task = asObjectRecord(raw);
		if (task?.status !== "deferred" || task.source === "plan") continue;
		if (typeof task.id !== "number" || typeof task.subject !== "string") continue;
		const reason = typeof task.reason === "string" && task.reason.trim() ? task.reason.trim() : undefined;
		deferred.push({
			id: task.id,
			subject: task.subject,
			...(reason !== undefined ? { reason } : {}),
		});
	}
	return deferred.length > 0 ? deferred : undefined;
}

/** Format one child-deferred todo line for notifications and inline tool results. */
export function formatDeferredTodoLine(todo: ChildDeferredTodo): string {
	const subject = cleanTodoText(todo.subject);
	const reason = todo.reason ? cleanTodoText(todo.reason) : "";
	return reason ? `- #${todo.id} ${subject}: ${reason}` : `- #${todo.id} ${subject}`;
}

/** Plain-text `deferred-by-child` section, or `""` when no non-plan todos were deferred. */
export function formatChildDeferredSection(todos: readonly ChildDeferredTodo[] | undefined): string {
	if (!todos?.length) return "";
	return `[${CHILD_DEFERRED_FLAG}]\n${todos.map(formatDeferredTodoLine).join("\n")}`;
}

/** Prepend the `deferred-by-child` section when a settled child left non-plan todos deferred. */
export function withChildDeferredNote(text: string, todos: readonly ChildDeferredTodo[] | undefined): string {
	const section = formatChildDeferredSection(todos);
	return section ? `${section}\n\n${text}` : text;
}

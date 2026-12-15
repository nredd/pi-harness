import type { Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import {
	type AgentRunState,
	type AgentStateLookup,
	agentLookup,
	isAbandoned,
	NO_AGENT_STATE,
	ownerLabel,
} from "../agents.ts";
import { formatStatusLabel } from "../state/i18n-bridge.ts";
import { selectTaskSubjectById } from "../state/selectors.ts";
import type { TaskState } from "../state/state.ts";
import { getActiveRenderSession } from "../state/store.ts";
import { sanitizeTerminalText } from "../tool/sanitize.ts";
import type { Task, TaskAction, TaskDetails, TaskMutationParams, TaskStatus } from "../tool/types.ts";

// Re-export so legacy import paths (todo.ts, tests) continue to resolve;
// the canonical definition lives in the i18n bridge.
export { formatStatusLabel };

// ---------------------------------------------------------------------------
// Status presentation tables — the single source of truth for glyph/color.
// ---------------------------------------------------------------------------

export const STATUS_GLYPH: Record<TaskStatus, string> = {
	pending: "○",
	in_progress: "◐",
	completed: "●",
	deferred: "⊖",
	deleted: "⊘",
};

/**
 * Color palette for the renderResult status echo. `deleted` uses `muted` so a
 * successful delete is visually distinct from the error branch (which uses
 * `error` + `✗`)..
 */
export const STATUS_COLOR: Record<TaskStatus, "dim" | "warning" | "success" | "muted"> = {
	pending: "dim",
	in_progress: "warning",
	completed: "success",
	deferred: "muted",
	deleted: "muted",
};

/**
 * Per-action prefix glyph for renderCall. `+` create, `→` update, `×` delete,
 * `›` get, `☰` list, `∅` clear..
 */
export const ACTION_GLYPH: Record<TaskAction, string> = {
	create: "+",
	update: "→",
	delete: "×",
	get: "›",
	list: "☰",
	clear: "∅",
	batch: "≡",
};

/**
 * Glyph for the persistent overlay's per-task row. Differs from `STATUS_GLYPH`
 * for `completed` (`✓` vs `●`) and `deleted` (`✗` vs `⊘`) because the
 * overlay caller never renders a `deleted` row but uses `✗` in its
 * error-toned palette..
 */
export function overlayStatusGlyph(status: TaskStatus, theme: Theme): string {
	switch (status) {
		case "pending":
			return theme.fg("dim", "○");
		case "in_progress":
			return theme.fg("warning", "◐");
		case "completed":
			return theme.fg("success", "✓");
		case "deferred":
			return theme.fg("muted", "⊖");
		case "deleted":
			return theme.fg("error", "✗");
	}
}

const AGENT_STATE_COLOR: Record<AgentRunState, "accent" | "success" | "error" | "muted"> = {
	queued: "accent",
	running: "accent",
	done: "success",
	failed: "error",
	stopped: "muted",
};

/** One colored piece of a row's owner segment. */
interface OwnerChunk {
	color: "dim" | "accent" | "success" | "error" | "muted";
	text: string;
}

/**
 * The owner segment shared by the overlay and `/todos`: `@owner`, then the
 * owning subagent's live state when `lookup` knows it. An `in_progress` todo
 * whose agent failed or stopped is marked `✗ failed` or `✗ stopped`; the todo itself stays
 * `in_progress` until the parent completes it with evidence.
 */
export function ownerChunks(t: Task, lookup: AgentStateLookup): OwnerChunk[] {
	const owner = ownerLabel(t.owner);
	if (!owner) return [];
	const chunks: OwnerChunk[] = [{ color: "dim", text: owner }];
	const state = lookup(t.owner);
	if (!state) return chunks;
	if (isAbandoned(t, state)) {
		chunks.push({ color: "error", text: `✗ ${state}` });
	} else {
		chunks.push({ color: AGENT_STATE_COLOR[state], text: state });
	}
	return chunks;
}

/**
 * Format a single task row for the persistent overlay. The subject color
 * reflects task state while IDs and supporting metadata stay visually quiet.
 */
export function formatOverlayTaskLine(
	t: Task,
	theme: Theme,
	showId: boolean,
	lookup: AgentStateLookup = agentLookup(getActiveRenderSession()),
): string {
	const glyph = overlayStatusGlyph(t.status, theme);
	const subjectColor =
		t.status === "in_progress"
			? "accent"
			: t.status === "completed" || t.status === "deleted" || t.status === "deferred"
				? "muted"
				: "text";
	let subject = theme.fg(subjectColor, sanitizeTerminalText(t.subject));
	if (t.status === "completed" || t.status === "deleted") {
		subject = theme.strikethrough(subject);
	}
	let line = `${glyph}`;
	if (showId) line += ` ${theme.fg("dim", `#${t.id}`)}`;
	line += ` ${subject}`;
	for (const chunk of ownerChunks(t, lookup)) line += ` ${theme.fg(chunk.color, chunk.text)}`;
	if (t.status === "in_progress" && t.activeForm) {
		line += ` ${theme.fg("muted", `(${sanitizeTerminalText(t.activeForm)})`)}`;
	}
	if (t.blockedBy && t.blockedBy.length > 0) {
		line += ` ${theme.fg("muted", `⛓ ${t.blockedBy.map((id) => `#${id}`).join(",")}`)}`;
	}
	return line;
}

/**
 * Format a single task line for the `/todos` slash command (no glyph color,
 * indented bullet prefix). Pre-refactor `todo.ts:670-674`.
 */
export function formatCommandTaskLine(t: Task, glyph: string, lookup: AgentStateLookup = NO_AGENT_STATE): string {
	const owner = ownerChunks(t, lookup)
		.map((chunk) => ` ${chunk.text}`)
		.join("");
	const form = t.status === "in_progress" && t.activeForm ? ` (${sanitizeTerminalText(t.activeForm)})` : "";
	const block = t.blockedBy?.length ? `    ⛓ ${t.blockedBy.map((id) => `#${id}`).join(",")}` : "";
	return `  ${glyph} #${t.id} ${sanitizeTerminalText(t.subject)}${owner}${form}${block}`;
}

// ---------------------------------------------------------------------------
// Tool render hooks — wrapped so `todo.ts` becomes a thin call-site.
// ---------------------------------------------------------------------------

/**
 * `renderCall` body. Receives the parsed args, the theme, and the live
 * `TaskState` (resolved by the caller via `getState()`). Returns a `Text`
 * node identical to pre-refactor `todo.ts:507-525`.
 */
export function renderTodoCall(
	args: TaskMutationParams & { action?: TaskAction },
	theme: Theme,
	state: TaskState,
): Text {
	if (args.ops) {
		// `ops` is model-supplied and may be malformed: never interpolate a missing length.
		const count = Array.isArray(args.ops) ? `${args.ops.length} op${args.ops.length === 1 ? "" : "s"}` : "invalid ops";
		return new Text(
			`${theme.fg("toolTitle", theme.bold("todo ")) + theme.fg("muted", ACTION_GLYPH.batch)} ${theme.fg("dim", count)}`,
			0,
			0,
		);
	}
	if (!args.action) return new Text(theme.fg("toolTitle", theme.bold("todo ")), 0, 0);
	const glyph = ACTION_GLYPH[args.action] ?? args.action;
	let text = theme.fg("toolTitle", theme.bold("todo ")) + theme.fg("muted", glyph);

	if (args.action === "create" && args.subject) {
		text += ` ${theme.fg("dim", sanitizeTerminalText(args.subject))}`;
	} else if ((args.action === "update" || args.action === "get" || args.action === "delete") && args.id !== undefined) {
		const subject = selectTaskSubjectById(state, args.id);
		text += ` ${theme.fg("accent", subject ? sanitizeTerminalText(subject) : `#${args.id}`)}`;
	} else if (args.action === "list" && args.status) {
		text += ` ${theme.fg("muted", formatStatusLabel(args.status))}`;
	}
	return new Text(text, 0, 0);
}

/**
 * `renderResult` body. Inspects `details` to pick the per-action status echo
 * (only `create`/`update`/`delete` advertise a status; `list`/`get`/`clear`
 * fall back to plain `✓`). Identical visual output to pre-refactor
 * `todo.ts:533-565`.
 */
export function renderTodoResult(
	result: { details?: unknown; content?: Array<{ type: string; text?: string }> },
	theme: Theme,
	options: { expanded?: boolean; isError?: boolean } = {},
): Text {
	const details = result.details as TaskDetails | undefined;
	// A rejected call must never echo the status it asked for: a refused
	// `completed` rendered as `● completed` is exactly a false "done".
	if (details?.error || options.isError) {
		const message = details?.error ?? result.content?.find((item) => item.type === "text")?.text ?? "";
		// Collapsed rows show the first line; expanded rows show the whole failure.
		const newline = message.indexOf("\n");
		const lines = options.expanded ? message.split(/\r?\n/) : [newline < 0 ? message : message.slice(0, newline)];
		const text = lines.map(sanitizeTerminalText).join("\n");
		return new Text(theme.fg("error", text ? `✗ ${text}` : "✗"), 0, 0);
	}
	let status: TaskStatus | undefined;
	if (details) {
		const params = details.params as TaskMutationParams;
		switch (details.action) {
			case "create":
				status = details.tasks[details.tasks.length - 1]?.status;
				break;
			case "update":
				status = params.status ?? details.tasks.find((t) => t.id === params.id)?.status;
				break;
			case "delete":
				status = details.tasks.find((t) => t.id === params.id)?.status;
				break;
			case "list":
			case "get":
			case "clear":
			case "batch":
				break;
		}
	}
	if (status) {
		// Core folds a collapsed row to `call · <first line>`, so the status stays
		// first and the proof only appears expanded.
		let text = theme.fg(STATUS_COLOR[status], `${STATUS_GLYPH[status]} ${formatStatusLabel(status)}`);
		const task = details?.tasks.find((t) => t.id === (details.params as TaskMutationParams).id);
		if (options.expanded && details?.action === "update" && task) {
			if (status === "completed" && task.evidence) {
				text += `\n${theme.fg("muted", `evidence: ${sanitizeTerminalText(task.evidence)}`)}`;
			}
			if (status === "deferred" && task.reason) {
				text += `\n${theme.fg("muted", `reason: ${sanitizeTerminalText(task.reason)}`)}`;
			}
		}
		return new Text(text, 0, 0);
	}
	return new Text(theme.fg("success", "✓"), 0, 0);
}

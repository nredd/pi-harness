/**
 * workflow-card.ts — the inline transcript card for a running workflow.
 *
 * ```
 * ▾ Workflow  review-changes                       3/7 agents · 1m12s
 *   Review changed files across dimensions, verify each finding
 *   ╭─ Review
 *   │ ├─ ✔ review:bugs      · Explore · haiku · 18.4k · 12 tool calls · 42s
 *   │ ├─ ⟳ review:perf      · Explore · 8 tool calls · 21s
 *   │ └─ ⟳ review:security
 *   ╰─ Verify
 *     └─ ⟳ verify:auth.ts   · Plan · 3 tool calls · 9s
 *   ⎿  scanned 41 changed files
 * ```
 *
 * Two things about this file are easy to get wrong.
 *
 * **The glyphs are not the dialog's glyphs.** The inline row keys off the *raw*
 * entry `state` (start | progress | done | error), not the derived display
 * state, so a skipped or blocked agent renders as a plain ✘ here while the
 * workflows dialog distinguishes them. `displayState` is deliberately not
 * consulted below.
 *
 * **The layout is pure.** `layoutWorkflowCard` returns coloured segments and
 * never touches a theme or a terminal, so the same layout drives the `Workflow`
 * tool's `renderResult` and a standalone session entry (a workflow launched from
 * a CLI flag has no tool call to attach to). Theme application is the thin
 * `styleWorkflowCardLines` wrapper on top.
 *
 * All state derivation lives in `src/workflow/progress.ts`; this file only
 * arranges what that module returns.
 */

import { type Component, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { WorkflowEntryData } from "../workflow/entry.ts";
import type { WorkflowMeta } from "../workflow/meta.ts";
import {
	buildPhaseGroups,
	collapse,
	formatDuration,
	header,
	type PhaseGroup,
	sizeWarning,
	stats,
	type WorkflowAgentEntry,
	type WorkflowEntry,
	type WorkflowHeader,
	type WorkflowRunStatus,
} from "../workflow/progress.ts";
import { formatCompactTokens, type Theme } from "./agent-widget.ts";
import { fallbackFlagText, groupFallbackFlags, hasFallback, withLeadingFlag } from "./fallback-flag.ts";

/**
 * Header re-render cadence. Claude Code ticks the workflow clock once a second,
 * not at the 80ms spinner cadence — the running glyph is static, so there is
 * nothing to animate faster than the elapsed time changes.
 */
export const WORKFLOW_TICK_MS = 1000;

/** Widest label column before stats stop being aligned and just follow the label. */
const LABEL_COLUMN_MAX = 28;

/** Fallback width when the caller does not know the terminal's. */
const DEFAULT_WIDTH = 80;

/* ------------------------------------------------------------------------- *
 * Glyphs
 * ------------------------------------------------------------------------- */

export interface WorkflowGlyphs {
	/** Tool-title pointer, matching the Agent tool's `▸`. */
	pointer: string;
	/** Pointer of an expanded standalone entry. */
	openPointer: string;
	tick: string;
	cross: string;
	/** Running/queued. A static glyph, hence no spinner inline. */
	running: string;
	/** First and subsequent phase groups. */
	groupTop: string;
	/** A group that is neither the first nor the last. */
	groupMid: string;
	/** The last phase group. */
	groupBottom: string;
	/** Continuation rail under a non-final group. */
	vertical: string;
	branch: string;
	lastBranch: string;
	/** Log-line prefix, matching the Agent tool's result lines. */
	log: string;
	warning: string;
}

export const UNICODE_GLYPHS: WorkflowGlyphs = {
	pointer: "▸",
	openPointer: "▾",
	tick: "✔",
	cross: "✘",
	running: "⟳",
	groupTop: "╭─",
	groupMid: "├─",
	groupBottom: "╰─",
	vertical: "│",
	branch: "├─",
	lastBranch: "└─",
	log: "⎿",
	warning: "⚠",
};

/**
 * The `figures` ASCII tier, for terminals that cannot draw the box set. Every
 * glyph keeps its unicode counterpart's column width so the tree stays aligned
 * either way.
 */
export const ASCII_GLYPHS: WorkflowGlyphs = {
	pointer: ">",
	openPointer: "v",
	tick: "√",
	cross: "×",
	running: "*",
	groupTop: ",-",
	groupMid: "|-",
	groupBottom: "`-",
	vertical: "|",
	branch: "|-",
	lastBranch: "`-",
	log: "\\",
	warning: "!",
};

/* ------------------------------------------------------------------------- *
 * Lines
 * ------------------------------------------------------------------------- */

/**
 * pi theme keys. Claude Code's palette maps as success→success, error→error,
 * subtle→dim, permission→warning for a blocked row and accent for selection;
 * an undefined colour means "leave it at the terminal default", which is what
 * the recovered inline mapping asks for on a running row.
 *
 * `accent` is unused by the card and exists for the workflows dialog, which
 * shares these segment types.
 */
export type WorkflowCardColor = "success" | "error" | "warning" | "dim" | "muted" | "toolTitle" | "accent";

export interface WorkflowCardSegment {
	text: string;
	color?: WorkflowCardColor;
	bold?: boolean;
}

export type WorkflowCardLine = WorkflowCardSegment[];

/** The subset of the task record the card reads. */
export interface WorkflowCardTask {
	status: WorkflowRunStatus;
	workflowName?: string;
	summary?: string;
	description?: string;
	startTime: number;
	endTime?: number;
	totalPausedMs?: number;
}

export interface WorkflowCardInput {
	progress: readonly WorkflowEntry[];
	task: WorkflowCardTask;
	meta?: WorkflowMeta;
	/** Agents the runtime has scheduled, which can exceed those that have reported. */
	agentCount?: number;
	/** Total tokens for the size warning; summed from the entries when omitted. */
	totalTokens?: number;
	agentCap?: number;
	tokenCap?: number;
	now?: number;
	width?: number;
	/** Swap in the ASCII glyph tier for terminals without unicode. */
	ascii?: boolean;
	/** Standalone entry disclosure. A live tool result has its own call row and always shows progress. */
	entry?: "collapsed" | "expanded";
}

/* ------------------------------------------------------------------------- *
 * Formatting
 * ------------------------------------------------------------------------- */

/**
 * One label for the model pair. A fallback that never differed from the primary
 * would just be noise, so it only shows when the run actually has two models in
 * play.
 */
export function formatModel(entry: WorkflowAgentEntry, opts?: { canonical?: boolean }): string | undefined {
	const { fallbackModel } = entry;
	// `canonical` is for surfaces with the width for `provider/model-id`; the
	// tight rows take the short label. Chosen here rather than by the caller
	// swapping fields, which would leave `fallbackModel` in the other spelling.
	const model = opts?.canonical ? (entry.modelId ?? entry.model) : entry.model;
	return model && fallbackModel && model !== fallbackModel ? `${model}→${fallbackModel}` : (model ?? fallbackModel);
}

/**
 * The thinking level, and what was asked for when it was not honoured.
 *
 * Separate from {@link formatModel} because a row can have one without the
 * other: an `agent()` that named no model still runs at some level, and a level
 * pi clamped is worth saying so about even when the model is unremarkable.
 */
export function formatThinking(entry: WorkflowAgentEntry): string | undefined {
	const { thinking, requestedThinking } = entry;
	if (!thinking) return undefined;
	return requestedThinking !== undefined && requestedThinking !== thinking
		? `thinking: ${thinking} (asked ${requestedThinking})`
		: `thinking: ${thinking}`;
}

/**
 * What a row replayed from a resume journal says instead of a duration.
 *
 * Shared with the dialog so both views name the same thing the same way — the
 * card shows it inline while the run happens, the dialog on the agent's row.
 */
export const REPLAYED_ANNOTATION = "from resume journal";

/**
 * The `·`-separated tail of an agent row, in the recovered order: agentType,
 * model, tokens, toolCalls, durationMs. Absent values drop out entirely rather
 * than rendering a placeholder.
 */
export function agentStatSegments(entry: WorkflowAgentEntry): string[] {
	const parts: string[] = [];
	if (entry.agentType) parts.push(entry.agentType);
	const model = formatModel(entry);
	if (model) parts.push(model);
	if (entry.tokens) parts.push(formatCompactTokens(entry.tokens));
	if (entry.toolCalls) parts.push(`${entry.toolCalls} tool call${entry.toolCalls === 1 ? "" : "s"}`);
	if (entry.durationMs) parts.push(formatDuration(entry.durationMs));
	return parts;
}

/**
 * The recovered inline mapping — keyed on the raw entry state. `skipped` and
 * `blocked` are not distinguished here; that is the dialog's job.
 */
function rowGlyph(entry: WorkflowAgentEntry, glyphs: WorkflowGlyphs): WorkflowCardSegment {
	if (entry.state === "done") return { text: glyphs.tick, color: "success" };
	if (entry.state === "error") return { text: glyphs.cross, color: "error" };
	return { text: glyphs.running };
}

/* ------------------------------------------------------------------------- *
 * Layout
 * ------------------------------------------------------------------------- */

/** Trim a line to `width`, cutting inside whichever segment crosses the edge. */
export function clampLine(line: WorkflowCardLine, width: number): WorkflowCardLine {
	const clamped: WorkflowCardLine = [];
	let used = 0;
	for (const segment of line) {
		const segmentWidth = visibleWidth(segment.text);
		if (used + segmentWidth <= width) {
			clamped.push(segment);
			used += segmentWidth;
			continue;
		}
		const room = width - used;
		// truncateToWidth wraps its ellipsis in resets, which would leak escape
		// codes into a layout that is supposed to be plain text until it is themed.
		if (room > 0) {
			clamped.push({ ...segment, text: stripTerminalSequences(truncateToWidth(segment.text, room, "…")) });
		}
		return clamped;
	}
	return clamped;
}

const lineWidth = (line: WorkflowCardLine) => line.reduce((sum, s) => sum + visibleWidth(s.text), 0);

/** Shorten the tool label and stats before giving up space for the workflow name. */
function heading(head: WorkflowHeader, width: number, pointer: string): WorkflowCardLine {
	const nameWidth = visibleWidth(head.name);
	const nameColumn = 16;
	// Leave a two-cell gutter, a recognizable name and at least one cell of space.
	const available = width - 3 - Math.min(nameWidth, nameColumn);
	const compact = [head.count, head.outcome].filter(Boolean).join(" · ");
	const stats = [head.stats, compact].find((text) => visibleWidth(text) <= available) ?? (head.outcome || head.count);
	const right: WorkflowCardSegment = { text: stats, color: "dim" };
	const room = width - visibleWidth(stats) - 1;
	if (room < 5) return clampLine([right], width);

	// A tool result already has a call row. Only a standalone entry needs a label.
	const left: WorkflowCardLine = [{ text: pointer ? `${pointer} ` : "  ", color: "toolTitle" }];
	// Reserve a common column for short names and two spaces before the stats.
	const labelRoom = room - Math.max(nameColumn, nameWidth) - 5;
	const label = pointer && ["SubagentWorkflow", "Workflow"].find((name) => name.length <= labelRoom);
	if (label) {
		left.push({ text: label, color: "toolTitle", bold: true }, { text: "  " }, { text: head.name, color: "muted" });
	} else {
		left.push({ text: head.name, color: "toolTitle", bold: true });
	}
	const title = clampLine(left, room);
	return [...title, { text: " ".repeat(room + 1 - lineWidth(title)) }, right];
}

/**
 * Build the card.
 *
 * Everything derived — the phase tree, the header counts, the logs, the size
 * warning — comes from `progress.ts`; what happens here is purely arrangement.
 */
export function layoutWorkflowCard(input: WorkflowCardInput): WorkflowCardLine[] {
	const glyphs = input.ascii ? ASCII_GLYPHS : UNICODE_GLYPHS;
	const width = Math.max(1, input.width ?? DEFAULT_WIDTH);
	const now = input.now ?? Date.now();

	const groups = buildPhaseGroups(input.progress, input.meta?.phases);
	const { agents, logs } = collapse(input.progress);
	const totals = stats(input.progress, input.agentCount ?? 0);
	const head = header(input.task, input.meta, groups, input.agentCount ?? 0, now);

	const pointer = input.entry === "expanded" ? glyphs.openPointer : input.entry ? glyphs.pointer : "";
	const lines: WorkflowCardLine[] = [heading(head, width, pointer)];
	let lastAlert: WorkflowCardLine | undefined;
	function alert(text: string, color: "error" | "warning") {
		if (lastAlert && lineWidth(lastAlert) + visibleWidth(text) <= width) {
			lastAlert.push({ text, color });
		} else {
			lastAlert = clampLine([{ text, color }], width);
			lines.push(lastAlert);
		}
	}

	if (input.entry === "collapsed") {
		// A script can finish successfully with child errors or fallback routes.
		if (totals.failedCount) {
			alert(`  ${glyphs.cross} ${totals.failedCount} incomplete`, "error");
		}
		for (const { carrier, count } of groupFallbackFlags(agents.filter(hasFallback))) {
			const text = withLeadingFlag(`  ${glyphs.warning} `, fallbackFlagText(count, carrier), "", width);
			alert(text, "warning");
		}
	} else {
		if (head.subtext) lines.push(clampLine([{ text: `  ${head.subtext}`, color: "dim" }], width));
		appendDetails(lines, groups, logs, glyphs, width);
	}

	const totalTokens = input.totalTokens ?? agents.reduce((sum, entry) => sum + (entry.tokens ?? 0), 0);
	const warning = sizeWarning({
		scheduledAgents: Math.max(input.agentCount ?? 0, totals.total),
		startedAgents: totals.started,
		totalTokens,
		agentCap: input.agentCap,
		tokenCap: input.tokenCap,
	});
	if (warning) {
		const stop = input.entry ? "" : " · /agents → Workflows to stop";
		alert(`  ${glyphs.warning} Large workflow${stop}`, "warning");
	}
	return lines;
}

/** The phase tree and logs shared by tool results and open transcript entries. */
function appendDetails(
	lines: WorkflowCardLine[],
	groups: PhaseGroup[],
	logs: string[],
	glyphs: WorkflowGlyphs,
	width: number,
): void {
	// Stats line up in one column across the whole card, not per group, so the
	// eye can scan them; a label past the cap just pushes its own stats along.
	const labelColumn = Math.min(
		LABEL_COLUMN_MAX,
		Math.max(0, ...groups.flatMap((group) => group.agents.map((a) => visibleWidth(a.label)))),
	);

	groups.forEach((group, groupIndex) => {
		const lastGroup = groupIndex === groups.length - 1;
		lines.push(
			clampLine(
				[
					{ text: "  " },
					// One box, not a stack of them: only the first group opens it and
					// only the last closes it. Everything between branches off the side,
					// or three phases read as three half-drawn boxes.
					{
						text: `${lastGroup ? glyphs.groupBottom : groupIndex === 0 ? glyphs.groupTop : glyphs.groupMid} `,
						color: "dim",
					},
					{ text: group.title },
				],
				width,
			),
		);

		const rail = lastGroup ? "  " : `${glyphs.vertical} `;
		group.agents.forEach((entry, agentIndex) => {
			const lastAgent = agentIndex === group.agents.length - 1;
			const warning = hasFallback(entry);
			const flag = entry.modelTier || warning ? fallbackFlagText(1, entry) : "";
			const flagColor = warning ? "warning" : "dim";
			const segments: WorkflowCardLine = [
				{ text: "  " },
				{ text: rail, color: "dim" },
				{ text: `${lastAgent ? glyphs.lastBranch : glyphs.branch} `, color: "dim" },
				rowGlyph(entry, glyphs),
				{ text: " " },
			];
			// Give a long tier its own line before it crowds the agent name out of the tree.
			const indent = lineWidth(segments);
			const labelWidth = visibleWidth(entry.label);
			const inline = flag && indent + visibleWidth(flag) + 1 + Math.min(6, labelWidth) <= width;
			if (inline) segments.push({ text: `${flag} `, color: flagColor });
			const pad = Math.max(0, labelColumn - labelWidth - (inline ? visibleWidth(flag) + 1 : 0));
			segments.push({ text: entry.label });
			let room = width - lineWidth(segments) - pad;
			const statParts = agentStatSegments(entry);
			// A replayed agent may have no tokens or duration. Keep its source first.
			if (entry.cached)
				statParts.unshift(room >= 3 + visibleWidth(REPLAYED_ANNOTATION) ? REPLAYED_ANNOTATION : "replayed");
			let gap = " ".repeat(pad);
			for (const part of statParts) {
				const size = 3 + visibleWidth(part);
				if (size > room) continue;
				segments.push({ text: `${gap} · ${part}`, color: "dim" });
				gap = "";
				room -= size;
			}
			lines.push(clampLine(segments, width));
			if (flag && !inline) {
				const note = withLeadingFlag("", flag, "", width, { carrier: entry });
				if (note) {
					const space = Math.min(indent, width - visibleWidth(note));
					lines.push([{ text: " ".repeat(space) + note, color: flagColor }]);
				}
			}
		});
	});

	// ---- log() output, below the tree ----
	for (const message of logs) {
		const [first, ...rest] = message.split("\n");
		lines.push(clampLine([{ text: `  ${glyphs.log}  ${first}`, color: "dim" }], width));
		for (const continuation of rest) {
			lines.push(clampLine([{ text: `     ${continuation}`, color: "dim" }], width));
		}
	}
}

/* ------------------------------------------------------------------------- *
 * Rendering
 * ------------------------------------------------------------------------- */

/** The card as plain text — what the layout tests assert against. */
export function plainWorkflowCardLines(lines: readonly WorkflowCardLine[]): string[] {
	return lines.map((line) => line.map((segment) => segment.text).join(""));
}

/** Apply the theme. Nothing here changes the layout, only its colours. */
export function styleWorkflowCardLines(lines: readonly WorkflowCardLine[], theme: Theme): string[] {
	return lines.map((line) =>
		line
			.map((segment) => {
				const text = segment.bold ? theme.bold(segment.text) : segment.text;
				return segment.color ? theme.fg(segment.color, text) : text;
			})
			.join(""),
	);
}

/** The card as a component, for a tool result or a session entry renderer. */
export function renderWorkflowCard(input: WorkflowCardInput, theme: Theme): Component {
	let cached: { width: number; lines: string[] } | undefined;
	return {
		render(width) {
			if (width < 1) return [];
			if (cached?.width !== width) {
				const lines = styleWorkflowCardLines(layoutWorkflowCard({ ...input, width }), theme);
				cached = { width, lines };
			}
			return cached.lines;
		},
		invalidate() {
			cached = undefined;
		},
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/** One saved progress entry with the fields the card reads without a fallback. */
function isProgressEntry(value: unknown): boolean {
	if (!isRecord(value)) return false;
	if (value.type === "workflow_log") return typeof value.message === "string";
	if (typeof value.index !== "number") return false;
	if (value.type === "workflow_phase") return typeof value.title === "string";
	return value.type === "workflow_agent" && typeof value.label === "string" && typeof value.state === "string";
}

/** Saved script metadata is optional. Its declared phases need titles. */
function isCardMeta(value: unknown): boolean {
	if (value === undefined) return true;
	if (!isRecord(value) || typeof value.name !== "string") return false;
	const { phases } = value;
	if (phases === undefined) return true;
	return Array.isArray(phases) && phases.every((phase) => isRecord(phase) && typeof phase.title === "string");
}

/**
 * Whether the entry renderer puts a workflow card in the transcript. The data
 * comes back from a session file, so check every field the card reads.
 */
export function hasWorkflowCard(data: unknown): data is WorkflowEntryData {
	if (typeof data !== "object" || data === null) return false;
	const entry = data as Partial<Record<keyof WorkflowEntryData, unknown>>;
	return (
		typeof entry.name === "string" &&
		typeof entry.status === "string" &&
		typeof entry.startTime === "number" &&
		typeof entry.agentCount === "number" &&
		typeof entry.totalTokens === "number" &&
		Array.isArray(entry.progress) &&
		entry.progress.every(isProgressEntry) &&
		isCardMeta(entry.meta)
	);
}

/**
 * The card for a session entry, from the JSON a flag-launched run persisted.
 *
 * Pi rebuilds the entry on each disclosure change. The saved data stays intact.
 * Return undefined for missing or malformed data so Pi skips it.
 */
export function renderWorkflowEntryCard(data: unknown, theme: Theme, expanded: boolean): Component | undefined {
	if (!hasWorkflowCard(data)) return undefined;
	return renderWorkflowCard(
		{
			progress: data.progress,
			task: {
				status: data.status,
				workflowName: data.name,
				startTime: data.startTime,
				endTime: data.endTime,
			},
			meta: data.meta,
			agentCount: data.agentCount,
			totalTokens: data.totalTokens,
			entry: expanded ? "expanded" : "collapsed",
		},
		theme,
	);
}

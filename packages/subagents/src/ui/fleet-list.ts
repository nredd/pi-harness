/**
 * fleet-list.ts — Claude Code-style "FleetView" list rendered below the editor.
 *
 * Starts as a one-line state/count summary; ctrl+shift+a toggles the full list.
 * ctrl+shift+k, pressed twice within three seconds, stops every running agent, workflow, and task.
 * Shows `main` + each running/queued subagent as a navigable list. Pressing ↓ (or
 * ←) at an empty prompt activates the list; ↑/↓ move the selection (filled ● marker),
 * Enter opens the selected agent's live conversation overlay, Esc returns to the prompt.
 * A viewer stays open when its agent finishes; finished agents linger briefly in the list.
 *
 * Mechanics (see plan): the list is a `belowEditor` widget (render-only), and ALL key
 * handling goes through `onTerminalInput` — which fires before the focused editor and
 * can `consume` keys — gated on `getEditorText() === ""` so normal typing is untouched.
 */

import {
	isKeyRelease,
	isKeyRepeat,
	Key,
	matchesKey,
	type ScrollViewScrollbar,
	stripTerminalSequences,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { hasAgentBadge, renderAgentName } from "../agent-color.ts";
import { type AgentManager, isTopLevelAgent, markConsumed } from "../agent-manager.ts";
import { type Clock, realClock, type TimerHandle } from "../clock.ts";
import type { RunningDetached } from "../detached-results.ts";
import {
	type ExternalTaskControls,
	type ExternalTaskSnapshot,
	type ExternalTaskStatus,
	isLiveExternalTaskStatus,
	type StepItem,
	type StepStatus,
	type StepsSnapshot,
	type TasksChangedPayload,
} from "../events.ts";
import { describeModelCall } from "../model-call.ts";
import { cleanTodoText } from "../status-note.ts";
import type { AgentRecord, ViewerMarkdownMode } from "../types.ts";
import { getLifetimeCost, getLifetimeTotal } from "../usage.ts";
import {
	type AgentActivity,
	buildInvocationTags,
	compactThinkingTag,
	fgRuns,
	formatCost,
	formatTokens,
	type StyledRun,
	type Theme,
	TURN_LIMIT_MARK,
} from "./agent-widget.ts";
import {
	ConversationViewer,
	getConversationOverlayOptions,
	type ViewerBackgroundAction,
} from "./conversation-viewer.ts";
import { fallbackFlag, hasFallback, withLeadingFlag } from "./fallback-flag.ts";
import {
	FleetJournal,
	type FleetJournalEntry,
	type FleetSnapshot,
	fleetAlert,
	MAX_COMPACT_ALERT_COUNT,
} from "./fleet-state.ts";
import { externalTaskStyle, StepsChecklistViewer, stepStatusStyle, TaskOutputViewer } from "./task-viewer.ts";

/** Matches the todo/monitor disclosure shortcut family; arrows keep their navigation roles. */
export const FLEET_COLLAPSE_KEY = "ctrl+shift+a";
/** Stop every running agent, workflow, and task: Claude Code's `ctrl+x ctrl+k`, minus pi's `ctrl+x` (copy). */
export const STOP_ALL_KEY = "ctrl+shift+k";
/** A second stop-all press within this window confirms the first. */
export const STOP_ALL_CONFIRM_MS = 3000;
/** Quiet-period debounce bounds journal writes per toggle burst; shutdown flushes immediately. */
export const FLEET_DISCLOSURE_SETTLE_MS = 300;

/** Existing result-consumption semantics also acknowledge a failed fleet row. */
function isOutstandingFailure(record: AgentRecord): boolean {
	return (record.status === "error" || record.status === "aborted") && !record.resultConsumed;
}

/** Widget key for the below-editor fleet list. */
const FLEET_KEY = "fleet";
/** Max fleet rows shown at once; extras collapse into indicator rows. */
const MAX_AGENT_ROWS = 5;
/** Agent rows left in the block once an overflowing window shows both indicators. */
const MIDDLE_AGENT_ROWS = Math.max(1, MAX_AGENT_ROWS - 2);
/** Agent rows at a scroll edge: the edge's unused indicator slot holds one more row. */
const EDGE_AGENT_ROWS = MAX_AGENT_ROWS - 1;
/** Re-render cadence so elapsed/token stats tick while agents run. */
const TICK_MS = 200;
/** How long a finished agent lingers in the list before it drops out. */
const FINISHED_LINGER_MS = 4000;

/** Minimal UI surface the FleetView needs from `ctx.ui` (structural subset). */
export type FleetUICtx = {
	/** Footer status slot, when the host has one. A lone finished checklist moves there. */
	setStatus?(key: string, text: string | undefined): void;
	setWidget(
		key: string,
		content:
			| undefined
			| ((tui: any, theme: Theme) => { render(width: number): string[]; invalidate(): void; dispose?(): void }),
		options?: { placement?: "aboveEditor" | "belowEditor" },
	): void;
	onTerminalInput(handler: (data: string) => { consume?: boolean; data?: string } | undefined): () => void;
	getEditorText(): string;
	notify(message: string, type?: "info" | "warning" | "error"): void;
	custom<T>(
		factory: (
			tui: any,
			theme: Theme,
			keybindings: any,
			done: (result: T) => void,
		) => { render(width: number): string[]; invalidate(): void; dispose?(): void },
		options?: { overlay?: boolean; overlayOptions?: unknown; onHandle?: (handle: unknown) => void },
	): Promise<T>;
};

/**
 * A workflow run, as the fleet list needs to see it.
 *
 * Narrow on purpose: the list knows nothing about `WorkflowTask`, the runtime
 * or the dialog, so it stays as testable as it was when it only held agents.
 * The extension maps its tasks into this shape and injects an opener.
 */
export interface FleetWorkflow {
	id: string;
	/** The `meta.name` of the run, or its id when the script named nothing. */
	name: string;
	status: "running" | "completed" | "failed" | "killed" | "paused";
	doneCount: number;
	totalCount: number;
	startedAt: number;
	/** Set once the run settles, which is what freezes its clock. */
	completedAt?: number;
	tokens: number;
	/** Stable, weakly observed owner when the source rebuilds its display projection each tick. */
	observationKey?: object;
}

/** An active scheduled subagent job projected into the Fleet roster. */
export interface FleetScheduledAgent {
	id: string;
	name: string;
	schedule: string;
	subagentType: string;
	nextRun?: string;
	quotaParked?: boolean;
	lastStatus?: string;
	runCount: number;
}

/** Optional unified deck items included in the collapsed summary bar. */
export interface FleetSummaryExtras {
	steps?: readonly StepItem[];
	externalTasks?: readonly ExternalTaskSnapshot[];
	scheduled?: readonly FleetScheduledAgent[];
}

type MainEntry = { kind: "main" };
type StepsEntry = { kind: "steps"; steps: readonly StepItem[] };
type AgentEntry = { kind: "agent"; record: AgentRecord };
type WorkflowEntry = { kind: "workflow"; workflow: FleetWorkflow };
type ScheduledAgentEntry = { kind: "scheduled"; job: FleetScheduledAgent };
type ExternalTaskEntry = { kind: "task"; task: ExternalTaskSnapshot };
type RosterRow = StepsEntry | WorkflowEntry | AgentEntry | ScheduledAgentEntry | ExternalTaskEntry;
type FleetEntry = MainEntry | RosterRow;

/** The key of the `main` row, which every roster starts with. */
const MAIN_KEY = "main";

/** What a roster row is, whatever position it holds: the selection follows this, never an index. */
function entryKey(entry: FleetEntry): string {
	switch (entry.kind) {
		case "main":
			return MAIN_KEY;
		case "steps":
			return "steps";
		case "workflow":
			return `workflow:${entry.workflow.id}`;
		case "agent":
			return `agent:${entry.record.id}`;
		case "scheduled":
			return `scheduled:${entry.job.id}`;
		case "task":
			return `task:${entry.task.id}`;
	}
}

/** `11s` — integer seconds, no decimal/suffix (matches Claude Code, unlike formatMs). */
export function formatFleetElapsed(ms: number): string {
	return `${Math.max(0, Math.round(ms / 1000))}s`;
}

/** `↓ 13.1k tokens`: a down-arrow ahead of the shared token count. */
export function formatFleetTokens(count: number): string {
	return `↓ ${formatTokens(count)}`;
}

/**
 * Place `right` flush to `width`, truncating `left` to what the stats leave.
 * The final clamp guarantees the line never exceeds `width` (which would wrap and
 * desync pi's line-diff → flicker) even on a terminal too narrow for the stats.
 */
function rightAlign(left: string, right: string, width: number): string {
	const rightW = visibleWidth(right);
	const maxLeft = Math.max(0, width - rightW - 1);
	const leftClamped = truncateToWidth(left, maxLeft, maxLeft >= 3 ? "..." : "…");
	const gap = Math.max(leftClamped ? 1 : 0, width - visibleWidth(leftClamped) - rightW);
	return truncateToWidth(leftClamped + " ".repeat(gap) + right, width, width >= 3 ? "..." : "…");
}

/** One agent-row tail column. */
interface TailSlot {
	/**
	 * Pad after the cell, left-aligning it. Unset pads before the cell, so every
	 * other column ends on the same right edge whether or not a row has a value.
	 */
	readonly padEnd?: true;
	/**
	 * How early the column goes when the tail leaves the name too little room (1 first),
	 * while the row still has its columns. Unset stays for as long as the columns do.
	 */
	readonly drop?: number;
	/**
	 * How early the cell goes from a narrow row, whose tail has collapsed to a state mark and
	 * unpadded cells (1 first). Unset stays: the state mark and the elapsed time outrank spend.
	 */
	readonly narrow?: number;
}

/** Agent-row tail columns, left to right. */
const TAIL_SLOTS: readonly TailSlot[] = [
	{ padEnd: true }, // state: glyph + label
	{ drop: 3 }, // model
	{ drop: 2 }, // thinking level
	{ drop: 1 }, // live model-call activity
	{}, // elapsed
	{ narrow: 1 }, // tokens
	{ narrow: 2 }, // cost
];

/**
 * Columns the tail must leave for the bullet, the name and the start of the description.
 * Every step that narrows the tail is taken to get back above this floor, so the name is
 * what the row keeps: optional columns go first, then the columns collapse, then spend goes.
 */
const MIN_LEFT_WIDTH = 24;

/** How the stats tail of every agent row is laid out at one width. */
type TailPlan =
	/** Padded columns under `widths`, one per {@link TAIL_SLOTS} entry; a zero width is a dropped column. */
	| { readonly narrow: false; readonly widths: readonly number[] }
	/** A narrow row: the state mark, then the unpadded cells of `slots`, a space apart. */
	| { readonly narrow: true; readonly slots: readonly number[] };

/** Columns a flag takes ahead of the name, with its separator. */
interface FlagReserve {
	/** The widest flag of any row. */
	readonly any: number;
	/** The widest flag that reports a fallback, the only kind a narrow row draws. */
	readonly warning: number;
}

/** Drop lowest-value columns in rank order until wide layout leaves {@link MIN_LEFT_WIDTH}, or return `undefined`. */
function planWideTail(widths: readonly number[], room: number): Extract<TailPlan, { narrow: false }> | undefined {
	const fitted = [...widths];
	const columns = () => {
		const used = fitted.filter((w) => w > 0);
		return used.reduce((sum, w) => sum + w, 0) + 3 * Math.max(0, used.length - 1);
	};
	const droppable = TAIL_SLOTS.map((slot, i) => ({ i, rank: slot.drop ?? 0 }))
		.filter((c) => c.rank > 0)
		.sort((x, y) => x.rank - y.rank);
	for (const { i } of droppable) {
		if (room - columns() >= MIN_LEFT_WIDTH) break;
		fitted[i] = 0;
	}
	return room - columns() >= MIN_LEFT_WIDTH ? { narrow: false, widths: fitted } : undefined;
}

/** Narrow layout: the state mark, then unpadded non-droppable cells while they fit above {@link MIN_LEFT_WIDTH}. */
function planNarrowTail(widths: readonly number[], narrowRoom: number): Extract<TailPlan, { narrow: true }> {
	const cells = TAIL_SLOTS.map((slot, i) => ({ i, slot })).filter(
		({ i, slot }) => i > 0 && !slot.drop && widths[i]! > 0,
	);
	const kept = cells.filter(({ slot }) => !slot.narrow).map(({ i }) => i);
	const spend = cells.filter(({ slot }) => slot.narrow).sort((x, y) => x.slot.narrow! - y.slot.narrow!);
	const tail = (slots: readonly number[]) => slots.reduce((sum, i) => sum + 1 + widths[i]!, 1);
	while (spend.length > 0 && narrowRoom - tail([...kept, ...spend.map(({ i }) => i)]) < MIN_LEFT_WIDTH) spend.shift();
	return { narrow: true, slots: [...kept, ...spend.map(({ i }) => i)].sort((x, y) => x - y) };
}

/**
 * Lay out the tail for `width` columns from the widest cell of each slot. Columns are dropped
 * lowest value first until the tail leaves {@link MIN_LEFT_WIDTH}. When it still does not, the
 * row turns narrow, which keeps tokens and cost only while they fit above the same floor.
 */
function planTail(widths: readonly number[], width: number, flags: FlagReserve): TailPlan {
	return planWideTail(widths, width - flags.any) ?? planNarrowTail(widths, width - flags.warning);
}

/** Format an agent row's right-hand tail and its visible width according to `plan`. */
function formatAgentTail(
	cells: readonly string[],
	state: FleetState,
	tone: "text" | "dim",
	theme: Theme,
	plan: TailPlan,
): { right: string; tailWidth: number } {
	if (plan.narrow) {
		// A state word, separators and column padding are not what a narrow row is for:
		// the state keeps its mark and color, and each cell left stands unpadded.
		const kept = plan.slots.map((i) => cells[i]!).filter(Boolean);
		return {
			right: fgRuns(theme, tone, [{ styled: theme.fg(state.color, state.glyph) }, ...kept], " "),
			tailWidth: kept.reduce((sum, cell) => sum + 1 + visibleWidth(cell), visibleWidth(state.glyph)),
		};
	}
	// Fixed-width slots (blank where a row has no value) keep each column at the
	// same cells on every row; an all-empty column is dropped.
	const columns = TAIL_SLOTS.map((slot, i): StyledRun | undefined => {
		if (plan.widths[i] === 0) return undefined;
		// `tailCells` fills every slot, with "" where a row has no value.
		const pad = " ".repeat(plan.widths[i]! - visibleWidth(cells[i]!));
		// The state cell carries its own color; every other cell takes the row's.
		return slot.padEnd ? { styled: cells[i] + pad } : pad + cells[i];
	}).filter((c) => c !== undefined);
	return {
		right: fgRuns(theme, tone, columns, " · "),
		tailWidth: plan.widths.reduce((sum, w) => sum + w, 0) + 3 * (columns.length - 1),
	};
}

/** Which bucket a state counts under in an overflow summary. */
type StateBucket = "running" | "queued" | "paused" | "done" | "stopped" | "failed";

/** How one agent or run state reads: a glyph AND a word, so colour is never the only cue. */
interface FleetState {
	glyph: string;
	label: string;
	color: string;
	bucket: StateBucket;
}

/** The state of an agent record. */
function agentState(status: AgentRecord["status"]): FleetState {
	switch (status) {
		case "queued":
			return { glyph: "◦", label: "queued", color: "muted", bucket: "queued" };
		case "running":
			return { glyph: "▶", label: "running", color: "accent", bucket: "running" };
		case "completed":
			return { glyph: "✓", label: "done", color: "success", bucket: "done" };
		case "steered":
			return { ...TURN_LIMIT_MARK, label: "limit", bucket: "done" };
		case "stopped":
			return { glyph: "■", label: "stopped", color: "dim", bucket: "stopped" };
		case "aborted":
			return { glyph: "✗", label: "aborted", color: "error", bucket: "failed" };
		case "error":
			return { glyph: "✗", label: "failed", color: "error", bucket: "failed" };
	}
}

/** The bucket a workflow run counts under in an overflow summary. */
function workflowBucket(status: FleetWorkflow["status"]): StateBucket {
	switch (status) {
		case "running":
			return "running";
		case "paused":
			return "paused";
		case "completed":
			return "done";
		case "failed":
		case "killed":
			return "failed";
	}
}

/** The bucket an external task counts under in an overflow summary. */
function externalTaskBucket(status: ExternalTaskStatus): StateBucket {
	if (isLiveExternalTaskStatus(status)) return "running";
	switch (status) {
		case "completed":
			return "done";
		case "failed":
			return "failed";
		default:
			return "stopped";
	}
}

function stepProgress(steps: readonly StepItem[]): string {
	return `${steps.filter((step) => step.status === "done").length}/${steps.length}`;
}

function fittingHint(hints: readonly string[], width: number): string | undefined {
	return hints.find((text) => visibleWidth(text) <= width);
}

/**
 * The checklist badge with the whole counts that fit beside it, and how many of `parts` those are.
 * Counts and the expand shortcut stay whole. Only the step title can be clipped.
 */
function deckLayout(badge: string, title: string | undefined, parts: readonly string[], available: number) {
	const tail = [...parts, `${FLEET_COLLAPSE_KEY} to expand`].join(" · ");
	const minimum = badge ? visibleWidth(`${badge}${title ? " steps" : ""} · `) : 0;
	let suffix = "";
	let kept = 0;
	for (const part of parts) {
		const next = suffix ? `${suffix} · ${part}` : part;
		if (visibleWidth(next) + minimum > available) break;
		suffix = next;
		kept++;
	}
	if (visibleWidth(tail) + minimum <= available) suffix = tail;
	const space = suffix ? available - visibleWidth(suffix) - 3 : available;
	if (!badge || space < visibleWidth(badge)) return { text: suffix, kept };
	const room = space - visibleWidth(badge) - 1;
	// Clipped as plain text: the summary is painted once, as a whole, by its caller.
	const titled = title && room >= 2 ? `${badge} ${stripTerminalSequences(truncateToWidth(title, room, "…"))}` : badge;
	return { text: suffix ? `${titled} · ${suffix}` : titled, kept };
}

/**
 * The collapsed checklist with its counts. Skipped steps spell `N skipped` only while every
 * count fits beside it; otherwise they fold into the badge (`[2/4] ⊘1`), which leaves the
 * columns to the active title and the other counts.
 */
function deckSummary(steps: readonly StepItem[], counts: string[], available: number): string {
	const progress = steps.length ? `[${stepProgress(steps)}]` : "";
	const active = steps.find((step) => step.status === "in_progress")?.title;
	const skipped = steps.filter((step) => step.status === "skipped").length;
	const labelled = deckLayout(
		progress,
		active || "steps",
		skipped ? [`${skipped} skipped`, ...counts] : counts,
		available,
	);
	if (skipped) {
		const compact = `${progress} ⊘${skipped}`;
		if (labelled.kept <= counts.length && visibleWidth(compact) <= available) {
			return deckLayout(compact, active, counts, available).text;
		}
		return labelled.text;
	}
	// When no step is active, the filler word `steps` yields before any count drops.
	if (!active && labelled.kept < counts.length) {
		return deckLayout(progress, undefined, counts, available).text;
	}
	return labelled.text;
}

/** Keep failures visible even when another step supplies the active title. */
function checklistStatus(steps: readonly StepItem[]): StepStatus {
	for (const status of ["failed", "in_progress", "pending", "skipped"] as const) {
		if (steps.some((step) => step.status === status)) return status;
	}
	return "done";
}

const STEP_BUCKET: Record<StepStatus, StateBucket> = {
	failed: "failed",
	in_progress: "running",
	pending: "queued",
	skipped: "done",
	done: "done",
};

/** The bucket a roster row counts under in an overflow summary. */
function rowBucket(row: RosterRow): StateBucket {
	switch (row.kind) {
		case "workflow":
			return workflowBucket(row.workflow.status);
		case "agent":
			return agentState(row.record.status).bucket;
		case "steps":
			return STEP_BUCKET[checklistStatus(row.steps)];
		case "scheduled":
			return row.job.quotaParked ? "paused" : "queued";
		case "task":
			return externalTaskBucket(row.task.status);
	}
}

const BUCKET_ORDER: readonly StateBucket[] = ["running", "queued", "paused", "failed", "stopped", "done"];

/** `3 running, 1 failed` for the rows an indicator hides. */
function summarizeHidden(rows: readonly RosterRow[]): string {
	const counts = new Map<StateBucket, number>();
	for (const row of rows) {
		const bucket = rowBucket(row);
		counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
	}
	return BUCKET_ORDER.filter((b) => counts.has(b))
		.map((b) => `${counts.get(b)} ${b}`)
		.join(", ");
}

/** Unacknowledged failures and routing alerts stay ahead of counts and controls. */
function fleetFlag(
	agents: readonly AgentRecord[],
	workflows: readonly FleetWorkflow[],
	parked: number,
	externalTasks: readonly ExternalTaskSnapshot[],
	steps: readonly StepItem[],
	overflowFailures: number,
	width: number,
	theme: Theme,
): string {
	const failed =
		steps.filter((step) => step.status === "failed").length +
		agents.filter((agent) => agentState(agent.status).bucket === "failed").length +
		workflows.filter((workflow) => workflowBucket(workflow.status) === "failed").length +
		externalTasks.filter((task) => task.status === "failed").length +
		overflowFailures;
	const paused = workflows.filter((run) => run.status === "paused").length;
	const fallback = agents.filter(hasFallback).length;
	// Actionable counts lead. Cap ONLY compact counts, then remove spaces before
	// dropping any alert: all four fit at 20 columns even for arbitrarily large fleets.
	const alerts = [
		{ count: failed, label: "failed", key: "E" },
		{ count: parked, label: "parked", key: "P" },
		{ count: paused, label: "paused", key: "B" },
		{ count: fallback, label: "fallback", key: "F" },
	].filter((alert) => alert.count > 0);
	let flagText = alerts.length ? `[${alerts.map((a) => `${a.count} ${a.label}`).join(", ")}]` : "";
	if (visibleWidth(flagText) > width) {
		const compact = alerts.map(
			(a) => `${a.key}${a.count > MAX_COMPACT_ALERT_COUNT ? `${MAX_COMPACT_ALERT_COUNT}+` : a.count}`,
		);
		flagText = `[${compact.join(" ")}]`;
		if (visibleWidth(flagText) > width) flagText = `[${compact.join("")}]`;
		// Below the supported 20-column floor, shed lowest-priority alerts first.
		// Failure is first and never becomes the shared helper's misleading [fb].
		while (visibleWidth(flagText) > width && compact.length > 1) {
			compact.pop();
			flagText = `[${compact.join("")}]`;
		}
		// `withLeadingFlag` renders nothing at all at zero width.
		if (visibleWidth(flagText) > width) flagText = "!";
	}
	return flagText ? theme.fg(failed ? "error" : "warning", flagText) : "";
}

/** One bounded line, including zero agents; the controller still hides an empty fleet. */
export function renderFleetSummary(
	agents: readonly AgentRecord[],
	workflows: readonly FleetWorkflow[],
	parked: number,
	showCost: boolean,
	width: number,
	theme: Theme,
	overflowFailures = 0,
	extras?: FleetSummaryExtras,
): string {
	const steps = extras?.steps ?? [];
	const externalTasks = extras?.externalTasks ?? [];
	const scheduled = extras?.scheduled ?? [];
	const flag = fleetFlag(agents, workflows, parked, externalTasks, steps, overflowFailures, width, theme);
	const cost = showCost ? formatCost(agents.reduce((sum, agent) => sum + getLifetimeCost(agent.lifetimeUsage), 0)) : "";
	if (steps.length > 0 || externalTasks.length > 0 || scheduled.length > 0) {
		const agentCount = agents.length + workflows.length;
		const cmdCount = externalTasks.filter((t) => t.kind === "command").length;
		const monitorCount = externalTasks.filter((t) => t.kind === "monitor").length;
		const scheduleCount = externalTasks.filter((t) => t.kind === "schedule").length + scheduled.length;
		const parts = [
			agentCount > 0 ? `${agentCount} agent${agentCount === 1 ? "" : "s"}` : "",
			cmdCount > 0 ? `${cmdCount} cmd${cmdCount === 1 ? "" : "s"}` : "",
			monitorCount > 0 ? `${monitorCount} monitor${monitorCount === 1 ? "" : "s"}` : "",
			scheduleCount > 0 ? `${scheduleCount} schedule${scheduleCount === 1 ? "" : "s"}` : "",
			parked > 0 ? `${parked} parked` : "",
			cost,
		].filter(Boolean);
		return withLeadingFlag("", flag, (available) => theme.fg("dim", deckSummary(steps, parts, available)), width);
	}
	const rows: (AgentEntry | WorkflowEntry)[] = [
		...agents.map((record) => ({ kind: "agent" as const, record })),
		...workflows.map((workflow) => ({ kind: "workflow" as const, workflow })),
	];
	const summary =
		[summarizeHidden(rows), overflowFailures ? `${overflowFailures} more failed` : ""].filter(Boolean).join(", ") ||
		"0 running";
	const counts = `agents: ${summary}${parked ? `, ${parked} parked` : ""}${cost ? ` · ${cost}` : ""}`;
	return withLeadingFlag(
		"",
		flag,
		(available) => {
			const shortcut = `${counts} · ${FLEET_COLLAPSE_KEY}`;
			const text = fittingHint([`${shortcut} to expand`, shortcut], available);
			return theme.fg("dim", text ?? truncateToWidth(counts, available, "…"));
		},
		width,
	);
}

export class FleetList {
	private ui: FleetUICtx | undefined;
	/** The host screen, from the first widget mount until the UI context goes: it outlives each widget. */
	private tui: any | undefined;
	private inputUnsub: (() => void) | undefined;
	private widgetRegistered = false;
	/** The registered widget component, so a late `dispose()` of a replaced one is ignored. */
	private component: object | undefined;
	private timer: TimerHandle | undefined;

	private enabled = true;
	/** Explicit session choice. Navigation temporarily reveals rows without changing it. */
	private readonly journal = new FleetJournal();
	private disclosureTimer: TimerHandle | undefined;
	/** Weak observation prevents repeated journal lookups, without retaining manager records. */
	private readonly observed = new WeakMap<AgentRecord, boolean>();
	private readonly observedWorkflows = new WeakMap<object, number>();
	/** Quota parking has no AgentRecord; the scheduler supplies its enabled-job count. */
	private parkedSource: () => number = () => 0;
	/** What the stop-all chord stops; the extension supplies it. */
	private stopAll: () => { agents: number; workflows: number } = () => ({ agents: 0, workflows: 0 });
	/** When the stop-all chord was first pressed, while its confirmation window is open. */
	private stopAllArmedAt: number | undefined;
	/** Whether arrow keys currently navigate the list (vs. flow to the editor). */
	private active = false;
	/**
	 * The selected row by identity ({@link entryKey}), so a roster that changes between two keys
	 * cannot move Enter onto another row. `index` is where the row last stood: when it leaves the
	 * roster, the selection moves to the row now nearest that position.
	 */
	private selected = { key: MAIN_KEY, index: 0 };
	/** Set while a conversation overlay is open; calling it closes the overlay. */
	private viewerClose: (() => void) | undefined;
	private viewingAgentId: string | undefined;
	/** Injected by the extension; absent until workflows are wired (or at all). */
	private workflowSource: (() => readonly FleetWorkflow[]) | undefined;
	private openWorkflow: ((id: string) => Promise<void> | void) | undefined;
	/**
	 * Set while the workflow inspector is up.
	 *
	 * It does the two jobs `viewerClose` does for an agent's overlay — keep the
	 * list out of the dialog's keys, and remember which row to come back to —
	 * minus the close handle, because that overlay belongs to the extension.
	 */
	private viewingWorkflowId: string | undefined;
	/** Active steps checklist from `pi-harness:steps:v1`. */
	private steps: readonly StepItem[] = [];
	/** Footer text standing in for the collapsed bar, with the host call that removes it. */
	private stepStatus: { text: string; clear: () => void } | undefined;
	/** External tasks and control lookup from `pi-harness:tasks:v1`. */
	private externalTaskSnapshots: readonly ExternalTaskSnapshot[] = [];
	private externalTaskControls: ((taskId: string) => ExternalTaskControls | undefined) | undefined;
	/** Active scheduled subagents injected from `SubagentScheduler`. */
	private scheduledSource: () => readonly FleetScheduledAgent[] = () => [];
	private openScheduled: ((id: string) => Promise<void> | void) | undefined;
	/** Set while the steps or external task overlay is open. */
	private viewingTaskId: string | undefined;
	private viewingSteps = false;

	private manager: AgentManager;
	private agentActivity: Map<string, AgentActivity>;
	private showCost: () => boolean;
	private viewerMarkdown?: () => ViewerMarkdownMode;
	private onViewerMarkdown?: (mode: ViewerMarkdownMode) => void;
	private scrollbarMode: () => ScrollViewScrollbar;
	private backgroundAction?: (record: AgentRecord, notify: (message: string) => void) => ViewerBackgroundAction;
	private showModel: () => boolean;
	private detachedSource: () => readonly RunningDetached[];
	private readonly clock: Clock;
	private readonly options: { sessionFor?: (record: AgentRecord) => AgentRecord["session"] };
	constructor(
		manager: AgentManager,
		agentActivity: Map<string, AgentActivity>,
		/**
		 * Read live at render time. Whether each row shows an estimated cost after
		 * its token count. Defaults to off — the extension supplies the user's
		 * `showCost` setting.
		 */
		showCost: () => boolean = () => false,
		/**
		 * The user's `viewerMarkdown` setting, for a conversation overlay opened
		 * from here. Read live rather than captured, because the viewer's `m` key
		 * changes it while the overlay is up. Omitted → the viewer's own default.
		 */
		viewerMarkdown?: () => ViewerMarkdownMode,
		/**
		 * Persist a mode chosen with `m` in that overlay, so the key means the same
		 * thing here as it does from `/agents` — one setting, not one per entry
		 * point. Omitted → `m` still cycles, viewer-locally.
		 */
		onViewerMarkdown?: (mode: ViewerMarkdownMode) => void,
		scrollbarMode: () => ScrollViewScrollbar = () => "auto",
		/**
		 * The viewer's `b` for this row's run, supplied by the extension: only it
		 * knows which runs have a tool call waiting to be released, and it owns the
		 * widget this list shares with. Omitted → no `b` affordance.
		 */
		backgroundAction?: (record: AgentRecord, notify: (message: string) => void) => ViewerBackgroundAction,
		/**
		 * Read live at render time. Whether each row names the model and thinking
		 * level it runs at. Defaults to off — the extension supplies the user's
		 * `showModel` setting, which until now only the widget honoured.
		 */
		showModel: () => boolean = () => false,
		/**
		 * Agents still running in an orphaned manager (the instance before a
		 * `/reload`, `/new`, ...). Listed with this session's own and opened,
		 * stopped and steered through the orphan's manager. Omitted -> none.
		 */
		detachedSource: () => readonly RunningDetached[] = () => [],
		clock: Clock = realClock,
		/** @internal Host/test session lookup; a session can disappear after roster construction. */
		options: { sessionFor?: (record: AgentRecord) => AgentRecord["session"] } = {},
	) {
		this.manager = manager;
		this.agentActivity = agentActivity;
		this.showCost = showCost;
		this.viewerMarkdown = viewerMarkdown;
		this.onViewerMarkdown = onViewerMarkdown;
		this.scrollbarMode = scrollbarMode;
		this.backgroundAction = backgroundAction;
		this.showModel = showModel;
		this.detachedSource = detachedSource;
		this.clock = clock;
		this.options = options;
	}

	/** True while any viewer or inspector overlay owns the keyboard. */
	private hasOpenOverlay(): boolean {
		return Boolean(this.viewerClose || this.viewingWorkflowId || this.viewingTaskId || this.viewingSteps);
	}

	/** UI-only disclosure; never claims a dialog's key or touches running work. */
	toggleCollapse(): void {
		if (!this.enabled || !this.ui || this.hasOpenOverlay() || !this.editorHasFocus()) return;
		this.journal.collapsed = this.active ? true : !this.journal.collapsed;
		this.disclosureTimer?.cancel();
		this.disclosureTimer = this.clock.setTimeout(() => this.flushState(), FLEET_DISCLOSURE_SETTLE_MS);
		this.active = false;
		this.selectMain();
		this.update();
	}

	/** Restore the last valid active-branch disclosure entry without writing another entry. */
	restoreSession(
		entries: readonly FleetJournalEntry[] | (() => readonly FleetJournalEntry[]),
		persist: (state: FleetSnapshot) => void,
	): void {
		this.disclosureTimer?.cancel();
		this.disclosureTimer = undefined;
		this.journal.restore(typeof entries === "function" ? entries : () => entries, persist);
		this.active = false;
		this.selectMain();
	}

	/** Flush while the activation's appendEntry/context is still valid. */
	flushState(): void {
		this.disclosureTimer?.cancel();
		this.disclosureTimer = undefined;
		this.journal.flushDisclosure();
	}

	/** Terminal callback and detached-notice ingress, never dependent on a render tick. */
	ingestFailure(value: unknown): void {
		const alert = fleetAlert(value);
		if (alert) this.journal.report(alert);
	}

	/** Shared semantic edge for result consumption, RPC and successful human inspection. */
	acknowledgeFailure(id: string): void {
		this.journal.acknowledge(id);
	}

	/** Inject scheduler display data, without coupling the fleet to scheduling behavior. */
	setParkedSource(source: () => number): void {
		this.parkedSource = source;
	}

	/** Update the active steps checklist snapshot from `pi-harness:steps:v1`. */
	setSteps(snapshot: StepsSnapshot | undefined): void {
		this.steps = snapshot?.steps.map((step) => ({ ...step, title: cleanTodoText(step.title) })) ?? [];
	}

	/** Update external tasks and controls from `pi-harness:tasks:v1`. */
	setExternalTasks(payload: TasksChangedPayload | undefined): void {
		this.externalTaskSnapshots = payload?.tasks ?? [];
		this.externalTaskControls = payload?.getControls;
	}

	/** Wire active scheduled subagents into the navigable roster. */
	setScheduledSource(source: () => readonly FleetScheduledAgent[], open?: (id: string) => Promise<void> | void): void {
		this.scheduledSource = source;
		this.openScheduled = open;
	}

	/** Inject what the stop-all chord stops, without coupling the fleet to workflows or orphans. */
	setStopAll(stop: () => { agents: number; workflows: number }): void {
		this.stopAll = stop;
	}

	/**
	 * The stop-all chord: the first press arms it and says so, a second within
	 * {@link STOP_ALL_CONFIRM_MS} stops everything. A press after the window
	 * re-arms rather than stopping, so a stray key never costs a run.
	 */
	private pressStopAll(): void {
		const now = this.clock.now();
		if (this.stopAllArmedAt === undefined || now - this.stopAllArmedAt > STOP_ALL_CONFIRM_MS) {
			this.stopAllArmedAt = now;
			this.ui?.notify(
				`Press ${STOP_ALL_KEY} again within ${STOP_ALL_CONFIRM_MS / 1000}s to stop every running agent, workflow, and task.`,
				"warning",
			);
			return;
		}
		this.stopAllArmedAt = undefined;
		const { agents, workflows } = this.stopAll();
		let tasks = 0;
		for (const task of this.externalTasks()) {
			if (!isLiveExternalTaskStatus(task.status)) continue;
			const controls = this.externalTaskControls?.(task.id);
			if (!controls) continue;
			tasks++;
			void Promise.resolve(controls.stop()).catch(() => {});
		}
		const message =
			agents + workflows + tasks === 0
				? "Nothing was running."
				: tasks > 0
					? `Stopped ${agents} agent(s), ${workflows} workflow(s), and ${tasks} task(s).`
					: `Stopped ${agents} agent(s) and ${workflows} workflow(s).`;
		this.ui?.notify(message, "info");
		this.update();
	}

	// ---- Lifecycle ----

	setEnabled(enabled: boolean): void {
		if (enabled === this.enabled) return;
		this.enabled = enabled;
		if (!enabled) this.active = false;
		this.update();
	}

	/** Capture the UI context and (re)register the global input handler. */
	setUICtx(ui: FleetUICtx): void {
		if (ui === this.ui) return;
		this.clearStepStatus();
		this.inputUnsub?.();
		this.ui = ui;
		this.widgetRegistered = false;
		this.component = undefined;
		this.tui = undefined;
		this.inputUnsub = ui.onTerminalInput((data) => this.handleKey(data));
	}

	/** Ensure the re-render timer is running (called when an agent spawns). */
	ensureTimer(): void {
		if (!this.timer) this.timer = this.clock.setInterval(() => this.update(), TICK_MS);
	}

	/**
	 * Called when an agent finishes. The viewer (if open on it) stays open so the
	 * final output remains readable, and the row lingers in the list — just refresh.
	 */
	onAgentFinished(_id: string): void {
		this.update();
	}

	dispose(): void {
		this.flushState();
		this.clearStepStatus();
		if (this.timer) {
			this.timer.cancel();
			this.timer = undefined;
		}
		this.inputUnsub?.();
		this.inputUnsub = undefined;
		if (this.viewerClose) {
			this.viewerClose();
			this.viewerClose = undefined;
		}
		this.viewingAgentId = undefined;
		// No handle to close the workflow inspector with, but the list is going
		// away — leaving the id set would keep it swallowing input forever.
		this.viewingWorkflowId = undefined;
		this.viewingTaskId = undefined;
		this.viewingSteps = false;
		if (this.ui && this.widgetRegistered) this.ui.setWidget(FLEET_KEY, undefined);
		this.widgetRegistered = false;
		this.component = undefined;
		this.tui = undefined;
		this.active = false;
		// Null last so a `viewerClose()` microtask above can't re-register the widget.
		this.ui = undefined;
	}

	private clearStepStatus(): void {
		this.stepStatus?.clear();
		this.stepStatus = undefined;
	}

	/** Re-register/refresh the below-editor widget; clears it when nothing remains. */
	update(): void {
		if (!this.ui) return;
		// Summary existence includes pending starts and quota parking: neither has
		// an openable row yet. Navigation still uses the openable roster only.
		const hasTickingWork =
			this.enabled &&
			(this.agentRecords(true).length > 0 ||
				this.workflows().length > 0 ||
				this.scheduledAgents().length > 0 ||
				this.externalTasks().length > 0 ||
				this.parkedSource() > 0);
		const hasOthers = hasTickingWork || this.journal.count > 0;
		const hasRows = this.enabled && (this.steps.length > 0 || hasOthers);
		// A lone finished checklist needs no row. The widget stays registered, with
		// an empty body, so the shortcut and arrow navigation still reach the list.
		const setStatus = this.ui.setStatus?.bind(this.ui);
		const fold =
			setStatus &&
			hasRows &&
			!hasOthers &&
			this.journal.collapsed &&
			!this.active &&
			this.steps.every((step) => step.status === "done");
		const text = `✓ ${stepProgress(this.steps)} ${FLEET_COLLAPSE_KEY}`;
		if (!fold) this.clearStepStatus();
		else if (text !== this.stepStatus?.text) {
			setStatus(FLEET_KEY, text);
			this.stepStatus = { text, clear: () => setStatus(FLEET_KEY, undefined) };
		}

		if (!hasRows) {
			if (this.widgetRegistered) {
				this.ui.setWidget(FLEET_KEY, undefined);
				this.widgetRegistered = false;
			}
			// A just-spawned agent with no session yet counts in `hasRows` (the
			// summary includes pending starts), and that path's `ensureTimer()` keeps
			// ticking until its session appears. So nothing here is starting: stop.
			if (this.timer) {
				this.timer.cancel();
				this.timer = undefined;
			}
			this.active = false;
			this.selectMain();
			return;
		}

		this.selectionIndex();
		if (hasTickingWork) {
			this.ensureTimer(); // keep stats ticking whenever live/lingering work is shown
		} else if (this.timer) {
			this.timer.cancel();
			this.timer = undefined;
		}

		if (!this.widgetRegistered) {
			this.ui.setWidget(
				FLEET_KEY,
				(tui, theme) => {
					this.tui = tui;
					const component = {
						render: (w: number) => this.renderBar(w, theme),
						invalidate: () => {
							this.widgetRegistered = false;
						},
						// Core disposes extension widgets on /reload and plan-mode enter/exit.
						// Reset the flag so the next update() registers a fresh one instead of
						// asking a dead component to re-render. Only the live component counts:
						// a replaced one is disposed after its successor registered.
						dispose: () => {
							if (this.component !== component) return;
							this.component = undefined;
							this.widgetRegistered = false;
						},
					};
					this.component = component;
					return component;
				},
				{ placement: "belowEditor" },
			);
			this.widgetRegistered = true;
		} else {
			this.tui?.requestRender();
		}
	}

	// ---- Roster ----

	/**
	 * Agents shown in the list, ordered earliest-launched first so the ones you
	 * started sooner sit at the top. Every row is openable (has a session), so Enter
	 * never dead-ends. Included: running/queued, plus the agent currently being
	 * viewed, plus recently-finished ones (they linger briefly before dropping out).
	 * Pending agents have no openable row; includePending counts them in the summary.
	 * (`listAgents()` is newest-first, so we re-sort.)
	 */
	private agentRecords(includePending = false): AgentRecord[] {
		const now = this.clock.now();
		// Orphans are live objects, so a settled one is simply skipped; the
		// registry drops it itself. Own records win if an id appears in both.
		const own = this.manager.listAgents();
		const ownIds = new Set(own.map((a) => a.id));
		const orphans = this.detachedSource()
			.map((d) => d.record)
			.filter((r) => !ownIds.has(r.id));
		const records = new Map([...own, ...orphans].map((a) => [a.id, a]));
		for (const a of records.values()) {
			if (!isTopLevelAgent(a) || (a.status !== "error" && a.status !== "aborted")) continue;
			const consumed = !!a.resultConsumed;
			if (this.observed.get(a) === consumed) continue;
			this.observed.set(a, consumed);
			if (consumed) this.acknowledgeFailure(a.id);
			else this.ingestFailure(a);
		}
		for (const alert of this.journal.alerts) {
			if (alert.state !== "error" && alert.state !== "aborted") continue;
			const live = records.get(alert.id);
			if (!live || !isOutstandingFailure(live))
				records.set(`fleet-alert:${alert.id}`, {
					id: alert.id,
					type: alert.type,
					description: alert.description,
					status: alert.state,
					startedAt: alert.timestamp,
					completedAt: alert.timestamp,
					toolUses: 0,
					compactionCount: 0,
					depth: 1,
					lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 },
				});
		}
		return [...records.values()]
			.filter((a) => {
				if (!isTopLevelAgent(a)) return false;
				if (isOutstandingFailure(a)) return this.journal.alerts.some((alert) => alert.id === a.id);
				// Consumed failures may linger as expanded history, never as outstanding alerts.
				if (includePending && (a.status === "error" || a.status === "aborted")) return false;
				return (
					(includePending || a.session) &&
					(a.status === "running" ||
						a.status === "queued" ||
						a.id === this.viewingAgentId ||
						(a.completedAt != null && now - a.completedAt < FINISHED_LINGER_MS))
				);
			})
			.sort((a, b) => a.startedAt - b.startedAt);
	}

	private detachedFor(id: string): RunningDetached | undefined {
		return this.detachedSource().find((d) => d.record.id === id);
	}

	private activityFor(id: string): AgentActivity | undefined {
		return this.agentActivity.get(id) ?? this.detachedFor(id)?.activity;
	}

	/**
	 * Wire workflow runs into the list.
	 *
	 * Injected rather than constructed here because the fleet list predates
	 * workflows and must keep working without them — a session with the feature
	 * switched off never calls this, and the roster is agents-only exactly as
	 * before.
	 */
	setWorkflowSource(source: () => readonly FleetWorkflow[], open: (id: string) => Promise<void> | void): void {
		this.workflowSource = source;
		this.openWorkflow = open;
	}

	/** Live runs, plus recently settled ones — the same linger the agents get. */
	private workflows(): FleetWorkflow[] {
		const now = this.clock.now();
		const runs = new Map((this.workflowSource?.() ?? []).map((run) => [run.id, run]));
		for (const run of runs.values()) {
			if (run.status === "failed" || run.status === "killed") {
				const key = run.observationKey ?? run;
				const timestamp = run.completedAt ?? run.startedAt;
				if (this.observedWorkflows.get(key) === timestamp) continue;
				this.observedWorkflows.set(key, timestamp);
				this.ingestFailure({
					id: run.id,
					type: "workflow",
					description: run.name,
					status: run.status,
					startedAt: run.startedAt,
					completedAt: run.completedAt,
				});
			}
		}
		for (const alert of this.journal.alerts) {
			if (alert.state !== "failed" && alert.state !== "killed") continue;
			const live = runs.get(alert.id);
			if (!live || (live.status !== "failed" && live.status !== "killed"))
				runs.set(`fleet-alert:${alert.id}`, {
					id: alert.id,
					name: alert.description,
					status: alert.state,
					startedAt: alert.timestamp,
					completedAt: alert.timestamp,
					doneCount: 0,
					totalCount: 0,
					tokens: 0,
				});
		}
		return [...runs.values()]
			.filter((run) => {
				if (run.status === "failed" || run.status === "killed")
					return this.journal.alerts.some((alert) => alert.id === run.id);
				return (
					run.status === "running" ||
					run.status === "paused" ||
					(run.completedAt != null && now - run.completedAt < FINISHED_LINGER_MS)
				);
			})
			.sort((a, b) => a.startedAt - b.startedAt);
	}

	/** Active scheduled subagents projected from the scheduler. */
	private scheduledAgents(): readonly FleetScheduledAgent[] {
		return this.scheduledSource();
	}

	/** Live external tasks plus recently settled ones lingering for 4s. */
	private externalTasks(): ExternalTaskSnapshot[] {
		const now = this.clock.now();
		return this.externalTaskSnapshots
			.filter(
				(task) =>
					isLiveExternalTaskStatus(task.status) ||
					task.id === this.viewingTaskId ||
					(task.endedAt != null && now - task.endedAt < FINISHED_LINGER_MS),
			)
			.sort((a, b) => a.startedAt - b.startedAt);
	}

	/**
	 * Runs sit above the agents rather than interleaved by start time: a run owns
	 * most of the agents under it, so listing the container first is what makes
	 * the list read as a hierarchy rather than a shuffle.
	 */
	private roster(): FleetEntry[] {
		return [
			{ kind: "main" },
			...(this.steps.length > 0 ? [{ kind: "steps" as const, steps: this.steps }] : []),
			...this.workflows().map((workflow) => ({ kind: "workflow" as const, workflow })),
			...this.agentRecords().map((record) => ({ kind: "agent" as const, record })),
			...this.scheduledAgents().map((job) => ({ kind: "scheduled" as const, job })),
			...this.externalTasks().map((task) => ({ kind: "task" as const, task })),
		];
	}

	private selectMain(): void {
		this.selected = { key: MAIN_KEY, index: 0 };
	}

	/** Select the row at `index` of `roster`, clamped to its ends. */
	private selectAt(roster: readonly FleetEntry[], index: number): void {
		const at = Math.max(0, Math.min(roster.length - 1, index));
		// A roster always starts with `main`, so the clamped index holds a row.
		this.selected = { key: entryKey(roster[at]!), index: at };
	}

	/**
	 * Where the selected row stands in `roster` now. A row that left the roster hands the selection
	 * to the row nearest its old position: the one that took its place, or the last one.
	 */
	private selectionIndex(roster: readonly FleetEntry[] = this.roster()): number {
		const index = roster.findIndex((entry) => entryKey(entry) === this.selected.key);
		this.selectAt(roster, index >= 0 ? index : this.selected.index);
		return this.selected.index;
	}

	// ---- Key handling ----

	/** Returns `{consume:true}` to swallow a key, or undefined to let it through. */
	handleKey(data: string): { consume?: boolean; data?: string } | undefined {
		if (!this.enabled || !this.ui) return undefined;
		// Input listeners receive BOTH key-press and key-release (the kitty protocol
		// emits both, and matchesKey matches either) — act on press only, or every
		// tap would move/fire twice. Repeats still pass through for held-key nav.
		if (isKeyRelease(data)) return undefined;
		// While an overlay is open, let it own all input. Checked before the focus
		// test below, which would otherwise read the dialog holding the keyboard as
		// "the user left the list" and reset the selection out from under it.
		if (this.hasOpenOverlay()) return undefined;
		// Input listeners fire BEFORE the focused component, and dialogs
		// (ctx.ui.select/confirm/input, pi's own menus) swap the prompt editor out
		// while getEditorText() still reads the detached — empty — editor. So when
		// anything but the editor owns the keyboard, stay out of its keys (#123).
		if (!this.editorHasFocus()) {
			if (this.active) this.deactivate();
			return undefined;
		}

		if (matchesKey(data, FLEET_COLLAPSE_KEY)) {
			// Kitty event type 2 is auto-repeat; arrows deliberately still repeat.
			if (isKeyRepeat(data)) return { consume: true };
			this.toggleCollapse();
			return { consume: true };
		}
		if (matchesKey(data, STOP_ALL_KEY)) {
			// A held key must not confirm its own first press.
			if (!isKeyRepeat(data)) this.pressStopAll();
			return { consume: true };
		}

		if (!this.active) {
			// Activate: ↓ or ← at an empty prompt moves focus into the list.
			const isActivator = matchesKey(data, "down") || matchesKey(data, "left");
			// Gated on the roster, not the agents: a session whose only row is a
			// workflow run still has somewhere to go, and requiring an agent would
			// render the row but refuse to move into it.
			if (isActivator && this.roster().length > 1 && this.ui.getEditorText() === "") {
				this.active = true;
				this.selectMain();
				this.update();
				return { consume: true };
			}
			return undefined;
		}

		// Active — arrows navigate, Enter opens, Esc / Up-past-top exits.
		if (matchesKey(data, "down")) {
			const roster = this.roster();
			this.selectAt(roster, this.selectionIndex(roster) + 1);
			this.update();
			return { consume: true };
		}
		if (matchesKey(data, "up")) {
			const roster = this.roster();
			const index = this.selectionIndex(roster);
			if (index === 0) {
				this.deactivate();
				return { consume: true };
			}
			this.selectAt(roster, index - 1);
			this.update();
			return { consume: true };
		}
		if (matchesKey(data, "escape")) {
			this.deactivate();
			return { consume: true };
		}
		if (matchesKey(data, Key.enter)) {
			this.openSelected(this.ui);
			return { consume: true };
		}

		// Any other key cancels navigation and flows to the editor.
		this.deactivate();
		return undefined;
	}

	/**
	 * True when pi's prompt editor owns the keyboard. The editor is pluggable
	 * (ui.setEditorComponent) and need not extend `Editor` (#374), so match pi-tui's
	 * `EditorComponent` contract instead: `getText` + `setText`, which pi calls on
	 * every editor and none of pi's dialogs, selectors or overlays implement.
	 * Both stock renderers expose the focus, but the `TUI` interface does not declare it.
	 * Unknowable focus (no widget mounted yet, no accessor, nothing focused) is not
	 * the editor's: the keys then stay with whatever does hold the keyboard.
	 */
	editorHasFocus(): boolean {
		const tui = this.tui as (TUI & { getFocusedComponent?: () => unknown }) | undefined;
		const focused = tui?.getFocusedComponent?.() as { getText?: unknown; setText?: unknown } | null | undefined;
		return typeof focused?.getText === "function" && typeof focused.setText === "function";
	}

	private deactivate(): void {
		this.active = false;
		this.selectMain();
		this.update();
	}

	/**
	 * Open the read-only steps checklist overlay if the Fleet Deck is enabled and idle.
	 * An empty checklist stays unclaimed: the overlay would take the keyboard from the
	 * prompt editor to show nothing, and the requester's own notice says so instead.
	 */
	openStepsOverlay(): boolean {
		if (!this.ui || !this.enabled || this.hasOpenOverlay() || this.steps.length === 0) return false;
		this.launchStepsOverlay(this.ui);
		return true;
	}

	/**
	 * Open an external task output overlay, or expand and focus the Fleet Deck task list
	 * when multiple tasks are present and no specific `taskId` was requested.
	 */
	openTaskOverlay(taskId?: string): boolean {
		if (!this.ui || !this.enabled || this.hasOpenOverlay()) return false;
		if (taskId !== undefined) {
			const match = this.externalTaskSnapshots.find((task) => task.id === taskId);
			if (!match) return false;
			this.launchTaskOverlay(this.ui, match.id);
			return true;
		}
		const tasks = this.externalTasks();
		if (tasks.length === 0) return false;
		if (tasks.length === 1) {
			this.launchTaskOverlay(this.ui, tasks[0]!.id);
			return true;
		}
		this.journal.collapsed = false;
		this.active = true;
		// More than one task is listed here, so the first one has a row.
		this.selected.key = entryKey({ kind: "task", task: tasks[0]! });
		this.update();
		return true;
	}

	private launchStepsOverlay(ui: FleetUICtx): void {
		this.viewingSteps = true;
		let overlayOptions = getConversationOverlayOptions({ mode: "regular" });
		void ui
			.custom<undefined>(
				(tui, theme, keybindings, done) => {
					overlayOptions = getConversationOverlayOptions(tui);
					this.viewerClose = () => done(undefined);
					return new StepsChecklistViewer(tui, () => this.steps, theme, done, keybindings);
				},
				{
					overlay: true,
					overlayOptions: () => overlayOptions,
				},
			)
			.then(
				() => this.clearViewer(),
				() => this.clearViewer(),
			);
	}

	private launchTaskOverlay(ui: FleetUICtx, taskId: string): void {
		this.viewingTaskId = taskId;
		let overlayOptions = getConversationOverlayOptions({ mode: "regular" });
		let viewer: TaskOutputViewer | undefined;
		void ui
			.custom<undefined>(
				(tui, theme, _keybindings, done) => {
					overlayOptions = getConversationOverlayOptions(tui);
					const taskViewer = new TaskOutputViewer(
						tui,
						() => this.externalTaskSnapshots.find((t) => t.id === taskId),
						() => this.externalTaskControls?.(taskId),
						theme,
						done,
						(message, type) => this.ui?.notify(message, type),
						this.clock,
					);
					viewer = taskViewer;
					this.viewerClose = () => {
						taskViewer.dispose();
						done(undefined);
					};
					return taskViewer;
				},
				{
					overlay: true,
					overlayOptions: () => overlayOptions,
				},
			)
			.then(
				() => this.clearViewer(),
				() => this.clearViewer(),
			)
			.finally(() => {
				viewer?.dispose();
			});
	}

	private openSelected(ui: FleetUICtx): void {
		const roster = this.roster();
		// The selection index always holds a row: a roster starts with `main`.
		const entry = roster[this.selectionIndex(roster)]!;
		if (entry.kind === "main") {
			// `main` = return to the prompt; the native transcript is already shown.
			this.deactivate();
			return;
		}
		if (entry.kind === "steps") {
			this.launchStepsOverlay(ui);
			return;
		}
		if (entry.kind === "scheduled") {
			if (this.openScheduled) {
				this.viewingWorkflowId = entryKey(entry);
				void Promise.resolve(this.openScheduled(entry.job.id)).then(
					() => this.clearViewer(),
					() => this.clearViewer(),
				);
			} else {
				ui.notify(`Scheduled "${entry.job.name}" (${entry.job.schedule}).`, "info");
			}
			return;
		}
		if (entry.kind === "task") {
			this.launchTaskOverlay(ui, entry.task.id);
			return;
		}
		if (entry.kind === "workflow") {
			if (!this.workflowSource?.().some((run) => run.id === entry.workflow.id) || !this.openWorkflow) {
				ui.notify(`workflow: ${entry.workflow.name} (${entry.workflow.status}).`, "error");
				this.acknowledgeFailure(entry.workflow.id);
				this.update();
				return;
			}
			// The extension owns this overlay and closes it, so there is no
			// `viewerClose` to hold — but the list still has to know one is up, and
			// still has to put the cursor back on the run when it comes down.
			this.viewingWorkflowId = entry.workflow.id;
			void Promise.resolve(this.openWorkflow?.(entry.workflow.id)).then(
				() => this.clearViewer(true),
				() => this.clearViewer(),
			);
			return;
		}
		const record = entry.record;
		const session = this.options.sessionFor ? this.options.sessionFor(record) : record.session;
		if (!session) {
			if (isOutstandingFailure(record)) {
				ui.notify(record.error ?? `${record.type}: ${record.description} (${record.status}).`, "error");
				markConsumed(record, this.clock.now());
				this.acknowledgeFailure(record.id);
				this.update();
				return;
			}
			ui.notify(`Agent is ${record.status} — no session available.`, "info");
			return;
		}
		const activity = this.activityFor(record.id);
		const orphan = this.detachedFor(record.id);
		this.viewingAgentId = record.id;
		let overlayOptions = getConversationOverlayOptions({ mode: "regular" });

		void ui
			.custom<undefined>(
				(tui, theme, keybindings, done) => {
					overlayOptions = getConversationOverlayOptions(tui);
					this.viewerClose = () => done(undefined);
					return new ConversationViewer(
						tui,
						session,
						record,
						activity,
						theme,
						done,
						() => {
							if (orphan ? orphan.abort() : this.manager.abort(record.id))
								this.ui?.notify(`Stopped "${record.description}".`, "info");
						},
						keybindings,
						(message: string) => (orphan ? orphan.steer(message) : this.manager.steer(record.id, message)),
						this.showCost(),
						this.viewerMarkdown,
						this.onViewerMarkdown,
						this.scrollbarMode(),
						this.backgroundAction?.(record, (message) => this.ui?.notify(message, "info")),
						this.clock,
					);
				},
				{
					overlay: true,
					overlayOptions: () => overlayOptions,
				},
			)
			.then(
				() => this.clearViewer(true),
				() => this.clearViewer(),
			);
	}

	/** Reset overlay state and return to the list (on close, auto-close, or error). */
	private clearViewer(acknowledge = false): void {
		// Keep the cursor on the row we were viewing. A viewer opened from the list
		// already has it selected; one opened another way (`openTaskOverlay`, the
		// steps overlay) puts it there. If that row is gone, update() settles on
		// the nearest one.
		const viewed = this.viewingAgentId ?? this.viewingWorkflowId ?? this.viewingTaskId;
		const row = this.roster().find((e) => {
			if (e.kind === "steps") return this.viewingSteps;
			if (e.kind === "agent") return e.record.id === viewed;
			if (e.kind === "workflow") return e.workflow.id === viewed;
			if (e.kind === "task") return e.task.id === viewed;
			if (e.kind === "scheduled") return entryKey(e) === viewed;
			return false;
		});
		if (row) this.selected.key = entryKey(row);
		if (acknowledge && this.viewingAgentId) {
			const record = this.agentRecords(true).find((a) => a.id === this.viewingAgentId);
			if (record && isOutstandingFailure(record)) {
				markConsumed(record, this.clock.now());
				this.acknowledgeFailure(record.id);
			}
		}
		if (acknowledge && this.viewingWorkflowId) {
			const run = this.workflows().find((run) => run.id === this.viewingWorkflowId);
			if (run?.status === "failed" || run?.status === "killed") this.acknowledgeFailure(run.id);
		}
		this.viewerClose = undefined;
		this.viewingAgentId = undefined;
		this.viewingWorkflowId = undefined;
		this.viewingTaskId = undefined;
		this.viewingSteps = false;
		this.update();
	}

	// ---- Rendering ----

	private summaryExtras(): FleetSummaryExtras {
		return {
			steps: this.steps,
			externalTasks: this.externalTasks(),
			scheduled: this.scheduledAgents(),
		};
	}

	private renderBar(width: number, theme: Theme): string[] {
		if (this.stepStatus) return [];
		const roster = this.roster();
		const rows = roster.slice(1) as RosterRow[];
		if ((this.journal.collapsed && !this.active) || rows.length === 0) {
			return [
				renderFleetSummary(
					this.agentRecords(true),
					this.workflows(),
					this.parkedSource(),
					this.showCost(),
					width,
					theme,
					this.journal.overflowCount,
					this.summaryExtras(),
				),
			];
		}
		// Resolved here too, so a render between a roster change and the next
		// update() (e.g. on terminal resize) marks the row Enter would open.
		const sel = this.selectionIndex(roster);

		// Overflow details are deliberately bounded, but their exact failure count stays visible.
		const flag = this.journal.overflowCount
			? fleetFlag(
					this.agentRecords(true),
					this.workflows(),
					this.parkedSource(),
					this.externalTasks(),
					this.steps,
					this.journal.overflowCount,
					width,
					theme,
				)
			: "";
		const hints = this.viewingSteps
			? []
			: this.active
				? ["↑↓ select · enter view · esc back", "↑↓ · enter · esc", "esc"]
				: [
						`← for tasks · ↓ to manage · ${FLEET_COLLAPSE_KEY} to collapse`,
						`↓ manage · ${FLEET_COLLAPSE_KEY} collapse`,
						`↓ · ${FLEET_COLLAPSE_KEY} collapse`,
						`↓ · ${FLEET_COLLAPSE_KEY}`,
						FLEET_COLLAPSE_KEY,
					];
		const header = withLeadingFlag(
			flag ? "" : "  ",
			flag,
			(available) => {
				const hint = fittingHint(hints, available);
				return hint ? theme.fg("dim", hint) : "";
			},
			width,
		);
		const lines = [header];
		lines.push(truncateToWidth(`  ${this.bullet(0, sel, theme)} main`, width));

		// At the cap, the row block holds rows alone. Once it overflows, the block
		// is still exactly cap lines: an edge shows one indicator plus EDGE rows,
		// the middle both indicators plus MIDDLE rows. No slot is ever blank.
		// Selection-follow: the selected row sits at the window's bottom edge.
		const overflow = rows.length > MAX_AGENT_ROWS;
		const selRow = Math.max(0, sel - 1);
		let start = 0;
		let visible = rows.length;
		if (overflow) {
			if (selRow < EDGE_AGENT_ROWS) {
				visible = EDGE_AGENT_ROWS;
			} else if (selRow === rows.length - 1) {
				visible = EDGE_AGENT_ROWS;
				start = rows.length - EDGE_AGENT_ROWS;
			} else {
				visible = MIDDLE_AGENT_ROWS;
				start = selRow - MIDDLE_AGENT_ROWS + 1;
			}
		}
		const hiddenBelow = rows.length - (start + visible);

		// The tail is planned from EVERY agent row, not the window, so scrolling
		// never shifts a column or changes which cells a row keeps.
		const cells = new Map<AgentRecord, string[]>();
		for (const r of rows) {
			if (r.kind === "agent") cells.set(r.record, this.tailCells(r.record, theme));
		}
		// Reserve the widest leading flag across ALL rows before fitting the tail,
		// so a fallback cannot hide the alias or shift columns on scroll.
		const reserve = (records: readonly AgentRecord[]) =>
			Math.max(
				0,
				...records.map((record) => {
					const flag = fallbackFlag(theme, record);
					return flag ? visibleWidth(flag) + 1 : 0;
				}),
			);
		const records = [...cells.keys()];
		const plan = planTail(
			TAIL_SLOTS.map((_, i) => Math.max(0, ...[...cells.values()].map((c) => visibleWidth(c[i]!)))),
			width,
			{ any: reserve(records), warning: reserve(records.filter(hasFallback)) },
		);
		if (start > 0) {
			lines.push(this.renderOverflow(`↑ ${start} more: ${summarizeHidden(rows.slice(0, start))}`, width, theme));
		}
		for (let a = start; a < start + visible; a++) {
			const row = rows[a]!;
			lines.push(this.renderRosterRow(a + 1, sel, row, width, theme, cells, plan));
		}
		if (hiddenBelow > 0) {
			lines.push(
				this.renderOverflow(`↓ ${hiddenBelow} more: ${summarizeHidden(rows.slice(start + visible))}`, width, theme),
			);
		}
		// pi stacks below-editor widgets directly on its footer with no spacer (#351).
		lines.push("");

		return lines;
	}

	/** Overflow indicator: dim, left-aligned with its arrow in the bullet column, truncated never wrapped. */
	private renderOverflow(text: string, width: number, theme: Theme): string {
		// Clip the plain text and drop whatever styling the clip wrote, so the ellipsis stays inside the dim.
		const body = stripTerminalSequences(truncateToWidth(text, Math.max(0, width - 2)));
		return `  ${theme.fg("dim", body)}`;
	}

	private bullet(rosterIndex: number, sel: number, theme: Theme): string {
		return rosterIndex === sel ? theme.fg("accent", "●") : theme.fg("dim", "○");
	}

	private renderRosterRow(
		rosterIndex: number,
		sel: number,
		row: RosterRow,
		width: number,
		theme: Theme,
		cells: Map<AgentRecord, string[]>,
		plan: TailPlan,
	): string {
		switch (row.kind) {
			case "steps":
				return this.renderStepsRow(rosterIndex, sel, row.steps, width, theme);
			case "workflow":
				return this.renderWorkflowRow(rosterIndex, sel, row.workflow, width, theme);
			case "agent":
				return this.renderAgentRow(rosterIndex, sel, row.record, width, theme, cells.get(row.record)!, plan);
			case "scheduled":
				return this.renderScheduledRow(rosterIndex, sel, row.job, width, theme);
			case "task":
				return this.renderExternalTaskRow(rosterIndex, sel, row.task, width, theme);
		}
	}

	private renderStepsRow(
		rosterIndex: number,
		sel: number,
		steps: readonly StepItem[],
		width: number,
		theme: Theme,
	): string {
		const selected = rosterIndex === sel;
		const active = steps.find((s) => s.status === "in_progress");
		const kind = theme.fg(selected ? "text" : "muted", "steps");
		const label = active?.title ?? "";
		const title = selected ? theme.fg("text", label) : label;
		const left = `  ${this.bullet(rosterIndex, sel, theme)} ${kind}${label ? `  ${title}` : ""}`;
		const style = stepStatusStyle(checklistStatus(steps));
		const stats = fgRuns(theme, selected ? "text" : "dim", [
			{ styled: theme.fg(style.color, style.glyph) },
			` ${stepProgress(steps)} done`,
		]);
		return rightAlign(left, stats, width);
	}

	private renderScheduledRow(
		rosterIndex: number,
		sel: number,
		job: FleetScheduledAgent,
		width: number,
		theme: Theme,
	): string {
		const selected = rosterIndex === sel;
		const kind = theme.fg(selected ? "text" : "muted", "schedule");
		const label = `${job.name} (${job.schedule})`;
		const name = selected ? theme.fg("text", label) : label;
		const left = `  ${this.bullet(rosterIndex, sel, theme)} ${kind}  ${name}`;
		const state = job.quotaParked ? "parked" : job.nextRun ? `next ${job.nextRun}` : "scheduled";
		const stats = `${job.subagentType} · ${state}`;
		return rightAlign(left, selected ? theme.fg("text", stats) : theme.fg("dim", stats), width);
	}

	private renderExternalTaskRow(
		rosterIndex: number,
		sel: number,
		task: ExternalTaskSnapshot,
		width: number,
		theme: Theme,
	): string {
		const selected = rosterIndex === sel;
		const kind = theme.fg(selected ? "text" : "muted", task.kind);
		const label = task.isDaemon ? `${task.title} [daemon]` : task.title;
		const name = selected ? theme.fg("text", label) : label;
		const left = `  ${this.bullet(rosterIndex, sel, theme)} ${kind}  ${name}`;
		const style = externalTaskStyle(task.status);
		const elapsed = formatFleetElapsed((task.endedAt ?? this.clock.now()) - task.startedAt);
		const stats = fgRuns(
			theme,
			selected ? "text" : "dim",
			[
				{ styled: theme.fg(style.color, `${style.glyph} ${style.label}`) },
				...(task.stats ? [task.stats] : []),
				elapsed,
			],
			" · ",
		);
		return rightAlign(left, stats, width);
	}

	/**
	 * A run's row. Shaped like an agent's — bullet, kind, name, stats flush right
	 * — so the two read as one list, with the agent count where an agent has its
	 * description and the same elapsed/token tail.
	 */
	private renderWorkflowRow(
		rosterIndex: number,
		sel: number,
		workflow: FleetWorkflow,
		width: number,
		theme: Theme,
	): string {
		const selected = rosterIndex === sel;
		const kind = theme.fg(selected ? "text" : "muted", "workflow");
		const name = selected ? theme.fg("text", workflow.name) : workflow.name;
		const left = `  ${this.bullet(rosterIndex, sel, theme)} ${kind}  ${name}`;
		// Frozen once the run settles, exactly as an agent's clock is.
		const elapsed = (workflow.completedAt ?? this.clock.now()) - workflow.startedAt;
		const agents = `${workflow.doneCount}/${workflow.totalCount} agent${workflow.totalCount === 1 ? "" : "s"}`;
		const stats = `${agents} · ${formatFleetElapsed(elapsed)} · ${formatFleetTokens(workflow.tokens)}`;
		return rightAlign(left, selected ? theme.fg("text", stats) : theme.fg("dim", stats), width);
	}

	/** One agent's stats tail as {@link TAIL_SLOTS} cells; "" where a slot has no value. */
	private tailCells(record: AgentRecord, theme: Theme): string[] {
		// The record, not the activity tracker — see the note in AgentWidget's
		// running line: only the record carries a nested child's spend, and only it
		// outlives the agent.
		const tokens = getLifetimeTotal(record.lifetimeUsage);
		const elapsedMs = (record.completedAt ?? this.clock.now()) - record.startedAt; // freezes once finished
		let model = "";
		let thinking = "";
		if (this.showModel()) {
			// Leading, and paired: a thinking level means nothing without its model.
			const { modelName, tags } = buildInvocationTags(record.invocation);
			model = modelName ?? "";
			thinking = compactThinkingTag(tags);
		}
		const state = agentState(record.status);
		// What the in-flight model call is doing, only while the agent is running:
		// a finished row has no call to describe. Untimed: the elapsed cell beside
		// it is the row's one duration.
		const call =
			record.status === "running"
				? describeModelCall(this.activityFor(record.id)?.modelCall, this.clock.now(), false)
				: undefined;
		const cost = this.showCost() ? formatCost(getLifetimeCost(record.lifetimeUsage)) : "";
		return [
			theme.fg(state.color, `${state.glyph} ${state.label}`),
			model,
			thinking,
			call ?? "",
			formatFleetElapsed(elapsedMs),
			formatFleetTokens(tokens),
			cost,
		];
	}

	private renderAgentRow(
		rosterIndex: number,
		sel: number,
		record: AgentRecord,
		width: number,
		theme: Theme,
		cells: string[],
		plan: TailPlan,
	): string {
		// The selected row renders in the theme's primary text color so it reads as
		// one selection (#230). A configured badge survives — Claude Code's FleetView
		// keeps the agent color on the selected row too and only bolds it — which also
		// keeps the row's width fixed as the selection moves.
		const selected = rosterIndex === sel;
		const name = renderAgentName(
			record.type,
			theme,
			selected ? { fallbackColor: "text", bold: hasAgentBadge(record.type) } : { fallbackColor: "muted" },
		);
		const text = (label: string) => (selected ? theme.fg("text", label) : label);
		// The spawner's `name` leads the description when there is one, so two agents
		// of one type with similar descriptions stay distinguishable after truncation.
		// A narrow row puts it ahead of the type name too: it is what tells rows apart,
		// and the left is cut from the right.
		const left =
			plan.narrow && record.alias
				? `${text(record.alias)}  ${name}  ${text(record.description)}`
				: `${name}  ${text(record.alias ? `${record.alias}: ${record.description}` : record.description)}`;
		const bullet = this.bullet(rosterIndex, sel, theme);
		const tone = selected ? "text" : "dim";
		const state = agentState(record.status);
		const { right, tailWidth } = formatAgentTail(cells, state, tone, theme, plan);
		const padding = 4; // two columns of indent, the bullet and a space
		// A narrow row drops a healthy tier flag while keeping (and degrading if needed)
		// a fallback warning; wide rows keep any flag whole.
		const rawFlag = fallbackFlag(theme, record);
		const flagBudget = Math.max(1, width - padding - tailWidth - 1);
		const flag =
			rawFlag && (plan.narrow || padding + visibleWidth(rawFlag) + 1 + tailWidth > width)
				? withLeadingFlag("", rawFlag, "", flagBudget, {
						carrier: record,
						minRest: plan.narrow ? Number.POSITIVE_INFINITY : 0,
					})
				: rawFlag;
		// Navigation padding goes last, once the tail no longer fits beside it.
		const markerWidth = flag ? visibleWidth(flag) + 1 : 0;
		const prefix = padding + markerWidth + tailWidth > width ? "" : `  ${bullet} `;
		// The flag leads the row (even with `showModel` off: a substituted model is
		// not cosmetic) and the name/description/tail are laid out in what is left.
		return withLeadingFlag(prefix, flag, (inner) => rightAlign(left, right, inner), width);
	}
}

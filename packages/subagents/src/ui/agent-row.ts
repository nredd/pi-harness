/**
 * agent-row.ts -- the `Agent` tool row.
 *
 * Stock Pi renders call and result components separately. The call view reads
 * the shared result state so its collapsed row can include the live summary;
 * the result view supplies expanded detail. The host handles click expansion.
 */

import { pathToFileURL } from "node:url";
import {
	Box,
	type Component,
	hyperlink,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { clipRow, type RowTone, rowBullet } from "@nredd/pi-compact-tools/row";
import { type Clock, realClock, type TimerHandle } from "../clock.ts";
import { formatClock } from "../model-call.ts";
import { modelSelectionNote } from "../model-selection.ts";
import { CHILD_DEFERRED_FLAG, formatDeferredTodoLine } from "../status-note.ts";
import type { AgentRecord, NotificationDetails } from "../types.ts";
import { getLifetimeCost, getLifetimeTotal } from "../usage.ts";
import {
	type AgentActivity,
	type AgentDetails,
	appendAgentStats,
	describeActivity,
	formatCost,
	formatTokens,
	SPINNER,
	type Theme,
	turnLimitMark,
} from "./agent-widget.ts";
import { type FallbackCarrier, fallbackFlag, hasFallback, withLeadingFlag } from "./fallback-flag.ts";

/** Pi row background color token for a tool render state. */
export type AgentRowBgToken = "toolPendingBg" | "toolErrorBg" | "toolSuccessBg";

/** Resolve the Pi row background token for a tool render context. */
export function agentRowBgToken(context: { isPartial?: boolean; isError?: boolean }): AgentRowBgToken {
	return context.isPartial ? "toolPendingBg" : context.isError ? "toolErrorBg" : "toolSuccessBg";
}

/**
 * Whether an `Agent` row is a quiet line on the transcript background, like collapsed
 * tool activity. A failed or blocked call and an expanded card keep their tinted block.
 * `isError` is the host's flag or a run that failed ({@link isFailedAgentRow}).
 */
export function isQuietAgentRow(context: { expanded?: boolean; isError?: boolean }): boolean {
	return !context.expanded && !context.isError;
}

/**
 * A row built each time it is drawn. Stock Pi renders the call before the result that shares
 * its state, so a call row that depends on the result reads it at draw time.
 */
export function deferredRow(build: () => Component): Component {
	return {
		render: (width: number) => build().render(width),
		invalidate: () => {
			/* nothing kept between draws */
		},
	};
}

/**
 * Horizontal-only self-rendered shell for `Agent` tool rows (`paddingY: 0`):
 * applies `outputPad` horizontal padding and paints the full-width row background
 * tint without adding blank top/bottom padding lines. Clamps rendered lines to
 * `width` so narrow viewports (`width < outputPad * 2 + 1`) never overflow Pi's
 * viewport width invariant.
 */
export class AgentRowShell extends Box {
	private readonly padX: number;

	constructor(inner: Component, outputPad: number, paint?: (line: string) => string) {
		const padX = Math.max(0, outputPad);
		super(padX, 0, paint);
		this.padX = padX;
		this.addChild(inner);
	}

	override render(width: number): readonly string[] {
		const lines = super.render(width);
		return width < this.padX * 2 + 1 ? lines.map((line) => truncateToWidth(line, width, "")) : lines;
	}
}

/** Lines of the result shown when expanded; the rest is one `get_subagent_result` away. */
const EXPANDED_RESULT_LINES = 50;
/** Lines of the prompt shown when expanded. */
const EXPANDED_PROMPT_LINES = 30;

/** What the row reads at render time. */
export interface AgentRowLive {
	getRecord(id: string): AgentRecord | undefined;
	/** Persisted completion details forwarded into this `Agent` row from a `subagents:completion` entry. */
	getCompletion?(id: string): NotificationDetails | undefined;
	/** What a run that left the registry ended as, with the route it ended on. */
	getSaved?(id: string): Pick<AgentRecord, "status" | "error" | "modelFallback" | "modelTier"> | undefined;
	getActivity(id: string): AgentActivity | undefined;
	showCost(): boolean;
}

/** Statuses after which nothing about the run changes any more. */
const TERMINAL = new Set(["completed", "steered", "aborted", "stopped", "error"]);

/**
 * Format the target suffix for `Interacted with <target>` rows.
 * Preserves `@handle` prefixes for resolved handles and validates raw IDs
 * or handles while safely ignoring missing or non-string streaming inputs.
 */
export function formatInteractionIdentity(resolvedHandle: string | undefined, rawRef: unknown): string {
	const candidate = resolvedHandle ?? (typeof rawRef === "string" ? rawRef : undefined);
	if (!candidate) return "";
	const clean = candidate.replace(/^@/, "");
	if (!/^[a-zA-Z0-9_-]+$/.test(clean)) return " (invalid agent reference)";
	return ` ${resolvedHandle || candidate.startsWith("@") ? "@" : ""}${clean}`;
}

/**
 * The details of a dispatch refused before anything spawned or was scheduled. There is no
 * run to describe, so they say only that it was rejected; the reason is the result text.
 */
export const REJECTED_DISPATCH = { rejected: true } as const;

/** Whether tool-result details, live or read back from a saved session, are {@link REJECTED_DISPATCH}. */
export function isRejectedDispatch(details: unknown): boolean {
	return (details as Partial<typeof REJECTED_DISPATCH> | undefined)?.rejected === true;
}

/** Whether the row still has something live to show. */
export function isRowLive(details: AgentDetails, live: AgentRowLive): boolean {
	const record = details.agentId ? live.getRecord(details.agentId) : undefined;
	if (record) return record.status === "running" || record.status === "queued";
	return details.status === "running" || details.status === "queued";
}

/** How a run stands: a tone of the shared bullet, or `limit` for a wrap-up at the turn limit, which that bullet cannot draw. */
type AgentTone = RowTone | "limit";

/**
 * The tone, icon and wording for a run's state, reading the record when the details are not final.
 * The tone picks the lead of a quiet row, the block of a failed one and the color of the wording:
 * a failed run's wording takes the error color.
 */
function statusOf(
	details: AgentDetails,
	record: { status: string; error?: string; stoppedBy?: AgentRecord["stoppedBy"]; knowsStopper?: boolean } | undefined,
	activity: AgentActivity | undefined,
	theme: Theme,
	now: number,
): { tone: AgentTone; icon: string; text: string } {
	// A terminal result is the tool's own verdict (it also knows the worktree note
	// and the final error). Only a non-final one is replaced by the live record.
	const status = TERMINAL.has(details.status) ? details.status : (record?.status ?? details.status);
	switch (status) {
		case "background":
			return { tone: "idle", icon: theme.fg("dim", "↗"), text: "launched in background" };
		case "completed":
			return { tone: "done", icon: theme.fg("success", "✓"), text: "done" };
		case "steered":
			return { tone: "limit", icon: turnLimitMark(theme), text: "wrapped up (turn limit)" };
		case "stopped":
			return {
				tone: "idle",
				icon: theme.fg("dim", "■"),
				text: record?.knowsStopper
					? record.stoppedBy === "parent"
						? "stopped by parent (stop_subagent)"
						: "stopped by user"
					: "stopped",
			};
		case "aborted":
			return { tone: "failed", icon: theme.fg("error", "✗"), text: "aborted (max turns exceeded)" };
		case "error":
			return {
				tone: "failed",
				icon: theme.fg("error", "✗"),
				text: `error: ${record?.error ?? details.error ?? "unknown"}`,
			};
		case "queued":
			return { tone: "live", icon: theme.fg("muted", "◦"), text: details.activity ?? "queued" };
		default: {
			const frame = SPINNER[Math.floor(now / 80) % SPINNER.length]!;
			// Untimed: the summary's one duration is the agent's total elapsed time.
			const text = activity
				? describeActivity(activity.activeTools, activity.responseText, activity.modelCall, now, false)
				: details.status === "background"
					? "running in background"
					: (details.activity ?? "thinking…");
			return { tone: "live", icon: theme.fg("accent", frame), text };
		}
	}
}

/** The live record of a run, any forwarded completion, and the verdict that decides how the row reads. */
function verdictOf(details: AgentDetails, live: AgentRowLive) {
	const record = details.agentId ? live.getRecord(details.agentId) : undefined;
	// A background tool result records a launch, never a live heartbeat. Match
	// the original id only, even if another run has since taken its handle.
	const completion =
		details.status === "background" && details.agentId ? live.getCompletion?.(details.agentId) : undefined;
	const launch = !record && !completion && details.status === "background";
	const saved = launch && details.agentId ? live.getSaved?.(details.agentId) : undefined;
	const settledSaved = saved && TERMINAL.has(saved.status) ? saved : undefined;
	const verdict:
		| { status: string; error?: string; stoppedBy?: AgentRecord["stoppedBy"]; knowsStopper?: boolean }
		| undefined = record
		? { status: record.status, error: record.error, stoppedBy: record.stoppedBy, knowsStopper: true }
		: completion && TERMINAL.has(completion.status)
			? { status: completion.status, error: completion.error, stoppedBy: completion.stoppedBy, knowsStopper: true }
			: settledSaved;
	return { record, completion, saved: settledSaved, launch, verdict };
}

/**
 * Whether the run a row describes failed (`error`, or `aborted` at its turn limit), by the tool's
 * own verdict or the record's. Such a row keeps the error block even when the host did not flag
 * the result: a child that fails still returns a normal tool result.
 */
export function isFailedAgentStatus(details: AgentDetails | undefined, live: AgentRowLive): boolean {
	if (details === undefined) return false;
	const { verdict } = verdictOf(details, live);
	const status = TERMINAL.has(details.status) ? details.status : (verdict?.status ?? details.status);
	return status === "error" || status === "aborted";
}

/** Theme-accepting wrapper around {@link isFailedAgentStatus}. */
export function isFailedAgentRow(details: AgentDetails | undefined, live: AgentRowLive, _theme: Theme): boolean {
	return isFailedAgentStatus(details, live);
}

/**
 * The mark that leads a quiet `Agent` row. It is the status bullet of collapsed tool activity:
 * `○` muted while the run is live or its result has not arrived, `●` in the success color once
 * it finished, in the error color when the dispatch was `rejected`, and dim when it was stopped
 * or its outcome is unknown. A run that wrapped up at its turn limit leads with
 * {@link turnLimitMark}, the mark every other surface draws for it, in place of a bullet.
 */
export function agentRowBullet(
	details: AgentDetails | undefined,
	live: AgentRowLive,
	theme: Theme,
	rejected = false,
): string {
	if (rejected) return rowBullet(theme, "failed");
	if (!details) return rowBullet(theme, "live");
	const { tone, icon } = statusOf(details, verdictOf(details, live).verdict, undefined, theme, 0);
	return tone === "limit" ? icon : rowBullet(theme, tone);
}

/** The run's state as its summary leads with it, and the carrier of its fallback flag. */
/** The route the run ended on, live, saved, or forwarded, ahead of the one it launched with. */
function carrierOf(
	details: AgentDetails,
	record: AgentRecord | undefined,
	saved: Pick<AgentRecord, "status" | "error" | "modelFallback" | "modelTier"> | undefined,
	completion: NotificationDetails | undefined,
): FallbackCarrier {
	const route: FallbackCarrier | undefined = record ?? saved ?? completion;
	return route?.modelFallback || route?.modelTier ? route : details;
}

function leadOf(details: AgentDetails, live: AgentRowLive, theme: Theme, now: number) {
	const activity = details.agentId ? live.getActivity(details.agentId) : undefined;
	const { record, completion, saved, launch, verdict } = verdictOf(details, live);
	const carrier = carrierOf(details, record, saved, completion);
	return { record, completion, launch, carrier, ...statusOf(details, verdict, activity, theme, now) };
}

/** Columns of the status wording a crowded row always keeps, so a short verdict such as `done` stays whole. */
const MIN_STATE_WIDTH = 6;

/**
 * The columns {@link agentRowSummary} needs to show how the run stands: the icon when the row
 * draws one, a fallback flag that warns (it is never cut) and the start of the status wording.
 * A crowded row leaves this much after the agent's name, so neither hides the other.
 */
export function agentRowStateWidth(
	details: AgentDetails,
	live: AgentRowLive,
	theme: Theme,
	now: number = Date.now(),
	icon = true,
): number {
	const { carrier, icon: glyph, text } = leadOf(details, live, theme, now);
	const flag = hasFallback(carrier) ? `${fallbackFlag(theme, carrier)} ` : "";
	return visibleWidth((icon ? `${glyph} ` : "") + flag) + Math.min(MIN_STATE_WIDTH, visibleWidth(text));
}

/**
 * `✓ done · 12s · 33.8k tokens`: the first line of the result, and half of the
 * folded row. The one duration is always the agent's total elapsed time; a
 * running row names its activity without a time of its own (`thinking · 38s`).
 * A row led by {@link agentRowBullet} passes `icon: false`, so the state shows once.
 */
export function agentRowSummary(
	details: AgentDetails,
	live: AgentRowLive,
	theme: Theme,
	now: number = Date.now(),
	width?: number,
	icon = true,
): string {
	const { record, completion, launch, carrier, icon: glyph, text, tone } = leadOf(details, live, theme, now);

	const finished =
		TERMINAL.has(details.status) ||
		(record !== undefined && TERMINAL.has(record.status)) ||
		(completion !== undefined && TERMINAL.has(completion.status));
	const elapsed = record
		? (finished ? (record.completedAt ?? now) : now) - record.startedAt
		: completion
			? completion.durationMs
			: details.durationMs;
	const tokens = record ? getLifetimeTotal(record.lifetimeUsage) : (completion?.totalTokens ?? 0);
	const tokenText = record || completion ? (tokens > 0 ? formatTokens(tokens) : "") : details.tokens;
	const cost = live.showCost()
		? formatCost(record ? getLifetimeCost(record.lifetimeUsage) : (completion?.totalCost ?? details.cost ?? 0))
		: "";

	// Details read back from a saved session may predate the duration: no time beats `NaN`.
	const parts = launch || !Number.isFinite(elapsed) ? [] : [formatClock(elapsed)];
	if (tokenText) parts.push(tokenText);
	if (cost) parts.push(cost);
	if (!finished && details.backgroundHint && elapsed >= 2000) parts.push("(ctrl+b to run in background)");
	// Leading, ahead of the status text, which may carry a 300-char error.
	const flag = fallbackFlag(theme, carrier);
	const head = theme.fg(tone === "failed" ? "error" : "dim", text);
	const stats = parts.map((p) => theme.fg("dim", p));
	const lead = icon ? `${glyph} ` : "";
	const room = width ?? Number.POSITIVE_INFINITY;
	// A healthy tier's flag never costs the row its state: it goes unless the wording that
	// `agentRowStateWidth` keeps still fits after it. One that warns is never cut.
	return withLeadingFlag(
		lead,
		flag,
		// Cut here, so the stats follow on the row background instead of after a full reset.
		(space) => appendAgentStats(clipRow(head, space), stats, theme, space),
		room,
		{ carrier, minRest: Math.min(MIN_STATE_WIDTH, visibleWidth(text)) },
	);
}

/**
 * `↳ opus 4.6 · thinking: high · background`. Taken from the details, which the
 * tool already builds from the record's effective values once a session exists
 * (pi may have clamped the level) and which carry the `twin` label.
 */
function tagsLine(details: AgentDetails, carrier: FallbackCarrier, theme: Theme, width: number): string | undefined {
	const parts = [...(details.modelName ? [details.modelName] : []), ...(details.tags ?? [])];
	const flag = fallbackFlag(theme, carrier);
	if (parts.length === 0 && !flag) return undefined;
	const rest =
		parts.length > 0
			? (inner: number) => clipRow(theme.fg("dim", parts.join(" · ")), inner, inner >= 3 ? "..." : "…")
			: "";
	return withLeadingFlag(`${theme.fg("dim", "↳")} `, flag, rest, width, { carrier });
}

/** The transcript as an OSC 8 hyperlink, so a click opens it. */
export function transcriptLink(path: string, theme: Theme): string {
	return `${hyperlink("transcript ↗", pathToFileURL(path).href)} ${theme.fg("dim", path)}`;
}

/** Redraw cadence while a row has something live to show. */
const ROW_TICK_MS = 1000;

interface RowTickState {
	ticker?: TimerHandle;
	isLive?: () => boolean;
	invalidate?: () => void;
}

/**
 * Ask the host to redraw a live tool row once a second. Pi caches a settled
 * row's collapsed line until the renderer calls `context.invalidate()`, and
 * nothing repaints a quiet screen, so a row that reads live state must tick.
 * The ticker lives on the row's shared `state`, always asks the newest
 * `isLive`, and stops by itself once the run is over. A host probe render
 * (`probe: true`) gets throwaway state and re-runs on every invalidate, so it
 * never starts one.
 */
export function keepTicking(
	context: { state?: unknown; invalidate?: () => void; probe?: boolean },
	isLive: () => boolean,
	clock: Clock = realClock,
): void {
	const state = context.state as RowTickState | undefined;
	if (context.probe || !state || !context.invalidate) return;
	state.isLive = isLive;
	state.invalidate = context.invalidate;
	if (state.ticker !== undefined || !isLive()) return;
	state.ticker = clock.setInterval(() => {
		if (state.isLive?.()) {
			state.invalidate?.();
			return;
		}
		state.ticker?.cancel();
		state.ticker = undefined;
		state.invalidate?.(); // one last repaint, showing the final state
	}, ROW_TICK_MS);
	state.ticker.unref?.();
}

/** {@link keepTicking} for an `Agent` row: live while its record is running or queued. */
export function keepRowTicking(
	context: { state?: unknown; invalidate?: () => void; probe?: boolean },
	details: AgentDetails,
	live: AgentRowLive,
	clock: Clock = realClock,
): void {
	keepTicking(context, () => isRowLive(details, live), clock);
}

/**
 * The result half of the row. Re-evaluates on every render, so what it shows is
 * the agent's state now rather than the state when the tool last returned.
 */
export class AgentResultView implements Component {
	private readonly details: AgentDetails;
	private readonly resultText: string;
	private readonly expanded: boolean;
	private readonly live: AgentRowLive;
	private readonly theme: Theme;
	private readonly clock: Clock;
	private readonly summaryInCall: boolean | (() => boolean);
	constructor(
		details: AgentDetails,
		resultText: string,
		expanded: boolean,
		live: AgentRowLive,
		theme: Theme,
		clock: Clock = realClock,
		summaryInCall: boolean | (() => boolean) = false,
	) {
		this.details = details;
		this.resultText = resultText;
		this.expanded = expanded;
		this.live = live;
		this.theme = theme;
		this.clock = clock;
		this.summaryInCall = summaryInCall;
	}

	render(width: number): string[] {
		const painted = typeof this.summaryInCall === "function" ? this.summaryInCall() : this.summaryInCall;
		const lines = painted ? [] : [agentRowSummary(this.details, this.live, this.theme, this.clock.now(), width)];
		if (!this.expanded) return lines;

		const { record, completion, saved } = verdictOf(this.details, this.live);
		const carrier = carrierOf(this.details, record, saved, completion);
		const tags = tagsLine(this.details, carrier, this.theme, width);
		if (tags) lines.push(tags);
		const note = modelSelectionNote(record ?? saved) || completion?.modelNote || this.details.modelNote;
		if (note) lines.push(...wrapTextWithAnsi(this.theme.fg("warning", note), width));
		const transcript = record?.outputFile ?? completion?.outputFile ?? this.details.outputFile;
		if (transcript) lines.push(clipRow(transcriptLink(transcript, this.theme), width, "..."));

		const settledCompletion = completion && (!record || TERMINAL.has(record.status)) ? completion : undefined;
		if (settledCompletion?.resumeHint) {
			lines.push(...wrapTextWithAnsi(this.theme.fg("muted", settledCompletion.resumeHint), width));
		}
		if (settledCompletion?.deferredTodos?.length) {
			lines.push(this.theme.fg("warning", CHILD_DEFERRED_FLAG));
			for (const todo of settledCompletion.deferredTodos) {
				lines.push(...wrapTextWithAnsi(this.theme.fg("warning", `  ${formatDeferredTodoLine(todo)}`), width));
			}
		}
		const previewText =
			this.details.status === "completed" || this.details.status === "steered"
				? this.resultText
				: settledCompletion &&
						(settledCompletion.status === "completed" || settledCompletion.status === "steered") &&
						settledCompletion.resultPreview
					? settledCompletion.resultPreview
					: undefined;
		if (previewText !== undefined) {
			const body = previewText.split("\n");
			for (const line of body.slice(0, EXPANDED_RESULT_LINES)) {
				lines.push(...wrapTextWithAnsi(this.theme.fg("dim", `  ${line}`), width));
			}
			if (body.length > EXPANDED_RESULT_LINES) {
				lines.push(this.theme.fg("muted", "  ... (use get_subagent_result with verbose for full output)"));
			}
		}
		return lines;
	}

	invalidate(): void {
		/* reads live state on every render */
	}
}

/**
 * A quiet row sets `quiet` to its muted painter: the marker is then its status bullet, the
 * agent follows it directly without `Interacted with`, and the separator is muted.
 */
type AgentHeading = {
	marker: string;
	target: string;
	description: string;
	quiet?: (text: string) => string;
	/** The row background to return to when the target is cut inside a badge, which has its own. */
	background?: string;
	/** {@link agentRowStateWidth} of the summary, when it is an agent's. */
	stateWidth?: number;
};

/**
 * The call half: renders a static or lazy header (`Interacted with …`, or a bullet and the agent on a quiet row), optional
 * expanded prompt body, optional live summary suffix, and optional paint hook.
 */
export class AgentCallView implements Component {
	private readonly header: string | (() => string | AgentHeading);
	private readonly prompt: string | undefined;
	private readonly theme: Theme;
	private readonly summary: ((width?: number) => string) | undefined;
	private readonly onRender: (() => void) | undefined;
	constructor(
		header: string | (() => string | AgentHeading),
		prompt: string | undefined,
		theme: Theme,
		summary?: (width?: number) => string,
		onRender?: () => void,
	) {
		this.header = header;
		this.prompt = prompt;
		this.theme = theme;
		this.summary = summary;
		this.onRender = onRender;
	}

	private heading(width: number): string {
		const header = typeof this.header === "string" ? this.header : this.header();
		const summary = this.summary?.();
		if (typeof header === "string") return clipRow(`${header}${summary ? ` · ${summary}` : ""}`, width, "...");

		const short = `${header.marker} ${header.target}`;
		const full = header.quiet ? short : `${header.marker} Interacted with ${header.target}`;
		let title = full;
		let suffix = "";
		if (summary) {
			const detail = header.description ? "  " + header.description : "";
			if (visibleWidth(full + detail + " · " + summary) > width) title = short;
			// The state fits even if the target needs to be abbreviated.
			const stateWidth = Math.min(header.stateWidth ?? MIN_STATE_WIDTH, visibleWidth(summary));
			title = clipRow(title, width - 3 - stateWidth, `${header.background ?? ""}…`);
			const separator = title ? (header.quiet?.(" · ") ?? " · ") : "";
			const space = width - visibleWidth(title + separator);
			const fitted = visibleWidth(summary) <= space ? summary : this.summary?.(space);
			if (fitted) suffix = separator + fitted;
		}
		const room = width - visibleWidth(title + suffix) - 2;
		const description = header.description && room > 1 ? `  ${clipRow(header.description, room)}` : "";
		return clipRow(title + description + suffix, width, "...");
	}

	render(width: number): string[] {
		this.onRender?.();
		const lines = [this.heading(width)];
		if (typeof this.prompt === "string" && this.prompt.length > 0) {
			const wrapped = this.prompt
				.split("\n")
				.flatMap((line) => wrapTextWithAnsi(this.theme.fg("dim", `  ${line}`), width));
			lines.push(...wrapped.slice(0, EXPANDED_PROMPT_LINES));
			if (wrapped.length > EXPANDED_PROMPT_LINES) lines.push(this.theme.fg("muted", "  …"));
		}
		return lines;
	}

	invalidate(): void {
		/* reads shared row state on every render */
	}
}

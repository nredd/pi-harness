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
import { type Clock, realClock, type TimerHandle } from "../clock.ts";
import { formatClock } from "../model-call.ts";
import { modelSelectionNote } from "../model-selection.ts";
import type { AgentRecord } from "../types.ts";
import { getLifetimeCost, getLifetimeTotal } from "../usage.ts";
import {
	type AgentActivity,
	type AgentDetails,
	appendAgentStats,
	describeActivity,
	fgPreservingNestedStyles,
	formatCost,
	formatTokens,
	SPINNER,
	type Theme,
} from "./agent-widget.ts";
import { fallbackFlag, withLeadingFlag } from "./fallback-flag.ts";

/** Pi row background color token for a tool render state. */
export type AgentRowBgToken = "toolPendingBg" | "toolErrorBg" | "toolSuccessBg";

/** Resolve the Pi row background token for a tool render context. */
export function agentRowBgToken(context: { isPartial?: boolean; isError?: boolean }): AgentRowBgToken {
	return context.isPartial ? "toolPendingBg" : context.isError ? "toolErrorBg" : "toolSuccessBg";
}

/**
 * Whether an `Agent` row is a quiet line on the transcript background, like collapsed
 * tool activity. A failed or blocked call and an expanded card keep their tinted block.
 */
export function isQuietAgentRow(context: { expanded?: boolean; isError?: boolean }): boolean {
	return !context.expanded && !context.isError;
}

/**
 * Painter for the tint of an `Agent` row that keeps its block (failed, blocked or expanded).
 * Truncation writes a full ANSI reset on both sides of its ellipsis, so the tint is restored
 * after each one and reaches the right edge.
 */
export function agentRowPaint(
	theme: { bg(token: AgentRowBgToken, text: string): string; getBgAnsi(token: AgentRowBgToken): string },
	token: AgentRowBgToken,
): (line: string) => string {
	return (line) =>
		theme.bg(
			token,
			line.replaceAll("\u001b[0m", (reset) => reset + theme.getBgAnsi(token)),
		);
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

/** Narrower rows give the indent back to the text, as collapsed tool activity does. */
const QUIET_INDENT_MIN_WIDTH = 32;

/**
 * The indent of a quiet `Agent` row: two columns inside the shell padding, so its
 * disclosure arrow sits in the same column as collapsed tool activity.
 */
export class QuietAgentRow implements Component {
	private readonly inner: Component;

	constructor(inner: Component) {
		this.inner = inner;
	}

	render(width: number): string[] {
		const indent = width >= QUIET_INDENT_MIN_WIDTH ? "  " : "";
		return this.inner.render(width - indent.length).map((line) => indent + line);
	}

	invalidate(): void {
		this.inner.invalidate();
	}
}

/** Lines of the result shown when expanded; the rest is one `get_subagent_result` away. */
const EXPANDED_RESULT_LINES = 50;
/** Lines of the prompt shown when expanded. */
const EXPANDED_PROMPT_LINES = 30;

/** What the row reads at render time. */
export interface AgentRowLive {
	getRecord(id: string): AgentRecord | undefined;
	getSaved?(id: string): Pick<AgentRecord, "status" | "error"> | undefined;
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

/** Whether the row still has something live to show. */
export function isRowLive(details: AgentDetails, live: AgentRowLive): boolean {
	const record = details.agentId ? live.getRecord(details.agentId) : undefined;
	if (record) return record.status === "running" || record.status === "queued";
	return details.status === "running" || details.status === "queued";
}

/**
 * The icon, wording and text color for a run's state, reading the record when the details are
 * not final. A failed run's wording takes the error color with its icon, so it stands out on a quiet row.
 */
function statusOf(
	details: AgentDetails,
	record: Pick<AgentRecord, "status" | "error"> | undefined,
	activity: AgentActivity | undefined,
	theme: Theme,
	now: number,
): { icon: string; text: string; tone?: "error" } {
	// A terminal result is the tool's own verdict (it also knows the worktree note
	// and the final error). Only a non-final one is replaced by the live record.
	const status = TERMINAL.has(details.status) ? details.status : (record?.status ?? details.status);
	switch (status) {
		case "background":
			return { icon: theme.fg("dim", "↗"), text: "launched in background" };
		case "completed":
			return { icon: theme.fg("success", "✓"), text: "done" };
		case "steered":
			return { icon: theme.fg("warning", "✓"), text: "wrapped up (turn limit)" };
		case "stopped":
			return { icon: theme.fg("dim", "■"), text: "stopped" };
		case "aborted":
			return { icon: theme.fg("error", "✗"), text: "aborted (max turns exceeded)", tone: "error" };
		case "error":
			return {
				icon: theme.fg("error", "✗"),
				text: `error: ${record?.error ?? details.error ?? "unknown"}`,
				tone: "error",
			};
		case "queued":
			return { icon: theme.fg("muted", "◦"), text: details.activity ?? "queued" };
		default: {
			const frame = SPINNER[Math.floor(now / 80) % SPINNER.length]!;
			// Untimed: the summary's one duration is the agent's total elapsed time.
			const text = activity
				? describeActivity(activity.activeTools, activity.responseText, activity.modelCall, now, false)
				: details.status === "background"
					? "running in background"
					: (details.activity ?? "thinking…");
			return { icon: theme.fg("accent", frame), text };
		}
	}
}

/** The live record of a run, and the record or saved outcome that decides how the row reads. */
function verdictOf(details: AgentDetails, live: AgentRowLive) {
	const record = details.agentId ? live.getRecord(details.agentId) : undefined;
	// A background tool result records a launch, never a live heartbeat. Match
	// the original id only, even if another run has since taken its handle.
	const launch = !record && details.status === "background";
	const saved = launch && details.agentId ? live.getSaved?.(details.agentId) : undefined;
	return { record, launch, verdict: saved && TERMINAL.has(saved.status) ? saved : record };
}

/**
 * The status bullet that leads a quiet `Agent` row, in the shapes and colors of collapsed
 * tool activity: `○` muted while the run is live or its result has not arrived, `●` in the
 * success color once it finished, in the error color when it failed, and dim when it was
 * stopped or its outcome is unknown.
 */
export function agentRowBullet(details: AgentDetails | undefined, live: AgentRowLive, theme: Theme): string {
	if (!details) return theme.fg("muted", "○");
	const { verdict } = verdictOf(details, live);
	const status = TERMINAL.has(details.status) ? details.status : (verdict?.status ?? details.status);
	if (status === "completed" || status === "steered") return theme.fg("success", "●");
	if (status === "error" || status === "aborted") return theme.fg("error", "●");
	if (status === "stopped" || status === "background") return theme.fg("dim", "●");
	return theme.fg("muted", "○");
}

/**
 * `✓ done · 12s · 33.8k token`: the first line of the result, and half of the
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
	const activity = details.agentId ? live.getActivity(details.agentId) : undefined;
	const { record, launch, verdict } = verdictOf(details, live);
	const { icon: glyph, text, tone } = statusOf(details, verdict, activity, theme, now);

	const finished = TERMINAL.has(details.status) || (record !== undefined && TERMINAL.has(record.status));
	const elapsed = record ? (finished ? (record.completedAt ?? now) : now) - record.startedAt : details.durationMs;
	const tokens = record ? getLifetimeTotal(record.lifetimeUsage) : 0;
	const tokenText = record ? (tokens > 0 ? formatTokens(tokens) : "") : details.tokens;
	const cost = live.showCost() ? formatCost(record ? getLifetimeCost(record.lifetimeUsage) : (details.cost ?? 0)) : "";

	const parts = launch ? [] : [formatClock(elapsed)];
	if (tokenText) parts.push(tokenText);
	if (cost) parts.push(cost);
	if (!finished && details.backgroundHint && elapsed >= 2000) parts.push("(ctrl+b to run in background)");
	// Leading, ahead of the status text, which may carry a 300-char error.
	const flag = fallbackFlag(theme, record?.modelFallback || record?.modelTier ? record : details);
	const head = fgPreservingNestedStyles(theme, tone ?? "dim", text);
	const stats = parts.map((p) => fgPreservingNestedStyles(theme, "dim", p));
	return withLeadingFlag(
		icon ? `${glyph} ` : "",
		flag,
		(space) => appendAgentStats(head, stats, theme, space),
		width ?? Number.POSITIVE_INFINITY,
	);
}

/**
 * `↳ opus 4.6 · thinking: high · background`. Taken from the details, which the
 * tool already builds from the record's effective values once a session exists
 * (pi may have clamped the level) and which carry the `twin` label.
 */
function tagsLine(details: AgentDetails, theme: Theme): string | undefined {
	const parts = [...(details.modelName ? [details.modelName] : []), ...(details.tags ?? [])];
	const flag = fallbackFlag(theme, details);
	if (parts.length === 0 && !flag) return undefined;
	return `${theme.fg("dim", "↳")} ${flag ? `${flag} ` : ""}${theme.fg("dim", parts.join(" · "))}`;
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

		const record = this.details.agentId ? this.live.getRecord(this.details.agentId) : undefined;
		const tags = tagsLine(this.details, this.theme);
		if (tags) lines.push(truncateToWidth(tags, width));
		const note = modelSelectionNote(record) || this.details.modelNote;
		if (note) lines.push(...wrapTextWithAnsi(this.theme.fg("warning", note), width));
		const transcript = record?.outputFile ?? this.details.outputFile;
		if (transcript) lines.push(truncateToWidth(transcriptLink(transcript, this.theme), width));

		if (this.details.status === "completed" || this.details.status === "steered") {
			const body = this.resultText.split("\n");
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
type AgentHeading = { marker: string; target: string; description: string; quiet?: (text: string) => string };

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
		if (typeof header === "string") return truncateToWidth(`${header}${summary ? ` · ${summary}` : ""}`, width);

		const short = `${header.marker} ${header.target}`;
		const full = header.quiet ? short : `${header.marker} Interacted with ${header.target}`;
		let title = full;
		let suffix = "";
		if (summary) {
			const detail = header.description ? "  " + header.description : "";
			if (visibleWidth(full + detail + " · " + summary) > width) title = short;
			// A short verdict fits even if the target needs to be abbreviated.
			const stateWidth = Math.min(visibleWidth("✓ done"), visibleWidth(summary));
			title = truncateToWidth(title, Math.max(0, width - 3 - stateWidth), "…");
			const separator = title ? (header.quiet?.(" · ") ?? " · ") : "";
			const space = width - visibleWidth(title + separator);
			const fitted = visibleWidth(summary) <= space ? summary : this.summary?.(space);
			if (fitted) suffix = separator + fitted;
		}
		const room = width - visibleWidth(title + suffix) - 2;
		const description = header.description && room > 1 ? `  ${truncateToWidth(header.description, room, "…")}` : "";
		return truncateToWidth(title + description + suffix, width);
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

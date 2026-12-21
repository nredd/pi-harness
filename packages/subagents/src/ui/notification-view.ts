/**
 * notification-view.ts -- the `subagent-notification` message renderer.
 *
 * Core gives a custom message with a registered renderer a ▸/▾ gutter, collapses
 * it to the renderer's first line, and toggles it on click. So the first line is
 * the whole collapsed notice and no marker is drawn here:
 *
 *   ✓ audit the RPC path · 12 tools · 33.8k tokens · ~$0.0042 · 41.2s
 *   3 agents finished · ✓ a, ✓ b, ✗ c
 *
 * A stopped agent is marked `■` and one that wrapped up at its turn limit `◐`, as their rows are;
 * `✗` is kept for `error` and `aborted`.
 *
 * Expanded adds the stats, the result preview and the transcript as a link.
 */

import { pathToFileURL } from "node:url";
import { type Component, hyperlink, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { CHILD_DEFERRED_FLAG, formatDeferredTodoLine } from "../status-note.ts";
import type { NotificationViewDetails } from "../types.ts";
import {
	appendAgentStats,
	formatCost,
	formatMs,
	formatTokens,
	formatTurns,
	type Theme,
	turnLimitMark,
} from "./agent-widget.ts";
import { fallbackFlag, groupFallbackFlags } from "./fallback-flag.ts";

/** Lines of the result preview shown when expanded. */
const EXPANDED_PREVIEW_LINES = 30;

const FAILED = new Set(["error", "aborted"]);

/**
 * The mark that leads a notice, the one its row and FleetView draw: a stop is not a failure, so it
 * takes the dim `■`, and a wrap-up at the turn limit is not a clean finish, so it takes the warning `◐`.
 */
function icon(d: NotificationViewDetails, theme: Theme): string {
	if (d.status === "stopped") return theme.fg("dim", "■");
	if (d.status === "steered") return turnLimitMark(theme);
	return FAILED.has(d.status) ? theme.fg("error", "✗") : theme.fg("success", "✓");
}

/** The parts after the description: tools, tokens, cost, duration. */
/** Visible stopper wording for a stopped notice: parent via `stop_subagent`, otherwise user. */
function stoppedLabel(d: NotificationViewDetails): string {
	return d.stoppedBy === "parent" ? "stopped by parent (stop_subagent)" : "stopped by user";
}

function statParts(d: NotificationViewDetails, showCost: boolean): string[] {
	const parts: string[] = [];
	if (d.toolUses > 0) parts.push(`${d.toolUses} tool${d.toolUses === 1 ? "" : "s"}`);
	if (d.totalTokens > 0) parts.push(formatTokens(d.totalTokens));
	if (showCost) {
		const cost = formatCost(d.totalCost ?? 0);
		if (cost) parts.push(cost);
	}
	if (d.durationMs > 0) parts.push(formatMs(d.durationMs));
	return parts;
}

/** Reserve the recovery action ahead of the title and optional statistics. */
function noticeHeading(d: NotificationViewDetails, theme: Theme, width = Number.POSITIVE_INFINITY): string {
	const dot = ` ${theme.fg("dim", "·")} `;
	// Leading, before the unbounded description: the collapsed line is truncated
	// from the right, and a substituted model must not be what gets cut.
	const flag = fallbackFlag(theme, d);
	const deferred = d.deferredTodos?.length ? `${theme.fg("warning", `[${CHILD_DEFERRED_FLAG}]`)} ` : "";
	const prefix = `${icon(d, theme)} ${flag ? flag + " " : ""}${deferred}`;
	const resume = d.resumeHint ? dot + theme.fg("warning", `resume ${d.id} to continue`) : "";
	const room = Math.max(0, width - visibleWidth(prefix + resume));
	return truncateToWidth(prefix + truncateToWidth(theme.bold(d.description), room, "…") + resume, width, "…");
}

/** `3 agents finished · ✓ a, ✓ b, ✗ c`. */
export function groupSummary(all: NotificationViewDetails[], theme: Theme): string {
	const names = all.map((d) => `${icon(d, theme)} ${d.description}`).join(theme.fg("dim", ", "));
	// In the heading, ahead of the member list that truncation eats from the end,
	// so a fallback member listed last is still counted.
	const flags = groupFallbackFlags(all)
		.map(({ carrier, count }) => fallbackFlag(theme, carrier, count))
		.join(" ");
	const flag = flags ? ` ${flags}` : "";
	const deferredCount = all.filter((d) => d.deferredTodos?.length).length;
	const deferredFlag = deferredCount
		? ` ${theme.fg("warning", `[${CHILD_DEFERRED_FLAG}${deferredCount > 1 ? ` x${deferredCount}` : ""}]`)}`
		: "";
	return `${theme.bold(`${all.length} agents finished`)}${flag}${deferredFlag} ${theme.fg("dim", "·")} ${names}`;
}

/** The transcript as an OSC 8 hyperlink, so a click opens it. */
function transcriptLine(path: string, theme: Theme): string {
	return `${hyperlink("transcript ↗", pathToFileURL(path).href)} ${theme.fg("dim", path)}`;
}

/** Detail lines for one agent, shown only when expanded. */
function detailLines(d: NotificationViewDetails, theme: Theme, showCost: boolean, indent: string): string[] {
	const lines: string[] = [];
	const stats: string[] = [];
	if (d.status !== "completed") {
		stats.push(d.status === "steered" ? "completed (steered)" : d.status === "stopped" ? stoppedLabel(d) : d.status);
	}
	if (d.turnCount > 0) stats.push(formatTurns(d.turnCount, d.maxTurns));
	stats.push(...statParts(d, showCost));
	if (stats.length > 0) lines.push(indent + theme.fg("dim", stats.join(" · ")));
	if (d.error) lines.push(indent + theme.fg("error", d.error));
	if (d.resumeHint) lines.push(indent + theme.fg("warning", d.resumeHint));
	if (d.modelNote) lines.push(indent + theme.fg("warning", d.modelNote));
	if (d.deferredTodos?.length) {
		lines.push(indent + theme.fg("warning", CHILD_DEFERRED_FLAG));
		for (const todo of d.deferredTodos) {
			lines.push(indent + theme.fg("warning", `  ${formatDeferredTodoLine(todo)}`));
		}
	}
	for (const line of d.resultPreview.split("\n").slice(0, EXPANDED_PREVIEW_LINES)) {
		lines.push(indent + theme.fg("dim", line));
	}
	if (d.outputFile) lines.push(indent + transcriptLine(d.outputFile, theme));
	return lines;
}

/** First line truncated (core folds on it), the rest wrapped. */
class NoticeView implements Component {
	private readonly first: (width: number) => string;
	private readonly rest: string[];
	constructor(first: (width: number) => string, rest: string[]) {
		this.first = first;
		this.rest = rest;
	}

	render(width: number): string[] {
		return [this.first(width), ...this.rest.flatMap((line) => wrapTextWithAnsi(line, width))];
	}

	invalidate(): void {
		/* static */
	}
}

export function renderNotification(
	details: NotificationViewDetails,
	expanded: boolean,
	theme: Theme,
	showCost: boolean,
): Component {
	const all = [details, ...(details.others ?? [])];
	if (all.length === 1) {
		const stats = expanded
			? []
			: [...(details.status === "stopped" ? [stoppedLabel(details)] : []), ...statParts(details, showCost)].map((p) =>
					theme.fg("dim", p),
				);
		return new NoticeView(
			(width) => appendAgentStats(noticeHeading(details, theme, width), stats, theme, width),
			expanded ? detailLines(details, theme, showCost, "  ") : [],
		);
	}
	const rest: string[] = [];
	if (expanded) {
		for (const d of all) {
			rest.push(noticeHeading(d, theme));
			rest.push(...detailLines(d, theme, showCost, "  "));
		}
		if (showCost) {
			const total = formatCost(all.reduce((sum, a) => sum + (a.totalCost ?? 0), 0));
			if (total) {
				const tokens = all.reduce((sum, a) => sum + a.totalTokens, 0);
				rest.push(theme.fg("dim", `${formatTokens(tokens)} · ${total} in total`));
			}
		}
	}
	return new NoticeView((width) => truncateToWidth(groupSummary(all, theme), width), rest);
}

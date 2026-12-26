/** A `ContextReport` as a plain table. */

import { formatTokens, percent } from "../stats/format.ts";
import { CATEGORIES, type ContextReport } from "./report.ts";

/** The share of the context that may stay unexplained without a warning. */
export const MAX_UNEXPLAINED = 0.1;

/**
 * Format `report` for print, JSON and RPC mode. Shares are of the size at which the session compacts, or of the
 * window without one.
 */
export function formatContext(report: ContextReport): string {
	const { model, used, exact, window, compaction, rows, unexplained } = report;
	const end = compaction?.tokens ?? window;
	const share = (tokens: number) => (end ? percent(tokens, end).padStart(7) : "");
	const left = end === undefined ? 0 : end - used;
	const line = (label: string, tokens: string, size: number) =>
		`${label.padEnd(21)}${tokens.padStart(7)}${share(size)}`.trimEnd();

	const size = end
		? `${formatTokens(used)} of ${formatTokens(end)} tokens (${Math.round((used / end) * 100)}%)`
		: `${formatTokens(used)} tokens`;
	const lines = [[model ?? "No reply yet", size, ...(exact ? [] : ["estimate"])].join(" · ")];
	const full = window ? ` · window ${formatTokens(window)}` : "";
	const room = left < 0 ? `${formatTokens(-left)} over` : `${formatTokens(left)} left`;
	if (compaction) {
		const by = compaction.by === "pi" ? " (Pi's trigger)" : "";
		lines.push(`Compacts at ${formatTokens(compaction.tokens)}${by}, ${room}${full}`);
	} else if (window) lines.push(`Doesn't compact by itself, ${room}${full}`);

	lines.push("");
	for (const { category, tokens } of rows)
		lines.push(line(CATEGORIES[category].label, `~${formatTokens(tokens)}`, tokens));
	if (unexplained !== 0) lines.push(line("Not explained", formatTokens(unexplained), unexplained));
	if (left > 0) lines.push(line(compaction ? "Free until compaction" : "Free", formatTokens(left), left));
	if (Math.abs(unexplained) > used * MAX_UNEXPLAINED)
		lines.push(
			"",
			`Warning: ${percent(Math.abs(unexplained), used)} of the context isn't explained, so the rows may be wrong.`,
		);
	return lines.join("\n");
}

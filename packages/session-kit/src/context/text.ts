/** A `ContextReport` as a plain table. */

import { formatTokens, percent } from "../stats/format.ts";
import { CATEGORIES, type ContextReport, summarize } from "./report.ts";

/**
 * Format `report` for print, JSON and RPC mode. Shares are of the size at which the session compacts, or of the
 * window without one. `name` says whose context it is, when it isn't the session's own.
 */
export function formatContext(report: ContextReport, name?: string): string {
	const { used, exact, compaction, rows, unexplained } = report;
	const { model, end, left, compacts, room, window, warn } = summarize(report);
	const share = (tokens: number) => (end ? percent(tokens, end).padStart(7) : "");
	const line = (label: string, tokens: string, size: number) =>
		`${label.padEnd(21)}${tokens.padStart(7)}${share(size)}`.trimEnd();

	const size = end
		? `${formatTokens(used)} of ${formatTokens(end)} tokens (${percent(used, end)})`
		: `${formatTokens(used)} tokens`;
	const lines = [
		[...(name ? [name] : []), model, size, ...(exact ? [] : ["estimate"])].join(" · "),
		[compacts, room, window].filter(Boolean).join(" · "),
		"",
	];
	for (const { category, tokens } of rows)
		lines.push(line(CATEGORIES[category].label, `~${formatTokens(tokens)}`, tokens));
	if (unexplained !== 0) lines.push(line("Not explained", formatTokens(unexplained), unexplained));
	if (left !== undefined && left > 0)
		lines.push(line(compaction ? "Free until compaction" : "Free", formatTokens(left), left));
	if (warn) lines.push("", `Warning: ${warn} of the context isn't explained, so the rows may be wrong.`);
	return lines.join("\n");
}

import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import { sanitizeText, textOf } from "../util.ts";

const DIFF_HEADER = /^(?:@@|\+\+\+|---)/;

/**
 * Result text as renderable rows: diff rows on the diff palette, everything else
 * on the output palette, plus an image count when the result has no body text.
 * Shared by the expanded-row fallback and the grouped member body.
 */
export function resultTextLines(result: AgentToolResult<unknown>, theme: Theme): string[] {
	const text = textOf(result);
	const images = result.content.filter((part) => part.type === "image").length;
	if (!text.trim() && images === 0) return [theme.fg("muted", "(no output)")];

	const lines = text.trim() ? text.split(/\r?\n/).map((line) => paintLine(theme, expandTabs(line))) : [];
	if (images > 0) lines.push(theme.fg("muted", `[${images} ${images === 1 ? "image" : "images"}]`));
	return lines;
}

/** Diff payload that the tool put in `details` rather than in the text body. */
export function diffBodyLines(result: AgentToolResult<unknown>, theme: Theme): string[] | undefined {
	const diff = (result.details as { diff?: unknown } | undefined)?.diff;
	if (typeof diff !== "string" || !diff.trim()) return undefined;
	return sanitizeText(diff)
		.split(/\r?\n/)
		.map((line) => paintLine(theme, expandTabs(line)));
}

function expandTabs(line: string): string {
	return line.replace(/\t/g, "    ");
}

function paintLine(theme: Theme, line: string): string {
	if (DIFF_HEADER.test(line)) return theme.fg("toolDiffContext", line);
	if (line.startsWith("+")) return theme.fg("toolDiffAdded", line);
	if (line.startsWith("-")) return theme.fg("toolDiffRemoved", line);
	return theme.fg("toolOutput", line);
}

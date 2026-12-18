import { isAbsolute, relative, resolve } from "node:path";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** Default maximum number of characters retained when building tool output previews. */
export const PREVIEW_MAX_CHARS = 64 * 1024;

/** Narrow an unknown value to a non-null, non-array plain object record. */
export function recordOf(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

// Bidi controls and zero-width format characters can reorder or hide text in a
// terminal. They have no place in labels, paths, commands, or preview rows.
const UNSAFE_FORMATTING = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const LINE_SEPARATORS = /[\u2028\u2029]/g;
function stripControlChars(value: string, replacement: string): string {
	return [...value]
		.map((character) => {
			const code = character.charCodeAt(0);
			return (code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127 ? replacement : character;
		})
		.join("");
}

/** Strip bidi formatting controls and Unicode line separators from text. */
export function stripUnsafeFormatting(value: string): string {
	return value.replace(LINE_SEPARATORS, "\n").replace(UNSAFE_FORMATTING, "");
}

/** Normalize an arbitrary value into a single-line terminal-safe label. */
export function sanitizeLabel(value: unknown): string {
	if (typeof value !== "string") return "";
	return stripControlChars(stripUnsafeFormatting(stripTerminalSequences(value)), " ")
		.replace(/\r?\n/g, " ")
		.replace(/\t/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** Strip terminal escapes, bidi controls and raw control characters from any text block. */
export function sanitizeText(value: string): string {
	return stripControlChars(stripUnsafeFormatting(stripTerminalSequences(value)), "");
}

function sliceWithoutSplitSurrogate(text: string, limit: number): string {
	if (limit >= text.length) return text;
	let end = Math.max(0, limit);
	const code = text.charCodeAt(end - 1);
	const next = text.charCodeAt(end);
	if (code >= 0xd800 && code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
	return text.slice(0, end);
}

/** Extract sanitized text from a tool result up to `limit` characters. */
export function textOf(
	result: { content?: readonly { type: string; text?: string }[] },
	limit = PREVIEW_MAX_CHARS,
): string {
	const parts: string[] = [];
	let used = 0;
	for (const part of result.content ?? []) {
		if (part.type !== "text" || typeof part.text !== "string") continue;
		const remaining = limit - used;
		if (remaining <= 0) break;
		const chunk = sliceWithoutSplitSurrogate(part.text, remaining);
		parts.push(chunk);
		used += chunk.length;
	}
	const text = parts.join("\n").replace(/\r\n?/g, "\n");
	return sanitizeText(text);
}

/** Extract non-empty sanitized lines from a tool result up to `limit` characters. */
export function textLines(
	result: { content?: readonly { type: string; text?: string }[] },
	limit = PREVIEW_MAX_CHARS,
): string[] {
	return textOf(result, limit)
		.split(/\r?\n/)
		.map((line) => line.replace(/\t/g, "    ").trimEnd())
		.filter((line) => line.trim().length > 0);
}

/** Count logical lines in `text`, ignoring a single trailing newline. */
export function lineCount(text: string): number {
	if (!text) return 0;
	const lines = text.split(/\r?\n/);
	if (lines.length > 1 && lines.at(-1) === "") lines.pop();
	return lines.length;
}

/** Format a duration in milliseconds as a compact human-readable string. */
export function formatDuration(ms: number | undefined): string | undefined {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
	// Pick the unit after rounding, so 999.6ms becomes 1.0s instead of 1000ms and
	// 59.96s becomes 1m 0s instead of 60.0s.
	if (ms < 1000) {
		const rounded = Math.max(1, Math.round(ms));
		return rounded >= 1000 ? "1.0s" : `${rounded}ms`;
	}
	const tenths = Math.round(ms / 100);
	if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
	const totalSeconds = Math.round(tenths / 10);
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor((totalSeconds % 3600) / 60);
	const seconds = totalSeconds % 60;
	if (hours > 0) return `${hours}h ${minutes}m`;
	return `${minutes}m ${seconds}s`;
}

/** Format a byte count as B, KB, or MB. */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Format a file path relative to `cwd` when inside it, or cleanly normalized outside it. */
export function displayPath(raw: unknown, cwd: string): string {
	if (typeof raw !== "string" || raw.length === 0) return "";
	const normalized = raw.replace(/\\/g, "/");
	try {
		// Resolve relative paths too: `./src/a.ts` and `src/../src/a.ts` must read
		// like the native renderer's `src/a.ts`, not like the raw argument.
		const absolute = resolve(cwd, raw);
		const rel = relative(cwd, absolute).replace(/\\/g, "/");
		if (rel && !rel.startsWith("../")) return sanitizeLabel(rel);
		// Outside the cwd: a relative argument keeps its normalized relative form
		// (`../outside/a.ts`), an absolute one prints the resolved absolute path,
		// which is what the native renderer shows.
		return sanitizeLabel(isAbsolute(raw) ? absolute.replace(/\\/g, "/") : rel || normalized);
	} catch {
		return sanitizeLabel(normalized);
	}
}

/** Return the first non-empty string argument from a tool argument object. */
export function firstStringArg(args: unknown): string | undefined {
	const record = recordOf(args);
	if (!record) return undefined;
	for (const key of ["file_path", "path", "command", "pattern", "query", "url", "action"]) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) return value;
	}
	for (const value of Object.values(record)) {
		if (typeof value === "string" && value.trim()) return value;
	}
	return undefined;
}

/** Truncate plain text to `width` terminal columns with an ellipsis. */
export function truncatePlain(text: string, width: number): string {
	return truncateToWidth(text, Math.max(0, width), "…", false);
}

/**
 * Keep both the beginning and the end of a value. Shell commands are the
 * motivating case: the executable/branch is at the front, while the path or
 * argument that identifies the call is often at the back. A normal end
 * truncation loses exactly the useful half.
 */
export function truncateMiddle(text: string, width: number): string {
	const max = Math.max(0, Math.floor(width));
	if (max === 0) return "";
	if (visibleWidth(text) <= max) return text;
	const ellipsis = "…";
	const ellipsisWidth = visibleWidth(ellipsis);
	if (max <= ellipsisWidth) return truncateToWidth(ellipsis, max, "", false);

	const graphemes = splitGraphemes(text);
	const available = max - ellipsisWidth;
	// Bias toward the command name, but keep enough tail to identify the target.
	const headBudget = Math.max(1, Math.floor(available * 0.6));
	const tailBudget = Math.max(0, available - headBudget);
	const head = takeStart(graphemes, headBudget);
	const tail = takeEnd(graphemes, head.count, tailBudget);
	const result = `${head.text}${ellipsis}${tail.text}`;
	if (visibleWidth(result) <= max && head.count + tail.count < graphemes.length) return result;
	return truncateToWidth(text, max, ellipsis, false);
}

function splitGraphemes(text: string): string[] {
	try {
		const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
		return Array.from(segmenter.segment(text), (part) => part.segment);
	} catch {
		return Array.from(text);
	}
}

function takeStart(graphemes: readonly string[], budget: number): { text: string; count: number } {
	let text = "";
	let used = 0;
	let count = 0;
	for (const grapheme of graphemes) {
		const width = visibleWidth(grapheme);
		if (used + width > budget) break;
		text += grapheme;
		used += width;
		count++;
	}
	return { text, count };
}

function takeEnd(graphemes: readonly string[], headCount: number, budget: number): { text: string; count: number } {
	let text = "";
	let used = 0;
	let count = 0;
	for (const grapheme of graphemes.slice(headCount).reverse()) {
		const width = visibleWidth(grapheme);
		if (used + width > budget) break;
		text = grapheme + text;
		used += width;
		count++;
	}
	return { text, count };
}

/** Return the visible terminal column width of `text`. */
export function widthOf(text: string): number {
	return visibleWidth(text);
}

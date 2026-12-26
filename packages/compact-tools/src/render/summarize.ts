import { resolve } from "node:path";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { getConfig } from "../config.ts";
import type { ToolPolicy } from "../policy.ts";
import { clipRow, failureMark, type RowTone, rowBullet } from "../row.ts";
import type { RowState } from "../state.ts";
import {
	displayPath,
	firstStringArg,
	formatBytes,
	formatDuration,
	lineCount,
	recordOf,
	sanitizeLabel,
	sanitizeText,
	textLines,
	textOf,
	truncateMiddle,
} from "../util.ts";
import type { ToolRenderContext } from "./context.ts";
import { activityInk } from "./line.ts";
import { type ActivityVerb, activityVerb } from "./verbs.ts";

/** Visual styling category for a collapsed preview row. */
export type PreviewKind = "normal" | "diff" | "error" | "success" | "muted";

interface Checklist {
	done: number;
	total: number;
	title: string;
	failed: number;
	skipped: number;
}

/** Structured one-line title and optional preview summary for a tool call. */
export interface Summary {
	/** Registered tool name. */
	toolName: string;
	/** Primary target label (file path, command, query, or identifier). */
	target: string;
	/** Optional compact metrics or running status shown after `·`. */
	stats?: string;
	/** Checklist fields are fitted again at the final member or standalone width. */
	checklist?: Checklist;
	/** Optional single-line preview body. */
	preview?: string;
	/** Optional multi-line preview body (used for `edit` diff previews). */
	previewLines?: string[];
	/** Visual palette applied to preview rows. */
	previewKind?: PreviewKind;
	/** Call outcome status. */
	status?: "success" | "error" | "pending";
}

interface SummarizeInput {
	toolName: string;
	args: unknown;
	state: RowState;
	context: ToolRenderContext;
	policy: ToolPolicy;
	width: number;
	/** Restored rows never receive `setArgsComplete()`, so their flag cannot mean "streaming". */
	historical?: boolean;
}

function objectOf(value: unknown): Record<string, unknown> {
	return recordOf(value) ?? {};
}

function stringField(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function numeric(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function firstText(record: Record<string, unknown>, keys: readonly string[]): string {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string") {
			const clean = sanitizeLabel(value);
			if (clean) return clean;
		}
		if (typeof value === "number" && Number.isFinite(value)) return String(value);
	}
	return "";
}

function stringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((item): item is string => typeof item === "string")
		.map(sanitizeLabel)
		.filter(Boolean);
}

/** Counts are computed from their own copy: `previewMaxChars` is a preview budget. */
const STATS_MAX_CHARS = 256 * 1024;
const statsCache = new WeakMap<object, { text: string; lines: string[] }>();

/**
 * `stable` must be false while a result is still streaming: the host mutates the
 * same result object as output arrives, so a cached copy would freeze the counts.
 * Keyed by the content array: the host rebuilds the `{content, details}` wrapper
 * on every repaint, so the wrapper is not a usable cache key.
 */
function statsContent(result: RowState["result"], stable: boolean): { text: string; lines: string[] } {
	if (!result) return { text: "", lines: [] };
	const key: object = Array.isArray(result.content) ? result.content : result;
	const cached = stable ? statsCache.get(key) : undefined;
	if (cached) return cached;
	const text = textOf(result, STATS_MAX_CHARS);
	const lines = text.split(/\r?\n/).map((line) => line.replace(/\t/g, "    ").trimEnd());
	while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	const value = { text, lines };
	if (stable) statsCache.set(key, value);
	return value;
}

/** A line that stands for a real result row: not blank, not a Pi truncation marker. */
function isCountableLine(line: string): boolean {
	return line.trim().length > 0 && !line.startsWith("...") && !line.startsWith("[Truncated");
}

function capCount(count: number): string {
	return count >= 1000 ? "999+" : String(count);
}

function countLabel(count: number, more: boolean): string {
	const text = capCount(count);
	return more && !text.endsWith("+") ? `${text}+` : text;
}

interface ResultLimitMarkers {
	more: boolean;
	linesTruncated: boolean;
	/**
	 * How many result rows the output holds, when Pi's details say so: the lines kept
	 * by a byte cut, else the limit that was reached. A cut comes after the limit and
	 * keeps fewer rows. Pi follows such output with a notice for the model, which is
	 * not a row and whose wording is not ours to read.
	 */
	rows?: number;
}

function resultLimitMarkers(details: Record<string, unknown>, toolName: string): ResultLimitMarkers {
	const truncation = recordOf(details.truncation);
	const limit =
		numeric(details.matchLimitReached) ?? numeric(details.resultLimitReached) ?? numeric(details.entryLimitReached);
	const cut = truncation?.truncated === true;
	return {
		more: Boolean(limit) || cut,
		linesTruncated: toolName === "grep" && details.linesTruncated === true,
		rows: (cut ? numeric(truncation.outputLines) : undefined) ?? (limit || undefined),
	};
}

function plural(count: number, one: string, many: string): string {
	return count === 1 ? one : many;
}

function pathOf(args: unknown, cwd: string): string {
	const record = objectOf(args);
	return displayPath(record.file_path ?? record.path, cwd);
}

function searchScopeOf(args: unknown, cwd: string): string {
	const value = objectOf(args).path;
	if (typeof value !== "string" || value.trim().length === 0) return "";
	const path = value.trim();
	if (path === ".") return "";
	try {
		if (resolve(cwd, path) === resolve(cwd)) return "";
	} catch {
		// Fall through to the sanitized display value below.
	}
	const display = displayPath(path, cwd);
	return display ? `in ${display}` : "";
}

function quoted(value: string): string {
	// Patterns and queries are model-provided text: strip formatting controls
	// before quoting so a title cannot be visually reordered or hidden.
	return JSON.stringify(sanitizeLabel(value));
}

function parseExitCode(text: string): number | undefined {
	const match = text.match(/\b(?:exit(?:ed)?(?: with)? code|exit)\s*[:=]?\s*(-?\d+)\b/i);
	if (!match) return undefined;
	const value = Number(match[1]);
	return Number.isFinite(value) ? value : undefined;
}

function isHunkHeader(line: string): boolean {
	return line.trimStart().startsWith("@@");
}

function countDiff(text: string): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	let inHunk = false;
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trimEnd();
		if (isHunkHeader(line)) {
			inHunk = true;
			continue;
		}
		if (!inHunk && (line.startsWith("+++") || line.startsWith("---"))) continue;
		if (line.startsWith("+")) added++;
		else if (line.startsWith("-")) removed++;
	}
	return { added, removed };
}

function firstChangedLine(lines: readonly string[], marker: "+" | "-"): string | undefined {
	let inHunk = false;
	for (const line of lines) {
		const text = line.trimStart();
		if (isHunkHeader(text)) {
			inHunk = true;
			continue;
		}
		if (!inHunk && text.startsWith(marker.repeat(3))) continue;
		if (text.length > 1 && text.startsWith(marker)) return text;
	}
	return undefined;
}

function firstDiffLine(lines: readonly string[]): string | undefined {
	return firstChangedLine(lines, "+") ?? firstChangedLine(lines, "-");
}

/**
 * Pick the first changed block: one removed line and one added line. Staying
 * inside the first block avoids pairing a `-` from one hunk with a `+` from
 * another, which would misrepresent the edit.
 */
function diffPreviewLines(lines: readonly string[], max = 2): string[] {
	const block: string[] = [];
	let inHunk = false;
	for (const raw of lines) {
		const text = raw.trimStart();
		if (!text) continue;
		if (isHunkHeader(text)) {
			inHunk = true;
			if (block.length > 0) break;
			continue;
		}
		if (!inHunk && (text.startsWith("+++ ") || text.startsWith("--- "))) continue;
		if (text.startsWith("+") || text.startsWith("-")) {
			block.push(text);
			const hasRemoved = block.some((line) => line.startsWith("-"));
			const hasAdded = block.some((line) => line.startsWith("+"));
			if (hasRemoved && hasAdded) break;
			continue;
		}
		if (block.length > 0) break;
	}
	if (block.length === 0) return [];
	const removed = block.find((line) => line.startsWith("-"));
	const added = block.find((line) => line.startsWith("+"));
	return [removed, added].filter((line): line is string => Boolean(line)).slice(0, Math.max(1, max));
}

function renderedLines(component: Component | undefined, width: number): string[] {
	if (!component) return [];
	try {
		return component
			.render(Math.max(1, width))
			.map((line) => sanitizeLabel(stripTerminalSequences(line)))
			.filter(Boolean);
	} catch {
		return [];
	}
}

interface ReadRange {
	start?: number;
	end?: number;
	total?: number;
}

/**
 * Older Pi releases prefixed results with `path · 8 lines` or
 * `path · lines 2-4 of 10`. Archived sessions still render those.
 */
function parseReadHeader(line: string | undefined): ReadRange | undefined {
	if (!line) return undefined;
	const ranged = /^\S.*\s·\s+lines?\s+(\d+)-(\d+)\s+of\s+(\d+)\s*$/.exec(line);
	if (ranged) return { start: Number(ranged[1]), end: Number(ranged[2]), total: Number(ranged[3]) };
	const whole = /^\S.*\s·\s+(\d+)\s+lines?\s*$/.exec(line);
	if (whole) {
		const total = Number(whole[1]);
		return { start: 1, end: total, total };
	}
	return undefined;
}

/**
 * What a Pi 1.10 text read returned, from the call's own arguments and the result's
 * declared `details.truncation`. Pi also appends a notice for the model when lines
 * remain; its wording is never read, so a reworded notice cannot change a count.
 */
function readShape(
	offset: number | undefined,
	limit: number | undefined,
	truncation: Record<string, unknown> | undefined,
	lines: readonly string[],
): { shown: number; total?: number; partial?: boolean } | undefined {
	// Pi's offset is 1-indexed and treats 0 as "from the start".
	const before = Math.max(1, offset ?? 1) - 1;
	if (truncation?.truncated === true) {
		const shown = numeric(truncation.outputLines);
		// The lines Pi selected before it cut them: the rest of the file, or what `limit` asked for.
		const selected = numeric(truncation.totalLines);
		// Session data from another release may lack the counts. A first line over the
		// byte limit keeps no line, and a read that shows none has no range.
		if (shown === undefined || selected === undefined) return undefined;
		return { shown, total: limit === undefined || selected < limit ? before + selected : undefined, partial: true };
	}
	if (limit === undefined) return { shown: lines.length };
	// Any other limit selects lines by rules that are not a plain count.
	if (!Number.isInteger(limit) || limit < 1) return undefined;
	// More text than the limit allows is the notice that lines remain.
	return { shown: Math.min(lines.length, limit), partial: lines.length > limit };
}

function readStats(
	args: unknown,
	details: Record<string, unknown>,
	headerLine: string | undefined,
	lines: readonly string[],
): string | undefined {
	const record = objectOf(args);
	const offset = numeric(record.offset);
	const header = parseReadHeader(headerLine);
	// A header line is metadata, not file content; counting it would shift ranges.
	const shape = header
		? { shown: lines.length - 1, total: header.total }
		: readShape(offset, numeric(record.limit), recordOf(details.truncation), lines);
	if (!shape) return undefined;
	const { shown: visible, total } = shape;
	// An empty file still has a meaningful count: one row saying `0 lines` beats a
	// blank title. A file made only of blank lines stays uncounted because the
	// trailing blanks were trimmed above.
	if (visible === 0) {
		return total === 0 || lines.length === 0 ? "0 lines" : undefined;
	}

	// Never show `0-…`.
	const start = Math.max(1, offset ?? header?.start ?? 1);
	const end = Math.max(start, Math.min(total ?? Number.POSITIVE_INFINITY, header?.end ?? start + visible - 1));

	// One line names its position once: `L7`, not `7-7`.
	const range = start === end ? `L${start}` : `${start}-${end}`;
	if (total !== undefined && total > 0) {
		if (start <= 1 && end >= total) return `${total} ${plural(total, "line", "lines")}`;
		return `${range}/${total}`;
	}
	// A read that stopped short of the file is a range even from the first line.
	if (start <= 1 && !shape.partial) return `${visible} ${plural(visible, "line", "lines")}`;
	return range;
}

/**
 * Drop the optional `path · N lines` / `path · lines 1-40 of 120` header
 * emitted by older Pi read results. Pi 1.10 emits only file content.
 */
function readContentLines(lines: readonly string[]): string[] {
	if (lines.length === 0) return [];
	return parseReadHeader(lines[0]) ? lines.slice(1) : [...lines];
}

function editStats(args: unknown, state: RowState, lines: readonly string[]): string | undefined {
	const details = objectOf(state.result?.details);
	// Pi's edit details carry exact counts when it records them; prefer them over
	// re-parsing the rendered diff, which can disagree with the real change size.
	const added = numeric(details.added);
	const removed = numeric(details.removed);
	if (added !== undefined || removed !== undefined) return `+${added ?? 0} -${removed ?? 0}`;
	const diff = typeof details.diff === "string" ? sanitizeText(details.diff) : lines.join("\n");
	const counts = countDiff(diff);
	if (counts.added || counts.removed) return `+${counts.added} -${counts.removed}`;
	for (const line of lines) {
		const match = line.match(/\(([+-]?\d+)\s+([+-]?\d+)\)/);
		if (match) {
			let plus = 0;
			let minus = 0;
			for (const token of [match[1], match[2]]) {
				const value = Math.abs(Number(token));
				if (token?.startsWith("-")) minus += value;
				else plus += value;
			}
			if (plus || minus) return `+${plus} -${minus}`;
		}
	}
	const blocks = editCount(args);
	if (blocks > 0) return `${blocks} ${plural(blocks, "edit", "edits")}`;
	return undefined;
}

function editCount(args: unknown): number {
	const record = objectOf(args);
	if (Array.isArray(record.edits)) return record.edits.length;
	return typeof record.oldText === "string" && typeof record.newText === "string" ? 1 : 0;
}

function grepStats(text: string, lines: readonly string[], markers: ResultLimitMarkers): string {
	// Pi's empty result is exactly this sentence. Matching it anywhere would also
	// swallow a real hit for a pattern that happens to spell "no matches".
	if (/^No matches found\b/i.test(text.trim())) return "0 matches";
	const files = new Set<string>();
	let matches = 0;
	// Only a match row has this shape, so the notice Pi may append is never counted.
	for (const line of lines) {
		if (!isCountableLine(line)) continue;
		const match = line.match(/^(.+?):(\d+)(?::\d+)?:/);
		if (match) {
			matches++;
			files.add(String(match[1]));
		}
	}
	if (matches === 0) return "0 matches";
	const fileSuffix = ` · ${capCount(files.size)} ${plural(files.size, "file", "files")}`;
	const truncatedSuffix = markers.linesTruncated ? " · lines truncated" : "";
	return `${countLabel(matches, markers.more)} ${plural(matches, "match", "matches")}${fileSuffix}${truncatedSuffix}`;
}

function plainCount(
	text: string,
	lines: readonly string[],
	singular: string,
	pluralWord: string,
	markers: ResultLimitMarkers,
): string {
	if (/^No (?:files|entries|results) found\b/i.test(text.trim())) return `0 ${pluralWord}`;
	const visible = lines.filter(isCountableLine);
	if (singular === "entry" && visible.length === 1 && visible.every((line) => line.trim() === "(empty directory)")) {
		return "0 entries";
	}
	const count = markers.rows ?? visible.length;
	return `${countLabel(count, markers.more)} ${plural(count, singular, pluralWord)}`;
}

function bashPreview(lines: readonly string[], running: boolean): string | undefined {
	if (running) return lines[lines.length - 1] ?? "… running";
	return lines[lines.length - 1] ?? "(no output)";
}

function editPreview(args: unknown, state: RowState, lines: readonly string[], width: number): string | undefined {
	const fromResult = firstDiffLine(lines);
	if (fromResult) return fromResult;
	const details = objectOf(state.result?.details);
	if (typeof details.diff === "string") {
		const fromDetails = firstDiffLine(sanitizeText(details.diff).split(/\r?\n/));
		if (fromDetails) return fromDetails;
	}
	const fromBase = firstDiffLine(renderedLines(state.callBase, width));
	if (fromBase) return fromBase;
	const record = objectOf(args);
	const edits = Array.isArray(record.edits) ? record.edits : [];
	if (edits.length === 0) return undefined;
	const edit = recordOf(edits[0]);
	if (edit) {
		// Pi 1.10 uses oldText/newText; older transcripts used from/text.
		const from = stringField(edit.oldText) ?? stringField(edit.from);
		const text = stringField(edit.newText) ?? stringField(edit.text);
		const fromLine = from ? previewSafe(String(from.split(/\r?\n/, 1)[0])).trim() : "";
		if (fromLine) {
			if (text === undefined) return `${fromLine} → ${edits.length} ${plural(edits.length, "edit", "edits")}`;
			const count = lineCount(text);
			return `${fromLine} → ${count} ${plural(count, "line", "lines")}`;
		}
	}
	return `${edits.length} ${plural(edits.length, "edit", "edits")}`;
}

function editDiffPreview(
	args: unknown,
	state: RowState,
	lines: readonly string[],
	width: number,
): string[] | undefined {
	const candidates: string[][] = [];
	candidates.push(diffPreviewLines(lines));
	const details = objectOf(state.result?.details);
	if (typeof details.diff === "string") candidates.push(diffPreviewLines(sanitizeText(details.diff).split(/\r?\n/)));
	candidates.push(diffPreviewLines(renderedLines(state.callBase, width)));
	for (const candidate of candidates) {
		if (candidate.length > 0) return candidate;
	}
	const fallback = editPreview(args, state, lines, width);
	return fallback ? [fallback] : undefined;
}

function writeStats(args: unknown): string | undefined {
	const content = objectOf(args).content;
	if (typeof content !== "string") return undefined;
	const lines = lineCount(content);
	return `+${lines} ${plural(lines, "line", "lines")} · ${formatBytes(Buffer.byteLength(content, "utf8"))}`;
}

function checklistOf(record: Record<string, unknown>): Checklist {
	const steps = Array.isArray(record.steps) ? record.steps.map(recordOf).filter((step) => step !== undefined) : [];
	const isDone = (step: Record<string, unknown>): boolean => step.status === "completed" || step.status === "done";
	const done = steps.filter(isDone).length;
	const active = steps.find((step) => step.status === "in_progress") ?? steps.find((step) => step.status === "pending");
	return {
		done,
		total: steps.length,
		title: active ? firstText(active, ["title", "content", "label"]) : "",
		failed: steps.filter((step) => step.status === "failed").length,
		skipped: steps.filter((step) => step.status === "skipped").length,
	};
}

function stepStats({ done, total, title, failed, skipped }: Checklist, width = Number.POSITIVE_INFINITY): string {
	const count = total ? `${done}/${total}` : "0";
	const progress = total ? `${count} done` : "0 steps";
	const flags = [failed && `✗${failed}`, skipped && `⊘${skipped}`].filter(Boolean);
	const compact = [progress, ...flags].join(" ");
	if (title) {
		// Reserve the separator and at least two cells of the title after all outcomes.
		if (visibleWidth(compact) + 5 <= width) return `${compact} · ${title}`;
	} else {
		const full = [progress, failed && `${failed} failed`, skipped && `${skipped} skipped`].filter(Boolean).join(" · ");
		if (visibleWidth(full) <= width) return full;
	}
	const options = [[compact], [count, ...flags], [count, flags[0]], [count]];
	return options.map((parts) => parts.filter(Boolean).join(" ")).find((text) => visibleWidth(text) <= width) ?? "";
}

function listTarget(items: readonly string[]): string {
	const [first] = items;
	if (first === undefined) return "";
	return items.length === 1 ? first : `${first} +${items.length - 1}`;
}

const CODEMODE_CALL_RE = /\btools\.([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
const SUBAGENT_STATUS_RE = /\bStatus:\s*([a-z][a-z_-]*)/i;

function codemodeTarget(record: Record<string, unknown>, details: Record<string, unknown>): string {
	const code = typeof record.code === "string" ? record.code : "";
	const nonEmptyLines = code
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	let firstIndex = 0;
	while (firstIndex < nonEmptyLines.length && /^\/\/\s*@options:/i.test(nonEmptyLines[firstIndex] as string)) {
		firstIndex++;
	}
	const firstLine = nonEmptyLines[firstIndex];
	if (firstLine?.startsWith("//")) {
		const comment = sanitizeLabel(firstLine.replace(/^\/\/\s*/, ""));
		if (comment) return comment;
	}

	const detailCalls = Array.isArray(details.calls)
		? details.calls.map((call) => sanitizeLabel(recordOf(call)?.name)).filter(Boolean)
		: [];
	if (detailCalls.length > 0) return listTarget([...new Set(detailCalls)]);

	const codeCalls = [...new Set(Array.from(code.matchAll(CODEMODE_CALL_RE), (match) => match[1] as string))];
	if (codeCalls.length > 0) return listTarget(codeCalls);

	return firstLine ? sanitizeLabel(firstLine) : "";
}

function codemodeStats(details: Record<string, unknown>, running: boolean): string {
	if (running) return "running…";
	const calls = Array.isArray(details.calls)
		? details.calls.map(recordOf).filter((call): call is Record<string, unknown> => call !== undefined)
		: [];
	const base = `${capCount(calls.length)} ${plural(calls.length, "call", "calls")}`;
	const failed = calls.filter((call) => call.status === "error").length;
	return failed > 0 ? `${base} · ${capCount(failed)} failed` : base;
}

const VALIDATION_HEADING_RE = /^Validation failed for tool "([^"]+)":$/;

function validationErrorPreview(lines: readonly string[]): string | undefined {
	const first = lines[0];
	const match = first ? VALIDATION_HEADING_RE.exec(first.trim()) : null;
	if (!match) return undefined;
	const detail = lines[1]?.trim().replace(/^-\s+/, "").trim();
	if (!detail || /^Received arguments:?$/i.test(detail)) return undefined;
	return `${match[1]}: ${detail}`;
}

function codemodePreviewLines(lines: readonly string[]): readonly string[] {
	let index = 0;
	if (index < lines.length && /^Script (?:completed|failed)\b/.test(lines[index] as string)) index++;
	if (index < lines.length && /^Wall time:? /.test(lines[index] as string)) index++;
	if (index < lines.length && /^Output:$/.test(lines[index] as string)) index++;
	return lines.slice(index);
}

function subagentTarget(record: Record<string, unknown>, details: Record<string, unknown>): string {
	const handle = firstText(details, ["agentHandle"]);
	if (handle) return handle.startsWith("@") ? handle : `@${handle}`;
	return firstText(record, ["agent_id"]);
}

function subagentResultStatus(details: Record<string, unknown>, lines: readonly string[]): string {
	const fromDetails = firstText(details, ["status"]);
	if (fromDetails) return fromDetails.toLowerCase();
	for (const line of lines) {
		const match = SUBAGENT_STATUS_RE.exec(line);
		if (match?.[1]) return match[1].toLowerCase();
	}
	return "done";
}

function searchContentTarget(record: Record<string, unknown>, details: Record<string, unknown>): string {
	const readable = firstText(record, ["url", "query", "title"]) || firstText(details, ["title", "url", "query"]);
	const responseId = firstText(record, ["responseId"]);
	const primary = readable || (responseId.length > 8 ? responseId.slice(0, 8) : responseId);

	const findValue =
		typeof record.findText === "string" ? sanitizeLabel(record.findText) : listTarget(stringList(record.findText));
	const offset = numeric(record.offset);
	const offsetPart = offset !== undefined && offset > 0 ? `@${offset}` : "";
	return [primary, findValue ? quoted(findValue) : "", offsetPart].filter(Boolean).join(" ");
}

function harnessTarget(
	toolName: string,
	record: Record<string, unknown>,
	cwd: string,
	details: Record<string, unknown>,
): string | undefined {
	switch (toolName) {
		case "codemode":
			return codemodeTarget(record, details);
		case "get_subagent_result":
		case "steer_subagent":
		case "stop_subagent":
			return subagentTarget(record, details);
		case "update_steps":
			return "";
		case "manage_task":
			return [firstText(record, ["action", "Action"]), firstText(record, ["taskId", "TaskId", "id"])]
				.filter(Boolean)
				.join(" ");
		case "schedule": {
			const cron = firstText(record, ["cronExpression", "CronExpression", "cron"]);
			if (cron) return `every ${cron}`;
			const seconds = numeric(record.durationSeconds) ?? numeric(record.DurationSeconds);
			if (seconds !== undefined) return `in ${seconds}s`;
			return firstText(record, ["prompt", "Prompt"]);
		}
		case "monitor_start":
			return firstText(record, ["label", "command", "name", "id"]);
		case "monitor_read":
		case "monitor_stop":
			return firstText(record, ["id", "monitorId", "name"]);
		case "goal_update":
			return firstText(record, ["title", "goal", "summary"]);
		case "orchestrator_checkpoint":
			return firstText(record, ["phase", "summary", "note", "label"]);
		case "git_status":
			return displayPath(record.path, cwd);
		case "git_diff":
			return firstText(record, ["ref", "range", "base"]) || displayPath(record.path, cwd);
		case "git_log":
		case "git_show":
			return firstText(record, ["rev", "commit", "ref", "range"]) || displayPath(record.path, cwd);
		case "git_commit":
			return firstText(record, ["message"]);
		case "ssh_exec":
			return [firstText(record, ["host", "target"]), firstText(record, ["command"])].filter(Boolean).join(": ");
		case "ssh_pull":
			return [firstText(record, ["host", "target"]), firstText(record, ["remotePath", "remote", "path"])]
				.filter(Boolean)
				.join(": ");
		case "ssh_push":
			return [firstText(record, ["host", "target"]), firstText(record, ["localPath", "local", "path"])]
				.filter(Boolean)
				.join(": ");
		case "resource_snapshot":
			return firstText(record, ["host", "target"]) || "local";
		case "memory_write":
			return firstText(record, ["title", "key", "topic", "id"]);
		case "memory_read":
		case "memory_forget":
		case "memory_restore":
			return firstText(record, ["id", "key", "path"]);
		case "memory_search": {
			const query = firstText(record, ["query"]);
			return query ? quoted(query) : "";
		}
		case "memory_status":
			return "";
		case "memory_consolidate":
			return firstText(record, ["scope", "topic"]);
		case "scratchpad":
			return [firstText(record, ["action"]), firstText(record, ["key", "name", "title"])].filter(Boolean).join(" ");
		case "web_search": {
			const query = firstText(record, ["query"]);
			if (query) return quoted(query);
			const queries = stringList(record.queries);
			return queries.length > 0 ? quoted(listTarget(queries)) : "";
		}
		case "fetch_content":
			return firstText(record, ["url"]) || listTarget(stringList(record.urls));
		case "get_search_content":
			return searchContentTarget(record, details);
		case "source_check":
			return firstText(record, ["url", "claim", "query"]);
		case "search_tools": {
			const query = firstText(record, ["query"]);
			return query ? quoted(query) : "";
		}
		case "list_capabilities":
			return firstText(record, ["filter", "kind", "state"]);
		case "promote_tools":
		case "demote_tools":
			return listTarget(stringList(record.names));
		case "subscription_usage":
			return firstText(record, ["provider"]);
	}
	if (toolName.startsWith("git_worktree_")) {
		return firstText(record, ["branch", "name"]) || displayPath(record.path, cwd);
	}
	if (toolName.startsWith("gh_")) {
		const num = firstText(record, ["number", "pr", "issue", "runId", "run"]);
		if (num) return `#${num}`;
		return firstText(record, ["endpoint", "path", "repo"]);
	}
	if (toolName.startsWith("cargo_")) {
		return (
			[firstText(record, ["package"]), firstText(record, ["test", "filter", "crate", "bin", "example"])]
				.filter(Boolean)
				.join(" ") || listTarget(stringList(record.crates))
		);
	}
	if (toolName.startsWith("py_")) {
		return firstText(record, ["path", "target", "command"]) || listTarget(stringList(record.paths));
	}
	return undefined;
}

function lineCountStats(lines: readonly string[], singular: string, pluralWord: string): string {
	const count = lines.filter(isCountableLine).length;
	return `${capCount(count)} ${plural(count, singular, pluralWord)}`;
}

function harnessStats(
	toolName: string,
	record: Record<string, unknown>,
	details: Record<string, unknown>,
	lines: readonly string[],
	running: boolean,
): string | undefined {
	switch (toolName) {
		case "codemode":
			return codemodeStats(details, running);
		case "get_subagent_result":
			if (running) return record.wait === true ? "waiting…" : "checking…";
			return subagentResultStatus(details, lines);
		case "steer_subagent":
			return running ? "steering…" : "steered";
		case "stop_subagent":
			return running ? "stopping…" : "stopped";
		case "manage_task":
			return running ? "managing…" : "done";
		case "schedule":
			return running ? "scheduling…" : "scheduled";
		case "monitor_start":
			return running ? "starting…" : "started";
		case "monitor_read":
			return running ? "reading…" : lineCountStats(lines, "line", "lines");
		case "monitor_stop":
			return running ? "stopping…" : "stopped";
		case "goal_update":
			return running ? "updating…" : firstText(record, ["status"]) || "updated";
		case "orchestrator_checkpoint":
			return running ? "saving…" : firstText(record, ["status"]) || "saved";
		case "git_status":
			return running ? "checking…" : lineCountStats(lines, "line", "lines");
		case "git_diff": {
			if (running) return "diffing…";
			const counts = countDiff(lines.join("\n"));
			return counts.added || counts.removed ? `+${counts.added} -${counts.removed}` : "no diff";
		}
		case "git_log":
			return running ? "loading…" : lineCountStats(lines, "commit", "commits");
		case "git_show":
			return running ? "loading…" : lineCountStats(lines, "line", "lines");
		case "git_commit":
			return running ? "committing…" : "committed";
		case "ssh_exec":
			return running ? "running…" : "done";
		case "ssh_pull":
			return running ? "pulling…" : "pulled";
		case "ssh_push":
			return running ? "pushing…" : "pushed";
		case "resource_snapshot":
			return running ? "sampling…" : "captured";
		case "memory_write":
			return running ? "saving…" : "saved";
		case "memory_read":
			return running ? "reading…" : lineCountStats(lines, "line", "lines");
		case "memory_search":
			return running ? "searching…" : lineCountStats(lines, "result", "results");
		case "memory_forget":
			return running ? "removing…" : "forgotten";
		case "memory_restore":
			return running ? "restoring…" : "restored";
		case "memory_status":
			return running ? "checking…" : "ready";
		case "memory_consolidate":
			return running ? "consolidating…" : "consolidated";
		case "scratchpad":
			return running ? "updating…" : "done";
		case "web_search":
			return running ? "searching…" : lineCountStats(lines, "line", "lines");
		case "fetch_content":
			return running ? "fetching…" : lineCountStats(lines, "line", "lines");
		case "get_search_content": {
			if (running) return "reading…";
			const matchCount = numeric(details.matchCount);
			if (matchCount !== undefined) return `${capCount(matchCount)} ${plural(matchCount, "match", "matches")}`;
			const resultCount = numeric(details.resultCount);
			if (resultCount !== undefined) return `${capCount(resultCount)} ${plural(resultCount, "result", "results")}`;
			const returnedChars = numeric(details.returnedChars);
			if (returnedChars !== undefined) return `${returnedChars} ${plural(returnedChars, "char", "chars")}`;
			return lineCountStats(lines, "line", "lines");
		}
		case "source_check":
			return running ? "checking…" : "checked";
		case "search_tools": {
			if (running) return "searching…";
			const matches = Array.isArray(details.matches) ? details.matches.length : undefined;
			return matches !== undefined
				? `${capCount(matches)} ${plural(matches, "match", "matches")}`
				: lineCountStats(lines, "line", "lines");
		}
		case "list_capabilities": {
			if (running) return "listing…";
			const count = numeric(details.count);
			return count !== undefined
				? `${capCount(count)} ${plural(count, "item", "items")}`
				: lineCountStats(lines, "item", "items");
		}
		case "promote_tools": {
			if (running) return "promoting…";
			const count = stringList(record.names).length;
			return `${count} promoted`;
		}
		case "demote_tools": {
			if (running) return "demoting…";
			const count = stringList(record.names).length;
			return `${count} demoted`;
		}
		case "subscription_usage":
			return running ? "checking…" : "loaded";
	}
	if (toolName.startsWith("git_worktree_")) {
		if (running) return "running…";
		return toolName === "git_worktree_list" ? lineCountStats(lines, "worktree", "worktrees") : "done";
	}
	if (toolName.startsWith("gh_")) {
		if (running) return "fetching…";
		if (toolName === "gh_pr_diff") {
			const counts = countDiff(lines.join("\n"));
			return counts.added || counts.removed ? `+${counts.added} -${counts.removed}` : "no diff";
		}
		return lineCountStats(lines, "line", "lines");
	}
	if (toolName.startsWith("cargo_") || toolName.startsWith("py_")) {
		return running ? "running…" : "passed";
	}
	return undefined;
}

/** Extract the compact primary target label for a tool call. */
export function targetOf(toolName: string, args: unknown, cwd: string, details: Record<string, unknown> = {}): string {
	const record = objectOf(args);
	switch (toolName) {
		case "read":
		case "write":
		case "edit":
			return pathOf(args, cwd);
		case "bash":
		case "powershell":
			return sanitizeLabel(record.toolSummary) || sanitizeLabel(record.command) || "";
		case "grep":
		case "find": {
			const pattern = sanitizeLabel(record.pattern);
			if (!pattern) return "";
			const scope = searchScopeOf(args, cwd);
			return scope ? `${quoted(pattern)} ${scope}` : quoted(pattern);
		}
		case "ls":
			return displayPath(record.path, cwd) || ".";
		default: {
			const harness = harnessTarget(toolName, record, cwd, details);
			if (harness !== undefined) return harness;
			const value = firstStringArg(args);
			return value ? sanitizeLabel(value) : "";
		}
	}
}

/** Build a compact {@link Summary} for a tool call's current arguments and result state. */
export function buildSummary(input: SummarizeInput): Summary {
	const { toolName, args, state, context, width, policy } = input;
	const result = state.result;
	const limit = getConfig().previewMaxChars;
	const text = result ? textOf(result, limit) : "";
	const lines = result ? textLines(result, limit) : [];
	const resultDetails = objectOf(result?.details);
	const limitMarkers = resultLimitMarkers(resultDetails, toolName);
	// Once a result exists, its own partial flag is authoritative: a captured render
	// context may still say "partial" from the previous frame.
	const streaming = state.hasResult ? state.isPartial === true : context.isPartial === true;
	const running = !state.hasResult || streaming;
	// While Pi streams the call's arguments there is nothing trustworthy to summarize:
	// a half-written path or command would flash a wrong target. One placeholder row
	// keeps the layout stable until the arguments are complete. Only the pre-execution
	// window qualifies: a running call or a restored result may legitimately report
	// `argsComplete === false` and must keep its real target.
	if (!state.hasResult) {
		// A restored call whose result never made it into the transcript is not running
		// now: show its target and nothing else instead of a "reading…" that will never
		// finish. Restored rows never receive `setArgsComplete()`, so their flag cannot
		// mean "still streaming" either.
		if (input.historical === true) return { toolName, target: targetOf(toolName, args, context.cwd) };
		if (context.argsComplete === false && context.executionStarted !== true) {
			return { toolName, target: "…", previewKind: "muted", status: "pending" };
		}
	}
	// Counters read the full result, previews stay inside previewMaxChars. Only a
	// settled row may be cached: streaming output mutates the result in place.
	const statsSource = statsContent(result, !running);
	const target = targetOf(toolName, args, context.cwd, resultDetails);
	const wantsPreview = policy.density === "preview" || policy.density === "diff";

	let stats: string | undefined;
	let checklist: Checklist | undefined;
	let preview: string | undefined;
	let previewLines: string[] | undefined;
	let previewKind: PreviewKind = "normal";
	let status: Summary["status"];

	if (state.isError && result) {
		const errorLines = toolName === "codemode" ? codemodePreviewLines(lines) : lines;
		preview =
			validationErrorPreview(errorLines) ?? errorLines[0] ?? lines[0] ?? text.split(/\r?\n/).find(Boolean) ?? "failed";
		previewKind = "error";
		if (toolName === "bash" || toolName === "powershell") {
			const code = parseExitCode(statsSource.text);
			stats = code === undefined ? "failed" : `exit ${code}`;
		}
		return { toolName, target, stats, preview, previewKind, status: "error" };
	}

	switch (toolName) {
		case "read": {
			const images = result ? result.content.filter((part) => part.type === "image").length : 0;
			const statsLines = statsSource.lines;
			const contentLines = readContentLines(statsLines);
			const header = contentLines.length === statsLines.length ? undefined : statsLines[0];
			// Next to an image the text block is Pi's caption and resize hints, never file
			// lines: the read has images to count and no line range.
			stats =
				images > 0
					? `${images} ${plural(images, "image", "images")}`
					: readStats(args, resultDetails, header, statsLines);
			if (running) stats = "reading…";
			if (wantsPreview) {
				preview = images > 0 ? `[${images} image${images === 1 ? "" : "s"}]` : (contentLines[0] ?? statsLines[0]);
			}
			break;
		}
		case "edit": {
			// Args are complete before execution, so a running edit already knows its
			// block count: show `1 edit` while streaming and only fall back to the
			// generic label when there is nothing to count.
			const blocks = editCount(args);
			stats =
				running && blocks > 0
					? `${blocks} ${plural(blocks, "edit", "edits")}`
					: editStats(args, state, statsSource.lines);
			if (!stats && running) stats = "editing…";
			if (wantsPreview) {
				if (policy.density === "diff") {
					previewLines = editDiffPreview(args, state, statsSource.lines, width);
					preview = previewLines?.[0];
				} else {
					preview = editPreview(args, state, statsSource.lines, width);
				}
			}
			previewKind = "diff";
			break;
		}
		case "bash":
		case "powershell": {
			// A restored row has no trustworthy start time: render-time `startedAt`
			// is "when this row was painted", not when the historical call ran. With
			// no durationMs in the transcript, showing it would invent a few
			// milliseconds on every resume.
			const elapsed =
				input.historical === true || state.startedAt === undefined ? undefined : Date.now() - state.startedAt;
			const duration = formatDuration(context.durationMs ?? elapsed);
			if (running) {
				const base = duration ? `running ${duration}` : "running…";
				stats = resultDetails.canBackground === true ? `${base} · ctrl+b bg` : base;
				previewKind = "muted";
			} else {
				stats = duration;
				status = "success";
				previewKind = "normal";
			}
			preview = bashPreview(statsSource.lines, running);
			break;
		}
		case "grep":
			stats = running ? "searching…" : grepStats(statsSource.text, statsSource.lines, limitMarkers);
			if (wantsPreview) preview = lines.find((line) => /^.+?:\d+(?::\d+)?:/.test(line)) ?? lines[0];
			break;
		case "find":
			stats = running ? "searching…" : plainCount(statsSource.text, statsSource.lines, "file", "files", limitMarkers);
			if (wantsPreview) preview = lines[0];
			break;
		case "ls":
			stats = running ? "listing…" : plainCount(statsSource.text, statsSource.lines, "entry", "entries", limitMarkers);
			if (wantsPreview) preview = lines[0];
			break;
		case "write": {
			stats = running ? "writing…" : writeStats(args);
			if (wantsPreview) {
				const content = objectOf(args).content;
				preview = typeof content === "string" ? content.split(/\r?\n/)[0] : lines[0];
			}
			break;
		}
		default: {
			if (toolName === "update_steps") checklist = checklistOf(objectOf(args));
			stats = checklist
				? stepStats(checklist)
				: harnessStats(toolName, objectOf(args), resultDetails, statsSource.lines, running);
			const images = result ? result.content.filter((part) => part.type === "image").length : 0;
			const bodyLines = toolName === "codemode" ? codemodePreviewLines(lines) : lines;
			preview =
				bodyLines[0] ??
				(images > 0 ? `[${images} ${plural(images, "image", "images")}]` : result ? "[no output]" : undefined);
			previewKind = "normal";
			break;
		}
	}

	if (running && wantsPreview && preview === undefined) {
		preview = toolName === "edit" ? "editing…" : "… running";
	}
	if (!running && wantsPreview && preview === undefined) {
		preview = toolName === "edit" ? undefined : "(no output)";
	}

	return { toolName, target, stats, checklist, preview, previewLines, previewKind, status };
}

function marker(theme: Theme, expanded: boolean, error: boolean, status: Summary["status"]): string {
	if (error || status === "error") return failureMark(theme);
	if (expanded) return theme.fg("accent", "▾");
	if (status === "success") return theme.fg("success", "▸");
	return theme.fg("dim", "▸");
}

function fitTarget(toolName: string, target: string, width: number): string {
	if (!target) return "";
	const shell = toolName === "bash" || toolName === "powershell";
	const search = (toolName === "grep" || toolName === "find") && target.includes(" in ");
	return shell || search ? truncateMiddle(target, width) : clipRow(target, width);
}

/** Painters for the parts of a title after its name. */
interface TitleInk {
	target(text: string): string;
	detail(text: string): string;
}

function renderTitle(summary: Summary, width: number, name: string, statsText: string, ink: TitleInk): string {
	// A checklist has no separate target. Let the title yield before the name and count.
	if (summary.checklist) {
		const available = width - visibleWidth(name) - 3;
		const stats =
			summary.stats && visibleWidth(summary.stats) <= available
				? summary.stats
				: stepStats(summary.checklist, available);
		const label = stats ? `${name} ${ink.detail(`· ${stats}`)}` : name;
		return clipRow(label, width);
	}
	const headWidth = statsText ? Math.max(1, width - visibleWidth(statsText)) : width;
	const targetWidth = summary.target ? Math.max(1, headWidth - visibleWidth(name) - 1) : 0;
	const target = fitTarget(summary.toolName, summary.target, targetWidth);
	const head = name + (target ? ` ${ink.target(target)}` : "");
	const clipped = clipRow(head, headWidth);
	return statsText ? clipRow(`${clipped}${statsText}`, width) : clipped;
}

function toolInk(theme: Theme): TitleInk {
	return { target: (text) => theme.fg("accent", text), detail: (text) => theme.fg("muted", text) };
}

function toolName(theme: Theme, mark: string, summary: Summary): string {
	return `${mark} ${theme.fg("toolTitle", theme.bold(summary.toolName))}`;
}

/** Render a standalone tool row's single-line title with marker, target, and optional stats. */
export function renderTitleLine(
	theme: Theme,
	summary: Summary,
	width: number,
	expanded: boolean,
	error: boolean,
	/** The row's width before an indent, which decides whether it has room for stats. */
	rowWidth = width,
): string {
	const statusMark = summary.status === "success" ? theme.fg("success", "✓") : "";
	const statsBody = [statusMark, summary.stats ? theme.fg("muted", summary.stats) : ""].filter(Boolean).join(" ");
	const statsText = statsBody && rowWidth >= 50 ? ` ${theme.fg("muted", "· ")}${statsBody}` : "";
	const mark = marker(theme, expanded, error, summary.status);
	return renderTitle(summary, width, toolName(theme, mark, summary), statsText, toolInk(theme));
}

/** `reading…` and `running 3s` repeat the verb that leads a live row. Keep what they add to it. */
function liveStats(stats: string | undefined, verb: ActivityVerb): string | undefined {
	const own = verb.live.toLowerCase();
	if (!stats?.startsWith(own)) return stats;
	return stats.slice(own.length).replace(/^(?:…| )(?: · )?/, "") || undefined;
}

/** What a quiet row says of a failed call: `exit 2` for a shell command that reports its code, else `failed`. */
export function failureStats(summary: Summary): string {
	return summary.stats ?? "failed";
}

/**
 * Render a quiet standalone call as a sentence: a status bullet, a bold verb, then
 * the target and stats, as in `● Read notes.md · 42 lines` or `○ Running npm test`.
 */
export function renderActivityTitle(theme: Theme, summary: Summary, width: number, tone: RowTone): string {
	const verb = activityVerb(summary.toolName);
	const ink = activityInk(theme, true);
	const live = tone === "live";
	const bullet = rowBullet(theme, tone);
	// Pi draws the row while the arguments still stream, before there is a target to name.
	if (summary.status === "pending") {
		return clipRow(`${bullet} ${ink.verb(`${verb.live}…`)}`, width);
	}
	const failed = tone === "failed";
	const stats = failed ? failureStats(summary) : live ? liveStats(summary.stats, verb) : summary.stats;
	const detail = stats ? ` · ${stats}` : "";
	const name = `${bullet} ${ink.verb(live ? verb.live : verb.past)}`;
	// Without its stats a failure is told by color alone, so they stay as long as the verb and a cut target fit.
	const statsWidth = failed ? visibleWidth(name) + visibleWidth(" …") + visibleWidth(detail) : 50;
	const statsText = detail && width >= statsWidth ? ink.detail(detail) : "";
	return renderTitle(summary, width, name, statsText, { target: ink.detail, detail: ink.detail });
}

/** Completion status of a single member row inside an expanded group card. */
export type MemberStatus = "success" | "error" | "pending";

/** Render a grouped member's single-line title inside an expanded activity card. */
export function renderMemberTitle(theme: Theme, summary: Summary, width: number, status: MemberStatus): string {
	const mark =
		status === "error" ? failureMark(theme) : status === "success" ? theme.fg("success", "✓") : theme.fg("dim", "▸");
	const statsText = summary.stats && width >= 50 ? ` ${theme.fg("muted", `· ${summary.stats}`)}` : "";
	return renderTitle(summary, width, toolName(theme, mark, summary), statsText, toolInk(theme));
}

/**
 * Preview rows can come from raw `details.diff` / `write.content`, unlike result
 * text which already went through `textOf`. Strip terminal escapes, bidi and
 * control characters before any preview is painted; keep indentation by not
 * collapsing runs of spaces.
 */
function previewSafe(text: string): string {
	return sanitizeText(text).replace(/\r?\n/g, " ").replace(/\t/g, "    ");
}

function renderPreviewText(theme: Theme, summary: Summary, text: string, width: number): string {
	const safe = previewSafe(text);
	let painted = theme.fg("toolOutput", safe);
	if (summary.previewKind === "error") {
		painted = `${failureMark(theme)} ${theme.fg("error", safe)}`;
	} else if (summary.previewKind === "diff") {
		if (safe.startsWith("+")) painted = theme.fg("toolDiffAdded", safe);
		else if (safe.startsWith("-")) painted = theme.fg("toolDiffRemoved", safe);
		else if (safe.startsWith("@@")) painted = theme.fg("toolDiffContext", safe);
	} else if (summary.previewKind === "success") {
		painted = theme.fg("success", `✓ ${safe}`);
	} else if (summary.previewKind === "muted") {
		painted = theme.fg("muted", safe);
	}
	return clipRow(painted, width);
}

/** Render the optional preview lines beneath a collapsed tool title. */
export function renderPreviewLines(theme: Theme, summary: Summary, width: number): string[] {
	const texts = summary.previewLines ?? (summary.preview ? [summary.preview] : []);
	return texts
		.filter((text) => previewSafe(text).trim().length > 0)
		.map((text) => renderPreviewText(theme, summary, text, width));
}

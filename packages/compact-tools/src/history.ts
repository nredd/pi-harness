import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isGroupKind } from "./policy.ts";
import type { BlockRowJoinable } from "./row.ts";
import { currentRuntime } from "./runtime.ts";
import { recordOf } from "./util.ts";

/** The host decides which notices to show. Loaded extensions own their entry renderers. */
export interface TranscriptVisibility {
	showCacheWarming?: () => boolean;
	showCacheMisses?: () => boolean;
	showReasoningDrops?: () => boolean;
	/** Whether Pi draws a row for the thinking of an assistant message: the text, or a label in its place. */
	showThinking?: () => boolean;
	entryRenderers?: ReadonlyMap<string, (data: unknown) => boolean>;
	/** A painter's own answer for whether it draws a row for an entry. It replaces the rules for entries. */
	drawsEntry?: (entry: SessionEntry) => boolean;
	blockRows?: ReadonlyMap<string, BlockRowJoinable>;
}

/** Seed data for one member of a historically reconstructed tool group. */
export interface HistoricalMemberSeed {
	/** Stable tool call identifier. */
	id: string;
	/** Registered tool name. */
	toolName: string;
	/** Tool arguments recorded in the transcript. */
	args: unknown;
	/** Time (ms) the call could start: the end of the assistant response that made it. */
	startedAt: number;
	/** Time (ms) its result was created, once one is saved. */
	finishedAt?: number;
}

/** Seed data for one historical activity row: a run of calls, or one call on its own. */
export interface HistoricalGroupSeed {
	/** Only the trailing run, with no visible boundary after it, can accept more calls. */
	open?: boolean;
	/** Ordered group members. */
	members: HistoricalMemberSeed[];
}

/** Result of scanning compacted session history for tool grouping boundaries. */
export interface HistoricalPlan {
	/** Every tool call id visible in the history, including standalone calls. */
	toolCallIds: Set<string>;
	/** The calls Pi failed because their turn was interrupted or errored. */
	interruptedIds: Set<string>;
	/** Every activity row. The trailing unbroken run stays open for the next call. */
	groups: HistoricalGroupSeed[];
}

/** Fields needed to replay a streamed call before its message is persisted. */
export interface ToolBlock {
	id: string;
	name: string;
	arguments?: unknown;
}

/** Recognize the tool blocks Pi renders in streamed and persisted assistant messages. */
export function isToolCall(part: unknown): part is ToolBlock {
	const record = recordOf(part);
	return Boolean(
		record && record.type === "toolCall" && typeof record.id === "string" && typeof record.name === "string",
	);
}

function hasImage(content: unknown): boolean {
	if (!Array.isArray(content)) return false;
	return content.some((part) => recordOf(part)?.type === "image");
}

function timestampOf(value: unknown, fallback: number): number {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return fallback;
}

/**
 * When the calls of an assistant message could start: the end of its response.
 * A live turn and its replay read the same stored fields, so a run's duration
 * survives a reload. A message saved without a duration, as legacy ones are,
 * counts from the start of its request: the entry is written later than the live
 * clock reads, so neither can stand in. Only a message with no time of its own
 * falls back to the caller's clock.
 */
export function callsReadyAt(message: unknown, fallback: number): number {
	const { timestamp, durationMs } = recordOf(message) ?? {};
	if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return fallback;
	const ended = timestamp + (typeof durationMs === "number" ? durationMs : 0);
	return Number.isFinite(ended) ? ended : timestamp;
}

/** When a tool result message was created. */
export function resultAt(message: unknown, fallback: number): number {
	return timestampOf(recordOf(message)?.timestamp, fallback);
}

/** Milliseconds from the first call of a run to its last result. Calls that left the run do not count. */
export function runSpan(members: readonly Pick<HistoricalMemberSeed, "startedAt" | "finishedAt">[]): number {
	const [first] = members;
	if (!first) return 0;
	const end = members.reduce((latest, member) => Math.max(latest, member.finishedAt ?? member.startedAt), 0);
	return end - first.startedAt;
}

/**
 * A visual boundary for grouping. This mirrors the live event rules and also
 * covers the summary/custom message roles that Pi renders while rebuilding chat.
 */
export function messageBreaksGroup(message: unknown, visibility: TranscriptVisibility = {}): boolean {
	const record = recordOf(message);
	if (!record) return false;
	const role = record.role;
	if (role === "custom") return Boolean(record.display);
	if (role === "user" || role === "bashExecution") return true;
	if (role === "compactionSummary" || role === "branchSummary") return true;
	if (role !== "assistant") return false;
	// Pi adds a truncation line to the assistant row, above any calls.
	if (record.stopReason === "length") return true;

	const content = record.content;
	if (typeof content === "string") return content.trim().length > 0;
	if (!Array.isArray(content)) return false;
	// Pi draws thinking in the assistant row as it draws text, above the calls of the same message.
	const thinking = visibility.showThinking?.() === true;
	const prose = content.some((part) => {
		const block = recordOf(part);
		const text = block?.type === "text" ? block.text : thinking && block?.type === "thinking" ? block.thinking : "";
		return typeof text === "string" && text.trim().length > 0;
	});
	// A failed turn with calls shows the failure on their rows. Without calls Pi adds an error line.
	return prose || (turnFailed(message) && !content.some(isToolCall));
}

/** Pi fails every call of an interrupted assistant message without saving a result. */
export function turnFailed(message: unknown): boolean {
	const stopReason = recordOf(message)?.stopReason;
	return stopReason === "aborted" || stopReason === "error";
}

/**
 * Pi can add a cache-miss or reasoning-drop notice below the rows of any assistant
 * turn. It keeps that decision to itself, so every turn ends the run while either
 * setting is on. One rule for live turns, rebuilds and regroups keeps them equal.
 */
export function noticeMayFollow(visibility: TranscriptVisibility): boolean {
	return visibility.showCacheMisses?.() === true || visibility.showReasoningDrops?.() === true;
}

/** Whether a non-message entry puts visible content between tool rows. */
export function entryBreaksGroup(entry: SessionEntry, visibility: TranscriptVisibility): boolean {
	if (visibility.drawsEntry) return visibility.drawsEntry(entry);
	if (entry.type === "custom_message") return entry.display;
	if (entry.type === "custom") return visibility.entryRenderers?.get(entry.customType)?.(entry.data) === true;
	if (entry.type === "usage") return entry.kind === "cache_warm" && visibility.showCacheWarming?.() === true;
	return entry.type === "compaction" || (entry.type === "branch_summary" && Boolean(entry.summary));
}

/**
 * Rebuild grouping from the compacted history Pi actually renders. The caller
 * must pass sessionManager.buildContextEntries(), not the raw branch. A regroup
 * of rows already on screen names the ones Pi drew natively, which cannot join a run.
 */
export function planHistoricalGroups(
	entries: readonly SessionEntry[],
	visibility: TranscriptVisibility = {},
	nativeRow?: (toolCallId: string) => boolean,
): HistoricalPlan {
	const toolCallIds = new Set<string>();
	const interruptedIds = new Set<string>();
	const planned: HistoricalGroupSeed[] = [];
	const byToolCallId = new Map<string, { group: HistoricalGroupSeed; member: HistoricalMemberSeed }>();
	const fallbackNow = Date.now();
	let current: HistoricalGroupSeed | undefined;

	for (const entry of entries) {
		const timestamp = timestampOf(entry.timestamp, fallbackNow);

		if (entry.type !== "message") {
			if (entryBreaksGroup(entry, visibility)) current = undefined;
			continue;
		}

		const message = entry.message;
		const record = recordOf(message);
		if (!record) continue;

		if (messageBreaksGroup(message, visibility)) current = undefined;

		if (record.role === "assistant") {
			const content = record.content;
			if (!Array.isArray(content)) continue;
			const failed = turnFailed(message);
			const startedAt = callsReadyAt(message, timestamp);
			for (const part of content) {
				if (!isToolCall(part) || toolCallIds.has(part.id)) continue;
				toolCallIds.add(part.id);
				if (failed) interruptedIds.add(part.id);

				if (failed || !isGroupKind(part.name, visibility.blockRows) || nativeRow?.(part.id)) {
					current = undefined;
					continue;
				}

				if (!current) {
					current = { members: [] };
					planned.push(current);
				}

				const member = { id: part.id, toolName: part.name, args: part.arguments ?? {}, startedAt };
				current.members.push(member);
				byToolCallId.set(part.id, { group: current, member });
			}
			if (noticeMayFollow(visibility)) current = undefined;
			continue;
		}

		if (record.role !== "toolResult") continue;
		const toolCallId = record.toolCallId;
		if (typeof toolCallId !== "string") continue;

		const tracked = byToolCallId.get(toolCallId);
		if (!tracked) continue;
		const { group, member } = tracked;
		const isError = record.isError === true;
		const blockRows = visibility.blockRows ?? currentRuntime().blockRows;
		const joinable = blockRows.get(member.toolName);
		const blocked =
			hasImage(record.content) ||
			(joinable !== undefined &&
				(isError ||
					!joinable({
						toolName: member.toolName,
						toolCallId,
						args: member.args,
						isError,
						isPartial: false,
						result: {
							content: Array.isArray(record.content) ? record.content : undefined,
							details: record.details,
						},
					})));
		if (!blocked) {
			member.finishedAt = resultAt(message, timestamp);
			continue;
		}

		// Pi appends images outside the renderer, and a block row that failed or is not quiet
		// draws itself. Keep the calls before it in their run, detach the member itself, and
		// let later members start a fresh run.
		const index = group.members.indexOf(member);
		const rest = group.members.slice(index + 1);
		byToolCallId.delete(toolCallId);
		group.members = group.members.slice(0, index);

		let later: HistoricalGroupSeed | undefined;
		if (rest.length > 0) {
			later = { members: rest };
			planned.push(later);
			for (const candidate of rest) byToolCallId.set(candidate.id, { group: later, member: candidate });
		}

		if (current === group) current = later;
	}

	const groups: HistoricalGroupSeed[] = [];
	for (const group of planned) {
		// A run that lost every call to an image or a block row draws no row of its own.
		if (group.members.length === 0) continue;
		groups.push({ open: group === current, members: group.members });
	}

	return { toolCallIds, interruptedIds, groups };
}

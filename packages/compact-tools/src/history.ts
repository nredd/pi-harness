import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { buildDetachPlan } from "./detach.ts";
import { isGroupKind } from "./policy.ts";
import { recordOf } from "./util.ts";

/** The host decides which notices to show. Loaded extensions own their entry renderers. */
export interface TranscriptVisibility {
	showCacheWarming?: () => boolean;
	showCacheMisses?: () => boolean;
	showReasoningDrops?: () => boolean;
	entryRenderers?: ReadonlyMap<string, (data: unknown) => boolean>;
}

/** Seed data for one member of a historically reconstructed tool group. */
export interface HistoricalMemberSeed {
	/** Stable tool call identifier. */
	id: string;
	/** Registered tool name. */
	toolName: string;
	/** Tool arguments recorded in the transcript. */
	args: unknown;
	/** Timestamp (ms) when the call appeared in the transcript. */
	startedAt: number;
}

/** Seed data for one historical tool group, including a trailing single call. */
export interface HistoricalGroupSeed {
	/** Only the trailing run, with no visible boundary after it, can accept more calls. */
	open?: boolean;
	/** Ordered group members. */
	members: HistoricalMemberSeed[];
	/** Timestamp (ms) of the first member call. */
	startedAt: number;
	/** Timestamp (ms) of the final member call or result. */
	endedAt: number;
}

/** Result of scanning compacted session history for tool grouping boundaries. */
export interface HistoricalPlan {
	/** Every tool call id visible in the history, including standalone calls. */
	toolCallIds: Set<string>;
	/** Runs of two or more calls, plus the trailing unbroken run, which stays open for the next call. */
	groups: HistoricalGroupSeed[];
}

interface PlannedGroup extends HistoricalGroupSeed {
	lastTimestamp: number;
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

function noteTimestamp(group: PlannedGroup | undefined, timestamp: number): void {
	if (group && timestamp > group.lastTimestamp) group.lastTimestamp = timestamp;
}

/** Close the current run, keeping its duration non-negative. */
function endRun(group: PlannedGroup | undefined): undefined {
	if (group) group.lastTimestamp = Math.max(group.lastTimestamp, group.startedAt);
	return undefined;
}

/**
 * A visual boundary for grouping. This mirrors the live event rules and also
 * covers the summary/custom message roles that Pi renders while rebuilding chat.
 */
export function messageBreaksGroup(message: unknown): boolean {
	const record = recordOf(message);
	if (!record) return false;
	const role = record.role;
	if (role === "custom") return Boolean(record.display);
	if (role === "user" || role === "bashExecution") return true;
	if (role === "compactionSummary" || role === "branchSummary") return true;
	if (role !== "assistant") return false;

	const content = record.content;
	if (typeof content === "string") return content.trim().length > 0;
	if (!Array.isArray(content)) return false;
	return content.some((part) => {
		const block = recordOf(part);
		return block?.type === "text" && typeof block.text === "string" && block.text.trim().length > 0;
	});
}

/** Pi fails every call of an interrupted assistant message without saving a result. */
export function turnFailed(message: unknown): boolean {
	const stopReason = recordOf(message)?.stopReason;
	return stopReason === "aborted" || stopReason === "error";
}

/**
 * Pi can add a notice below the rows of any completed turn. It keeps that
 * decision to itself, so every such turn ends the run while a notice setting is on.
 * When Pi rebuilds the chat it draws the cache-miss notice again but not the
 * reasoning-drop one, so that notice counts only for rows still on screen.
 */
export function noticeMayFollow(message: unknown, visibility: TranscriptVisibility, onScreen: boolean): boolean {
	if (recordOf(message)?.role !== "assistant" || turnFailed(message)) return false;
	return visibility.showCacheMisses?.() === true || (onScreen && visibility.showReasoningDrops?.() === true);
}

/** Whether a non-message entry puts visible content between tool rows. */
export function entryBreaksGroup(entry: SessionEntry, visibility: TranscriptVisibility): boolean {
	if (entry.type === "custom_message") return entry.display;
	if (entry.type === "custom") return visibility.entryRenderers?.get(entry.customType)?.(entry.data) === true;
	if (entry.type === "usage") return entry.kind === "cache_warm" && visibility.showCacheWarming?.() === true;
	return entry.type === "compaction" || (entry.type === "branch_summary" && Boolean(entry.summary));
}

/**
 * Rebuild grouping from the compacted history Pi actually renders. The caller
 * must pass sessionManager.buildContextEntries(), not the raw branch. A regroup
 * of a chat Pi did not rebuild passes `nativeRow`. Its rows and notices are still
 * on screen as drawn, and the rows it names were drawn natively and cannot join a run.
 */
export function planHistoricalGroups(
	entries: readonly SessionEntry[],
	visibility: TranscriptVisibility = {},
	nativeRow?: (toolCallId: string) => boolean,
): HistoricalPlan {
	const toolCallIds = new Set<string>();
	const groupsByKey = new Map<number, PlannedGroup>();
	const groupByToolCallId = new Map<string, PlannedGroup>();
	const fallbackNow = Date.now();
	let current: PlannedGroup | undefined;
	let nextGroupKey = 1;

	for (const entry of entries) {
		const timestamp = timestampOf(entry.timestamp, fallbackNow);

		if (entry.type !== "message") {
			if (entryBreaksGroup(entry, visibility)) current = endRun(current);
			continue;
		}

		const message = entry.message;
		const record = recordOf(message);
		if (!record) continue;

		if (messageBreaksGroup(message)) current = endRun(current);

		if (record.role === "assistant") {
			const content = record.content;
			if (!Array.isArray(content)) continue;
			const failed = turnFailed(message);
			for (const part of content) {
				if (!isToolCall(part) || toolCallIds.has(part.id)) continue;
				toolCallIds.add(part.id);

				if (failed || !isGroupKind(part.name) || nativeRow?.(part.id)) {
					current = endRun(current);
					continue;
				}

				if (!current) {
					current = {
						members: [],
						startedAt: timestamp,
						endedAt: timestamp,
						lastTimestamp: timestamp,
					};
					groupsByKey.set(nextGroupKey++, current);
				}

				current.members.push({
					id: part.id,
					toolName: part.name,
					args: part.arguments ?? {},
					startedAt: timestamp,
				});
				groupByToolCallId.set(part.id, current);
				noteTimestamp(current, timestamp);
			}
			if (noticeMayFollow(message, visibility, nativeRow !== undefined)) current = endRun(current);
			continue;
		}

		if (record.role !== "toolResult") continue;
		const toolCallId = record.toolCallId;
		if (typeof toolCallId !== "string") continue;

		const group = groupByToolCallId.get(toolCallId);
		if (!group) continue;
		const isError = record.isError === true;
		if (!hasImage(record.content) && !isError) {
			noteTimestamp(group, timestamp);
			continue;
		}

		// Pi appends images outside the renderer and errors must never hide inside
		// a collapsed activity card. Keep a valid prefix grouped, detach the
		// image/errored member itself, and let later members form a fresh run.
		for (const detach of group.members.flatMap((member, index) =>
			member.id === toolCallId ? [buildDetachPlan(group.members, index, member)] : [],
		)) {
			groupByToolCallId.delete(detach.image.id);
			group.members = [...detach.prefix];
			if (!detach.keepPrefix) {
				for (const member of group.members) groupByToolCallId.delete(member.id);
				group.members = [];
			}

			let later: PlannedGroup | undefined;
			if (detach.keepRest) {
				later = {
					members: [...detach.rest],
					startedAt: detach.rest.slice(0, 1).reduce((_, member) => member.startedAt, group.startedAt),
					endedAt: timestamp,
					lastTimestamp: Math.max(timestamp, group.lastTimestamp),
				};
				groupsByKey.set(nextGroupKey++, later);
				for (const member of detach.rest) groupByToolCallId.set(member.id, later);
			} else {
				for (const member of detach.rest) groupByToolCallId.delete(member.id);
			}

			if (current === group) current = later;
		}
	}

	const groups: HistoricalGroupSeed[] = [];
	for (const group of groupsByKey.values()) {
		const open = group === current;
		if (!open && group.members.length < 2) continue;
		groups.push({
			open,
			members: group.members,
			startedAt: group.startedAt,
			endedAt: Math.max(group.startedAt, group.lastTimestamp),
		});
	}

	return { toolCallIds, groups };
}

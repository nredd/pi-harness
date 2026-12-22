/**
 * completion-entry.ts -- the presentation entry a completion leaves in the session.
 *
 * Model delivery stays a `subagent-notification` custom message. When compact
 * grouping is available that message is sent `display: false` (no component, so
 * no stock spacer row) and one of these entries per finished agent carries what
 * the transcript shows, so live and replayed rows are drawn from the same data.
 * Delivery never depends on this entry or its renderer.
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isTierDisclosure } from "./model-tiers.ts";
import { CHILD_DEFERRED_FLAG, getStatusNote } from "./status-note.ts";
import type { AgentRecord, NotificationDetails, NotificationViewDetails } from "./types.ts";

/** `customType` of the presentation entry. */
export const COMPLETION_ENTRY_TYPE = "subagents:completion";

/** Persisted, plain-JSON presentation data for one completed agent. */
export interface CompletionEntryData {
	/** Shared by every entry of one delivered batch. */
	completionId: string;
	/** Identity of the finished agent. */
	agentId: string;
	/**
	 * `Agent` tool call that launched this run (a resume that is not tool-driven has none). TUI-only: rows and
	 * completions are keyed by it because a resume reuses `agentId`. Absent from the legacy `NotificationDetails`.
	 */
	toolCallId?: string;
	/** One line: `description: status`. */
	summary: string;
	/** Notification payload for this completion. */
	details: NotificationDetails;
	/** TUI-only stopper metadata; absent from the legacy JSON/RPC `NotificationDetails` payload. */
	stoppedBy?: AgentRecord["stoppedBy"];
	/** Position of this agent in the delivered batch. */
	order: number;
}

/** Split one delivered notice (head plus `others`) into per-agent entries. */
export function completionEntries(
	completionId: string,
	details: NotificationDetails,
	stoppedByForId?: (agentId: string) => AgentRecord["stoppedBy"] | undefined,
	toolCallIdForId?: (agentId: string) => string | undefined,
): CompletionEntryData[] {
	const { others, ...head } = details;
	return [head, ...(others ?? [])].map((d, order) => {
		const stoppedBy = stoppedByForId?.(d.id);
		const toolCallId = toolCallIdForId?.(d.id);
		return {
			completionId,
			agentId: d.id,
			...(toolCallId ? { toolCallId } : {}),
			summary: `${d.description}: ${d.status}`,
			details: d,
			...(stoppedBy ? { stoppedBy } : {}),
			order,
		};
	});
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isOptionalString(value: unknown): value is string | undefined {
	return value === undefined || typeof value === "string";
}

function isOptionalFiniteNumber(value: unknown): value is number | undefined {
	return value === undefined || isFiniteNumber(value);
}

function isDeferredTodo(value: unknown): boolean {
	if (typeof value !== "object" || value === null) return false;
	const t = value as Record<string, unknown>;
	return isFiniteNumber(t.id) && typeof t.subject === "string" && isOptionalString(t.reason);
}

function isNotificationDetails(value: unknown, allowOthers = true): value is NotificationDetails {
	if (typeof value !== "object" || value === null) return false;
	const d = value as Record<string, unknown>;
	if (
		typeof d.id !== "string" ||
		typeof d.description !== "string" ||
		typeof d.status !== "string" ||
		!isFiniteNumber(d.toolUses) ||
		!isFiniteNumber(d.turnCount) ||
		!isFiniteNumber(d.totalTokens) ||
		!isFiniteNumber(d.durationMs) ||
		typeof d.resultPreview !== "string"
	) {
		return false;
	}
	if (
		!isOptionalFiniteNumber(d.maxTurns) ||
		!isOptionalFiniteNumber(d.totalCost) ||
		!isOptionalString(d.outputFile) ||
		!isOptionalString(d.error) ||
		!isOptionalString(d.resumeHint) ||
		!isOptionalString(d.modelNote)
	) {
		return false;
	}
	if (d.tags !== undefined && (!Array.isArray(d.tags) || !d.tags.every((tag) => typeof tag === "string"))) return false;
	if (d.modelTier !== undefined && !isTierDisclosure(d.modelTier)) return false;
	if (d.deferredTodos !== undefined && (!Array.isArray(d.deferredTodos) || !d.deferredTodos.every(isDeferredTodo))) {
		return false;
	}
	if (d.others !== undefined) {
		if (!allowOthers || !Array.isArray(d.others) || !d.others.every((other) => isNotificationDetails(other, false))) {
			return false;
		}
	}
	return true;
}

const PARENT_STOP_CLAUSE = `" stopped${getStatusNote("stopped", "parent")}`;
const DEFERRED_SUFFIX = ` [${CHILD_DEFERRED_FLAG}]`;

/**
 * Derive TUI-only stopper metadata from retained notification content.
 *
 * Only the clause that ends the agent's generated `<summary>` counts: the task description before it and
 * the result after it may quote the same words. Both are XML-escaped, so neither can forge the tags.
 */
export function deriveStoppedByFromContent(content: unknown, id: string): AgentRecord["stoppedBy"] | undefined {
	if (typeof content !== "string") return undefined;
	const marker = `<task-id>${id}</task-id>`;
	const start = content.indexOf(marker);
	const end = start >= 0 ? content.indexOf("</task-notification>", start) : -1;
	if (start < 0) return undefined;
	const segment = content.slice(start, end >= 0 ? end : undefined);
	const summary = /<summary>([\s\S]*?)<\/summary>/.exec(segment)?.[1];
	if (summary === undefined) return undefined;
	const clause = summary.endsWith(DEFERRED_SUFFIX) ? summary.slice(0, -DEFERRED_SUFFIX.length) : summary;
	return clause.endsWith(PARENT_STOP_CLAUSE) ? "parent" : undefined;
}

/** Key of one agent's completion within one delivery. */
const presentationKey = (completionId: string, agentId: string) => `${completionId}\0${agentId}`;

/** Keys of the completions that have a usable presentation entry in `entries`. */
function presentedCompletions(entries: readonly SessionEntry[]): Set<string> {
	const presented = new Set<string>();
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === COMPLETION_ENTRY_TYPE && isCompletionEntryData(entry.data)) {
			presented.add(presentationKey(entry.data.completionId, entry.data.agentId));
		}
	}
	return presented;
}

/**
 * Reduce a visible notice to the completions no entry in the retained projection presents.
 * Returns `undefined` when every completion is presented. `retained` is read on each call because a
 * boundary draft can drop an entry and keep the notice that shares its delivery.
 */
export function unpresentedCompletions(
	details: NotificationDetails,
	retained: () => readonly SessionEntry[],
): NotificationDetails | undefined {
	const deliveryId = (details as NotificationDetails & { presentationId?: unknown }).presentationId;
	if (typeof deliveryId !== "string") return details;
	const presented = presentedCompletions(retained());
	const { others, ...head } = details;
	const all = [head, ...(others ?? [])];
	const remaining = all.filter((item) => !presented.has(presentationKey(deliveryId, item.id)));
	if (remaining.length === all.length) return details;
	const [first, ...rest] = remaining;
	if (!first) return undefined;
	return rest.length > 0 ? { ...first, others: rest } : first;
}

/** Recover missing presentation entries for hidden notices retained by compaction. */
export function missingCompletionEntries(entries: readonly SessionEntry[]): CompletionEntryData[] {
	const presented = presentedCompletions(entries);
	const missing: CompletionEntryData[] = [];
	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== "subagent-notification" || entry.display) continue;
		const details = entry.details;
		if (!isNotificationDetails(details)) continue;
		const id = (details as NotificationDetails & { presentationId?: unknown }).presentationId;
		if (typeof id !== "string") continue;
		for (const completion of completionEntries(id, details, (agentId) =>
			deriveStoppedByFromContent(entry.content, agentId),
		)) {
			const key = presentationKey(id, completion.agentId);
			if (!presented.has(key)) {
				presented.add(key);
				missing.push(completion);
			}
		}
	}
	return missing;
}

/** Narrow persisted entry data; a malformed entry is ignored rather than thrown on. */
export function isCompletionEntryData(value: unknown): value is CompletionEntryData {
	if (typeof value !== "object" || value === null) return false;
	const d = value as Partial<Record<keyof CompletionEntryData, unknown>>;
	return (
		typeof d.completionId === "string" &&
		typeof d.agentId === "string" &&
		isOptionalString(d.toolCallId) &&
		typeof d.summary === "string" &&
		(d.stoppedBy === undefined || d.stoppedBy === "parent") &&
		isFiniteNumber(d.order) &&
		isNotificationDetails(d.details)
	);
}

/**
 * Tracks visible `Agent` tool rows and completion entries forwarded into them.
 *
 * Rows and completions are keyed by the launching tool call, never the agent id: a resume keeps the id,
 * so an id key would let a second run overwrite the first row's completion or fan out to every row.
 *
 * When a `subagents:completion` entry renders (live or during transcript replay):
 * - If the retained `Agent` row of `data.toolCallId` exists, store the completion
 *   details and invalidate that row so it repaints in place; the entry
 *   renderer returns `undefined` so stock Pi adds no entry row and no Spacer.
 * - Otherwise (no tool call, or no eligible row), the entry renderer falls back to a standalone notification block.
 */
export class CompletionPresentationRouter {
	private readonly rows = new Map<string, { invalidate: () => void }>();
	private readonly completions = new Map<string, CompletionEntryData>();
	private readonly isRowRetained?: (rowKey: string) => boolean;

	constructor(isRowRetained?: (rowKey: string) => boolean) {
		this.isRowRetained = isRowRetained;
	}

	private retainedRow(toolCallId: string | undefined): { invalidate: () => void } | undefined {
		if (!toolCallId) return undefined;
		const row = this.rows.get(toolCallId);
		if (!row) return undefined;
		if (this.isRowRetained && !this.isRowRetained(toolCallId)) {
			this.rows.delete(toolCallId);
			return undefined;
		}
		return row;
	}

	/** Record a visible background `Agent` row's invalidate callback, keyed by its `toolCallId` (`rowKey`). */
	registerRow(rowKey: string, invalidate: () => void): void {
		this.rows.set(rowKey, { invalidate });
	}

	/** Whether a retained `Agent` row is registered for `toolCallId`. */
	hasRow(toolCallId: string | undefined): boolean {
		return this.retainedRow(toolCallId) !== undefined;
	}

	/**
	 * Forward `data` into the retained `Agent` row of `data.toolCallId`.
	 * Returns `true` when absorbed by that row (entry renderer returns `undefined`),
	 * or `false` when no eligible row exists (entry renderer paints standalone).
	 */
	route(data: CompletionEntryData): boolean {
		const row = this.retainedRow(data.toolCallId);
		if (!row) return false;
		this.completions.set(data.toolCallId!, data);
		row.invalidate();
		return true;
	}

	/** Completion details forwarded into the `Agent` row launched by `toolCallId`. */
	getCompletion(toolCallId: string | undefined): NotificationViewDetails | undefined {
		const entry = toolCallId ? this.completions.get(toolCallId) : undefined;
		if (!entry) return undefined;
		return entry.stoppedBy ? { ...entry.details, stoppedBy: entry.stoppedBy } : entry.details;
	}

	/** Whether a persisted entry would paint a standalone row (breaks a tool group). */
	isStandaloneEntry(data: unknown): boolean {
		return isCompletionEntryData(data) && !this.hasRow(data.toolCallId);
	}

	/** Drop tracked rows and completions on session switch, compaction, or shutdown. */
	clear(): void {
		this.rows.clear();
		this.completions.clear();
	}
}

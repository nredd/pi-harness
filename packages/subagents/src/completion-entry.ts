/**
 * completion-entry.ts -- the presentation entry a completion leaves in the session.
 *
 * Model delivery stays a `subagent-notification` custom message. When compact
 * grouping is available that message is sent `display: false` (no component, so
 * no stock spacer row) and one of these entries per finished agent carries what
 * the transcript shows, so live and replayed rows are drawn from the same data.
 * Delivery never depends on this entry or its renderer.
 */

import type { NotificationDetails } from "./types.ts";

/** `customType` of the presentation entry. */
export const COMPLETION_ENTRY_TYPE = "subagents:completion";

/** Persisted, plain-JSON presentation data for one completed agent. */
export interface CompletionEntryData {
	/** Shared by every entry of one delivered batch. */
	completionId: string;
	agentId: string;
	/** One line: `description: status`. */
	summary: string;
	details: NotificationDetails;
	/** Position of this agent in the delivered batch. */
	order: number;
}

/** Split one delivered notice (head plus `others`) into per-agent entries. */
export function completionEntries(completionId: string, details: NotificationDetails): CompletionEntryData[] {
	const { others, ...head } = details;
	return [head, ...(others ?? [])].map((d, order) => ({
		completionId,
		agentId: d.id,
		summary: `${d.description}: ${d.status}`,
		details: d,
		order,
	}));
}

/** Narrow persisted entry data; a malformed entry is ignored rather than thrown on. */
export function isCompletionEntryData(value: unknown): value is CompletionEntryData {
	if (typeof value !== "object" || value === null) return false;
	const d = value as Partial<Record<keyof CompletionEntryData, unknown>>;
	return (
		typeof d.completionId === "string" &&
		typeof d.agentId === "string" &&
		typeof d.summary === "string" &&
		typeof d.order === "number" &&
		typeof d.details === "object" &&
		d.details !== null
	);
}

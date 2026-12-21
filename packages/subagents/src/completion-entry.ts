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

/**
 * Tracks visible `Agent` tool rows and completion entries forwarded into them.
 *
 * When a `subagents:completion` entry renders (live or during transcript replay):
 * - If a visible `Agent` row exists for `data.agentId`, store the completion
 *   details and invalidate the row(s) so they repaint in place; the entry
 *   renderer returns `undefined` so stock Pi adds no entry row and no Spacer.
 * - Otherwise, the entry renderer falls back to a standalone notification block.
 */
export class CompletionPresentationRouter {
	private readonly rows = new Map<string, Map<string, () => void>>();
	private readonly completions = new Map<string, CompletionEntryData>();

	/** Record a visible `Agent` row's invalidate callback for `agentId`, keyed by stable `rowKey` (`toolCallId`). */
	registerRow(agentId: string, rowKey: string, invalidate: () => void): void {
		let targets = this.rows.get(agentId);
		if (!targets) {
			targets = new Map();
			this.rows.set(agentId, targets);
		}
		targets.set(rowKey, invalidate);
	}

	/** Whether at least one visible `Agent` row is registered for `agentId`. */
	hasRow(agentId: string): boolean {
		return (this.rows.get(agentId)?.size ?? 0) > 0;
	}

	/**
	 * Forward `data` into the matching visible `Agent` row(s).
	 * Returns `true` when absorbed by a row (entry renderer returns `undefined`),
	 * or `false` when no visible row exists (entry renderer paints standalone).
	 */
	route(data: CompletionEntryData): boolean {
		const targets = this.rows.get(data.agentId);
		if (!targets || targets.size === 0) return false;
		this.completions.set(data.agentId, data);
		// Snapshot before invalidating: stock ToolExecutionComponent.invalidate()
		// synchronously calls renderResult(), which re-registers a fresh callback.
		for (const invalidate of [...targets.values()]) invalidate();
		return true;
	}

	/** Latest completion details forwarded into the `Agent` row for `agentId`. */
	getCompletion(agentId: string): NotificationDetails | undefined {
		return this.completions.get(agentId)?.details;
	}

	/** Whether a persisted entry would paint a standalone row (breaks a tool group). */
	isStandaloneEntry(data: unknown): boolean {
		return isCompletionEntryData(data) && !this.hasRow(data.agentId);
	}

	/** Drop tracked rows and completions on session switch, compaction, or shutdown. */
	clear(): void {
		this.rows.clear();
		this.completions.clear();
	}
}

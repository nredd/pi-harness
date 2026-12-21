/**
 * completion-entry.ts -- the presentation entry a completion leaves in the session.
 *
 * Model delivery stays a `subagent-notification` custom message. When compact
 * grouping is available that message is sent `display: false` (no component, so
 * no stock spacer row) and one of these entries per finished agent carries what
 * the transcript shows, so live and replayed rows are drawn from the same data.
 * Delivery never depends on this entry or its renderer.
 */

import type { AgentRecord, NotificationDetails, NotificationViewDetails } from "./types.ts";

/** `customType` of the presentation entry. */
export const COMPLETION_ENTRY_TYPE = "subagents:completion";

/** Persisted, plain-JSON presentation data for one completed agent. */
export interface CompletionEntryData {
	/** Shared by every entry of one delivered batch. */
	completionId: string;
	/** Identity of the finished agent. */
	agentId: string;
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
): CompletionEntryData[] {
	const { others, ...head } = details;
	return [head, ...(others ?? [])].map((d, order) => {
		const stoppedBy = stoppedByForId?.(d.id);
		return {
			completionId,
			agentId: d.id,
			summary: `${d.description}: ${d.status}`,
			details: d,
			...(stoppedBy ? { stoppedBy } : {}),
			order,
		};
	});
}

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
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

const TIER_KINDS = new Set(["routed", "static", "unmapped", "unavailable", "exhausted"]);

function isTierDisclosureShape(value: unknown): boolean {
	if (typeof value !== "object" || value === null) return false;
	const t = value as Record<string, unknown>;
	if (typeof t.kind !== "string" || !TIER_KINDS.has(t.kind) || typeof t.tier !== "string") return false;
	if (t.kind === "routed") return isOptionalString(t.admitted) && isOptionalString(t.answered);
	if (t.kind === "static") return typeof t.member === "string" && isOptionalString(t.answered);
	return true;
}

function isNotificationDetails(value: unknown, allowOthers = true): value is NotificationDetails {
	if (typeof value !== "object" || value === null) return false;
	const d = value as Partial<Record<keyof NotificationDetails, unknown>>;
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
	if (d.modelTier !== undefined && !isTierDisclosureShape(d.modelTier)) return false;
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

/** Narrow persisted entry data; a malformed entry is ignored rather than thrown on. */
export function isCompletionEntryData(value: unknown): value is CompletionEntryData {
	if (typeof value !== "object" || value === null) return false;
	const d = value as Partial<Record<keyof CompletionEntryData, unknown>>;
	return (
		typeof d.completionId === "string" &&
		typeof d.agentId === "string" &&
		typeof d.summary === "string" &&
		(d.stoppedBy === undefined || d.stoppedBy === "parent") &&
		isFiniteNumber(d.order) &&
		isNotificationDetails(d.details)
	);
}

function completionFingerprint(d: NotificationDetails): string {
	return `${d.id}\0${d.status}\0${d.durationMs}\0${d.totalTokens}\0${d.turnCount}\0${d.toolUses}`;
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
	private readonly presented = new Set<string>();
	private readonly isRowRetained?: (agentId: string, rowKey: string) => boolean;

	constructor(isRowRetained?: (agentId: string, rowKey: string) => boolean) {
		this.isRowRetained = isRowRetained;
	}

	private retainedRows(agentId: string): Map<string, () => void> | undefined {
		const targets = this.rows.get(agentId);
		if (!targets || targets.size === 0) return undefined;
		if (this.isRowRetained) {
			for (const rowKey of [...targets.keys()]) {
				if (!this.isRowRetained(agentId, rowKey)) targets.delete(rowKey);
			}
			if (targets.size === 0) {
				this.rows.delete(agentId);
				return undefined;
			}
		}
		return targets;
	}

	/** Record that `details` has a usable `subagents:completion` presentation entry. */
	markPresented(details: NotificationDetails): void {
		this.presented.add(completionFingerprint(details));
	}

	/**
	 * Filter a `subagent-notification` batch down to completions that do NOT already have a usable
	 * presentation entry. Returns `undefined` when every completion in the batch is already presented.
	 */
	filterUnpresented(details: NotificationDetails): NotificationDetails | undefined {
		const { others, ...head } = details;
		const all = [head, ...(others ?? [])];
		const remaining = all.filter((item) => !this.presented.has(completionFingerprint(item)));
		if (remaining.length === 0) return undefined;
		if (remaining.length === all.length) return details;
		const [first, ...rest] = remaining;
		return rest.length > 0 ? { ...first!, others: rest } : first!;
	}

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
		return this.retainedRows(agentId) !== undefined;
	}

	/**
	 * Forward `data` into the matching visible `Agent` row(s).
	 * Returns `true` when absorbed by a row (entry renderer returns `undefined`),
	 * or `false` when no visible row exists (entry renderer paints standalone).
	 */
	route(data: CompletionEntryData): boolean {
		const targets = this.retainedRows(data.agentId);
		if (!targets) return false;
		this.completions.set(data.agentId, data);
		// Snapshot before invalidating: stock ToolExecutionComponent.invalidate()
		// synchronously calls renderResult(), which re-registers a fresh callback.
		for (const invalidate of [...targets.values()]) invalidate();
		return true;
	}

	/** Latest completion details forwarded into the `Agent` row for `agentId`. */
	getCompletion(agentId: string): NotificationViewDetails | undefined {
		const entry = this.completions.get(agentId);
		if (!entry) return undefined;
		return entry.stoppedBy ? { ...entry.details, stoppedBy: entry.stoppedBy } : entry.details;
	}

	/** Whether a persisted entry would paint a standalone row (breaks a tool group). */
	isStandaloneEntry(data: unknown): boolean {
		return isCompletionEntryData(data) && !this.hasRow(data.agentId);
	}

	/** Drop tracked rows and completions on session switch, compaction, or shutdown. */
	clear(): void {
		this.rows.clear();
		this.completions.clear();
		this.presented.clear();
	}
}

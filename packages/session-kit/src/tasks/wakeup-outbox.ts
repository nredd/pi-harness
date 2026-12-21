/**
 * Unified Reactive Wakeup Outbox.
 *
 * Listens on `pi-harness:wakeup:v1:enqueue`, synchronously acknowledges ownership via `handled?.()`,
 * notifies schedule timers so matching `timerCondition` waits cancel early, and coalesces burst
 * wakeups into a single structured `[Message]` follow-up notice at turn boundaries (or after a short
 * coalescing window when idle).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Clock, realClock, type TimerHandle } from "../clock.ts";
import { WAKEUP_ENQUEUE_EVENT, type WakeupNotice } from "../contracts.ts";
import type { WakeupMessageDetails } from "./wakeup-view.ts";

/** Custom message type emitted by the wakeup outbox. */
export const WAKEUP_MESSAGE_TYPE = "session-kit:wakeup";

/** Default coalescing window (ms) for burst wakeups when idle. */
export const DEFAULT_WAKEUP_COALESCE_MS = 100;

/** Payload shape accepted on `pi-harness:wakeup:v1:enqueue`. */
export interface WakeupEnqueuePayload {
	notice: WakeupNotice;
	handled?: () => void;
}

/** Options for constructing a {@link WakeupOutbox}. */
export interface WakeupOutboxOptions {
	clock?: Clock;
	coalesceMs?: number;
	onNotice?: (notice: WakeupNotice) => void;
	canDeliver?: (sessionId: string) => boolean;
}

const MAX_DATE_MS = 8.64e15;

function isValidTimestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS;
}

function formatTimestamp(timestamp: number): string {
	return isValidTimestamp(timestamp) ? new Date(timestamp).toISOString() : `invalid(${String(timestamp)})`;
}

/** Format one or more coalesced wakeup notices into a structured `[Message]` block. */
export function formatWakeupBatch(notices: readonly WakeupNotice[]): string {
	return notices
		.map((n) => {
			const priority = n.priority ?? "normal";
			const iso = formatTimestamp(n.timestamp);
			return `[Message] sender=${n.senderId} kind=${n.kind} priority=${priority} timestamp=${iso}\n${n.content}`;
		})
		.join("\n\n");
}

function isWakeupNotice(value: unknown): value is WakeupNotice {
	if (typeof value !== "object" || value === null) return false;
	const n = value as Record<string, unknown>;
	return (
		n.version === 1 &&
		typeof n.sessionId === "string" &&
		typeof n.senderId === "string" &&
		typeof n.content === "string" &&
		isValidTimestamp(n.timestamp) &&
		(n.kind === "command" || n.kind === "monitor" || n.kind === "schedule" || n.kind === "subagent")
	);
}

/** Session-scoped reactive wakeup outbox with burst coalescing. */
export class WakeupOutbox {
	private readonly clock: Clock;
	private readonly coalesceMs: number;
	private readonly onNotice?: (notice: WakeupNotice) => void;
	private readonly canDeliver?: (sessionId: string) => boolean;
	private readonly queue: WakeupNotice[] = [];
	private sessionId: string | undefined;
	private inTurn = false;
	private timer: TimerHandle | undefined;
	private detachEvent: (() => void) | undefined;

	constructor(
		private readonly pi: Pick<ExtensionAPI, "events" | "sendMessage">,
		options: WakeupOutboxOptions = {},
	) {
		this.clock = options.clock ?? realClock;
		this.coalesceMs = options.coalesceMs ?? DEFAULT_WAKEUP_COALESCE_MS;
		this.onNotice = options.onNotice;
		this.canDeliver = options.canDeliver;
	}

	/** Bind the outbox to a session and begin listening on `pi-harness:wakeup:v1:enqueue`. */
	bind(sessionId: string): void {
		this.unbind();
		this.sessionId = sessionId;
		this.detachEvent = this.pi.events.on(WAKEUP_ENQUEUE_EVENT, (raw) => {
			if (!this.sessionId || typeof raw !== "object" || raw === null) return;
			const payload = raw as Partial<WakeupEnqueuePayload>;
			if (!isWakeupNotice(payload.notice)) return;
			if (payload.notice.sessionId !== this.sessionId) return;
			if (typeof payload.handled === "function") {
				payload.handled();
				this.enqueue(payload.notice);
			} else {
				// Notify-only producer (e.g. subagents retaining `steer` + `subagent-notification`):
				// fire `onNotice` for `timerCondition` cancellation without hijacking message delivery.
				this.onNotice?.(payload.notice);
			}
		});
	}

	/** Unbind from the current session, surfacing undelivered notices and cancelling any pending timer. */
	unbind(): void {
		this.detachEvent?.();
		this.detachEvent = undefined;
		this.timer?.cancel();
		this.timer = undefined;
		if (this.queue.length > 0) this.reportUndelivered(this.queue.splice(0), "session closed or replaced");
		this.sessionId = undefined;
		this.inTurn = false;
	}

	/** Mark whether an agent turn is currently executing so burst wakeups wait for the turn boundary. */
	setInTurn(active: boolean): void {
		this.inTurn = active;
		if (active) {
			this.timer?.cancel();
			this.timer = undefined;
		} else if (this.queue.length > 0) {
			this.flush();
		}
	}

	/** Enqueue a notice directly (also invokes `onNotice` for schedule timerCondition cancellation). */
	enqueue(notice: WakeupNotice): void {
		if (!this.sessionId || notice.sessionId !== this.sessionId) return;
		this.onNotice?.(notice);
		this.queue.push(notice);
		if (this.inTurn) return;
		if (this.coalesceMs <= 0) {
			this.flush();
			return;
		}
		if (!this.timer) {
			this.timer = this.clock.setTimeout(() => {
				this.timer = undefined;
				this.flush();
			}, this.coalesceMs);
		}
	}

	/** Flush all queued notices as a single structured `[Message]` follow-up. */
	flush(): void {
		this.timer?.cancel();
		this.timer = undefined;
		if (this.queue.length === 0 || !this.sessionId) return;
		const batch = this.queue.splice(0, this.queue.length);
		if (this.canDeliver && !this.canDeliver(this.sessionId)) {
			this.reportUndelivered(batch, "session unavailable");
			return;
		}
		const highPriority = batch.some((n) => n.priority === "high");
		try {
			this.pi.sendMessage(
				{
					customType: WAKEUP_MESSAGE_TYPE,
					content: formatWakeupBatch(batch),
					display: true,
					details: {
						count: batch.length,
						priority: highPriority ? "high" : "normal",
						senders: batch.map((n) => n.senderId),
						notices: batch,
					} satisfies WakeupMessageDetails,
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		} catch (error) {
			// A throwing transport may have accepted the message before throwing: do not retry blindly.
			this.reportUndelivered(batch, `delivery uncertain: ${String(error)}`);
		}
	}

	private reportUndelivered(batch: readonly WakeupNotice[], reason: string): void {
		console.error(`pi-session-kit: wakeup delivery ${reason}; notices follow:\n${formatWakeupBatch(batch)}`);
	}

	/** Number of notices currently waiting in the outbox. */
	get pendingCount(): number {
		return this.queue.length;
	}
}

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
	/** Mode-aware diagnostic sink (never writes into a live TUI); defaults to stderr when no context is bound. */
	diagnostic?: (message: string) => void;
}

const MAX_DATE_MS = 8.64e15;

function isValidTimestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS;
}

function formatTimestamp(timestamp: number): string {
	return new Date(timestamp).toISOString();
}

/** Format a thrown value; an error that cannot be stringified must not hide the failure it reports. */
function describeError(error: unknown): string {
	try {
		return String(error);
	} catch {
		return "<unprintable>";
	}
}

/** Describe an unvalidated enqueue payload without trusting any of its fields. */
function describeRejected(value: unknown): string {
	const n = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
	const field = (v: unknown) => (typeof v === "string" ? v : "<invalid>");
	const kind =
		n.kind === "command" || n.kind === "monitor" || n.kind === "schedule" || n.kind === "subagent"
			? n.kind
			: "<invalid>";
	const timestamp = isValidTimestamp(n.timestamp) ? String(n.timestamp) : "<invalid>";
	const priority =
		n.priority === undefined ? "normal" : n.priority === "normal" || n.priority === "high" ? n.priority : "<invalid>";
	return `sender=${field(n.senderId)} kind=${kind} priority=${priority} session=${field(n.sessionId)} timestamp=${timestamp}\n${field(n.content)}`;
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
		(n.priority === undefined || n.priority === "normal" || n.priority === "high") &&
		(n.kind === "command" || n.kind === "monitor" || n.kind === "schedule" || n.kind === "subagent")
	);
}

function snapshotNotice(notice: WakeupNotice): WakeupNotice {
	const { priority, ...required } = {
		version: notice.version,
		sessionId: notice.sessionId,
		senderId: notice.senderId,
		kind: notice.kind,
		priority: notice.priority,
		timestamp: notice.timestamp,
		content: notice.content,
	} satisfies Record<keyof WakeupNotice, unknown>;
	return { ...required, ...(priority === undefined ? {} : { priority }) };
}

/** Session-scoped reactive wakeup outbox with burst coalescing. */
export class WakeupOutbox {
	private readonly clock: Clock;
	private readonly coalesceMs: number;
	private readonly onNotice?: (notice: WakeupNotice) => void;
	private readonly canDeliver?: (sessionId: string) => boolean;
	private diagnostic?: (message: string) => void;
	private readonly queue: WakeupNotice[] = [];
	private sessionId: string | undefined;
	private bindingVersion = 0;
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
		this.diagnostic = options.diagnostic;
	}

	/** Bind the outbox to a session and begin listening on `pi-harness:wakeup:v1:enqueue`. */
	/** Route diagnostics through a mode-aware sink once a context exists. */
	setDiagnostic(diagnostic: (message: string) => void): void {
		this.diagnostic = diagnostic;
	}

	bind(sessionId: string): void {
		this.unbind();
		this.sessionId = sessionId;
		this.detachEvent = this.pi.events.on(WAKEUP_ENQUEUE_EVENT, (raw) => {
			if (!this.sessionId || typeof raw !== "object" || raw === null) return;
			const bindingVersion = this.bindingVersion;
			const payload = raw as Partial<WakeupEnqueuePayload>;
			const producerNotice = payload.notice;
			const notice =
				typeof producerNotice === "object" && producerNotice !== null ? snapshotNotice(producerNotice) : producerNotice;
			if (!isWakeupNotice(notice)) {
				// Reject before acknowledging so the producer keeps ownership, but never silently.
				this.emitDiagnostic(
					`pi-session-kit: wakeup notice rejected (malformed); notice follows:\n${describeRejected(notice)}`,
				);
				return;
			}
			if (notice.sessionId !== this.sessionId) return;
			if (typeof payload.handled === "function") {
				payload.handled();
				this.enqueueSnapshot(notice, bindingVersion);
			} else {
				// Notify-only producers retain message delivery; timers still see the validated snapshot.
				this.onNotice?.(notice);
			}
		});
	}

	/** Unbind from the current session, surfacing undelivered notices and cancelling any pending timer. */
	unbind(): void {
		this.bindingVersion++;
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
		if (!this.sessionId) return;
		const bindingVersion = this.bindingVersion;
		const snapshot = snapshotNotice(notice);
		if (snapshot.sessionId !== this.sessionId) return;
		if (!isValidTimestamp(snapshot.timestamp)) {
			this.emitDiagnostic(
				`pi-session-kit: wakeup notice rejected (invalid timestamp); notice follows:\n${describeRejected(snapshot)}`,
			);
			return;
		}
		if (!isWakeupNotice(snapshot)) {
			this.emitDiagnostic(
				`pi-session-kit: wakeup notice rejected (malformed); notice follows:\n${describeRejected(snapshot)}`,
			);
			return;
		}
		this.enqueueSnapshot(snapshot, bindingVersion);
	}

	private enqueueSnapshot(snapshot: WakeupNotice, bindingVersion: number): void {
		if (bindingVersion !== this.bindingVersion) {
			this.reportUndelivered([snapshot], "session closed or replaced");
			return;
		}
		try {
			this.onNotice?.(snapshot);
		} catch (error) {
			this.emitDiagnostic(`pi-session-kit: wakeup timer cancellation failed: ${describeError(error)}`);
		}
		if (bindingVersion !== this.bindingVersion) {
			this.reportUndelivered([snapshot], "session closed or replaced");
			return;
		}
		this.queue.push(snapshot);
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
					display: false,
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
			this.reportUndelivered(batch, `delivery uncertain: ${describeError(error)}`);
		}
	}

	private reportUndelivered(batch: readonly WakeupNotice[], reason: string): void {
		this.emitDiagnostic(
			`pi-session-kit: wakeup delivery ${reason}; notices follow:\n${batch.map(describeRejected).join("\n\n")}`,
		);
	}

	/** Best-effort: a throwing sink must never stop the delivery or teardown that is reporting. */
	private emitDiagnostic(message: string): void {
		try {
			if (this.diagnostic) this.diagnostic(message);
			// No context is bound (standalone outbox): stderr is the only sink, and no TUI is attached.
			else process.stderr.write(`${message}\n`);
		} catch {
			// There is no safer sink: stderr could paint over a live TUI.
		}
	}

	/** Number of notices currently waiting in the outbox. */
	get pendingCount(): number {
		return this.queue.length;
	}
}

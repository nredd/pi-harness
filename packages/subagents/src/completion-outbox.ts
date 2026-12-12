/**
 * completion-outbox.ts — When background completions reach the parent.
 *
 * Claude Code queues each completion and, after every tool batch, hands the
 * model everything that queued up in one go: a busy parent sees what finished
 * during the batch before its next model call, and nothing waits for a sibling.
 * pi's steering queue would split those into one model call each under its
 * default `one-at-a-time` mode, so the outbox holds them and sends ONE message
 * at the boundary instead.
 *
 * - Parent busy: held until `turn_end`, which pi emits after the tool batch and
 *   before it reads the steering queue.
 * - Parent idle: sent after a short hold, so near-simultaneous completions
 *   share a turn and `get_subagent_result` still gets a moment to consume one.
 * - Parent turn aborted (Esc) or failed: held through it — pi clears its own
 *   queues on Esc — and sent once the run has ended, starting a turn. Claude
 *   Code keeps an agent's completion queued through Esc the same way and runs
 *   it as soon as the interrupted turn stops.
 * - One outbox-local timer runs from the first unread completion. While the
 *   parent stays busy it rechecks every hold, unreferenced so it cannot keep an
 *   idle process alive; the run's end replaces it with a referenced hold. A
 *   context that throws on the run-state read is stale: the outbox holds.
 */

import { type Clock, realClock, type TimerHandle } from "./clock.ts";
import type { NotificationDetails } from "./types.ts";

/** How long an idle parent's notification is held before it is sent. */
export const NOTIFICATION_HOLD_MS = 200;

export interface OutboxMessage {
	content: string;
	details: NotificationDetails;
	/** Agents whose whole result the content carries: sending it reads their result. */
	delivered?: string[];
	/** Agents whose whole result the content carries, failures included: the parent has seen it, though it stays unread in FleetView. */
	noticed?: string[];
}

/**
 * A notification for one or more agents, built when they finished: a resume
 * before the send must not rewrite it. Reading an agent's result cancels its
 * id, and an item left with none is dropped; `build` gets the ids still pending
 * and the result length the batch allots each (see `notification-result.ts`).
 */
export interface OutboxItem {
	ids: string[];
	/** Each agent's full result length, for the batch to split its budget by. */
	resultChars?: Readonly<Record<string, number>>;
	build(ids: readonly string[], caps: Readonly<Record<string, number>>): OutboxMessage;
}

/** Result length per agent of one batch, from each agent's full length. */
export type ResultAllotment = (chars: Readonly<Record<string, number>>) => Record<string, number>;

export class CompletionOutbox {
	private items: OutboxItem[] = [];
	private timer: TimerHandle | undefined;
	/** The armed timer is an unreferenced busy recheck, not a delivery hold. */
	private recheck = false;
	/** Set by {@link hold}: completions still queue, but nothing is sent. */
	private held = false;

	private send: (message: OutboxMessage) => void;
	private parentRunning: () => boolean;
	private clock: Clock;
	private allot: ResultAllotment;
	constructor(
		/** Delivers one message as a steer that triggers a turn when the parent is idle. */
		send: (message: OutboxMessage) => void,
		/** Whether the parent has a run in flight. Throws if its context is stale. */
		parentRunning: () => boolean,
		/** Shared with the scheduler by hosts that control time in-process. */
		clock: Clock = realClock,
		/** Splits a batch's result budget; by default nothing is allotted and each item keeps its own cap. */
		allot: ResultAllotment = () => ({}),
	) {
		this.send = send;
		this.parentRunning = parentRunning;
		this.clock = clock;
		this.allot = allot;
	}

	/** A newer completion of the same agent (a resume) replaces its pending one. */
	add(item: OutboxItem): void {
		for (const id of item.ids) this.removeId(id);
		this.items.push(item);
		this.arm();
	}

	/** The parent finished a turn: its tool batch is done, the next model call is not. */
	onTurnEnd(stopReason: string | undefined): void {
		// An aborted turn ends its run; a failed one may be retried. Either way
		// what is held waits for the next boundary or the run's end — sent now,
		// it would sit in a queue pi is about to clear.
		if (stopReason !== "aborted" && stopReason !== "error") this.flush({ atTurnEnd: true });
	}

	/** The agent's result was read: it must not also be notified. */
	cancel(id: string): void {
		this.removeId(id);
		if (!this.items.length) this.stopTimer();
	}

	private removeId(id: string): void {
		for (const item of this.items) item.ids = item.ids.filter((i) => i !== id);
		this.items = this.items.filter((item) => item.ids.length > 0);
	}

	/**
	 * Completions that landed after the run's last `turn_end` would otherwise wait for the next run.
	 * Called at `agent_end` and again at `agent_settled`: one can land while the ending run is still open.
	 */
	onAgentEnd(): void {
		if (this.items.length === 0) return;
		// The run is over: delivery must now keep the process alive, unlike a busy recheck.
		if (this.recheck) this.stopTimer();
		this.arm();
	}

	/**
	 * Stop sending to this session permanently. Completions still queue for
	 * {@link takePending} to hand to the session's spool on shutdown.
	 */
	hold(): void {
		this.held = true;
		this.stopTimer();
	}

	private stopTimer(): void {
		this.timer?.cancel();
		this.timer = undefined;
		this.recheck = false;
	}

	dispose(): void {
		this.hold();
		this.items = [];
	}

	/** Not reset by later items: the first completion is never pushed back. */
	private arm(): void {
		if (this.held) return;
		this.timer ??= this.clock.setTimeout(() => {
			this.timer = undefined;
			this.recheck = false;
			this.flush({ atTurnEnd: false });
		}, NOTIFICATION_HOLD_MS);
	}

	/** Remove held completions for transfer to their session's detached spool. */
	takePending(): OutboxMessage | undefined {
		this.stopTimer();
		const items = this.items;
		this.items = [];
		const chars: Record<string, number> = {};
		for (const item of items)
			for (const id of item.ids) if (item.resultChars?.[id] !== undefined) chars[id] = item.resultChars[id];
		const caps = this.allot(chars);
		const messages = items.map((item) => item.build(item.ids, caps));
		return messages.length > 0 ? combine(messages) : undefined;
	}

	private flush({ atTurnEnd }: { atTurnEnd: boolean }): void {
		if (this.held || this.items.length === 0) return;
		let running: boolean;
		try {
			running = this.parentRunning();
		} catch {
			// SDK disposal can invalidate the context without session_shutdown.
			this.hold();
			return;
		}
		if (running && !atTurnEnd) {
			// Prompt preparation can clear the run signal without a lifecycle event.
			this.arm();
			this.timer?.unref?.();
			this.recheck = true;
			return;
		}
		const message = this.takePending()!;
		// Do not retry a failed send: it may already have queued the message.
		try {
			this.send(message);
		} catch {
			/* send failed */
		}
	}
}

/** One message stays as it was built; several become one message with every agent's details. */
function combine(messages: OutboxMessage[]): OutboxMessage {
	if (messages.length === 1) return messages[0]!;
	const [first, ...rest] = messages.flatMap(({ details: { others, ...own } }) => [own, ...(others ?? [])]);
	const delivered = messages.flatMap((m) => m.delivered ?? []);
	const noticed = messages.flatMap((m) => m.noticed ?? []);
	return {
		content: `${messages.length} background tasks finished.\n\n${messages.map((m) => m.content).join("\n\n")}`,
		details: { ...first!, others: rest },
		...(delivered.length > 0 ? { delivered } : {}),
		...(noticed.length > 0 ? { noticed } : {}),
	};
}

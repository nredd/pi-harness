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
 */

import { type Clock, realClock, type TimerHandle } from "./clock.ts";
import { WAKEUP_ENQUEUE_EVENT, type WakeupNotice } from "./events.ts";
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
	/** Launching `Agent` tool call per agent id, captured when the agent finished (a resume reuses the id). TUI-only. */
	toolCallIds?: Record<string, string | undefined>;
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
	private checking = false;
	/** Set by {@link hold}: completions still queue, but nothing is sent. */
	private held = false;

	private send: (message: OutboxMessage) => void;
	private parentRunning: () => boolean;
	private clock: Clock;
	private allot: ResultAllotment;
	constructor(
		/** Delivers one message as a steer that triggers a turn when the parent is idle. */
		send: (message: OutboxMessage) => void,
		/** Whether the parent has a run in flight, or throw if the context is stale. */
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
		if (this.held || this.timer) return;
		if (this.running()) this.watch();
		else this.arm();
	}

	/** The parent finished a turn: its tool batch is done, the next model call is not. */
	onTurnEnd(stopReason: string | undefined): void {
		// An aborted turn ends its run; a failed one may be retried. Either way
		// what is held waits for the next boundary or the run's end — sent now,
		// it would sit in a queue pi is about to clear.
		if (stopReason !== "aborted" && stopReason !== "error") this.flush(true);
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
		if (this.checking) this.stopTimer();
		if (this.items.length > 0) this.arm();
	}

	/**
	 * The session is shutting down: from now on nothing is sent, so no notice
	 * reaches a closing session, while completions still queue for
	 * {@link takePending} to hand to the session's spool. Not undone: shutdown
	 * ends with {@link dispose}.
	 */
	hold(): void {
		this.held = true;
		this.stopTimer();
	}

	dispose(): void {
		this.hold();
		this.items = [];
	}

	private stopTimer(): void {
		this.timer?.cancel();
		this.timer = undefined;
		this.checking = false;
	}

	private running(): boolean | undefined {
		try {
			return this.parentRunning();
		} catch {
			// Disposal can invalidate the context without a shutdown event.
			this.hold();
			return undefined;
		}
	}

	/** Prompt preparation can end silently. Only restore the idle hold, never send from this check. */
	private watch(): void {
		this.checking = true;
		this.timer = this.clock.setInterval(() => {
			if (this.running() === false) this.onAgentEnd();
		}, NOTIFICATION_HOLD_MS);
		this.timer.unref?.();
	}

	/** Not reset by later items: the first completion is never pushed back. */
	private arm(): void {
		if (this.held) return;
		this.timer ??= this.clock.setTimeout(() => {
			this.timer = undefined;
			this.flush(false);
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

	private flush(atTurnEnd: boolean): void {
		if (this.held || !this.items.length) return;
		const running = this.running();
		if (running === undefined) return;
		if (running && !atTurnEnd) {
			this.watch();
			return;
		}
		const message = this.takePending()!;
		// Never retry a failed send: it may already have queued the message.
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
	const toolCallIds = Object.assign({}, ...messages.map((m) => m.toolCallIds ?? {})) as Record<
		string,
		string | undefined
	>;
	return {
		content: `${messages.length} background tasks finished.\n\n${messages.map((m) => m.content).join("\n\n")}`,
		details: { ...first!, others: rest },
		...(delivered.length > 0 ? { delivered } : {}),
		...(noticed.length > 0 ? { noticed } : {}),
		...(Object.keys(toolCallIds).length > 0 ? { toolCallIds } : {}),
	};
}

/**
 * Notify `session-kit` of each completed subagent via `pi-harness:wakeup:v1:enqueue` (notify-only:
 * omits `handled` so `CompletionOutbox` retains `deliverAs: "steer"` and `subagent-notification`
 * rendering while `session-kit` cancels matching `schedule({ timerCondition })` timers for every
 * completed agent, including combined `others` siblings).
 */
export function tryForwardWakeup(
	emit: (channel: string, payload: unknown) => void,
	message: OutboxMessage,
	sessionId: string,
	timestamp: number,
): void {
	const agents = [message.details, ...(message.details.others ?? [])];
	for (const agent of agents) {
		const notice: WakeupNotice = {
			version: 1,
			sessionId,
			senderId: agent.id,
			kind: "subagent",
			priority: agent.status === "error" || agent.status === "aborted" ? "high" : "normal",
			timestamp,
			content: message.content,
		};
		emit(WAKEUP_ENQUEUE_EVENT, { notice });
	}
}

/**
 * Which background subagents a goal must wait for, from the `subagents:*` events pi-subagents
 * emits on `pi.events` (see `~/code/pi-subagents/src/index.ts`).
 *
 * - `running`: between `created`/`started` and `completed`/`failed`.
 * - `unannounced`: a background agent finished but its completion notice has not been delivered.
 *   A queued stop before `started` has no notice and is not held here.
 *   pi-subagents queues notices in an outbox and flushes them at `agent_end`, i.e. AFTER the
 *   settle boundary, so a nudge sent at settle would run a turn in front of the notice.
 *
 * A nudge is skipped while either set is non-empty, so the notice (a `followUp` that triggers a
 * turn) is delivered first and the goal nudges at the following settle.
 */

export interface EventBus {
	on(event: string, handler: (data: unknown) => void): () => void;
}

function idOf(data: unknown): string | undefined {
	const id = (data as { id?: unknown } | null)?.id;
	return typeof id === "string" ? id : undefined;
}

export class SubagentTracker {
	private readonly running = new Set<string>();
	private readonly started = new Set<string>();
	private readonly unannounced = new Set<string>();
	private readonly background = new Set<string>();
	private detach: (() => void)[] = [];

	/** Called when the last running agent finishes, e.g. to re-arm the wake timer. */
	constructor(private readonly onIdle: () => void = () => {}) {}

	attach(events: EventBus): void {
		this.detach.push(
			events.on("subagents:created", (data) => {
				const id = idOf(data);
				if (!id) return;
				this.running.add(id);
				if ((data as { isBackground?: unknown }).isBackground === true) this.background.add(id);
			}),
			events.on("subagents:started", (data) => {
				const id = idOf(data);
				if (id) {
					this.running.add(id);
					this.started.add(id);
				}
			}),
			events.on("subagents:completed", (data) => this.finish(idOf(data))),
			events.on("subagents:failed", (data) =>
				this.finish(idOf(data), (data as { status?: unknown } | null)?.status === "stopped"),
			),
		);
	}

	private finish(id: string | undefined, stopped = false): void {
		if (!id) return;
		this.running.delete(id);
		const started = this.started.delete(id);
		if (this.background.delete(id) && (!stopped || started)) this.unannounced.add(id);
		if (this.running.size === 0) this.onIdle();
	}

	/** The notices were delivered (or the results fetched): nothing is waiting to be announced. */
	announced(): void {
		this.unannounced.clear();
	}

	/** Background agents that finished and whose completion notice has not been seen yet. */
	awaitingNotice(): number {
		return this.unannounced.size;
	}

	busy(): number {
		return this.running.size + this.unannounced.size;
	}

	runningCount(): number {
		return this.running.size;
	}

	/** Drop every subscription and id (session shutdown). */
	dispose(): void {
		for (const off of this.detach) off();
		this.detach = [];
		this.running.clear();
		this.started.clear();
		this.unannounced.clear();
		this.background.clear();
	}
}

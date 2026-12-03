/**
 * background-wake.ts — deliver a subagent's own background children to that subagent (#1490).
 *
 * A top-level session learns that a background agent finished through the completion outbox,
 * which sends a message that starts the session's next turn. A subagent has no such loop: its
 * run is one awaited `session.prompt`, and the session is settled the moment that returns. So
 * the runner drains this wake after every prompt instead. While the subagent still owns a
 * running or queued background child, the run does not settle: it waits for the next child to
 * finish and prompts the subagent with that child's result, exactly as the top-level session
 * is woken by a completion notice. The run settles only once nothing it started in the
 * background is outstanding, and a stop, turn cap or failure of the subagent settles it at
 * once, which cancels whatever is still outstanding (`AgentManager.abortOwnedChildren`).
 */

import { abortable } from "./abortable.ts";
import type { AgentRecord } from "./types.ts";

/** How often a waiting run re-reads its children when no settle promise is in reach. */
const DEFAULT_POLL_MS = 1_000;

/** Leads every wake prompt, so the transcript tells a wake from a user turn. */
export const BACKGROUND_WAKE_HEADER = "[Background agent notification]";

/** What a runner drains between prompts. */
export interface BackgroundWake {
	/**
	 * The next wake prompt: immediately when an owned background child has settled unread, after
	 * the next settle when some are still running or queued, and `undefined` when nothing is
	 * outstanding or `signal` aborts. Each settled child is delivered once and marked read.
	 */
	next(signal?: AbortSignal): Promise<string | undefined>;
}

/** The records a wake reads; `AgentManager` satisfies it. */
export interface BackgroundWakeSource {
	records(): Iterable<AgentRecord>;
}

export interface BackgroundWakeOptions {
	/** Renders one settled child's outcome; the nested `get_subagent_result` wording. */
	format: (record: AgentRecord) => string;
	/** Clock for `consumedAt`. */
	now?: () => number;
	/** Fallback re-read interval while waiting; tests shorten it. */
	pollMs?: number;
}

/** Mark `record`'s result read by its parent, as handing over the whole result does. */
export function markRead(record: Pick<AgentRecord, "resultConsumed" | "consumedAt">, now = Date.now()): void {
	record.resultConsumed = true;
	record.consumedAt = now;
}

function isPending(record: AgentRecord): boolean {
	return record.status === "running" || record.status === "queued";
}

/**
 * Background children `parentId` started itself, excluding workflow agents, which report to
 * their workflow. A child resumed in the foreground stays background-owned until it settles.
 */
export function ownedBackgroundChildren(source: BackgroundWakeSource, parentId: string): AgentRecord[] {
	return [...source.records()].filter(
		(record) => record.parentAgentId === parentId && record.workflowId === undefined && record.isBackground === true,
	);
}

/** One wake prompt for every child in `settled`, in settle order. */
export function formatBackgroundWake(settled: readonly AgentRecord[], format: (record: AgentRecord) => string): string {
	// Every settle stamps `completedAt`; a missing one sorts first rather than throwing the order off.
	const sorted = settled
		.map((record) => ({ record, at: record.completedAt ?? 0 }))
		.sort((a, b) => a.at - b.at)
		.map(({ record }) => record);
	const blocks = sorted.map((record) =>
		[
			`Agent ID: ${record.id}`,
			`Type: ${record.type}`,
			`Description: ${record.description}`,
			`Status: ${record.status}`,
			...(record.outputFile ? [`Output file: ${record.outputFile}`] : []),
			"",
			format(record),
		].join("\n"),
	);
	return (
		`${BACKGROUND_WAKE_HEADER} ${sorted.length} background agent(s) you started finished. ` +
		"This is new input, not a progress report: act on it, then continue your task. " +
		"Your run ends only when you answer with no background agent of yours still running.\n\n" +
		blocks.join("\n\n---\n\n")
	);
}

/** Wait for any of `pending` to change state, `pollMs` at most, or until `signal` aborts. */
async function untilAnySettles(pending: readonly AgentRecord[], pollMs: number, signal?: AbortSignal): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const tick = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, pollMs);
		timer.unref?.();
	});
	// A queued record has no run promise yet; its gate resolves on every way out of the queue.
	const settles = pending.flatMap((record) => {
		const gate = record.status === "queued" ? record.startGate : record.promise;
		return gate ? [gate.then(noop, noop)] : [];
	});
	try {
		await abortable(Promise.race([tick, ...settles]), signal);
	} finally {
		clearTimeout(timer);
	}
}

function noop(): void {}

/** The wake for `parentId`'s background children in `source`. */
export function createBackgroundWake(
	source: BackgroundWakeSource,
	parentId: string,
	options: BackgroundWakeOptions,
): BackgroundWake {
	const now = options.now ?? Date.now;
	const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
	return {
		async next(signal) {
			while (signal?.aborted !== true) {
				const owned = ownedBackgroundChildren(source, parentId);
				const settled = owned.filter((record) => !isPending(record) && record.resultConsumed !== true);
				if (settled.length > 0) {
					// The whole result reaches the parent, as `get_subagent_result` would hand it over.
					for (const record of settled) markRead(record, now());
					return formatBackgroundWake(settled, options.format);
				}
				const pending = owned.filter(isPending);
				if (pending.length === 0) return undefined;
				try {
					await untilAnySettles(pending, pollMs, signal);
				} catch {
					return undefined;
				}
			}
			return undefined;
		},
	};
}

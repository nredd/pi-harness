/**
 * child-shutdown.ts — Teardown shared by the manager and the runner for a session
 * whose extensions were bound with `bindExtensions`.
 */

import type { AgentSession } from "@earendil-works/pi-coding-agent";

/** Upper bound on the `session_shutdown` emit before disposal proceeds anyway. */
const CHILD_SHUTDOWN_TIMEOUT_MS = 3_000;

/**
 * Close the extension lifecycle `runAgent` opened with `bindExtensions`, then dispose.
 *
 * `AgentSession.dispose()` only calls `ExtensionRunner.invalidate()` — pi emits the event
 * itself in `AgentSessionRuntime.dispose()` beforehand, and this is the one place that binds
 * extensions onto a session without going through that path. Without the emit, everything an
 * extension armed in `session_start` leaks once per spawn, and its next tick throws
 * `assertActive()` from a bare timer callback — an uncaughtException that kills pi (#242).
 */
export async function shutdownChildSession(session: AgentSession | undefined): Promise<void> {
	let deadline: ReturnType<typeof setTimeout> | undefined;
	try {
		const runner = session?.extensionRunner;
		// Optional all the way down: on a pi without the getter, or a stubbed session from a
		// partial `onSessionCreated`, skip the emit — the same degrade as before this fix.
		if (runner?.hasHandlers?.("session_shutdown")) {
			// Raced, not awaited outright. `emit` runs every handler serially with no timeout of
			// its own, and dispose() is reached from pi's own `session_shutdown` with the TUI
			// already torn down — one hung handler would leave a dead terminal.
			await Promise.race([
				runner.emit({ type: "session_shutdown", reason: "quit" }),
				new Promise<void>((resolve) => {
					deadline = setTimeout(resolve, CHILD_SHUTDOWN_TIMEOUT_MS);
					deadline.unref();
				}),
			]);
		}
	} catch {
		/* a partial session must degrade, not take the teardown down with it */
	} finally {
		// Promise.race does not cancel its loser, even when a handler rejects.
		if (deadline !== undefined) clearTimeout(deadline);
	}
	// Always, even on timeout: disposal is what this function ultimately exists to do.
	try {
		await session?.dispose?.();
	} catch {
		/* ignore */
	}
}

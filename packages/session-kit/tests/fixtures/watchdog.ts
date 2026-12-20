/** Shared helpers for the orchestrator watchdog suites (runtime and real-yield-boundary). */
import type { FakeClock } from "@nredd/pi-test-lib/clock";
import { fauxAssistantMessage, fauxToolCall, getMessageText, type Harness } from "@nredd/pi-test-lib/harness";
import { vi } from "vitest";
import type { Reconciliation } from "../../src/watchdog/state.ts";

export type Notify = ReturnType<typeof vi.fn<(message: string, type?: "error" | "info" | "warning") => void>>;

/** A recording `ctx.ui.notify` for the test UI context. */
export function notifyMock(): Notify {
	return vi.fn<(message: string, type?: "error" | "info" | "warning") => void>();
}

/** Advance the fake clock, let timer-started turns run, and wait for the session to settle. */
export async function advance(harness: Pick<Harness, "session"> | undefined, clock: FakeClock, ms = 4_000) {
	clock.advance(ms);
	for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
	await harness?.session.waitForIdle();
}

/** Two faux responses: read `status`, then send the `reconcile` arguments it returned plus a `result`. */
export function reconcileTurn(result: Reconciliation) {
	return [
		fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { action: "status" })], { stopReason: "toolUse" }),
		(ctx: { messages: readonly { role: string; toolName?: string }[] }) => {
			const message = ctx.messages
				.filter((m) => m.role === "toolResult" && m.toolName === "orchestrator_checkpoint")
				.at(-1);
			const { reconcile } = JSON.parse(getMessageText(message as never)) as {
				reconcile: { action: "reconcile"; assignment: string; epoch: number };
			};
			return fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { ...reconcile, result })], {
				stopReason: "toolUse",
			});
		},
	];
}

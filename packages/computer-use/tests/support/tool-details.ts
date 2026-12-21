import assert from "node:assert/strict";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { executeAct } from "../../src/bridge.ts";

type ActDetails = Awaited<ReturnType<typeof executeAct>>["details"];

/** The window-scoped details of a tool result: the shape that carries a `capture` and an `execution`. */
export type DesktopDetails = Extract<ActDetails, { capture: unknown }>;
/** The terminal `act_ui` details returned when the target closed or the follow-up look failed. */
export type TerminalDetails = Extract<
	ActDetails,
	{ tool: "act_ui"; status: "target_closed" | "post_action_observation_failed" }
>;
/** Details of an observation: a desktop window or a browser page. */
export type ObservationDetails = Exclude<ActDetails, TerminalDetails>;

/**
 * Narrow a tool result to its window-scoped details.
 * @param result Any tool result.
 * @returns The `details`, asserted to carry a `capture`.
 */
export function desktopDetails(result: AgentToolResult<unknown>): DesktopDetails {
	const details = result.details as ActDetails;
	assert.ok(details && "capture" in details, "expected window-scoped details with a capture");
	return details as DesktopDetails;
}

/**
 * Narrow a tool result to the terminal `act_ui` details.
 * @param result Any tool result.
 * @returns The `details`, asserted to carry a terminal `status`.
 */
export function terminalDetails(result: AgentToolResult<unknown>): TerminalDetails {
	const details = result.details as ActDetails;
	assert.ok(
		details && "status" in details && details.status !== undefined && details.status !== "ok",
		"expected terminal act_ui details",
	);
	return details as TerminalDetails;
}

/**
 * Narrow a tool result to an observation's details (desktop window or browser page).
 * @param result Any tool result.
 * @returns The `details`, asserted to carry a `view`.
 */
export function observationDetails(result: AgentToolResult<unknown>): ObservationDetails {
	const details = result.details as ActDetails;
	assert.ok(details && "view" in details, "expected observation details with a view");
	return details as ObservationDetails;
}

/**
 * The text of a tool result's first content block.
 * @param result Any tool result.
 * @returns The block's text.
 */
export function firstText(result: AgentToolResult<unknown>): string {
	const block = result.content[0];
	assert.ok(block?.type === "text", "expected a text content block");
	return block.text;
}

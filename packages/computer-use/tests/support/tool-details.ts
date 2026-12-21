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
 * @returns The `details`, typed as the window-scoped shape; the test asserts the fields it reads.
 */
export function desktopDetails(result: AgentToolResult<unknown>): DesktopDetails {
	const details = result.details as ActDetails;
	assert.ok(details, "expected tool result details");
	return details as DesktopDetails;
}

/**
 * Narrow a tool result to the terminal `act_ui` details.
 * @param result Any tool result.
 * @returns The `details`, typed as the terminal shape; the test asserts the fields it reads.
 */
export function terminalDetails(result: AgentToolResult<unknown>): TerminalDetails {
	const details = result.details as ActDetails;
	assert.ok(details, "expected tool result details");
	return details as TerminalDetails;
}

/**
 * Narrow a tool result to an observation's details (desktop window or browser page).
 * @param result Any tool result.
 * @returns The `details`, typed as the observation shape; the test asserts the fields it reads.
 */
export function observationDetails(result: AgentToolResult<unknown>): ObservationDetails {
	const details = result.details as ActDetails;
	assert.ok(details, "expected tool result details");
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

/**
 * The text of a content block, or an empty string for an image or a missing block.
 * @param block A content block.
 * @returns The block's text.
 */
export function textOf(block: AgentToolResult<unknown>["content"][number] | undefined): string {
	return block?.type === "text" ? block.text : "";
}

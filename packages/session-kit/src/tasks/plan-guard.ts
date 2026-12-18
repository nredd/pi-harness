/**
 * Plan Mode admission helpers for `bash` and `manage_task`.
 *
 * Queries `pi-plan-mode:state-query` synchronously. Zero listeners means Plan Mode is not active
 * and every call is admitted cleanly (so standalone package tests never require `@nredd/pi-plan-mode`).
 */

import type { ExtensionAPI, ExtensionContext, ToolInfo } from "@earendil-works/pi-coding-agent";
import { PLAN_MODE_STATE_QUERY_EVENT } from "../contracts.ts";
import { planModeActive } from "../shared.ts";

/** Policy evaluator callback returned by `pi-plan-mode:state-query` when Plan Mode is active. */
export type PlanModeEvaluator = (call: {
	toolName: string;
	input: unknown;
	cwd: string;
	tool: ToolInfo | undefined;
}) => string | undefined;

/** Live state snapshot returned by `pi-plan-mode:state-query`. */
export interface PlanModeQueryState {
	version: 1;
	active: boolean;
	sessionId?: string;
	evaluate?: PlanModeEvaluator;
}

/** Query Plan Mode live state via `pi-plan-mode:state-query`. Returns `undefined` when no listener answers. */
export function queryPlanModeState(pi: Pick<ExtensionAPI, "events">): PlanModeQueryState | undefined {
	let answer: PlanModeQueryState | undefined;
	pi.events.emit(PLAN_MODE_STATE_QUERY_EVENT, {
		version: 1,
		reply: (state: unknown) => {
			if (typeof state === "object" && state !== null && (state as { version?: unknown }).version === 1) {
				const s = state as { active?: unknown; sessionId?: unknown; evaluate?: unknown };
				if (typeof s.active === "boolean") {
					answer = {
						version: 1,
						active: s.active,
						sessionId: typeof s.sessionId === "string" ? s.sessionId : undefined,
						evaluate: typeof s.evaluate === "function" ? (s.evaluate as PlanModeEvaluator) : undefined,
					};
				}
			}
		},
	});
	return answer;
}

/** Whether Plan Mode is currently active (prefers live `pi-plan-mode:state-query`, falls back to session entries). */
export function isPlanModeActiveLive(pi: Pick<ExtensionAPI, "events">, ctx: ExtensionContext): boolean {
	const live = queryPlanModeState(pi);
	if (live !== undefined) return live.active;
	return planModeActive(ctx);
}

/**
 * Check whether `bash` is admitted under Plan Mode.
 * Returns an error reason string when refused, or `undefined` when allowed.
 */
export function checkPlanModeBash(
	pi: Pick<ExtensionAPI, "events">,
	command: string,
	cwd: string,
	options: { isDaemon?: boolean; pty?: boolean },
	tool: ToolInfo | undefined,
): string | undefined {
	const state = queryPlanModeState(pi);
	if (!state?.active) return undefined;
	if (options.isDaemon) return "Plan mode refuses bash with isDaemon: true.";
	if (options.pty) return "Plan mode refuses bash with pty: true.";
	if (!state.evaluate) return "Plan mode is active and did not provide a bash command evaluator.";
	return state.evaluate({ toolName: "bash", input: { command }, cwd, tool });
}

/**
 * Check whether a `manage_task` action is admitted under Plan Mode.
 * Allows read-only actions (`list`, `status`); refuses mutating actions (`send_input`, `kill`).
 */
export function checkPlanModeManageTask(
	pi: Pick<ExtensionAPI, "events">,
	ctx: ExtensionContext,
	action: "list" | "status" | "send_input" | "kill",
): string | undefined {
	if (action === "list" || action === "status") return undefined;
	if (!isPlanModeActiveLive(pi, ctx)) return undefined;
	return `Plan mode refuses manage_task action "${action}" (only "list" and "status" are allowed).`;
}

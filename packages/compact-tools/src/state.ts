import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import type { ToolRenderContext } from "./render/context.ts";

/** Per-row mutable rendering state stored on Pi's tool render context. */
export interface RowState {
	hasResult: boolean;
	isError: boolean;
	/**
	 * The last result the host handed over is still streaming. `hasResult` alone
	 * means "a result arrived", not "the call finished": a streaming tool reports
	 * partial results, and treating those as settled hides running state and
	 * freezes a group's duration on the first chunk.
	 */
	isPartial?: boolean;
	/** Set when `renderCall` painted a settled/updated result in the same render pass. */
	renderedWithResult?: boolean;
	/** Set for static non-repainting `/export` HTML snapshots so live grouping stays untouched. */
	exportSnapshot?: boolean;
	startedAt?: number;
	result?: AgentToolResult<unknown>;
	/** The tool's own components, handed back to it as `lastComponent`. */
	callBase?: Component;
	resultBase?: Component;
	/** The first error of a block-row tool's renderer or component, for which it left its run. Never cleared. */
	threw?: { cause: unknown };
	/** This block-row component threw. Pi cannot catch that, so its renderer throws from then on. Never cleared. */
	callBroken?: { cause: unknown };
	resultBroken?: { cause: unknown };
}

/** The call reported its final result. */
export function isSettled(state: RowState): boolean {
	return state.hasResult && state.isPartial !== true;
}

const STATE_KEY = "__piCompactTools";

type StateCarrier = Record<string, unknown>;

/** Return or initialize the compact-tools row state attached to `context`. */
export function rowState(context: ToolRenderContext): RowState {
	const carrier = context.state as StateCarrier;
	let state = carrier[STATE_KEY] as RowState | undefined;
	if (!state) {
		state = { hasResult: false, isError: false };
		carrier[STATE_KEY] = state;
	}
	return state;
}

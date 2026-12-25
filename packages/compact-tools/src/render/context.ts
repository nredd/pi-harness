import type { Component } from "@earendil-works/pi-tui";

/**
 * Structural subset of Pi's ToolRenderContext that this extension reads. Keeping it local avoids
 * importing a host-internal module path; component callbacks are always called by Pi itself.
 */
export interface ToolRenderContext {
	cwd: string;
	isPartial: boolean;
	isError: boolean;
	durationMs?: number;
	expanded: boolean;
	outputPad: number;
	/** Stable per chat row; identifies the call across repaints. */
	toolCallId?: string;
	/** False while Pi is still streaming the call's arguments. */
	argsComplete?: boolean;
	/** True once the host knows the call is executing. */
	executionStarted?: boolean;
	state: unknown;
	args?: unknown;
	lastComponent?: Component;
	invalidate?: () => void;
}

/**
 * Draw with `context`, whose `lastComponent` the renderer may read until `draw` returns, then take it
 * back. A component usually keeps the context it was drawn with, and one that kept its predecessor too
 * would hold everything its row has ever drawn.
 */
export function lendLast<C extends { lastComponent?: Component | undefined }, T>(
	context: C,
	draw: (context: C) => T,
): T {
	try {
		return draw(context);
	} finally {
		context.lastComponent = undefined;
	}
}

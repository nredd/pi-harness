import type { Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Box, type Component } from "@earendil-works/pi-tui";
import { indentedRow, type RowTone, rowBackground } from "@nredd/pi-compact-tools/row";

/** Render context Pi hands to a tool's `renderCall` and `renderResult`. */
export type ToolRenderContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];

/**
 * Whether a Plan tool row is a quiet line on the transcript background, like collapsed
 * tool activity. A failed row, an expanded card and an export snapshot keep their look.
 */
export function isQuietPlanRow(expanded: boolean, exportSnapshot: boolean, context?: ToolRenderContext): boolean {
	return context !== undefined && !exportSnapshot && !expanded && !context.isError;
}

/** How a quiet Plan row stands: waiting, settled, or settled with nothing to show for it. */
export type PlanRowTone = Exclude<RowTone, "failed">;

/**
 * Horizontal-only shell for a Plan tool row (`Box(outputPad, 0)`). A quiet row is indented
 * and unpainted; any other row is tinted by its state, except in an export snapshot.
 */
export function planToolRow(
	child: Component,
	options: { quiet: boolean; exportSnapshot: boolean },
	theme?: Theme,
	context?: ToolRenderContext,
): Component {
	const quiet = theme !== undefined && options.quiet;
	const tinted = theme && context && !options.exportSnapshot && !quiet;
	const token = context?.isPartial ? "toolPendingBg" : context?.isError ? "toolErrorBg" : "toolSuccessBg";
	const box = new Box(context?.outputPad ?? 0, 0, tinted ? rowBackground(theme, token) : undefined);
	box.addChild(quiet ? indentedRow(child) : child);
	return box;
}

import type { Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Box, type Component } from "@earendil-works/pi-tui";

/** Render context Pi hands to a tool's `renderCall` and `renderResult`. */
export type ToolRenderContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];

/** Narrower rows give the indent back to the text, as collapsed tool activity does. */
const QUIET_INDENT_MIN_WIDTH = 32;

/**
 * Whether a Plan tool row is a quiet line on the transcript background, like collapsed
 * tool activity. A failed row, an expanded card and an export snapshot keep their look.
 */
export function isQuietPlanRow(expanded: boolean, exportSnapshot: boolean, context?: ToolRenderContext): boolean {
	return context !== undefined && !exportSnapshot && !expanded && !context.isError;
}

/** How a quiet Plan row stands: waiting, settled, or settled with nothing to show for it. */
export type PlanRowTone = "live" | "done" | "idle";

/**
 * The status bullet that leads a quiet Plan row, in the shapes and colors of collapsed tool
 * activity: `○` muted while waiting, `●` in the success color once settled, dim when cancelled.
 */
export function planRowBullet(theme: Theme, tone: PlanRowTone): string {
	if (tone === "live") return theme.fg("muted", "\u25cb");
	return theme.fg(tone === "done" ? "success" : "dim", "\u25cf");
}

/**
 * Painter for the tint of a row that keeps its block. Truncation resets every style on
 * both sides of its ellipsis, so the tint is restored after each reset.
 */
function rowPaint(theme: Theme, context: ToolRenderContext): (text: string) => string {
	const token = context.isPartial ? "toolPendingBg" : context.isError ? "toolErrorBg" : "toolSuccessBg";
	return (text: string) =>
		theme.bg(
			token,
			text.replaceAll("\u001b[0m", (reset) => reset + theme.getBgAnsi(token)),
		);
}

/** Two columns inside the row padding, so the arrow sits where collapsed tool activity puts it. */
function quietIndent(child: Component): Component {
	return {
		render: (width: number) => {
			const indent = width >= QUIET_INDENT_MIN_WIDTH ? "  " : "";
			return child.render(width - indent.length).map((line) => indent + line);
		},
		invalidate: () => child.invalidate(),
	};
}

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
	const box = new Box(context?.outputPad ?? 0, 0, tinted ? rowPaint(theme, context) : undefined);
	box.addChild(quiet ? quietIndent(child) : child);
	return box;
}

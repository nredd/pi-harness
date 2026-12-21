import type { Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Box, type Component } from "@earendil-works/pi-tui";
import { clipRow, indentedRow, type RowTone, rowBullet } from "@nredd/pi-compact-tools/row";

/** Render context Pi hands to a tool's `renderCall` and `renderResult`. */
export type ToolRenderContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];

/**
 * Whether a Plan tool row is a quiet line on the transcript background, like collapsed
 * tool activity. A failed row, an expanded card and an export snapshot keep their look.
 */
export function isQuietPlanRow(
	expanded: boolean,
	exportSnapshot: boolean,
	context?: { isError?: boolean },
): boolean {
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
	const box = new Box(context?.outputPad ?? 0, 0, tinted ? (text) => theme.bg(token, text) : undefined);
	box.addChild(quiet ? indentedRow(child) : child);
	return box;
}

/** One row that reads its text on every render and clips it to the width. */
export function singleLineComponent(line: () => string): Component {
	return {
		render: (width: number) => [clipRow(line(), Math.max(1, width), "...")],
		invalidate() {},
	};
}

/** The state one Plan tool keeps under `key` between a row's call and result renders, made on first use. */
export function planRowState<State extends object>(key: symbol, context?: ToolRenderContext): State | undefined {
	if (!context?.state) return undefined;
	const bag = context.state as Record<symbol, State | undefined>;
	let state = bag[key];
	if (!state) {
		state = {} as State;
		bag[key] = state;
	}
	return state;
}

/**
 * Header of a Plan row. Quiet (`quiet` and a theme): `<bullet> <label> · <detail>`, muted like
 * collapsed tool activity with the detail as its one accent; a row without an outcome (`idle`)
 * has no accent, and an empty detail leaves the label alone. Otherwise `<glyph> <label> · <detail>`,
 * plain without a theme.
 */
export function planRowHeader(
	label: string,
	detail: string,
	expanded: boolean,
	theme?: Theme,
	quiet?: PlanRowTone,
): string {
	const glyph = expanded ? "\u25be" : "\u25b8";
	if (!theme) return `${glyph} ${label}${detail ? ` \u00b7 ${detail}` : ""}`;
	if (quiet) {
		const bullet = rowBullet(theme, quiet);
		if (!detail) return `${bullet} ${theme.fg("muted", label)}`;
		return `${bullet} ${theme.fg("muted", `${label} \u00b7 `)}${theme.fg(quiet === "idle" ? "muted" : "accent", detail)}`;
	}
	const arrow = expanded ? theme.fg("accent", glyph) : theme.fg("dim", glyph);
	const title = theme.fg("toolTitle", theme.bold(label));
	if (!detail) return `${arrow} ${title}`;
	return `${arrow} ${title}${theme.fg("muted", " \u00b7 ")}${theme.fg("toolOutput", detail)}`;
}

/** A row that draws nothing, for a result whose call header already shows it. */
export const EMPTY_COMPONENT: Component = { render: () => [], invalidate() {} };

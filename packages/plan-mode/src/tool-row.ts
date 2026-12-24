import type { Theme, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Box, type Component } from "@earendil-works/pi-tui";
import { clipRow, failureMark, indentedRow, type RowTone, rowBullet } from "@nredd/pi-compact-tools/row";

/** Render context Pi hands to a tool's `renderCall` and `renderResult`. */
export type ToolRenderContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];

/**
 * Whether a Plan tool row is a quiet line, like collapsed tool activity. A failed row,
 * an expanded card and an export snapshot are not.
 */
export function isQuietPlanRow(expanded: boolean, exportSnapshot: boolean, context?: { isError?: boolean }): boolean {
	return context !== undefined && !exportSnapshot && !expanded && !context.isError;
}

/** The tone of a Plan row that failed and shows collapsed in a transcript, else undefined. */
export function failedPlanTone(expanded: boolean, exportSnapshot: boolean, context?: { isError?: boolean }) {
	return context?.isError && !expanded && !exportSnapshot ? ("failed" as const) : undefined;
}

/** A one-line result drawn without its call header: marked and in the error color when it failed. */
export function planResultLine(line: string, theme?: Theme, failed?: "failed"): string {
	return failed && theme ? `${failureMark(theme)} ${theme.fg("error", line)}` : line;
}

/**
 * Horizontal-only shell for a Plan tool row (`Box(outputPad, 0)`). A collapsed row is indented
 * and unpainted, failed or not; an expanded card is tinted by its state. An export snapshot is neither.
 */
export function planToolRow(
	child: Component,
	options: { expanded: boolean; exportSnapshot: boolean },
	theme?: Theme,
	context?: ToolRenderContext,
): Component {
	const inTranscript = theme !== undefined && context !== undefined && !options.exportSnapshot;
	const tinted = inTranscript && options.expanded;
	const token = context?.isPartial ? "toolPendingBg" : context?.isError ? "toolErrorBg" : "toolSuccessBg";
	const box = new Box(context?.outputPad ?? 0, 0, tinted ? (text) => theme.bg(token, text) : undefined);
	box.addChild(inTranscript && !options.expanded ? indentedRow(child) : child);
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
 * Header of a Plan row. Quiet (a `tone` other than `failed`, and a theme): `<bullet> <label> · <detail>`, muted like
 * collapsed tool activity with the detail as its one accent; a row without an outcome (`idle`)
 * has no accent, and an empty detail leaves the label alone. A collapsed `failed` row leads with
 * `✗` and its detail is error text. Otherwise `<glyph> <label> · <detail>`, plain without a theme.
 */
export function planRowHeader(label: string, detail: string, expanded: boolean, theme?: Theme, tone?: RowTone): string {
	const glyph = expanded ? "\u25be" : "\u25b8";
	if (!theme) return `${glyph} ${label}${detail ? ` \u00b7 ${detail}` : ""}`;
	if (tone && tone !== "failed") {
		const bullet = rowBullet(theme, tone);
		if (!detail) return `${bullet} ${theme.fg("muted", label)}`;
		return `${bullet} ${theme.fg("muted", `${label} \u00b7 `)}${theme.fg(tone === "idle" ? "muted" : "accent", detail)}`;
	}
	const failed = tone === "failed";
	const arrow = failed ? failureMark(theme) : expanded ? theme.fg("accent", glyph) : theme.fg("dim", glyph);
	const title = theme.fg("toolTitle", theme.bold(label));
	if (!detail) return `${arrow} ${title}`;
	return `${arrow} ${title}${theme.fg("muted", " \u00b7 ")}${theme.fg(failed ? "error" : "toolOutput", detail)}`;
}

/** A row that draws nothing, for a result whose call header already shows it. */
export const EMPTY_COMPONENT: Component = { render: () => [], invalidate() {} };

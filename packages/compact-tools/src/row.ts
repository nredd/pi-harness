/**
 * The look of a quiet transcript row, shared with the packages that draw their own tool rows.
 * This is the only module other packages may import, as `@nredd/pi-compact-tools/row`.
 * It must not import any other module of this package: consumers bundle this file alone.
 * Nothing here reads the escape sequences stock Pi writes: rows are measured and cut through its public width utilities.
 */
import type { Component } from "@earendil-works/pi-tui";
import { getOsc8LinkAtColumn, sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";

/** Narrower rows give the indent back to the text. */
const INDENT_MIN_WIDTH = 32;

/** How a row stands: still working, settled, failed, or without an outcome to show. */
export type RowTone = "live" | "done" | "failed" | "idle";

/** The one theme call a bullet needs, so any theme with these colors fits. */
export interface RowInk {
	fg(color: "muted" | "success" | "error" | "dim", text: string): string;
}

/** The status bullet that leads a quiet row. It is the only colored cell of one. */
export function rowBullet(theme: RowInk, tone: RowTone): string {
	if (tone === "live") return theme.fg("muted", "○");
	return theme.fg(tone === "done" ? "success" : tone === "failed" ? "error" : "dim", "●");
}

/** The indent of a quiet row inside its padding, so every status bullet shares one column. */
export function rowIndent(width: number): string {
	return width >= INDENT_MIN_WIDTH ? "  " : "";
}

/** `child` behind the quiet indent, rendered at the width that is left. */
export function indentedRow(child: Component): Component {
	return {
		render: (width: number) => {
			const indent = rowIndent(width);
			return child.render(width - indent.length).map((line) => indent + line);
		},
		invalidate: () => child.invalidate(),
	};
}

/**
 * Ends every text style a cut can leave open. Unlike the full reset stock truncation writes,
 * it leaves the background alone, so a clipped row keeps its block through the right edge.
 */
const PLAIN_TEXT = "\u001b[22;23;24;25;27;28;29;39m";
/** Ends a hyperlink that a cut left open. */
const LINK_END = "\u001b]8;;\u001b\\";

/**
 * Fit styled `text` into `width` columns, ending in `ellipsis` when it is cut. The ellipsis and
 * anything written after it start in plain text on whatever background the row already has.
 * `pad` fills the row to `width` with spaces.
 */
export function clipRow(text: string, width: number, ellipsis = "…", pad = false): string {
	if (width <= 0) return "";
	const textWidth = visibleWidth(text);
	if (textWidth <= width) return pad ? text + " ".repeat(width - textWidth) : text;
	const room = width - visibleWidth(ellipsis);
	const kept = sliceByColumn(text, 0, room, true);
	const keptWidth = visibleWidth(kept);
	const link = keptWidth > 0 && getOsc8LinkAtColumn(text, keptWidth - 1) ? LINK_END : "";
	const end = room < 0 ? sliceByColumn(ellipsis, 0, width, true) : ellipsis;
	const clipped = `${kept}${PLAIN_TEXT}${link}${end}`;
	return pad ? clipped + " ".repeat(width - keptWidth - visibleWidth(end)) : clipped;
}

/** The part of a `renderCall` context that tells an export snapshot from a live row. */
export interface SnapshotContext {
	executionStarted?: boolean;
	argsComplete?: boolean;
	isPartial?: boolean;
	lastComponent?: unknown;
}

/**
 * Whether stock Pi is rendering this call for `/export` instead of the live transcript.
 * The exporter renders each saved call once, as started with complete arguments and no result,
 * and passes no earlier component. A live row is first rendered before it starts and keeps its
 * component from then on. Ask only in `renderCall`: the first streamed result of a live row
 * carries the same flags, and the exporter renders results under another context. A caller
 * that needs the answer there records it in the row state.
 */
export function isExportCall(context: SnapshotContext | undefined): boolean {
	return Boolean(context?.executionStarted && context.argsComplete && context.isPartial && !context.lastComponent);
}

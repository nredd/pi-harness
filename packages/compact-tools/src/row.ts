/**
 * The look of a quiet transcript row, shared with the packages that draw their own tool rows.
 * This is the only module other packages may import, as `@nredd/pi-compact-tools/row`.
 * It must not import any other module of this package: consumers bundle this file alone.
 */
import type { Component } from "@earendil-works/pi-tui";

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

/** A theme that can tint a row with the background `Token`. */
export interface RowTint<Token extends string> {
	bg(token: Token, text: string): string;
	getBgAnsi(token: Token): string;
}

/**
 * Painter for the background of a row that keeps its block. Truncation writes a full ANSI
 * reset on both sides of its ellipsis, so the tint is restored after each one and reaches the right edge.
 */
export function rowBackground<Token extends string>(theme: RowTint<Token>, token: Token): (text: string) => string {
	return (text) =>
		theme.bg(
			token,
			text.replaceAll("\u001b[0m", (reset) => reset + theme.getBgAnsi(token)),
		);
}

import type { Component } from "@earendil-works/pi-tui";
import { truncateToWidth } from "@earendil-works/pi-tui";

/** Callback that produces unframed lines for a given inner column width. */
export type LineBuilder = (width: number) => string[];
/** Callback that paints a single line with row background styling. */
export type Painter = (text: string) => string;

/**
 * One or more already-themed lines, painted with the row background and indented by outputPad.
 * This component is intentionally uncached: it reads the shared RowState on every render so a
 * result arriving between renderCall and render() is reflected immediately.
 */
export class CompactLines implements Component {
	private readonly build: LineBuilder;
	private readonly paint: Painter;
	private readonly pad: number;

	constructor(build: LineBuilder, paint: Painter, pad = 0) {
		this.build = build;
		this.paint = paint;
		this.pad = pad;
	}

	render(width: number): readonly string[] {
		const innerWidth = Math.max(1, width - this.pad * 2);
		const prefix = " ".repeat(Math.max(0, this.pad));
		const lines: string[] = [];
		for (const line of this.build(innerWidth)) {
			const content = `${prefix}${truncateToWidth(line, innerWidth, "…", true)}`;
			lines.push(this.paint(truncateToWidth(content, width, "…", true)));
		}
		return lines;
	}

	invalidate(): void {}
}

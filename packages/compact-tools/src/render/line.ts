import type { Theme, ThemeBg } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { truncateToWidth } from "@earendil-works/pi-tui";

/** Narrower rows give the indent back to the text. */
const ACTIVITY_INDENT_MIN_WIDTH = 32;

/** How a row stands: settled, still working, failed, or restored without a result. */
export type ActivityTone = "done" | "live" | "failed" | "idle";

/** The status bullet that leads an activity row. It is the only coloured cell of a quiet one. */
export function activityBullet(theme: Theme, tone: ActivityTone): string {
	if (tone === "live") return theme.fg("muted", "○");
	if (tone === "failed") return theme.fg("error", "●");
	return theme.fg(tone === "done" ? "success" : "dim", "●");
}

/** Painters for the verbs and the details of an activity sentence. */
export interface ActivityInk {
	/** The bold verb that says what happened. */
	verb(text: string): string;
	/** Counts, targets, separators and times. */
	detail(text: string): string;
}

/** A sentence on the transcript background stays muted. One on a tinted block needs more contrast. */
export function activityInk(theme: Theme, onPage: boolean): ActivityInk {
	return {
		verb: (text) => theme.fg(onPage ? "muted" : "toolTitle", theme.bold(text)),
		detail: (text) => theme.fg(onPage ? "dim" : "muted", text),
	};
}

/**
 * Collapsed activity between messages: a quiet sentence on the transcript
 * background. A single call and the run it grows into share the same indent, so the
 * status bullet stays in one column. `title` fits and paints itself for the width it is given.
 */
export function activityLine(width: number, title: (available: number) => string): string {
	const indent = width >= ACTIVITY_INDENT_MIN_WIDTH ? "  " : "";
	return indent + title(width - indent.length);
}

/** Callback that produces unframed lines for a given inner column width. */
export type LineBuilder = (width: number) => string[];
/** Callback that paints a single line with row background styling. */
export type Painter = (text: string) => string;

/**
 * Paint `text` with the row background. Truncation writes a full ANSI reset on both sides
 * of its ellipsis, so the tint is restored after each one and reaches the right edge.
 */
export function paintBackground(theme: Theme, token: ThemeBg, text: string): string {
	return theme.bg(
		token,
		text.replaceAll("\u001b[0m", (reset) => reset + theme.getBgAnsi(token)),
	);
}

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

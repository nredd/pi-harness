import type { Component, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

/**
 * Host renderers only understand the result shape they were written for. Pi's
 * built-in edit renderer needs `edits[].oldText/newText` and `details.diff`, so a
 * tool with its own argument shape (hash anchors, tags) renders an empty block:
 * the row keeps its title and loses every diff line. The text is still in `content`,
 * so draw the host component first and swap in the plain-text fallback only when
 * the host actually produced no visible rows. Keeping the wrapper means tools
 * that do render themselves pass through untouched.
 */
export class EmptyFallback implements Component {
	private showingFallback = false;
	readonly inner: Component;
	readonly fallback: () => Component;

	constructor(inner: Component, fallback: () => Component) {
		this.inner = inner;
		this.fallback = fallback;
	}

	render(width: number): readonly string[] {
		const lines = this.inner.render(width);
		this.showingFallback = !hasVisibleText(lines);
		return this.showingFallback ? this.fallback().render(width) : lines;
	}

	invalidate(): void {
		this.inner.invalidate?.();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		// Rows belong to the fallback now; the hidden component must not map clicks
		// to its own lines.
		return this.showingFallback ? undefined : this.inner.handleMouse?.(event);
	}
}

/**
 * A tool's component on a row of its own, where Pi calls `render` outside any `try`. One that
 * throws draws nothing in that frame and reports it.
 */
export class Guarded implements Component {
	private readonly inner: Component;
	private readonly draw: (width: number) => readonly string[];
	private readonly onThrow: () => void;
	readonly handleMouse?: (event: TuiMouseEvent) => TuiMouseEventResult | undefined;

	constructor(inner: Component, draw: (width: number) => readonly string[], onThrow: () => void) {
		this.inner = inner;
		this.draw = draw;
		this.onThrow = onThrow;
		if (inner.handleMouse) this.handleMouse = (event) => inner.handleMouse?.(event);
	}

	render(width: number): readonly string[] {
		try {
			return this.draw(width);
		} catch {
			this.onThrow();
			return [];
		}
	}

	invalidate(): void {
		this.inner.invalidate?.();
	}
}

/** Blank rows may still carry background or reset escapes; those are not content. */
function hasVisibleText(lines: readonly string[]): boolean {
	for (const line of lines) {
		if (stripTerminalSequences(line).trim()) return true;
	}
	return false;
}

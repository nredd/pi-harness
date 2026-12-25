import {
	type Component,
	Container,
	stripTerminalSequences,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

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
 * A tool's component on a row of its own, where Pi calls `render` and `invalidate` outside any
 * `try`. A throw there is reported, and one in `render` draws nothing in that frame. A container,
 * so that mouse events, focus and with it the keyboard still reach the tool's component.
 */
export class Guarded extends Container {
	private readonly onThrow: (error: unknown) => void;

	constructor(inner: Component, onThrow: (error: unknown) => void) {
		super();
		this.addChild(inner);
		this.onThrow = onThrow;
	}

	override render(width: number): readonly string[] {
		try {
			return super.render(width);
		} catch (error) {
			this.onThrow(error);
			return [];
		}
	}

	override invalidate(): void {
		try {
			super.invalidate();
		} catch (error) {
			this.onThrow(error);
		}
	}
}

/** Blank rows may still carry background or reset escapes; those are not content. */
function hasVisibleText(lines: readonly string[]): boolean {
	for (const line of lines) {
		if (stripTerminalSequences(line).trim()) return true;
	}
	return false;
}

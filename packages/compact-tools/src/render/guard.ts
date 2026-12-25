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

/** The rows, by their renderer state, with an `invalidate` being passed on. */
const invalidating = new WeakSet<object>();

/**
 * Run `pass`, which hands `invalidate` to a row's tool components, unless one is already under way
 * for that row. A component that repaints its own row from there would otherwise recurse until the
 * stack overflows, and catching the overflow lets the row's other component start over, for longer
 * than Pi can be waited for. Per row and not per component: a redraw of the row makes new ones.
 */
export function onePass(row: object, pass: () => void): void {
	if (invalidating.has(row)) return;
	invalidating.add(row);
	try {
		pass();
	} finally {
		invalidating.delete(row);
	}
}

/**
 * A tool's component on its row, where Pi calls `invalidate` outside any `try`, and from a
 * microtask when this package asks for a repaint: a throw there ends Pi. Caught here rather than
 * around the repaint, since Pi invalidates a row's components before it draws the row again, so a
 * throw would leave the row undrawn. A container, so that mouse events, focus and with it the
 * keyboard still reach the tool's component.
 */
export class GuardedInvalidate extends Container {
	private readonly row: object;

	constructor(inner: Component, row: object) {
		super();
		this.addChild(inner);
		this.row = row;
	}

	/** Dropped: the component stays on its row, which is drawn again with whatever it then renders. */
	protected onThrow(_error: unknown): void {}

	override invalidate(): void {
		onePass(this.row, () => {
			try {
				super.invalidate();
			} catch (error) {
				this.onThrow(error);
			}
		});
	}
}

/**
 * {@link GuardedInvalidate} for a row Pi may draw with its own fallback instead: a throw in
 * `render` is reported too, and draws nothing in that frame.
 */
export class Guarded extends GuardedInvalidate {
	private readonly report: (error: unknown) => void;

	constructor(inner: Component, row: object, report: (error: unknown) => void) {
		super(inner, row);
		this.report = report;
	}

	protected override onThrow(error: unknown): void {
		this.report(error);
	}

	override render(width: number): readonly string[] {
		try {
			return super.render(width);
		} catch (error) {
			this.onThrow(error);
			return [];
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

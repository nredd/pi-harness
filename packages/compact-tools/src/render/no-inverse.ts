import type { Component, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

const INVERSE_ON = "\x1b[7m";
const INVERSE_OFF = "\x1b[27m";
const BOLD_ON = "\x1b[1m";
const BOLD_OFF = "\x1b[22m";

/**
 * Pi's built-in edit renderer emphasizes changed words with reverse video. Some
 * terminals turn every changed word into a saturated red/green block, which
 * makes the surrounding code hard to read. Keep the emphasis, but move it from
 * the background to the font weight: changed words stay red or green and become
 * bold instead of inverse.
 */
export function deInvert(text: string): string {
	return text.replaceAll(INVERSE_ON, BOLD_ON).replaceAll(INVERSE_OFF, BOLD_OFF);
}

/**
 * Wraps a host component and rewrites only its rendered ANSI attributes. The
 * component tree, mouse handling and invalidation stay the host's; no tool call,
 * result or message is touched.
 */
export class NoInverse implements Component {
	readonly inner: Component;

	constructor(inner: Component) {
		this.inner = inner;
	}

	render(width: number): readonly string[] {
		return this.inner.render(width).map(deInvert);
	}

	invalidate(): void {
		this.inner.invalidate?.();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return this.inner.handleMouse?.(event);
	}
}

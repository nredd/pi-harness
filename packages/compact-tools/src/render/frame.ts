import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { Box } from "@earendil-works/pi-tui";
import type { Painter } from "./line.ts";

/**
 * Pi's default self-rendered shell: outputPad horizontal padding, the row background, and one
 * painted blank line above and below when requested. The host still owns the transparent spacer
 * above every tool row; this frame only supplies the colored padding that contentBox would add in
 * the default shell.
 */
export class Frame extends Box {
	readonly inner: Component;
	private readonly paint: Painter;
	private readonly top: boolean;
	private readonly bottom: () => boolean;

	constructor(inner: Component, paint: Painter, top: boolean, bottom: () => boolean, outputPad: number) {
		super(outputPad, 0, paint);
		this.inner = inner;
		this.paint = paint;
		this.top = top;
		this.bottom = bottom;
		this.addChild(inner);
	}

	render(width: number): readonly string[] {
		const blank = this.paint(" ".repeat(Math.max(0, width)));
		const lines: string[] = [];
		if (this.top) lines.push(blank);
		lines.push(...super.render(width));
		if (this.bottom()) lines.push(blank);
		return lines;
	}

	handleMouse(event: TuiMouseEvent) {
		if (!this.top) return super.handleMouse(event);
		if (event.y < 1) return undefined;
		return super.handleMouse({ ...event, y: event.y - 1 });
	}
}

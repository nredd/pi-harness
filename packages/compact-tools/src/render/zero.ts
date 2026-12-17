import type { Component } from "@earendil-works/pi-tui";

/** A component that occupies zero rows. Used for the result slot when collapsed. */
export class Zero implements Component {
	render(_width: number): readonly string[] {
		return [];
	}

	invalidate(): void {}
}

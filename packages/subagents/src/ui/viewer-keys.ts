/**
 * viewer-keys.ts — Key matchers for the conversation viewer.
 *
 * Resolves `tui.select.*` and `app.tools.expand` through the user's keybindings when pi provides a
 * manager, falling back to the previous hardcoded keys otherwise. The viewer's
 * k/j and shift+arrow aliases always work alongside whatever is bound.
 */

import { type KeyId, matchesKey } from "@earendil-works/pi-tui";

/** The keybinding ids the viewer resolves. */
export type ViewerKeybinding =
	| "tui.select.up"
	| "tui.select.down"
	| "tui.select.pageUp"
	| "tui.select.pageDown"
	| "app.tools.expand";

/** Structural subset of pi-tui's `KeybindingsManager` (which satisfies it). */
export interface ViewerKeybindings {
	matches(data: string, keybinding: ViewerKeybinding): boolean;
}

export interface ViewerKeys {
	scrollUp(data: string): boolean;
	scrollDown(data: string): boolean;
	pageUp(data: string): boolean;
	pageDown(data: string): boolean;
	/** Expand or collapse the viewer's own rows. */
	toggleExpanded(data: string): boolean;
}

export function createViewerKeys(keybindings?: ViewerKeybindings): ViewerKeys {
	const matches = (data: string, id: ViewerKeybinding, fallback: KeyId): boolean =>
		keybindings ? keybindings.matches(data, id) : matchesKey(data, fallback);
	return {
		scrollUp: (data) => matches(data, "tui.select.up", "up") || matchesKey(data, "k"),
		scrollDown: (data) => matches(data, "tui.select.down", "down") || matchesKey(data, "j"),
		pageUp: (data) => matches(data, "tui.select.pageUp", "pageUp") || matchesKey(data, "shift+up"),
		pageDown: (data) => matches(data, "tui.select.pageDown", "pageDown") || matchesKey(data, "shift+down"),
		toggleExpanded: (data) => matches(data, "app.tools.expand", "ctrl+o"),
	};
}

/**
 * Client half of `pi-harness:inspector:v1:open` (#1926-#1928). Copied verbatim into each emitting package
 * (packages stay independent, same convention as the other `pi-harness:*:v1` events). The listener lives in
 * `@nredd/pi-session-kit` (`src/inspector/`). No listener claims the event => the caller keeps its existing
 * fallback (usually `ctx.ui.notify`), so a package without session-kit behaves exactly as today.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const INSPECTOR_OPEN_EVENT = "pi-harness:inspector:v1:open";

/** Live handle returned to the emitter by the claiming inspector. */
export interface InspectorHandle {
	/** Replace title/body/copy text of the open inspector (refresh progress, async completion). No-op once closed. */
	update(next: { title?: string; body?: string; copyText?: string }): void;
	/** Close the inspector programmatically. Idempotent. */
	close(): void;
	/**
	 * Register a producer-owned fallback to run once if this handle fails to mount during an active session.
	 * Replaces the listener's generic fallback notice; never fires on user dismissal, `close()`, replacement,
	 * or session shutdown. No-op once this handle is no longer active.
	 */
	onFailure?(handler: () => void): void;
	/** Resolves once the inspector is closed by the user, `close()`, replacement, shutdown, or mount failure. Never rejects. */
	readonly closed: Promise<void>;
}

export interface InspectorReport {
	title: string;
	/** Plain or ANSI text shown wrapped, scrollable. */
	body: string;
	/** Exact unwrapped text copied by the copy key (e.g. raw JSON). Defaults to `body`. */
	copyText?: string;
}

export interface InspectorOpenPayload extends InspectorReport {
	version: 1;
	/** Called synchronously by the claiming inspector, exactly once. */
	claim(handle: InspectorHandle): void;
}

/**
 * Open `report` in the transient inspector. Returns the live handle when an interactive inspector claimed it,
 * or `undefined` when none did (no UI, RPC mode, session-kit absent): the caller then runs its own fallback.
 */
export function openInspector(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	report: InspectorReport,
): InspectorHandle | undefined {
	if (!ctx.hasUI || (ctx as { mode?: string }).mode === "rpc") return undefined;
	let handle: InspectorHandle | undefined;
	const payload: InspectorOpenPayload = {
		...report,
		version: 1,
		claim: (h) => {
			handle ??= h;
		},
	};
	pi.events.emit(INSPECTOR_OPEN_EVENT, payload);
	return handle;
}

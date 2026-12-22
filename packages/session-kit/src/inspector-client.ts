/**
 * Client half of `pi-harness:inspector:v1:open` (#1926-#1928). Copied verbatim into each emitting package
 * (packages stay independent, same convention as the other `pi-harness:*:v1` events). The listener lives in
 * `@nredd/pi-session-kit` (`src/inspector/`). No listener claims the event => the caller keeps its existing
 * fallback (usually `ctx.ui.notify`), so a package without session-kit behaves exactly as today.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Event name emitted on `pi.events` to request an interactive transient inspector overlay. */
export const INSPECTOR_OPEN_EVENT = "pi-harness:inspector:v1:open";
/** Capability probe for optional tabbed inspector reports. */
export const INSPECTOR_TABS_EVENT = "pi-harness:inspector:v1:tabs";

/** Live handle returned to the emitter by the claiming inspector. */
export interface InspectorHandle {
	/** Replace title/body/copy text of the open inspector (refresh progress, async completion). No-op once closed. */
	update(next: { title?: string; body?: string; copyText?: string; tabs?: InspectorTab[] }): void;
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

/** One optional independently scrollable inspector page. */
export interface InspectorTab {
	label: string;
	body: string;
}

/** Content displayed in the transient inspector overlay. */
export interface InspectorReport {
	/** Short heading displayed in the inspector header. */
	title: string;
	/** Plain or ANSI text shown wrapped, scrollable. */
	body: string;
	/** Exact unwrapped text copied by the copy key (e.g. raw JSON). Defaults to `body`. */
	copyText?: string;
	/** Optional tab pages; copy still uses the full report's copyText. */
	tabs?: InspectorTab[];
}

/** Versioned payload emitted on {@link INSPECTOR_OPEN_EVENT}. */
export interface InspectorOpenPayload extends InspectorReport {
	/** Wire contract version. */
	version: 1;
	/** Called synchronously by the claiming inspector, exactly once. */
	claim(handle: InspectorHandle): void;
}

/**
 * Open `report` in the transient inspector. Returns the live handle when an interactive inspector claimed it,
 * or `undefined` when none did (no UI, RPC mode, session-kit absent): the caller then runs its own fallback.
 *
 * @param pi - Extension API whose event bus emits {@link INSPECTOR_OPEN_EVENT}.
 * @param ctx - Active extension context checked for interactive UI availability.
 * @param report - Report title, body, and optional copy text to display.
 * @returns The claimed {@link InspectorHandle}, or `undefined` when unclaimed or non-interactive.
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

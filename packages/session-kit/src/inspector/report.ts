/** Interactive report delivery shared by `/diff` and `/stats`: inspector when claimed, `notify` otherwise. */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { type InspectorHandle, openInspector } from "../inspector-client.ts";
import type { Level } from "../output.ts";

/**
 * Show `text` in the transient inspector so it never lands in the transcript. With no claiming inspector (no UI,
 * RPC, feature off) the previous `ctx.ui.notify` behavior is kept. Returns the handle when one claimed.
 */
export function report(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	title: string,
	text: string,
	level: Level,
	/** Per-line fallback notifications when no inspector claims (defaults to one notify of `text`). */
	fallback?: readonly (readonly [string, Level])[],
): InspectorHandle | undefined {
	const handle = openInspector(pi, ctx, { title, body: text });
	if (!handle) for (const [line, lvl] of fallback ?? [[text, level]]) ctx.ui.notify(line, lvl);
	return handle;
}

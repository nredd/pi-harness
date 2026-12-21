/** Report delivery with the existing per-command headless and interactive fallbacks. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type InspectorHandle, openInspector } from "./inspector-client.ts";

export type Level = "info" | "warning" | "error";

/**
 * Open an inspector when claimed. Reports with a custom type retain the `say` print/JSON routing;
 * reports without one retain notify-only routing, including silent headless usage warnings.
 */
export function report(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	title: string,
	body: string,
	level: Level = "info",
	fallback?: readonly (readonly [string, Level])[],
	customType?: string,
): InspectorHandle | undefined {
	const handle = openInspector(pi, ctx, { title, body });
	if (handle) return handle;
	const mode = (ctx as { mode?: string }).mode;
	if (customType && mode === "print") {
		(level === "info" ? process.stdout : process.stderr).write(`${body}\n`);
	} else if (customType && mode === "json") {
		pi.sendMessage({ customType, content: body, display: true }, { triggerTurn: false });
	} else {
		for (const [line, lineLevel] of fallback ?? [[body, level]]) ctx.ui.notify(line, lineLevel);
	}
	return undefined;
}

/**
 * Deliver a diagnostic without ever sending a model/session message: write to stderr in headless
 * (`print`/`json`) modes, or open the inspector / notify in TUI and RPC (falling back to stderr
 * if a stale context rejects UI calls).
 */
export function reportDiagnostic(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	title: string,
	body: string,
	level: Level = "error",
): InspectorHandle | undefined {
	const mode = (ctx as { mode?: string }).mode;
	if (mode === "print" || mode === "json") {
		process.stderr.write(`${body}\n`);
		return undefined;
	}
	try {
		const handle = openInspector(pi, ctx, { title, body });
		if (handle) return handle;
		ctx.ui.notify(body, level);
		return undefined;
	} catch {
		process.stderr.write(`${body}\n`);
		return undefined;
	}
}

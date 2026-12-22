/** Report delivery with the existing per-command headless and interactive fallbacks. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type InspectorHandle, openInspector } from "./inspector-client.ts";

/** Severity level used for notification and headless stream routing. */
export type Level = "info" | "warning" | "error";

function deliverFallback(
	ctx: ExtensionContext,
	body: string,
	level: Level,
	fallback?: readonly (readonly [string, Level])[],
	customType?: string,
): void {
	const mode = (ctx as { mode?: string }).mode;
	if (customType && mode === "print") {
		(level === "info" ? process.stdout : process.stderr).write(`${body}\n`);
	} else if (customType && mode === "json") {
		// Stock Pi has no public way to put a record on the JSON event stream without a session entry
		// that later reaches the model, so the report is one JSON line on stderr.
		process.stderr.write(`${JSON.stringify({ type: "extension_report", customType, level, content: body })}\n`);
	} else {
		for (const [line, lineLevel] of fallback ?? [[body, level]]) ctx.ui.notify(line, lineLevel);
	}
}

function deliverDiagnosticFallback(ctx: ExtensionContext, body: string, level: Level): void {
	try {
		ctx.ui.notify(body, level);
	} catch {
		process.stderr.write(`${body}\n`);
	}
}

/**
 * {@link reportDiagnostic} without the inspector, for a context whose `pi` is stale, such as the
 * one a session replacement leaves behind. Never throws.
 *
 * @param ctx - Active extension context supplying the session mode and UI notification sink.
 * @param body - Diagnostic text shown in the notification or written to stderr.
 * @param level - Severity level passed to `ctx.ui.notify`.
 */
export function notifyDiagnostic(ctx: ExtensionContext, body: string, level: Level): void {
	const mode = (ctx as { mode?: string }).mode;
	if (mode === "print" || mode === "json") process.stderr.write(`${body}\n`);
	else deliverDiagnosticFallback(ctx, body, level);
}

/**
 * Open an inspector when claimed. Reports with a custom type go to print-mode stdout/stderr or a JSON-mode stderr record;
 * reports without one retain notify-only routing, including silent headless usage warnings.
 *
 * @param pi - Extension API used to emit inspector events.
 * @param ctx - Active extension context supplying the session mode and UI notification sink.
 * @param title - Short heading displayed in the inspector header.
 * @param body - Report body shown in the inspector or fallback sink.
 * @param level - Severity level for fallback notifications and print-mode stdout/stderr selection.
 * @param fallback - Optional per-line `[message, level]` overrides used when falling back to `ctx.ui.notify`.
 * @param customType - Optional report type enabling `print`/`json` headless routing instead of notify-only fallback.
 * @returns The claimed {@link InspectorHandle} when an interactive inspector opened, or `undefined` when routed via fallback.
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
	if (handle) {
		handle.onFailure?.(() => deliverFallback(ctx, body, level, fallback, customType));
		return handle;
	}
	deliverFallback(ctx, body, level, fallback, customType);
	return undefined;
}

/**
 * Deliver a diagnostic without ever sending a model/session message: write to stderr in headless
 * (`print`/`json`) modes, or open the inspector / notify in TUI and RPC (falling back to stderr
 * if a stale context rejects UI calls). Never throws.
 *
 * @param pi - Extension API used to emit the inspector event.
 * @param ctx - Active extension context supplying the session mode and UI notification sink.
 * @param title - Short heading displayed in the inspector header.
 * @param body - Diagnostic text shown in the inspector, notification or stderr.
 * @param level - Severity level passed to `ctx.ui.notify` when the inspector is not claimed.
 * @returns The claimed {@link InspectorHandle} when an interactive inspector opened, or `undefined` when routed via notify/stderr.
 */
export function reportDiagnostic(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	title: string,
	body: string,
	level: Level = "error",
): InspectorHandle | undefined {
	try {
		const mode = (ctx as { mode?: string }).mode;
		if (mode === "print" || mode === "json") {
			notifyDiagnostic(ctx, body, level);
			return undefined;
		}
		const handle = openInspector(pi, ctx, { title, body });
		if (handle) {
			handle.onFailure?.(() => deliverDiagnosticFallback(ctx, body, level));
			return handle;
		}
		ctx.ui.notify(body, level);
		return undefined;
	} catch {
		process.stderr.write(`${body}\n`);
		return undefined;
	}
}

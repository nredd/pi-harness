/** Report delivery with the existing per-command headless and interactive fallbacks. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type InspectorHandle, openInspector } from "./inspector-client.ts";

/** Severity level used for notification and headless stream routing. */
export type Level = "info" | "warning" | "error";

/** Optional delivery of a {@link report} when no inspector claims it. */
export interface ReportOptions {
	/** Per-line `[message, level]` notifications replacing the single body notification when using the notice sink. */
	fallback?: readonly (readonly [string, Level])[];
	/** Use the notice sink for diagnostics that should not open a fallback editor. */
	tuiFallback?: "notify";
}

/**
 * A command's answer or usage error: a notification, or plain stderr in print and JSON modes without a
 * UI, where stock Pi drops notifications. Never sends a session message.
 *
 * @param ctx - Command context supplying the session mode and UI notification sink.
 * @param body - Text shown in the notification or written to stderr.
 * @param level - Severity level passed to `ctx.ui.notify`.
 */
export function notify(ctx: ExtensionContext, body: string, level: Level = "info"): void {
	const mode = (ctx as { mode?: string }).mode;
	// An SDK host may bind a UI while keeping print mode; its notifications are visible.
	if ((mode === "print" || mode === "json") && !ctx.hasUI) process.stderr.write(`${body}\n`);
	else ctx.ui.notify(body, level);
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
 * Open an inspector when claimed, otherwise use Pi's editor for multiline TUI reports.
 * Other reports use {@link notify}. Never sends a session message.
 *
 * @param pi - Extension API used to emit inspector events.
 * @param ctx - Active extension context supplying the session mode and UI notification sink.
 * @param title - Short heading displayed in the inspector header.
 * @param body - Report body shown in the inspector or fallback sink.
 * @param level - Severity level for fallback notifications.
 * @param options - Fallback lines and TUI delivery.
 * @returns The claimed {@link InspectorHandle} when an interactive inspector opened, or `undefined` when routed via fallback.
 */
export function report(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	title: string,
	body: string,
	level: Level = "info",
	options: ReportOptions = {},
): InspectorHandle | undefined {
	const fallback = () => {
		if (ctx.mode === "tui" && ctx.hasUI && body.includes("\n") && options.tuiFallback !== "notify") {
			void ctx.ui.editor(`${title} (inspector unavailable)`, body).catch(() => {
				// The UI may have closed after the inspector failed.
			});
			return;
		}
		for (const [line, lineLevel] of options.fallback ?? [[body, level] as const]) notify(ctx, line, lineLevel);
	};
	const handle = openInspector(pi, ctx, { title, body });
	if (handle) handle.onFailure?.(fallback);
	else fallback();
	return handle;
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

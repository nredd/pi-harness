/**
 * Client half of `pi-harness:diagnostics:v1:emit`. Copied verbatim by emitting packages so each
 * package can route active-TUI diagnostics to the unified status/widget surface without a package
 * dependency on session-kit.
 *
 * Routing contract:
 * - Active TUI (`ctx.hasUI && mode !== "rpc"`): emits `pi-harness:diagnostics:v1:emit`; if no hub
 *   claims it, falls back to public stock Pi `setStatus` + `setWidget` (never `ctx.ui.notify`).
 * - RPC mode (`mode === "rpc"`): preserves existing `ctx.ui.notify` RPC protocol output.
 * - Headless / no-UI / disposed (`!ctx || !ctx.hasUI`): writes to `process.stderr`.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

/** Versioned event bus channel claimed by the active diagnostics hub in `pi-session-kit`. */
export const DIAGNOSTICS_EMIT_EVENT = "pi-harness:diagnostics:v1:emit";

/** Diagnostic severity level preserved across status, widget, inspector, RPC and stderr. */
export type DiagnosticLevel = "info" | "warning" | "error";

/** Diagnostic payload produced by an extension. */
export interface DiagnosticEntry {
	/** Short origin label (e.g. `"subagents"`, `"Wakeups"`, `"web-access"`). */
	source: string;
	/** Severity level. */
	level: DiagnosticLevel;
	/** Primary human-readable message. */
	message: string;
	/** Optional extended detail shown when inspecting diagnostics. */
	detail?: string;
	/** Optional recovery guidance shown alongside the summary and in the inspector. */
	recovery?: string;
	/** Optional deduplication key; `false` disables coalescing. */
	dedupeKey?: string | false;
}

/** Wire payload emitted on {@link DIAGNOSTICS_EMIT_EVENT}. */
export interface DiagnosticEmitPayload extends DiagnosticEntry {
	/** Wire contract version. */
	version: 1;
	/** Called synchronously by the claiming diagnostics hub, once. */
	claim(): void;
}

const FALLBACK_KEY = "diagnostics";

const LEVEL_TAG: Record<DiagnosticLevel, string> = {
	info: "INFO",
	warning: "WARN",
	error: "ERROR",
};

/**
 * Format a diagnostic entry as a single human-readable line preserving source and recovery guidance.
 *
 * @param entry - Diagnostic entry to format.
 * @returns Formatted line without a trailing newline.
 */
export function formatDiagnosticLine(entry: DiagnosticEntry): string {
	const base = entry.source ? `[${entry.source}] ${entry.message}` : entry.message;
	if (entry.recovery && !base.includes(entry.recovery)) {
		return `${base} (${entry.recovery})`;
	}
	return base;
}

/**
 * Render a single diagnostic via stock Pi's public status and widget APIs when no hub claimed it.
 * Falls back to `process.stderr` if the UI object cannot render status or widget surfaces.
 */
function renderStandaloneDiagnostic(ctx: ExtensionContext, entry: DiagnosticEntry): void {
	const ui = ctx.ui as {
		setStatus?: (key: string, text: string | undefined) => void;
		setWidget?: (
			key: string,
			content: string[] | undefined,
			options?: { placement?: "aboveEditor" | "belowEditor" },
		) => void;
	};
	const line = `[${LEVEL_TAG[entry.level]}] ${formatDiagnosticLine(entry)}`;
	const lines =
		entry.recovery && !entry.message.includes(entry.recovery)
			? [
					`[${LEVEL_TAG[entry.level]}] ${entry.source ? `${entry.source}: ` : ""}${entry.message}`,
					`Recovery: ${entry.recovery}`,
				]
			: [line];
	let rendered = false;
	try {
		if (typeof ui.setStatus === "function") {
			ui.setStatus(FALLBACK_KEY, `${LEVEL_TAG[entry.level]}: ${entry.source || "diagnostic"}`);
			rendered = true;
		}
		if (typeof ui.setWidget === "function") {
			ui.setWidget(FALLBACK_KEY, lines, { placement: "aboveEditor" });
			rendered = true;
		}
	} catch {
		rendered = false;
	}
	if (!rendered) {
		process.stderr.write(`${formatDiagnosticLine(entry)}\n`);
	}
}

/**
 * Emit a diagnostic through the non-transcript diagnostics surface.
 *
 * @param pi - Extension API whose event bus delivers {@link DIAGNOSTICS_EMIT_EVENT}.
 * @param ctx - Active extension context, or `undefined` when disposed/headless.
 * @param entry - Diagnostic entry to deliver.
 * @returns `true` when delivered to an active TUI diagnostic surface, `false` for RPC or stderr.
 */
export function emitDiagnostic(
	pi: Pick<ExtensionAPI, "events"> | undefined,
	ctx: ExtensionContext | undefined,
	entry: DiagnosticEntry,
): boolean {
	if (!ctx?.hasUI) {
		process.stderr.write(`${entry.message}\n`);
		return false;
	}
	if ((ctx as { mode?: string }).mode === "rpc") {
		ctx.ui.notify(entry.message, entry.level);
		return false;
	}
	let claimed = false;
	if (pi?.events) {
		const payload: DiagnosticEmitPayload = {
			...entry,
			version: 1,
			claim: () => {
				claimed = true;
			},
		};
		pi.events.emit(DIAGNOSTICS_EMIT_EVENT, payload);
	}
	if (!claimed) {
		renderStandaloneDiagnostic(ctx, entry);
	}
	return true;
}

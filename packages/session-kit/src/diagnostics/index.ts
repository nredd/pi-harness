/**
 * Unified non-transcript diagnostics surface: the listener half of `pi-harness:diagnostics:v1:emit`.
 *
 * Active-TUI diagnostics render into Pi's public footer status (`setStatus`) and editor widget
 * (`setWidget`) without painting into `chatContainer`. Full history, details and recovery guidance
 * are inspectable via a shortcut using the transient inspector. Session replacement (`session_start`) and `session_shutdown` clear state
 * and UI surfaces cleanly.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DIAGNOSTICS_EMIT_EVENT, type DiagnosticEmitPayload, type DiagnosticLevel } from "../diagnostics-client.ts";
import { openInspector } from "../inspector-client.ts";

const SURFACE_KEY = "diagnostics";

const SEVERITY_RANK: Record<DiagnosticLevel, number> = {
	info: 0,
	warning: 1,
	error: 2,
};

const LEVEL_TAG: Record<DiagnosticLevel, string> = {
	info: "INFO",
	warning: "WARN",
	error: "ERROR",
};

interface StoredDiagnostic {
	source: string;
	level: DiagnosticLevel;
	message: string;
	detail?: string;
	recovery?: string;
	dedupeKey: string | false;
	count: number;
	firstAt: number;
	lastAt: number;
}

const isValidLevel = (value: unknown): value is DiagnosticLevel =>
	value === "info" || value === "warning" || value === "error";

const isPayload = (value: unknown): value is DiagnosticEmitPayload => {
	const p = value as Partial<DiagnosticEmitPayload> | null;
	return (
		typeof p === "object" &&
		p !== null &&
		p.version === 1 &&
		typeof p.source === "string" &&
		isValidLevel(p.level) &&
		typeof p.message === "string" &&
		(p.detail === undefined || typeof p.detail === "string") &&
		(p.recovery === undefined || typeof p.recovery === "string") &&
		(p.dedupeKey === undefined || p.dedupeKey === false || typeof p.dedupeKey === "string") &&
		typeof p.claim === "function"
	);
};

function highestSeverity(entries: readonly StoredDiagnostic[]): DiagnosticLevel {
	let best: DiagnosticLevel = "info";
	for (const entry of entries) {
		if (SEVERITY_RANK[entry.level] > SEVERITY_RANK[best]) best = entry.level;
	}
	return best;
}

function featuredEntry(entries: readonly StoredDiagnostic[]): StoredDiagnostic {
	return [...entries]
		.reverse()
		.reduce((best, candidate) => (SEVERITY_RANK[candidate.level] > SEVERITY_RANK[best.level] ? candidate : best));
}

function totalOccurrences(entries: readonly StoredDiagnostic[]): number {
	let total = 0;
	for (const entry of entries) total += entry.count;
	return total;
}

function formatStatusChip(ctx: ExtensionContext, entries: readonly StoredDiagnostic[]): string {
	const level = highestSeverity(entries);
	const total = totalOccurrences(entries);
	const label = level === "error" ? `err:${total}` : level === "warning" ? `warn:${total}` : `info:${total}`;
	const raw = `${label} · ctrl+alt+d`;
	const theme = (ctx.ui as { theme?: { fg?: (color: string, text: string) => string } }).theme;
	if (!theme?.fg) return raw;
	const color = level === "error" ? "error" : level === "warning" ? "warning" : "dim";
	return theme.fg(color, raw);
}

function formatWidgetLines(entries: readonly StoredDiagnostic[]): string[] {
	const top = featuredEntry(entries);
	const prefix = top.source ? `[${LEVEL_TAG[top.level]}] ${top.source}: ` : `[${LEVEL_TAG[top.level]}] `;
	const repeat = top.count > 1 ? ` (x${top.count})` : "";
	const extra = entries.length > 1 ? ` (+${entries.length - 1} more)` : "";
	const firstLine = `${prefix}${top.message}${repeat}${extra}`;
	const lines = [firstLine];
	if (top.recovery && !top.message.includes(top.recovery)) {
		lines.push(`Recovery: ${top.recovery}`);
	}
	lines.push("Press ctrl+alt+d to inspect diagnostics.");
	return lines;
}

/**
 * Format the stored diagnostic entries into a plain-text report for the diagnostics inspector.
 *
 * @param entries - Diagnostics recorded in the current session, oldest first.
 * @returns Formatted multi-line report preserving severity, counts, detail and recovery guidance.
 */
export function formatDiagnosticReport(entries: readonly StoredDiagnostic[]): string {
	if (entries.length === 0) return "No active diagnostics for this session.";
	const blocks: string[] = [];
	for (const entry of [...entries].reverse()) {
		const repeat = entry.count > 1 ? ` (x${entry.count})` : "";
		const stamp = new Date(entry.lastAt).toISOString();
		const header = `[${LEVEL_TAG[entry.level]}] ${entry.source || "extension"}${repeat} · ${stamp}`;
		const lines = [header, entry.message];
		if (entry.detail) lines.push(entry.detail);
		if (entry.recovery && !entry.message.includes(entry.recovery)) {
			lines.push(`Recovery: ${entry.recovery}`);
		}
		blocks.push(lines.join("\n"));
	}
	return blocks.join("\n\n");
}

function clearSurface(ctx: ExtensionContext | undefined): void {
	if (!ctx?.hasUI) return;
	try {
		ctx.ui.setStatus(SURFACE_KEY, undefined);
		ctx.ui.setWidget(SURFACE_KEY, undefined);
	} catch {
		// Disposing or headless UI contexts may reject surface updates during teardown.
	}
}

function paintSurface(ctx: ExtensionContext, entries: readonly StoredDiagnostic[]): void {
	try {
		ctx.ui.setStatus(SURFACE_KEY, formatStatusChip(ctx, entries));
		ctx.ui.setWidget(SURFACE_KEY, formatWidgetLines(entries), { placement: "aboveEditor" });
	} catch {
		// Fall back to stderr if the UI context became unavailable mid-session.
		for (const latest of entries.slice(-1)) process.stderr.write(`[${latest.source}] ${latest.message}\n`);
	}
}

/**
 * Register the unified diagnostics hub on `pi-harness:diagnostics:v1:emit`, bind its lifecycle to
 * `session_start` / `session_shutdown`, and expose a shortcut for inspecting session diagnostics.
 *
 * @param pi - Extension API whose event bus, lifecycle hooks and command registry are used.
 * @param now - Optional clock function for deterministic timestamps in tests.
 * @returns Nothing.
 */
export function register(pi: ExtensionAPI, now: () => number = Date.now): void {
	let activeCtx: ExtensionContext | undefined;
	const entries: StoredDiagnostic[] = [];

	const reset = (nextCtx?: ExtensionContext): void => {
		clearSurface(activeCtx);
		entries.length = 0;
		activeCtx = nextCtx;
		if (activeCtx) clearSurface(activeCtx);
	};

	const record = (payload: DiagnosticEmitPayload): void => {
		if (!activeCtx?.hasUI || (activeCtx as { mode?: string }).mode === "rpc") return;
		payload.claim();
		const ts = now();
		const dedupeKey =
			payload.dedupeKey === false
				? false
				: (payload.dedupeKey ?? `${payload.source}\0${payload.level}\0${payload.message}`);
		if (dedupeKey !== false) {
			const existingIndex = entries.findIndex((item) => item.dedupeKey === dedupeKey);
			const existing = existingIndex === -1 ? undefined : entries.splice(existingIndex, 1)[0];
			if (existing) {
				existing.count += 1;
				existing.lastAt = ts;
				if (payload.detail) existing.detail = payload.detail;
				if (payload.recovery) existing.recovery = payload.recovery;
				entries.push(existing);
				paintSurface(activeCtx, entries);
				return;
			}
		}
		entries.push({
			source: payload.source,
			level: payload.level,
			message: payload.message,
			detail: payload.detail,
			recovery: payload.recovery,
			dedupeKey,
			count: 1,
			firstAt: ts,
			lastAt: ts,
		});
		paintSurface(activeCtx, entries);
	};

	pi.on("session_start", (_event, ctx) => {
		const isTui = ctx.hasUI && (ctx as { mode?: string }).mode !== "rpc";
		reset(isTui ? ctx : undefined);
	});

	pi.on("session_shutdown", () => {
		reset(undefined);
	});

	pi.events.on(DIAGNOSTICS_EMIT_EVENT, (payload) => {
		if (isPayload(payload)) record(payload);
	});

	pi.registerShortcut("ctrl+alt+d", {
		description: "Inspect extension diagnostics",
		handler: async (ctx) => {
			openInspector(pi, ctx, { title: "Diagnostics", body: formatDiagnosticReport(entries) });
		},
	});
}

/**
 * diagnostics.ts -- single mode-aware diagnostic channel for pi-subagents.
 *
 * Routes non-fatal advisories and recovery notices by host mode:
 * - Active TUI: each diagnostic gets its own stock widget, never a transcript row.
 * - RPC (`hasUI: true && mode === "rpc"`): preserves `ctx.ui.notify(message, level)`.
 * - Headless print / JSON / disposed (`hasUI: false`, or no active UI context): `process.stderr.write`.
 *
 * Never writes to stdout, session JSONL, transcript rows, or model requests.
 * Startup diagnostics emitted between extension activation and `session_start`
 * are buffered until `session_start` attaches the host context so TUI/RPC
 * sessions never bleed raw stderr before the UI is ready.
 */

import { writeSync } from "node:fs";

/** Severity of a non-fatal diagnostic. */
export type DiagnosticLevel = "info" | "warning" | "error";

/** Host context used to deliver diagnostics. */
export interface DiagnosticSink {
	readonly hasUI: boolean;
	readonly mode?: string;
	readonly ui: {
		notify(message: string, type?: DiagnosticLevel): void;
		setWidget?(key: string, content: string[]): void;
	};
}

/** Delivery and deduplication options for a diagnostic. */
export interface DiagnosticOptions {
	/** Severity level (default: `"warning"`). */
	level?: DiagnosticLevel;
	/** Explicit host context when the caller already has one. */
	ctx?: DiagnosticSink;
	/** Stable deduplication key (default: `${level}:${message}`). */
	dedupeKey?: string;
	/** Deduplicate unchanged repeats within the active lifecycle (default: `true`). */
	dedupe?: boolean;
	/** Preserve the existing delivery surface for intentional workflow and completion notices. */
	legacy?: boolean;
}

interface PendingDiagnostic {
	readonly message: string;
	readonly level: DiagnosticLevel;
}

interface SinkEntry {
	readonly owner: symbol;
	ctx: DiagnosticSink;
}

const PREFIX = "[pi-subagents] ";
let nextWidget = 0;
const LEVEL_TAG: Record<DiagnosticLevel, string> = {
	info: "INFO",
	warning: "WARN",
	error: "ERROR",
};

const sinks: SinkEntry[] = [];
let pendingBuffer: PendingDiagnostic[] = [];
let buffering = false;
const emittedKeys = new Set<string>();

function stripPrefix(message: string): string {
	return message.startsWith(PREFIX) ? message.slice(PREFIX.length) : message;
}

function writeStderr(message: string): void {
	process.stderr.write(`${PREFIX}${message}\n`);
}

function safeHasUI(sink: DiagnosticSink): boolean | undefined {
	try {
		return sink.hasUI;
	} catch {
		return undefined;
	}
}

function pruneStaleSinks(): void {
	for (let i = sinks.length - 1; i >= 0; i--) {
		if (safeHasUI(sinks[i]!.ctx) === undefined) sinks.splice(i, 1);
	}
}

function renderStandalone(message: string, level: DiagnosticLevel, sink: DiagnosticSink): boolean {
	try {
		if (!sink.ui.setWidget) return false;
		// Stock Pi owns the map, shared by session, command and tool contexts.
		sink.ui.setWidget(`subagents:diagnostic:${++nextWidget}`, [`[${LEVEL_TAG[level]}] subagents: ${message}`]);
		return true;
	} catch {
		return false;
	}
}

function deliver(message: string, level: DiagnosticLevel, sink?: DiagnosticSink, legacy = false): void {
	if (sink && safeHasUI(sink) === true) {
		if (legacy || sink.mode !== "tui") {
			try {
				sink.ui.notify(message, level);
				return;
			} catch {
				writeStderr(message);
				return;
			}
		}
		if (renderStandalone(message, level, sink)) return;
	}
	writeStderr(message);
}

function activeSinkEntry(): SinkEntry | undefined {
	pruneStaleSinks();
	// Prefer a live UI sink (root TUI/RPC) over a headless nested child sink.
	for (const entry of sinks) {
		if (safeHasUI(entry.ctx) === true) return entry;
	}
	return sinks[sinks.length - 1];
}

/** Start buffering activation-time diagnostics until `session_start` attaches a context. */
export function beginDiagnosticBuffering(): void {
	pruneStaleSinks();
	if (sinks.length === 0 && !buffering) {
		buffering = true;
		emittedKeys.clear();
		process.once("exit", flushUnboundDiagnostics);
	}
}

function flushUnboundDiagnostics(): void {
	// Pi can call process.exit() after loading factories, e.g. with --help.
	for (const { message } of pendingBuffer) writeSync(2, `${PREFIX}${message}\n`);
	pendingBuffer = [];
	buffering = false;
}

/** Bind a session's host context and flush any activation-time buffered diagnostics through it. */
export function attachDiagnosticContext(owner: symbol, ctx: DiagnosticSink): void {
	const existing = sinks.find((entry) => entry.owner === owner);
	if (existing) existing.ctx = ctx;
	else sinks.push({ owner, ctx });
	buffering = false;
	process.removeListener("exit", flushUnboundDiagnostics);
	const target = activeSinkEntry();
	if (pendingBuffer.length > 0) {
		const queued = pendingBuffer;
		pendingBuffer = [];
		for (const item of queued) deliver(item.message, item.level, target?.ctx);
	}
}

/** Release a session's host context; flush any unattached buffer to stderr once all sessions end. */
export function detachDiagnosticContext(owner: symbol): void {
	const index = sinks.findIndex((entry) => entry.owner === owner);
	if (index !== -1) sinks.splice(index, 1);
	if (sinks.length === 0) {
		buffering = false;
		process.removeListener("exit", flushUnboundDiagnostics);
		if (pendingBuffer.length > 0) {
			const queued = pendingBuffer;
			pendingBuffer = [];
			for (const item of queued) writeStderr(item.message);
		}
		emittedKeys.clear();
	}
}

/**
 * Emit a mode-aware diagnostic message.
 * Returns `false` when suppressed as an unchanged duplicate, `true` otherwise.
 */
export function emitDiagnostic(rawMessage: string, options?: DiagnosticOptions): boolean {
	const message = stripPrefix(rawMessage);
	const level = options?.level ?? "warning";
	const dedupe = options?.dedupe ?? true;
	if (dedupe) {
		const key = `${level}:${options?.dedupeKey ?? message}`;
		if (emittedKeys.has(key)) return false;
		emittedKeys.add(key);
	}
	if (options?.ctx) {
		deliver(message, level, options.ctx, options.legacy);
		return true;
	}
	const entry = activeSinkEntry();
	if (entry) {
		deliver(message, level, entry.ctx, options?.legacy);
		return true;
	}
	if (buffering) {
		pendingBuffer.push({ message, level });
		return true;
	}
	writeStderr(message);
	return true;
}

/** Reset module state (for unit tests). */
export function resetDiagnostics(): void {
	process.removeListener("exit", flushUnboundDiagnostics);
	nextWidget = 0;
	sinks.length = 0;
	pendingBuffer = [];
	buffering = false;
	emittedKeys.clear();
}

/**
 * diagnostics.ts -- single mode-aware diagnostic channel for pi-subagents.
 *
 * Routes non-fatal advisories and recovery notices by host mode:
 * - Active TUI (`hasUI: true && mode !== "rpc"`): emits `pi-harness:diagnostics:v1:emit` to the
 *   unified status/widget hub, or falls back to public stock Pi `setStatus` + `setWidget` when
 *   running standalone (never `ctx.ui.notify`, which paints into `chatContainer`).
 * - RPC (`hasUI: true && mode === "rpc"`): preserves `ctx.ui.notify(message, level)`.
 * - Headless print / JSON / disposed (`hasUI: false`, or no active UI context): `process.stderr.write`.
 *
 * Never writes to stdout, session JSONL, transcript rows, or model requests.
 * Startup diagnostics emitted between extension activation and `session_start`
 * are buffered until `session_start` attaches the host context so TUI/RPC
 * sessions never bleed raw stderr before the UI is ready.
 */

/** Versioned event bus channel claimed by the active diagnostics hub in `pi-session-kit`. */
export const DIAGNOSTICS_EMIT_EVENT = "pi-harness:diagnostics:v1:emit";

/** Severity of a non-fatal diagnostic. */
export type DiagnosticLevel = "info" | "warning" | "error";

/** Minimal event emitter surface used to hand diagnostics to the unified hub. */
export interface DiagnosticEvents {
	emit(channel: string, data: unknown): void;
}

/** Host context used to deliver diagnostics. */
export interface DiagnosticSink {
	readonly hasUI: boolean;
	readonly mode?: string;
	readonly ui: {
		notify(message: string, type?: DiagnosticLevel): void;
		setStatus?(key: string, text: string | undefined): void;
		setWidget?(
			key: string,
			content: string[] | undefined,
			options?: { placement?: "aboveEditor" | "belowEditor" },
		): void;
	};
}

/** Delivery and deduplication options for a diagnostic. */
export interface DiagnosticOptions {
	/** Severity level (default: `"warning"`). */
	level?: DiagnosticLevel;
	/** Explicit host context when the caller already has one. */
	ctx?: DiagnosticSink;
	/** Optional event bus when passing an explicit `ctx`. */
	events?: DiagnosticEvents;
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
	events?: DiagnosticEvents;
}

const PREFIX = "[pi-subagents] ";
const FALLBACK_KEY = "diagnostics";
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
	let rendered = false;
	try {
		if (typeof sink.ui.setStatus === "function") {
			sink.ui.setStatus(FALLBACK_KEY, `${LEVEL_TAG[level]}: subagents`);
			rendered = true;
		}
		if (typeof sink.ui.setWidget === "function") {
			sink.ui.setWidget(FALLBACK_KEY, [`[${LEVEL_TAG[level]}] subagents: ${message}`], { placement: "aboveEditor" });
			rendered = true;
		}
	} catch {
		rendered = false;
	}
	return rendered;
}

function deliver(
	message: string,
	level: DiagnosticLevel,
	sink?: DiagnosticSink,
	events?: DiagnosticEvents,
	legacy = false,
): void {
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
		if (events) {
			let claimed = false;
			try {
				events.emit(DIAGNOSTICS_EMIT_EVENT, {
					version: 1,
					source: "subagents",
					level,
					message,
					claim: () => {
						claimed = true;
					},
				});
			} catch {
				claimed = false;
			}
			if (claimed) return;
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
	if (sinks.length === 0) {
		buffering = true;
		pendingBuffer = [];
		emittedKeys.clear();
	}
}

/** Bind a session's host context and flush any activation-time buffered diagnostics through it. */
export function attachDiagnosticContext(owner: symbol, ctx: DiagnosticSink, events?: DiagnosticEvents): void {
	const existing = sinks.find((entry) => entry.owner === owner);
	if (existing) {
		existing.ctx = ctx;
		existing.events = events;
	} else {
		sinks.push({ owner, ctx, events });
	}
	buffering = false;
	const target = activeSinkEntry();
	if (pendingBuffer.length > 0) {
		const queued = pendingBuffer;
		pendingBuffer = [];
		for (const item of queued) deliver(item.message, item.level, target?.ctx, target?.events);
	}
}

/** Release a session's host context; flush any unattached buffer to stderr once all sessions end. */
export function detachDiagnosticContext(owner: symbol): void {
	const index = sinks.findIndex((entry) => entry.owner === owner);
	if (index !== -1) sinks.splice(index, 1);
	if (sinks.length === 0) {
		buffering = false;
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
		const fallbackEvents = options.events ?? sinks.find((entry) => entry.ctx === options.ctx)?.events;
		deliver(message, level, options.ctx, fallbackEvents, options.legacy);
		return true;
	}
	const entry = activeSinkEntry();
	if (entry) {
		deliver(message, level, entry.ctx, entry.events, options?.legacy);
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
	sinks.length = 0;
	pendingBuffer = [];
	buffering = false;
	emittedKeys.clear();
}

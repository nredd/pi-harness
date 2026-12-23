/**
 * diagnostics.ts -- single mode-aware diagnostic channel for pi-subagents.
 *
 * Routes non-fatal advisories and recovery notices by host mode:
 * - TUI / RPC (`hasUI: true`): `ctx.ui.notify(message, level)`
 * - Headless print / JSON (`hasUI: false`, or no active UI context): `process.stderr.write`
 *
 * Never writes to stdout, session JSONL, transcript rows, or model requests.
 * Startup diagnostics emitted between extension activation and `session_start`
 * are buffered until `session_start` attaches the host context so TUI/RPC
 * sessions never bleed raw stderr before the UI is ready.
 */

/** Severity of a non-fatal diagnostic. */
export type DiagnosticLevel = "info" | "warning" | "error";

/** Config warning origin, including the layer rewritten by a project settings save. */
export type ConfigWarningSource = "config-file" | "project-settings";

/** Host context used to deliver diagnostics. */
export interface DiagnosticSink {
	readonly hasUI: boolean;
	/** Optional startup widget route for file-backed warnings only. */
	configWarning?(message: string, source: ConfigWarningSource): void;
	readonly ui: {
		notify(message: string, type?: DiagnosticLevel): void;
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
	/** Warn about a config file, rather than an environment or runtime diagnostic. */
	source?: ConfigWarningSource;
}

interface PendingDiagnostic {
	readonly message: string;
	readonly level: DiagnosticLevel;
	readonly source?: ConfigWarningSource;
}

interface SinkEntry {
	readonly owner: symbol;
	ctx: DiagnosticSink;
}

const PREFIX = "[pi-subagents] ";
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

function deliver({ message, level, source }: PendingDiagnostic, sink?: DiagnosticSink): void {
	if (sink && safeHasUI(sink) === true) {
		try {
			if (source && sink.configWarning) sink.configWarning(message, source);
			else sink.ui.notify(message, level);
			return;
		} catch {
			// Fall through to stderr if the UI context is stale or unusable.
		}
	}
	writeStderr(message);
}

function activeSink(): DiagnosticSink | undefined {
	pruneStaleSinks();
	// Prefer a live UI sink (root TUI/RPC) over a headless nested child sink.
	for (const entry of sinks) {
		if (safeHasUI(entry.ctx) === true) return entry.ctx;
	}
	return sinks[sinks.length - 1]?.ctx;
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
export function attachDiagnosticContext(owner: symbol, ctx: DiagnosticSink): void {
	const existing = sinks.find((entry) => entry.owner === owner);
	if (existing) existing.ctx = ctx;
	else sinks.push({ owner, ctx });
	buffering = false;
	const target = activeSink();
	if (pendingBuffer.length > 0) {
		const queued = pendingBuffer;
		pendingBuffer = [];
		for (const item of queued) deliver(item, target);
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
		// The same pathless warning can apply to two settings layers; saving one must not clear the other.
		const key = `${options?.source ?? ""}:${level}:${options?.dedupeKey ?? message}`;
		if (emittedKeys.has(key)) return false;
		emittedKeys.add(key);
	}
	const item = { message, level, source: options?.source };
	if (options?.ctx) {
		deliver(item, options.ctx);
		return true;
	}
	const sink = activeSink();
	if (sink) {
		deliver(item, sink);
		return true;
	}
	if (buffering) {
		pendingBuffer.push(item);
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

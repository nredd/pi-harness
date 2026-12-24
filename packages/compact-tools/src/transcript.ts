/**
 * The contract for painting another session's transcript with stock Pi's rows, shared with other
 * packages as `@nredd/pi-compact-tools/transcript`. It must not import any other module of this
 * package: consumers bundle this file alone.
 */
import type {
	AgentSession,
	AgentSessionEvent,
	ExtensionAPI,
	SessionEntry,
	SessionManager,
	ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

/** An assistant message as a session holds it. */
type AssistantMessage = Extract<AgentSession["messages"][number], { role: "assistant" }>;

/** What a painter reads of the session it draws. */
export type TranscriptSession = Pick<
	AgentSession,
	"subscribe" | "sessionManager" | "state" | "getToolDefinition" | "extensionRunner" | "retryAttempt"
>;

/** What a transcript is painted from and into. */
export interface TranscriptOptions {
	session: TranscriptSession;
	tui: TUI;
	/** The `pi` of the session that shows the transcript, not of the one it draws. */
	host: Pick<ExtensionAPI, "events" | "getSettings">;
}

/** The painted transcript of one session. */
export interface Transcript extends Component {
	render(width: number): readonly string[];
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined;
	/** Expand or collapse the rows of this transcript only. */
	toggleExpanded(): void;
	invalidate(): void;
	/** Stop following the session and release every row. Safe to call more than once. */
	dispose(): void;
}

/**
 * Cross-extension event channel (`pi.events`) on which a painter asks
 * `@nredd/pi-compact-tools` for grouped rows of its own. Without an answer the rows are Pi's.
 */
export const TRANSCRIPT_ROWS_QUERY_EVENT = "pi-harness:transcript-rows:v1:query";

/** Payload emitted on {@link TRANSCRIPT_ROWS_QUERY_EVENT}. */
export interface TranscriptRowsQuery {
	version: 1;
	source: {
		sessionManager: Pick<SessionManager, "buildContextEntries" | "getLeafId" | "getEntry">;
		/** Whether the painter draws a row for `entry`. */
		drawsEntry(entry: SessionEntry): boolean;
	};
	/** Answer synchronously. The first valid answer wins. */
	provide(rows: TranscriptRows): void;
}

/** What a session holds beyond its saved entries when its rows are rebuilt. */
export interface TranscriptSnapshot {
	/** The message in progress, absent once it is a saved entry. */
	streaming?: AssistantMessage;
	/** IDs of the calls still executing. */
	running: ReadonlySet<string>;
}

/** The grouped rows of one transcript, separate from the main one. */
export interface TranscriptRows {
	readonly hiddenThinkingLabel: string | undefined;
	/** Start over from the saved entries of the query's source and `snapshot`. */
	rebuild(snapshot: TranscriptSnapshot): void;
	/** Follow one session event, before the painter updates its rows. */
	observe(event: AgentSessionEvent): void;
	/** The renderers of a row of `toolName`, given those the row would otherwise use. */
	renderers(toolName: string, base: ToolRenderers | undefined): ToolRenderers | undefined;
	dispose(): void;
}

/** Narrow an untrusted `pi.events` payload to a v1 {@link TranscriptRowsQuery}. */
export function isTranscriptRowsQuery(value: unknown): value is TranscriptRowsQuery {
	const query = value as Partial<TranscriptRowsQuery> | null | undefined;
	if (query?.version !== 1 || typeof query.provide !== "function") return false;
	if (typeof query.source?.drawsEntry !== "function") return false;
	const manager = query.source.sessionManager as Partial<Record<string, unknown>> | undefined;
	return ["buildContextEntries", "getLeafId", "getEntry"].every((name) => typeof manager?.[name] === "function");
}

/** `Symbol.for`, so every bundled or separately loaded copy of this module shares one mark. */
const COMPACT_MARK = Symbol.for("pi-compact-tools.renderer");

/** Earlier releases of compact-tools set the mark to `true`. */
type CompactMarked = ToolRenderers & { [COMPACT_MARK]?: true | { base: ToolRenderers | undefined } };

/** Mark `renderers` as the compact-tools layer around `base`. */
export function markCompactRenderers(renderers: ToolRenderers, base: ToolRenderers | undefined): void {
	Object.defineProperty(renderers, COMPACT_MARK, { value: { base } });
}

/**
 * Remove the compact-tools layer. Unmarked renderers come back as they are. Marked ones give the
 * renderers they wrap, even when those are undefined. A mark from an earlier release does not say
 * what it wraps, so it gives `merged`, the tool's own renderers with Pi's built-in ones filled in.
 */
export function unwrapCompactRenderers(
	renderers: ToolRenderers | undefined,
	merged: ToolRenderers | undefined,
): ToolRenderers | undefined {
	const mark = (renderers as CompactMarked | undefined)?.[COMPACT_MARK];
	if (!mark) return renderers;
	return mark === true ? merged : mark.base;
}

/**
 * Paints another session's transcript with stock Pi's rows, shared with other packages as
 * `@nredd/pi-compact-tools/transcript`. It must not import any other module of this package:
 * consumers bundle this file alone.
 *
 * Row order, spacing and the event rules follow Pi's `InteractiveMode`
 * (`modes/interactive/interactive-mode.ts`): `renderSessionItems`, `addMessageToChat`,
 * `addCustomEntryToChat` and `handleEvent`. The renderer merge follows `withBuiltInRenderers`
 * (`core/tools/renderers/index.ts`), the result fallback `ToolExecutionComponent` and the custom
 * entry row `CustomEntryComponent`, which Pi does not export.
 */
import {
	type AgentSession,
	type AgentSessionEvent,
	AssistantMessageComponent,
	BashExecutionComponent,
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	CustomMessageComponent,
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createPowerShellToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type ExtensionAPI,
	getMarkdownTheme,
	keyHint,
	keyText,
	parseSkillBlock,
	type SessionEntry,
	type SessionManager,
	SkillInvocationMessageComponent,
	sessionEntryToContextMessages,
	ToolExecutionComponent,
	type ToolRenderers,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
	Box,
	type Component,
	Container,
	getImageDimensions,
	imageFallback,
	Spacer,
	stripTerminalSequences,
	Text,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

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
		/**
		 * Whether the painter draws a row for an entry that is not a `message`. It answers false
		 * for every `message` entry: the provider reads those itself.
		 */
		drawsEntry(entry: SessionEntry): boolean;
		/** The painter's cap on the result of an expanded row, for text the provider draws itself. */
		capResult(result: ToolResult): ToolResult;
	};
	/** Answer synchronously. The first valid answer wins. */
	provide(rows: TranscriptRows): void;
}

/** What a session holds beyond its saved entries when its rows are rebuilt. */
export interface TranscriptSnapshot {
	/** The source's context entries, in the order the painter draws them. */
	entries: readonly SessionEntry[];
	/** The message in progress, absent once it is a saved entry. */
	streaming?: AssistantMessage;
	/** IDs of the calls still executing. */
	running: ReadonlySet<string>;
}

/** The grouped rows of one transcript, separate from the main one. */
export interface TranscriptRows {
	readonly hiddenThinkingLabel: string | undefined;
	/** Start over from `snapshot`, keeping the order of its entries until the next compaction. */
	rebuild(snapshot: TranscriptSnapshot): void;
	/**
	 * Follow one session event, before the painter updates its rows. After a compaction the
	 * painter calls {@link rebuild} and every row must be created anew.
	 */
	observe(event: AgentSessionEvent): void;
	/**
	 * The renderers of a row of `toolName`. `base` is what the painter would draw it with: the
	 * tool's renderers without the compact-tools layer, with `renderResult` capped. For a tool with
	 * no result renderer it is only `renderShell` and `renderCall`, so grouping draws the result
	 * text as the main chat does. An answer that also has no `renderResult` gets the painter's own.
	 */
	renderers(toolName: string, base: ToolRenderers | undefined): ToolRenderers | undefined;
	dispose(): void;
}

/** Narrow an untrusted `pi.events` payload to a v1 {@link TranscriptRowsQuery}. */
export function isTranscriptRowsQuery(value: unknown): value is TranscriptRowsQuery {
	const query = value as Partial<TranscriptRowsQuery> | null | undefined;
	if (query?.version !== 1 || typeof query.provide !== "function") return false;
	const source = query.source;
	if (typeof source?.drawsEntry !== "function" || typeof source.capResult !== "function") return false;
	const manager = source.sessionManager as Partial<Record<string, unknown>> | undefined;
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

/** Characters of a tool result that an expanded row draws. */
const RESULT_MAX_CHARS = 16_000;
/** Pi's label for hidden thinking. */
const THINKING_LABEL = "Thinking...";
/** Lines of a collapsed result that Pi draws for a tool without a result renderer. */
const FALLBACK_PREVIEW_LINES = 10;

const BUILT_IN_DEFINITIONS: Record<string, (cwd: string) => unknown> = {
	read: createReadToolDefinition,
	bash: createBashToolDefinition,
	powershell: createPowerShellToolDefinition,
	edit: createEditToolDefinition,
	write: createWriteToolDefinition,
	grep: createGrepToolDefinition,
	find: createFindToolDefinition,
	ls: createLsToolDefinition,
};

type Message = AgentSession["messages"][number];
type ToolResult = Parameters<NonNullable<ToolRenderers["renderResult"]>>[0];
type Theme = Parameters<NonNullable<ToolRenderers["renderResult"]>>[2];
type CustomEntry = Extract<SessionEntry, { type: "custom" }>;
type MessageMeta = { id?: string; timestamp?: string };
type ContentPart =
	| { type: "text"; text: string }
	| { type: "thinking"; thinking: string }
	| { type: "image" | "toolCall" };
type AssistantRow = { component: AssistantMessageComponent; row: Row; message: Message };

/** A call's row and everything it was told, so that it can be made again. */
interface ToolRow {
	id: string;
	name: string;
	args: unknown;
	component: ToolExecutionComponent;
	row: Row;
	started?: boolean;
	argsComplete?: boolean;
	result?: { value: Parameters<ToolExecutionComponent["updateResult"]>[0]; partial: boolean };
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The text of a message's content, for the places that draw or repeat it. */
function contentText(content: string | readonly ContentPart[], thinking = false): string {
	if (typeof content === "string") return content;
	return content
		.map((part) => {
			if (part.type === "text") return part.text;
			return thinking && part.type === "thinking" ? part.thinking : "";
		})
		.join("");
}

/** Text as it may go to the terminal: no escape sequences and no control characters. */
function printable(text: string): string {
	return stripTerminalSequences(text).replace(/[^\P{Cc}\t\n]|[\ufff9-\ufffb]/gu, "");
}

/** Cut the text blocks of `result` to {@link RESULT_MAX_CHARS} in total and say how much is gone. */
function capResult(result: ToolResult): ToolResult {
	let total = 0;
	for (const part of result.content) if (part.type === "text") total += part.text.length;
	if (total <= RESULT_MAX_CHARS) return result;
	let left = RESULT_MAX_CHARS;
	const content: ToolResult["content"] = [];
	for (const part of result.content) {
		if (part.type !== "text") {
			content.push(part);
			continue;
		}
		if (left === 0) continue;
		const text = part.text.slice(0, left);
		left -= text.length;
		const note = left === 0 ? `\n... (truncated, ${total - RESULT_MAX_CHARS} more characters)` : "";
		content.push({ ...part, text: text + note });
	}
	return { ...result, content };
}

/** The text Pi shows for a result, with images as their text fallback. */
function resultText(content: ToolResult["content"]): string {
	const text: string[] = [];
	const images: string[] = [];
	for (const part of content) {
		if (part.type === "text") text.push(printable(part.text));
		else {
			const size = getImageDimensions(part.data, part.mimeType) ?? undefined;
			images.push(imageFallback(part.mimeType, size));
		}
	}
	return [text.join("\n"), images.join("\n")].filter(Boolean).join("\n");
}

/** What Pi draws for a result when the tool has no result renderer. */
function fallbackResult(result: ToolResult, expanded: boolean, theme: Theme): Component {
	const output = resultText(result.content);
	if (!output) return new Container();
	const lines = output.split("\n");
	const shown = expanded ? lines : lines.slice(0, FALLBACK_PREVIEW_LINES);
	let text = shown.map((line) => theme.fg("toolOutput", line)).join("\n");
	const remaining = lines.length - shown.length;
	if (remaining > 0) {
		text += `${theme.fg("muted", `\n... (${remaining} more lines,`)} ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
	}
	return new Text(text, 0, 0);
}

/** A failure in a tool's own renderer or component, which is never grouping's. */
class ToolRendererError extends Error {}

function fromTool<T>(tool: string, operation: "renderCall" | "renderResult" | "render", draw: () => T): T {
	try {
		return draw();
	} catch (error) {
		throw new ToolRendererError(`${tool} ${operation} failed: ${errorText(error)}`, { cause: error });
	}
}

/**
 * Draw with `context`, whose `lastComponent` the renderer may read until `draw` returns, then take it
 * back. A component usually keeps the context it was drawn with, and one that kept its predecessor too
 * would hold everything its row has ever drawn.
 */
export function lendLast<C extends { lastComponent?: Component | undefined }, T>(
	context: C,
	draw: (context: C) => T,
): T {
	try {
		return draw(context);
	} finally {
		context.lastComponent = undefined;
	}
}

/**
 * The `renderers` of `tool`, with what `renderCall`, `renderResult` and their components' `render`
 * throw marked as the tool's, so that grouping can draw with them without answering for them.
 * Mouse and invalidate errors are not marked.
 */
function markToolFailures(tool: string, renderers: ToolRenderers): ToolRenderers {
	const { renderCall, renderResult } = renderers;
	// Each component is drawn through a stand-in. The tool still gets its own one back to reuse.
	const originals = new WeakMap<Component, Component>();
	const standInFor = (component: Component): Component => {
		const standIn: Component = {
			render: (width) => fromTool(tool, "render", () => component.render(width)),
			handleMouse: component.handleMouse && ((event) => component.handleMouse?.(event)),
			invalidate: () => component.invalidate?.(),
		};
		originals.set(standIn, component);
		return standIn;
	};
	const drawWith = <C extends { lastComponent: Component | undefined }>(context: C, draw: (own: C) => Component) =>
		standInFor(
			lendLast({ ...context, lastComponent: context.lastComponent && originals.get(context.lastComponent) }, draw),
		);
	return {
		renderShell: renderers.renderShell,
		renderCall:
			renderCall &&
			((args, theme, context) =>
				fromTool(tool, "renderCall", () => drawWith(context, (own) => renderCall(args, theme, own)))),
		renderResult:
			renderResult &&
			((result, options, theme, context) =>
				fromTool(tool, "renderResult", () => drawWith(context, (own) => renderResult(result, options, theme, own)))),
	} as ToolRenderers;
}

/**
 * One row of the transcript.
 * A row that throws shows its literal text, and is tried again at each render: what it draws can
 * change under it, as when it comes to head a run and draw the calls of the rows after it.
 */
class Row implements Component {
	/** Whether the row shows its literal text. */
	private failed = false;
	inner: Component & { setExpanded?: (expanded: boolean) => void };
	private readonly literal: () => string;
	/** Returns true when the failure is handled and the row is about to be replaced. */
	private readonly onError: (error: unknown) => boolean;

	constructor(inner: Row["inner"], literal: () => string, onError: (error: unknown) => boolean) {
		this.inner = inner;
		this.literal = literal;
		this.onError = onError;
	}

	replace(inner: Row["inner"]): void {
		this.inner = inner;
	}

	render(width: number): readonly string[] {
		try {
			const lines = this.inner.render(width);
			this.failed = false;
			return lines;
		} catch (error) {
			if (this.onError(error)) return [];
			this.failed = true;
			const text = printable(this.literal()).slice(0, RESULT_MAX_CHARS);
			return ["", ...wrapTextWithAnsi(text, width)];
		}
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		// A click on literal text is not the component's, and Pi would render it again to place it.
		if (this.failed) return undefined;
		return this.inner.handleMouse?.(event) as TuiMouseEventResult | undefined;
	}

	setExpanded(expanded: boolean): void {
		this.inner.setExpanded?.(expanded);
	}

	invalidate(): void {
		this.inner.invalidate?.();
	}
}

/** The painter behind {@link openTranscript}. */
class Painter implements Transcript {
	private readonly container = new Container();
	private readonly session: TranscriptSession;
	private readonly tui: TUI;
	private readonly host: TranscriptOptions["host"];
	private rows: TranscriptRows | undefined;
	private groupingError: unknown;
	/** The one error row, shown under the transcript. */
	private notice: string | undefined;
	private expanded = false;
	private disposed = false;
	private unsubscribe: (() => void) | undefined;
	/** The assistant message being streamed. */
	private live: AssistantRow | undefined;
	/** Calls of the current turn without a final result, as in Pi's `pendingTools`. */
	private readonly pending = new Map<string, ToolRow>();
	/** Every tool row on screen. */
	private readonly tools: ToolRow[] = [];
	private drawnMessages = new WeakSet<object>();
	private readonly drawnEntries = new Set<string>();
	/** A custom message Pi saved before announcing it, while that announcement may still arrive. */
	private echo: { customType: string; content: unknown; message?: Message } | undefined;
	/** The last status line, which is not repeated while it is still the last row. */
	private status: Component | undefined;
	/** How to finish each call whose base renderer last saw a partial result, to stop its timer. */
	private readonly partials = new Map<string, () => void>();

	constructor({ session, tui, host }: TranscriptOptions) {
		this.session = session;
		this.tui = tui;
		this.host = host;
		// Subscribing and reading happen in one synchronous step, so no event falls between them.
		this.guard(() => {
			this.unsubscribe = session.subscribe((event) => this.handle(event));
		});
		this.guard(() => {
			this.rows = this.queryRows();
		});
		this.guard(() => this.paint());
	}

	render(width: number): readonly string[] {
		if (this.disposed) return [];
		this.recover();
		let lines = this.container.render(width);
		if (this.groupingError !== undefined && this.rows) {
			this.recover();
			lines = this.container.render(width);
		}
		if (this.notice === undefined) return lines;
		const theme = this.theme();
		return [...lines, "", ...new Text(theme.fg("error", `Error: ${this.notice}`), 1, 0).render(width)];
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		let result: TuiMouseEventResult | undefined;
		this.guard(() => {
			result = this.container.handleMouse(event);
		});
		return result;
	}

	toggleExpanded(): void {
		this.expanded = !this.expanded;
		for (const child of this.container.children) {
			if (child instanceof Row) this.guard(() => child.setExpanded(this.expanded));
		}
		this.tui.requestRender();
	}

	invalidate(): void {
		for (const child of this.container.children) this.guard(() => child.invalidate?.());
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.guard(() => this.unsubscribe?.());
		this.finishPartials();
		this.guard(() => this.rows?.dispose());
		this.rows = undefined;
		this.container.clear();
	}

	private guard(action: () => void): void {
		try {
			action();
		} catch (error) {
			this.notice ??= errorText(error);
		}
	}

	/** Run a call into grouping. Its failure turns grouping off at the next render. */
	private grouped<T>(action: () => T): T | undefined {
		try {
			return action();
		} catch (error) {
			this.failGrouping(error);
			return undefined;
		}
	}

	private failGrouping(error: unknown): void {
		this.groupingError ??= error;
		this.tui.requestRender();
	}

	/** Rows to use now, none once grouping has failed. */
	private get grouping(): TranscriptRows | undefined {
		return this.groupingError === undefined ? this.rows : undefined;
	}

	/**
	 * Drop failed grouping and make its rows again as Pi's, each where it is and with what it was
	 * told, saved or not. It waits for a render, so that no row is replaced while being updated.
	 */
	private recover(): void {
		if (this.groupingError === undefined || !this.rows) return;
		const rows = this.rows;
		this.finishPartials();
		this.guard(() => rows.dispose());
		this.rows = undefined;
		this.notice ??= `Grouped rows are off for this transcript: ${errorText(this.groupingError)}`;
		for (const tool of this.tools) this.guard(() => this.remake(tool));
		for (const child of this.container.children) {
			if (child instanceof Row && child.inner instanceof AssistantMessageComponent) {
				const message = child.inner;
				this.guard(() => message.setHiddenThinkingLabel(THINKING_LABEL));
			}
		}
	}

	private queryRows(): TranscriptRows | undefined {
		let answer: TranscriptRows | undefined;
		const query: TranscriptRowsQuery = {
			version: 1,
			source: {
				sessionManager: this.session.sessionManager,
				drawsEntry: (entry) => this.drawsEntry(entry),
				capResult,
			},
			provide: (rows) => {
				const methods = ["rebuild", "observe", "renderers", "dispose"] as const;
				if (methods.every((name) => typeof rows?.[name] === "function")) answer ??= rows;
			},
		};
		this.host.events.emit(TRANSCRIPT_ROWS_QUERY_EVENT, query);
		return answer;
	}

	private drawsEntry(entry: SessionEntry): boolean {
		if (entry.type === "custom") return this.entryRow(entry) !== undefined;
		if (entry.type === "custom_message") return entry.display;
		return entry.type === "compaction" || (entry.type === "branch_summary" && Boolean(entry.summary));
	}

	/**
	 * Draw the saved entries and the turn in progress from scratch. A replay puts a compaction
	 * summary first; the running main transcript puts it `"last"` after `compaction_end` and at
	 * its `"inPlace"` position in the branch after an appended compaction entry.
	 */
	private paint(summaryAt?: "last" | "inPlace"): void {
		this.finishPartials();
		this.container.clear();
		this.pending.clear();
		this.tools.length = 0;
		this.drawnEntries.clear();
		this.drawnMessages = new WeakSet();
		this.live = undefined;

		const { sessionManager, state } = this.session;
		let entries = sessionManager.buildContextEntries();
		const streaming = state.streamingMessage?.role === "assistant" ? state.streamingMessage : undefined;
		const running = new Set(state.pendingToolCalls);
		const last = entries.at(-1);
		if (last?.type === "custom_message") {
			this.echo = last;
			queueMicrotask(() => {
				this.echo = undefined;
			});
		}
		const summary = entries[0];
		if (summaryAt === "last" && summary?.type === "compaction") entries = [...entries.slice(1), summary];
		else if (summaryAt === "inPlace" && summary?.type === "compaction") {
			const branch = sessionManager.getBranch();
			const after = new Set(branch.slice(branch.findIndex((entry) => entry.id === summary.id) + 1).map((e) => e.id));
			const kept = entries.slice(1);
			entries = [...kept.filter((e) => !after.has(e.id)), summary, ...kept.filter((e) => after.has(e.id))];
		}
		this.grouped(() => this.grouping?.rebuild({ entries, ...(streaming && { streaming }), running }));

		let turn: string[] = [];
		for (const entry of entries) {
			this.drawnEntries.add(entry.id);
			if (entry.type === "custom") {
				this.addEntry(entry);
				continue;
			}
			for (const message of sessionEntryToContextMessages(entry)) {
				const meta = { id: entry.id, timestamp: entry.timestamp };
				if (message.role === "assistant") turn = this.replayAssistant(message, meta);
				else if (message.role === "toolResult") this.applyResult(message);
				else {
					if (message.role === "user") turn = [];
					this.addMessage(message, meta);
				}
				this.drawnMessages.add(message);
			}
		}

		// Only the current turn can still finish: none once a user message or a new one follows it.
		const current = new Set(streaming ? [] : turn);
		for (const id of this.pending.keys()) if (!current.has(id)) this.pending.delete(id);
		// It had ended when it was read, so its arguments are complete.
		const seeded = [...this.pending.keys()];
		if (seeded.some((id) => running.has(id))) {
			for (const id of seeded) this.argsComplete(this.pending.get(id) as ToolRow);
		}
		for (const [id, tool] of this.pending) if (running.has(id)) this.started(tool);
		if (streaming) this.stream(streaming);
	}

	private handle(event: AgentSessionEvent): void {
		if (this.disposed) return;
		// Pi calls listeners unguarded, so nothing may escape this one.
		this.guard(() => {
			this.grouped(() => this.grouping?.observe(event));
			this.apply(event);
		});
		this.guard(() => this.tui.requestRender());
	}

	private apply(event: AgentSessionEvent): void {
		switch (event.type) {
			case "agent_start":
				this.pending.clear();
				break;
			case "message_start":
				if (event.message.role === "assistant") {
					// As in Pi, each message gets a new row and an unfinished one stays: a failed run announces its
					// error without ending the partial answer. A painter opened during this event already drew
					// this very object from `state.streamingMessage`.
					if (this.live?.message !== event.message) this.live = undefined;
					this.stream(event.message);
				} else this.addOnce(event.message);
				break;
			case "message_update":
				if (event.message.role === "assistant") this.stream(event.message);
				break;
			case "message_end":
				if (event.message.role === "assistant") this.finish(event.message);
				else if (event.message.role === "toolResult") this.applyResult(event.message);
				else this.addOnce(event.message);
				break;
			case "tool_execution_start": {
				// Nested calls are shown inside their parent's row.
				if (event.parentToolCallId) break;
				const tool = this.ensureTool(event.toolCallId, event.toolName, event.args);
				// A call starts only once its message has ended.
				this.argsComplete(tool);
				this.started(tool);
				break;
			}
			case "tool_execution_update": {
				const tool = this.pending.get(event.toolCallId);
				if (tool) this.setResult(tool, { ...event.partialResult, isError: false }, true);
				break;
			}
			case "tool_execution_end": {
				const tool = this.pending.get(event.toolCallId);
				if (!tool) break;
				this.setResult(tool, { ...event.result, isError: event.isError, durationMs: event.durationMs });
				this.pending.delete(event.toolCallId);
				break;
			}
			case "agent_end":
				if (this.live) this.container.removeChild(this.live.row);
				this.live = undefined;
				this.pending.clear();
				break;
			case "entry_appended":
				this.appended(event.entry);
				break;
			case "compaction_end":
				if (event.aborted) {
					if (event.reason === "manual") this.addError("Error: Compaction cancelled");
					else this.addStatus("Auto-compaction cancelled");
				} else if (event.result) this.paint("last");
				else if (event.errorMessage) {
					if (event.reason === "manual") this.addError(`Error: ${event.errorMessage}`);
					else this.addLine("error", event.errorMessage, 1);
				}
				break;
			case "auto_retry_end":
				if (!event.success) {
					this.addError(`Error: Retry failed after ${event.attempt} attempts: ${event.finalError || "Unknown error"}`);
				}
				break;
			case "summarization_retry_scheduled":
				this.addError(`Error: ${event.errorMessage}`);
		}
	}

	private appended(entry: SessionEntry): void {
		if (entry.type === "compaction") {
			this.paint("inPlace");
			return;
		}
		if (this.drawnEntries.has(entry.id)) return;
		this.drawnEntries.add(entry.id);
		if (entry.type === "custom") this.addEntry(entry);
		else if (entry.type === "custom_message") {
			for (const message of sessionEntryToContextMessages(entry)) this.addMessage(message, {});
		}
	}

	private settings() {
		const settings = this.host.getSettings();
		return {
			outputPad: settings.outputPad === 0 ? 0 : 1,
			hideThinking: settings.hideThinkingBlock ?? false,
			imageWidthCells: settings.terminal?.imageWidthCells ?? 60,
			codeBlockIndent: settings.markdown?.codeBlockIndent ?? "  ",
		};
	}

	/** The arguments Pi's Markdown rows share. */
	private markdown() {
		const { codeBlockIndent, outputPad } = this.settings();
		return {
			theme: { ...getMarkdownTheme(), codeBlockIndent },
			outputPad,
			transformers: this.session.extensionRunner.getMarkdownTransformers(),
		};
	}

	private theme(): Theme {
		return this.session.extensionRunner.getUIContext().theme;
	}

	private row(component: Row["inner"], literal: () => string, tool = false): Row {
		const row = new Row(component, literal, (error) => {
			if (!tool || !this.grouping || error instanceof ToolRendererError) return false;
			this.failGrouping(error);
			return true;
		});
		this.container.addChild(row);
		return row;
	}

	private addSpacer(): void {
		this.container.addChild(new Spacer(1));
	}

	private addLine(color: "dim" | "error", message: string, padding: number): Row {
		this.addSpacer();
		const line: Component = {
			render: (width) => new Text(this.theme().fg(color, message), padding, 0).render(width),
			invalidate() {},
		};
		return this.row(line, () => message);
	}

	/** Pi's `showStatus`. */
	private addStatus(message: string): void {
		if (this.status !== undefined && this.container.children.at(-1) === this.status) return;
		this.status = this.addLine("dim", message, 1);
	}

	private addError(message: string): void {
		this.addLine("error", message, this.settings().outputPad);
	}

	/** Draw a user or custom message that arrived by event, unless it was already drawn. */
	private addOnce(message: Message): void {
		if (this.drawnMessages.has(message)) return;
		const { echo } = this;
		if (message.role === "custom" && echo?.customType === message.customType && echo.content === message.content) {
			// Only the announcements of one message object are the saved one's echo.
			echo.message ??= message;
			if (echo.message === message) return;
		}
		this.drawnMessages.add(message);
		this.addMessage(message, {});
	}

	/** Pi's `addMessageToChat`, without the assistant and tool result roles. */
	private addMessage(message: Message, { id, timestamp }: MessageMeta): void {
		const { theme, outputPad, transformers } = this.markdown();
		let component: Row["inner"];
		let literal: string;
		switch (message.role) {
			case "user": {
				const text = contentText(message.content);
				if (!text) return;
				if (this.container.children.length > 0) this.addSpacer();
				const skill = parseSkillBlock(text);
				if (!skill) {
					component = new UserMessageComponent(text, theme, outputPad, transformers, id, timestamp);
					literal = text;
					break;
				}
				const block = new SkillInvocationMessageComponent(skill, theme, outputPad, transformers, id, timestamp);
				block.setExpanded(this.expanded);
				this.row(block, () => skill.content);
				const { userMessage } = skill;
				if (!userMessage) return;
				this.addSpacer();
				component = new UserMessageComponent(userMessage, theme, outputPad, transformers, id, timestamp);
				literal = userMessage;
				break;
			}
			case "bashExecution": {
				const shell = new BashExecutionComponent(message.command, this.tui, message.excludeFromContext, outputPad);
				if (message.output) shell.appendOutput(message.output);
				shell.setComplete(
					message.exitCode,
					message.cancelled,
					// Pi's row only reads that the output was truncated.
					message.truncated ? ({ truncated: true } as Parameters<typeof shell.setComplete>[2]) : undefined,
					message.fullOutputPath,
					message.fullOutputError,
				);
				component = shell;
				literal = `${message.command}\n${message.output}`;
				break;
			}
			case "custom": {
				if (!message.display) return;
				const renderer = this.session.extensionRunner.getMessageRenderer(message.customType);
				component = new CustomMessageComponent(message, renderer, theme, outputPad, transformers, id, timestamp);
				literal = contentText(message.content);
				break;
			}
			case "compactionSummary":
				this.addSpacer();
				component = new CompactionSummaryMessageComponent(message, theme, outputPad, transformers, id, timestamp);
				literal = message.summary;
				break;
			case "branchSummary":
				this.addSpacer();
				component = new BranchSummaryMessageComponent(message, theme, outputPad, transformers, id, timestamp);
				literal = message.summary;
				break;
			default:
				return;
		}
		if ("setExpanded" in component) component.setExpanded?.(this.expanded);
		this.row(component, () => literal);
	}

	/** Pi's `CustomEntryComponent`: nothing when the renderer draws nothing. */
	private entryRow(entry: CustomEntry): Row["inner"] | undefined {
		const renderer = this.session.extensionRunner.getEntryRenderer(entry.customType);
		if (!renderer) return undefined;
		const { outputPad } = this.settings();
		let expanded = this.expanded;
		const root = new Container();
		const build = (): boolean => {
			root.clear();
			const theme = this.theme();
			let component: Component | undefined;
			try {
				component = renderer(entry, { expanded, keyText, keyHint }, theme);
			} catch (error) {
				const box = new Box(outputPad, 1, (text) => theme.bg("customMessageBg", text));
				const failure = `[${entry.customType}] renderer failed: ${errorText(error)}`;
				box.addChild(new Text(theme.fg("error", failure), 0, 0));
				component = box;
			}
			if (!component) return false;
			root.addChild(new Spacer(1));
			root.addChild(component);
			return true;
		};
		if (!build()) return undefined;
		return {
			render: (width) => root.render(width),
			handleMouse: (event: TuiMouseEvent) => root.handleMouse(event),
			setExpanded: (next: boolean) => {
				expanded = next;
				build();
			},
			invalidate: () => {
				root.invalidate();
				build();
			},
		};
	}

	private addEntry(entry: CustomEntry): void {
		const component = this.entryRow(entry);
		if (!component) return;
		const row = this.row(component, () => entry.customType);
		// An entry appended during a stream goes above the streaming message.
		if (!this.live) return;
		const { children } = this.container;
		children.pop();
		children.splice(children.indexOf(this.live.row), 0, row);
	}

	private assistant(message: Message | undefined, { id, timestamp }: MessageMeta): AssistantMessageComponent {
		const { theme, outputPad, transformers } = this.markdown();
		return new AssistantMessageComponent(
			message as AssistantMessage | undefined,
			this.settings().hideThinking,
			theme,
			this.grouped(() => this.grouping?.hiddenThinkingLabel) ?? THINKING_LABEL,
			outputPad,
			transformers,
			id,
			timestamp,
		);
	}

	private assistantText(message: Message): string {
		return contentText((message as { content: ContentPart[] }).content, !this.settings().hideThinking);
	}

	/** The message Pi shows for a turn that was aborted or failed, and nothing for any other. */
	private failure(message: AssistantMessage): string | undefined {
		if (message.stopReason === "error") return message.errorMessage || "Error";
		if (message.stopReason !== "aborted") return undefined;
		const attempts = this.session.retryAttempt;
		if (attempts === 0) return "Operation aborted";
		return `Aborted after ${attempts} retry attempt${attempts > 1 ? "s" : ""}`;
	}

	/** One saved assistant turn. Returns the IDs of its calls. */
	private replayAssistant(message: AssistantMessage, meta: MessageMeta): string[] {
		this.row(this.assistant(message, meta), () => this.assistantText(message));
		const failure = this.failure(message);
		const calls: string[] = [];
		for (const part of message.content) {
			if (part.type !== "toolCall") continue;
			const tool = this.addTool(part.id, part.name, part.arguments);
			calls.push(part.id);
			if (failure === undefined) this.pending.set(part.id, tool);
			else this.fail(tool, failure);
		}
		return calls;
	}

	/** Show the assistant message in progress and a row for each call it has announced. */
	private stream(message: AssistantMessage): void {
		let live = this.live;
		if (!live) {
			const component = this.assistant(undefined, {});
			const record = { component, message } as AssistantRow;
			record.row = this.row(component, () => this.assistantText(record.message));
			live = record;
			this.live = live;
		}
		live.message = message;
		live.component.updateContent(message, true);
		for (const part of message.content) {
			if (part.type !== "toolCall") continue;
			const tool = this.pending.get(part.id);
			if (tool) {
				tool.args = part.arguments;
				tool.component.updateArgs(part.arguments);
			} else this.ensureTool(part.id, part.name, part.arguments);
		}
	}

	private finish(message: AssistantMessage): void {
		if (this.drawnMessages.has(message)) return;
		if (!this.live) this.stream(message);
		const live = this.live as AssistantRow;
		const failure = this.failure(message);
		// The session's own message is left as it is.
		const shown = message.stopReason === "aborted" ? { ...message, errorMessage: failure as string } : message;
		live.message = shown;
		live.component.updateContent(shown, false);
		// Every pending call, as Pi does: the message of a failed run names none of them.
		for (const tool of this.pending.values()) {
			if (failure === undefined) this.argsComplete(tool);
			else this.fail(tool, failure);
		}
		if (failure !== undefined) this.pending.clear();
		this.drawnMessages.add(message);
		this.live = undefined;
	}

	/** A saved result completes a call that has none yet. */
	private applyResult(message: Extract<Message, { role: "toolResult" }>): void {
		const tool = this.pending.get(message.toolCallId);
		if (!tool) return;
		this.setResult(tool, message);
		this.pending.delete(message.toolCallId);
	}

	private setResult(tool: ToolRow, value: Parameters<ToolExecutionComponent["updateResult"]>[0], partial = false) {
		tool.result = { value, partial };
		tool.component.updateResult(value, partial);
	}

	private fail(tool: ToolRow, message: string): void {
		this.setResult(tool, { content: [{ type: "text", text: message }], isError: true });
	}

	private started(tool: ToolRow): void {
		tool.started = true;
		tool.component.markExecutionStarted();
	}

	private argsComplete(tool: ToolRow): void {
		tool.argsComplete = true;
		tool.component.setArgsComplete();
	}

	private ensureTool(id: string, name: string, args: unknown): ToolRow {
		let tool = this.pending.get(id);
		if (!tool) {
			tool = this.addTool(id, name, args);
			this.pending.set(id, tool);
		}
		return tool;
	}

	private toolComponent(name: string, id: string, args: unknown): ToolExecutionComponent {
		const { outputPad, imageWidthCells } = this.settings();
		const component = new ToolExecutionComponent(
			name,
			id,
			args,
			// Images show their text fallback: a sliced viewport can cut an image sequence.
			{ showImages: false, imageWidthCells, outputPad },
			this.definition(name) as ConstructorParameters<typeof ToolExecutionComponent>[4],
			this.tui,
			this.session.sessionManager.getCwd(),
		);
		component.setExpanded(this.expanded);
		return component;
	}

	private addTool(id: string, name: string, args: unknown): ToolRow {
		const tool = { id, name, args, component: this.toolComponent(name, id, args) } as ToolRow;
		const literal = () =>
			`${name} ${JSON.stringify(tool.args)}\n${resultText((tool.result?.value.content ?? []) as ToolResult["content"])}`;
		tool.row = this.row(tool.component, literal, true);
		this.tools.push(tool);
		return tool;
	}

	private remake(tool: ToolRow): void {
		tool.component = this.toolComponent(tool.name, tool.id, tool.args);
		tool.row.replace(tool.component);
		if (tool.argsComplete) tool.component.setArgsComplete();
		if (tool.started) tool.component.markExecutionStarted();
		if (tool.result) tool.component.updateResult(tool.result.value, tool.result.partial);
	}

	/**
	 * The renderers of a row: the child's chain, without the compact-tools layer, capped, and then
	 * grouped if a provider answered.
	 */
	private definition(name: string): ToolRenderers | undefined {
		let base: ToolRenderers | undefined;
		let native: ToolRenderers | undefined;
		this.guard(() => {
			base = this.baseRenderers(name);
			native = base;
			const resolved = this.session.extensionRunner.resolveToolRenderers(name, () => base);
			native = unwrapCompactRenderers(resolved, base);
		});
		const rows = this.grouping;
		if (rows && native) native = markToolFailures(name, native);
		const capped = native && this.capped(native);
		if (!rows) return capped;
		// With no result renderer, grouping draws the text itself. It must see none, as in the main chat.
		const bare =
			native && !native.renderResult
				? ({ renderShell: native.renderShell, renderCall: native.renderCall } as ToolRenderers)
				: undefined;
		const grouped = this.grouped(() => rows.renderers(name, bare ?? capped));
		if (this.groupingError !== undefined) return capped;
		if (!grouped || !bare || grouped.renderResult) return grouped && this.watched(grouped);
		// Grouping leaves this tool to Pi, which draws the result, so it takes the capped fallback.
		return this.watched({
			renderShell: grouped.renderShell,
			renderCall: grouped.renderCall,
			renderResult: capped?.renderResult,
		} as ToolRenderers);
	}

	/** Pi's merge of the tool's own renderers with the built-in ones of the same name. */
	private baseRenderers(name: string): ToolRenderers | undefined {
		const own = this.session.getToolDefinition(name) as ToolRenderers | undefined;
		const create = Object.hasOwn(BUILT_IN_DEFINITIONS, name) ? BUILT_IN_DEFINITIONS[name] : undefined;
		const builtIn = create?.(this.session.sessionManager.getCwd()) as ToolRenderers | undefined;
		if (!builtIn) return own;
		const source = own ?? builtIn;
		return {
			renderShell: source.renderShell,
			renderCall: own?.renderCall ?? builtIn.renderCall,
			renderResult: own?.renderResult ?? builtIn.renderResult,
		} as ToolRenderers;
	}

	/** Cap what an expanded row draws, and remember partial results so their timers can stop. */
	private capped(base: ToolRenderers): ToolRenderers {
		const { renderCall, renderResult } = base;
		return {
			renderShell: base.renderShell,
			renderCall: renderCall && ((args, theme, context) => lendLast(context, (own) => renderCall(args, theme, own))),
			renderResult: (result, options, theme, context) => {
				const shown = options.expanded ? capResult(result) : result;
				if (!renderResult) return fallbackResult(shown, options.expanded, theme);
				let component: Component | undefined;
				if (options.isPartial) {
					this.partials.set(context.toolCallId, () => {
						const final = { ...context, isPartial: false, lastComponent: component };
						lendLast(final, (own) => renderResult(shown, { ...options, isPartial: false }, theme, own));
					});
				} else this.partials.delete(context.toolCallId);
				component = lendLast(context, (own) => renderResult(shown, options, theme, own));
				return component;
			},
		} as ToolRenderers;
	}

	/** Grouped renderers, with grouping's own failures counted against it. Pi itself swallows them. */
	private watched(renderers: ToolRenderers): ToolRenderers {
		const watch = <A extends unknown[], R>(render: ((...args: A) => R) | undefined) =>
			render &&
			((...args: A): R => {
				try {
					return render(...args);
				} catch (error) {
					if (!(error instanceof ToolRendererError)) this.failGrouping(error);
					throw error;
				}
			});
		return {
			renderShell: renderers.renderShell,
			renderCall: watch(renderers.renderCall),
			renderResult: watch(renderers.renderResult),
		} as ToolRenderers;
	}

	private finishPartials(): void {
		for (const finish of this.partials.values()) {
			try {
				finish();
			} catch {
				// The row is being dropped, so what it would have drawn no longer matters.
			}
		}
		this.partials.clear();
	}
}

/**
 * Paint `session` with stock Pi's rows and follow it until the transcript is disposed.
 *
 * Parameters:
 *     options (TranscriptOptions): The session to draw, the TUI that shows it and the `pi` of
 *         the session that shows it.
 *
 * Returns:
 *     Transcript: The component. It never throws: a failure shows as an error row.
 */
export function openTranscript(options: TranscriptOptions): Transcript {
	return new Painter(options);
}

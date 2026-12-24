/**
 * The grouped rows a transcript painter gets for another session. A test-only painter drives the
 * provider through the contract, with real child sessions and Pi's real tool rows.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AgentSessionEvent,
	type ExtensionAPI,
	initTheme,
	SessionManager,
	ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { deferred } from "@nredd/pi-test-lib/deferred";
import {
	createHarness,
	fauxAssistantMessage,
	fauxText,
	fauxThinking,
	fauxToolCall,
	type Harness,
} from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, expect, it } from "vitest";
import registerCompactTools from "../../src/index.ts";
import {
	TRANSCRIPT_ROWS_QUERY_EVENT,
	type TranscriptRows,
	type TranscriptRowsQuery,
	type TranscriptSession,
	unwrapCompactRenderers,
} from "../../src/transcript.ts";

const ONE = "● Read a.txt · 2 lines";
const BOTH = "● Read 2 files (a.txt, +1)";
/** A closed run ends in its duration, which depends on the clock. */
const DURATION = / · \d[\d.]*m?s$/;
const tui = { requestRender() {} } as unknown as TUI;

const cleanups: (() => void | Promise<void>)[] = [];
let cwd: string;

beforeEach(() => {
	initTheme("dark", false);
	const scratch = makeOwnedTempDir("compact-rows-");
	cleanups.push(scratch.remove);
	cwd = join(scratch.dir, "repo");
	mkdirSync(cwd);
	for (const name of ["a.txt", "b.txt", "c.txt", "d.txt"]) writeFileSync(join(cwd, name), "alpha\nbeta\n");
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The session that shows the transcripts: stock interactive mode with this extension. */
async function parentSession(settings: Record<string, unknown> = {}) {
	let pi: ExtensionAPI | undefined;
	const host: InteractiveHarness = await createInteractiveHarness({
		cwd,
		columns: 100,
		rows: 50,
		initialActiveToolNames: ["read"],
		settings: { hideThinkingBlock: true, terminal: { showImages: false }, ...settings },
		extensionFactories: [
			registerCompactTools,
			(api) => {
				pi = api;
			},
		],
	});
	cleanups.push(() => host.dispose());
	const query = (source: TranscriptRowsQuery["source"]): TranscriptRows[] => {
		const answers: TranscriptRows[] = [];
		(pi as ExtensionAPI).events.emit(TRANSCRIPT_ROWS_QUERY_EVENT, {
			version: 1,
			source,
			provide: (rows: TranscriptRows) => answers.push(rows),
		} satisfies TranscriptRowsQuery);
		return answers;
	};
	return { host, query };
}

type Parent = Awaited<ReturnType<typeof parentSession>>;

/** Where a child session stops inside an extension handler, which Pi awaits before it tells listeners. */
interface Pause {
	event: "message_start" | "message_update" | "message_end" | "tool_call";
	matches?: (event: unknown) => boolean;
	reached: ReturnType<typeof deferred<void>>;
	release: ReturnType<typeof deferred<void>>;
}

const pauseAt = (event: Pause["event"], matches?: Pause["matches"]): Pause => ({
	event,
	matches,
	reached: deferred<void>(),
	release: deferred<void>(),
});

async function childSession(pauses: Pause[] = []): Promise<Harness> {
	const child = await createHarness({
		cwd,
		initialActiveToolNames: ["read"],
		extensionFactories: [
			(pi) => {
				for (const pause of pauses) {
					let paused = false;
					pi.on(pause.event as "message_end", async (event) => {
						if (paused || pause.matches?.(event) === false) return;
						paused = true;
						pause.reached.resolve();
						await pause.release.promise;
					});
				}
			},
		],
	});
	cleanups.push(child.cleanup);
	return child;
}

const roleIs = (role: string) => (event: unknown) => (event as { message: { role: string } }).message.role === role;

const turn = (content: Parameters<typeof fauxAssistantMessage>[0], stopReason: "stop" | "toolUse" = "toolUse") =>
	Object.assign(fauxAssistantMessage(content, { stopReason }), { durationMs: 1 });
const read = (path: string) => turn([fauxToolCall("read", { path })]);
const done = () => turn([], "stop");

/** A test-only painter: tool rows in call order, each drawn with the provider's renderers. */
class Painter {
	readonly components = new Map<string, ToolExecutionComponent>();
	private unsubscribe: (() => void) | undefined;

	readonly session: TranscriptSession;
	readonly rows: TranscriptRows;
	/** Entry types this painter draws a row for. */
	readonly draws: ReadonlySet<string>;

	constructor(session: TranscriptSession, rows: TranscriptRows, draws: ReadonlySet<string> = new Set(["compaction"])) {
		this.session = session;
		this.rows = rows;
		this.draws = draws;
	}

	static source(
		session: TranscriptSession,
		draws: ReadonlySet<string> = new Set(["compaction"]),
	): TranscriptRowsQuery["source"] {
		return {
			sessionManager: session.sessionManager,
			drawsEntry: (entry) => draws.has(entry.type),
			capResult: (result) => result,
		};
	}

	static open(parent: Parent, session: TranscriptSession, draws?: ReadonlySet<string>): Painter {
		const [rows] = parent.query(Painter.source(session, draws));
		const painter = new Painter(session, rows as TranscriptRows, draws);
		painter.attach();
		return painter;
	}

	/** Subscribe and read the snapshot in one synchronous step. */
	attach(): void {
		this.unsubscribe = this.session.subscribe((event) => this.follow(event));
		this.replay();
		cleanups.push(() => this.close());
	}

	/** Set by a compaction: the running main chat then draws the summary below what it retained. */
	private summaryLast = false;

	private entries() {
		const entries = this.session.sessionManager.buildContextEntries();
		const [first, ...retained] = entries;
		return this.summaryLast && first?.type === "compaction" ? [...retained, first] : entries;
	}

	replay(): void {
		const { state } = this.session;
		const streaming = state.streamingMessage?.role === "assistant" ? state.streamingMessage : undefined;
		this.rows.rebuild({ entries: this.entries(), streaming, running: state.pendingToolCalls });
		this.redraw();
	}

	/** New components for what the session holds, without telling the provider. */
	redraw(): void {
		this.components.clear();
		const { state } = this.session;
		const streaming = state.streamingMessage?.role === "assistant" ? state.streamingMessage : undefined;
		for (const entry of this.entries()) {
			if (entry.type === "message") this.message(entry.message);
		}
		if (streaming) this.message(streaming);
		for (const id of state.pendingToolCalls) this.components.get(id)?.markExecutionStarted();
	}

	follow(event: AgentSessionEvent): void {
		this.rows.observe(event);
		if (
			(event.type === "compaction_end" && event.result) ||
			(event.type === "entry_appended" && event.entry.type === "compaction")
		) {
			this.summaryLast = true;
			this.replay();
		}
		if (event.type === "message_update" || event.type === "message_end") this.message(event.message);
		if (event.type === "tool_execution_start") this.components.get(event.toolCallId)?.markExecutionStarted();
		if (event.type === "tool_execution_end") {
			this.components.get(event.toolCallId)?.updateResult({ ...event.result, isError: event.isError });
		}
	}

	private message(message: TranscriptSession["state"]["messages"][number]): void {
		if (message.role === "toolResult") this.components.get(message.toolCallId)?.updateResult(message);
		if (message.role !== "assistant") return;
		for (const part of message.content) {
			if (part.type === "toolCall") this.row(part.name, part.id, part.arguments);
		}
	}

	private row(name: string, id: string, args: unknown): void {
		let component = this.components.get(id);
		if (!component) {
			const definition = this.session.getToolDefinition(name);
			const base = unwrapCompactRenderers(definition, definition);
			component = new ToolExecutionComponent(name, id, args, {}, this.rows.renderers(name, base), tui, cwd);
			this.components.set(id, component);
		}
		component.updateArgs(args);
		component.setArgsComplete();
	}

	expand(expanded: boolean): void {
		for (const component of this.components.values()) component.setExpanded(expanded);
	}

	/** The painted rows as text, without blank rows and durations. */
	lines(): string[] {
		return [...this.components.values()]
			.flatMap((component) => component.render(100))
			.map((line) => plain(line))
			.filter(Boolean);
	}

	close(): void {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.rows.dispose();
	}
}

const plain = (line: string): string => stripTerminalSequences(line).trim().replace(DURATION, "");

/** The main transcript's tool rows. */
async function mainRows(parent: Parent): Promise<string[]> {
	await parent.host.settle();
	return parent.host
		.viewport()
		.map((line) => plain(line))
		.filter((line) => line.startsWith("●"));
}

/** Run one prompt of `turns` to completion. */
async function ask(harness: Harness, turns: ReturnType<typeof turn>[]): Promise<void> {
	harness.setResponses([...turns, done()]);
	await harness.session.prompt("go");
	await harness.session.waitForIdle();
}

async function childWithReads(...paths: string[]): Promise<Harness> {
	const child = await childSession();
	await ask(child, paths.map(read));
	return child;
}

it("keeps two transcripts and the main one apart through open, expand, reconfigure and dispose", async () => {
	const parent = await parentSession();
	parent.host.harness.setResponses([read("a.txt"), read("b.txt"), done()]);
	await parent.host.submit("go");
	expect(await mainRows(parent)).toEqual([BOTH]);

	const first = Painter.open(parent, (await childWithReads("c.txt", "d.txt")).session);
	const second = Painter.open(parent, (await childWithReads("b.txt", "a.txt")).session);
	const grouped = ["● Read 2 files (c.txt, +1)"];
	const other = ["● Read 2 files (b.txt, +1)"];
	expect(first.lines()).toEqual(grouped);
	expect(second.lines()).toEqual(other);
	expect(await mainRows(parent)).toEqual([BOTH]);

	first.expand(true);
	expect(first.lines()).toContain("▾ Read 2 files (c.txt, +1)");
	expect(second.lines()).toEqual(other);
	expect(await mainRows(parent)).toEqual([BOTH]);
	first.expand(false);

	// The viewers keep the config they cloned, also when their rows repaint and when they rebuild.
	await parent.host.submit("/compact-tools group off");
	expect(await mainRows(parent)).toEqual(["● Read a.txt · 2 lines", "● Read b.txt · 2 lines"]);
	first.expand(true);
	first.expand(false);
	expect(first.lines()).toEqual(grouped);
	second.replay();
	expect(second.lines()).toEqual(other);

	const later = Painter.open(parent, first.session);
	expect(later.lines()).toEqual(["● Read c.txt · 2 lines", "● Read d.txt · 2 lines"]);

	first.close();
	first.close();
	expect(second.lines()).toEqual(other);
	expect(await mainRows(parent)).toEqual(["● Read a.txt · 2 lines", "● Read b.txt · 2 lines"]);
});

/** A transcript whose calls were read from a saved message that never got results. */
function savedSession(message: ReturnType<typeof turn>): TranscriptSession {
	const sessionManager = SessionManager.inMemory(cwd);
	sessionManager.appendMessage(message);
	return {
		sessionManager,
		state: { pendingToolCalls: new Set<string>() },
		getToolDefinition: () => undefined,
		subscribe: () => () => {},
	} as unknown as TranscriptSession;
}

const start = (toolCallId: string): AgentSessionEvent => ({
	type: "tool_execution_start",
	toolCallId,
	toolName: "read",
	args: {},
});

/**
 * A saved `edit` call whose renderer keeps `invalidate`, as Pi's does until its diff preview is
 * ready. `late` collects those callbacks.
 */
function savedEdit(): { session: TranscriptSession; late: (() => void)[] } {
	const late: (() => void)[] = [];
	const session = savedSession(turn([fauxText("Editing"), fauxToolCall("edit", { path: "a.txt", edits: [] })]));
	session.getToolDefinition = () =>
		({
			name: "edit",
			renderCall: (_args: unknown, _theme: unknown, context: { invalidate: () => void }) => {
				late.push(context.invalidate);
				return { render: () => ["edit a.txt"], invalidate() {} };
			},
			renderResult: () => ({ render: () => ["edited"], invalidate() {} }),
		}) as unknown as ReturnType<TranscriptSession["getToolDefinition"]>;
	return { session, late };
}

/** Compact, keeping the last message, and return the appended entry. */
function compact(sessionManager: TranscriptSession["sessionManager"]) {
	const manager = sessionManager as SessionManager;
	const kept = [...manager.buildContextEntries()].reverse().find((entry) => entry.type === "message");
	manager.appendCompaction("summary", (kept as { id: string }).id, 1);
	return manager.getLeafEntry() as Extract<AgentSessionEvent, { type: "entry_appended" }>["entry"];
}

it.each([
	["rebuild", (painter: Painter) => painter.replay()],
	[
		"compaction",
		(painter: Painter) => {
			painter.follow({
				type: "compaction_end",
				reason: "manual",
				result: { summary: "summary", firstKeptEntryId: "", tokensBefore: 1 },
				aborted: false,
				willRetry: false,
			});
		},
	],
	[
		"boundary compaction",
		(painter: Painter) => {
			painter.follow({ type: "entry_appended", entry: compact(painter.session.sessionManager) });
		},
	],
	["dispose", (painter: Painter) => painter.rows.dispose()],
])("does not let a late repaint of a row dropped by %s take its call back", async (name, drop) => {
	const parent = await parentSession();
	const { session, late } = savedEdit();
	const painter = Painter.open(parent, session);
	const [dropped] = [...painter.components.values()] as [ToolExecutionComponent];
	const repaintDropped = late[0] as () => void;
	dropped.updateResult({ content: [], details: undefined, isError: false });
	drop(painter);
	const rows = painter.lines();
	repaintDropped();
	repaintDropped();
	expect(dropped.render(100).map(plain).filter(Boolean)).toEqual([]);
	// The others end here: after a compaction the summary ends the run, and a disposed one has none.
	if (name !== "rebuild") return;
	// A call that joins the run still repaints the row that is shown.
	const next = read("b.txt");
	painter.follow({ type: "message_start", message: next });
	painter.follow({ type: "message_update", message: next, assistantMessageEvent: {} as never });
	await Promise.resolve();
	expect(painter.lines()).not.toEqual(rows);
	expect(painter.lines().join()).toContain("2 ");
});

it("keeps its rows at an appended entry that Pi does not redraw for", async () => {
	const parent = await parentSession();
	const { session, late } = savedEdit();
	const manager = session.sessionManager as SessionManager;
	const older = compact(manager);
	compact(manager);
	const painter = Painter.open(parent, session);
	const [row] = [...painter.components.values()] as [ToolExecutionComponent];
	manager.appendCustomEntry("card", {});
	// An older compaction does not lead the context, and another entry is no compaction.
	for (const entry of [older, manager.getLeafEntry() as typeof older]) {
		painter.rows.observe({ type: "entry_appended", entry });
		(late[0] as () => void)();
		expect(row.render(100).map(plain).filter(Boolean)).not.toEqual([]);
	}
});

it.each([
	["mid-message, after the message started", pauseAt("message_start", roleIs("assistant"))],
	["mid-message, while its call streams", pauseAt("message_update")],
	["between the end of a message and its save", pauseAt("message_end", roleIs("assistant"))],
	["mid-tool", pauseAt("tool_call")],
])("shows live rows when opened %s", async (_name, pause) => {
	const parent = await parentSession();
	const child = await childSession([pause]);
	const running = ask(child, [read("a.txt"), read("b.txt")]);
	await pause.reached.promise;
	const painter = Painter.open(parent, child.session);
	pause.release.resolve();
	await running;
	expect(painter.lines()).toEqual([BOTH]);
});

it("shows a call that was already running as pending until its result", async () => {
	const second = pauseAt("tool_call", (event) => (event as { input: { path: string } }).input.path === "b.txt");
	const parent = await parentSession();
	const child = await childSession([second]);
	const running = ask(child, [read("a.txt"), read("b.txt")]);
	await second.reached.promise;
	const painter = Painter.open(parent, child.session);
	expect(painter.lines()).toEqual(["○ 2 calls · Reading b.txt"]);
	second.release.resolve();
	await running;
	expect(painter.lines()).toEqual([BOTH]);
});

it("ends a run at a message that was opened before it was saved", async () => {
	const prompted = pauseAt("message_end", (event) => {
		const { role, content } = (event as { message: { role: string; content: unknown } }).message;
		return role === "user" && JSON.stringify(content).includes("again");
	});
	const parent = await parentSession();
	const child = await childSession([prompted]);
	await ask(child, [read("a.txt")]);
	child.setResponses([read("b.txt"), done()]);
	const running = child.session.prompt("again");
	await prompted.reached.promise;
	const painter = Painter.open(parent, child.session);
	prompted.release.resolve();
	await running;
	await child.session.waitForIdle();
	expect(painter.lines()).toEqual([ONE, "● Read b.txt · 2 lines"]);
});

it("treats a saved call as live once it starts executing", async () => {
	const parent = await parentSession();
	const painter = Painter.open(
		parent,
		savedSession(turn([fauxToolCall("read", { path: "a.txt" }), fauxToolCall("Agent", {})])),
	);
	const [first, second] = [...painter.components.keys()];
	const restored = painter.lines();
	painter.follow(start(first as string));
	painter.follow({
		type: "tool_execution_update",
		toolCallId: first as string,
		toolName: "read",
		args: {},
		partialResult: { content: [], details: undefined },
	});
	painter.expand(false);
	expect(painter.lines()).not.toEqual(restored);
	expect(painter.lines().join()).toContain("Reading");
	// Neither a call that is not grouped nor one without a row has grouping state to change.
	painter.follow(start(second as string));
	painter.follow(start("unknown"));
});

it("expands one result of a viewer's group by click, in the viewer's own state", async () => {
	// Only a body that is cut off takes a click.
	for (const name of ["a.txt", "b.txt"]) writeFileSync(join(cwd, name), "1\n2\n3\n4\n5\n6\n");
	const parent = await parentSession();
	const painter = Painter.open(parent, (await childWithReads("a.txt", "b.txt")).session);
	await parent.host.submit("/compact-tools group off");
	painter.expand(true);
	const [head] = [...painter.components.values()] as [ToolExecutionComponent];
	const rendered = head.render(100).map((line) => plain(line));
	const y = rendered.findIndex((line) => line.includes("read b.txt"));
	const click = { type: "click", button: "left", x: 4, y, width: 100, height: rendered.length };
	expect(head.handleMouse(click as Parameters<typeof head.handleMouse>[0])).toMatchObject({ handled: true });
	const lines = painter.lines();
	// The other body stays cut off and the group stays open.
	expect(lines[0]).toBe("▾ Read 2 files (a.txt, +1)");
	expect(lines.filter((line) => line === "6")).toHaveLength(1);
});

it("shows prose that is streaming when opened above its calls", async () => {
	const pause = pauseAt("message_update", (event) => {
		const { content } = (event as { message: { content: { type: string }[] } }).message;
		return content.some((part) => part.type === "text") && content.some((part) => part.type === "toolCall");
	});
	const parent = await parentSession();
	const child = await childSession([pause]);
	const prose = turn([fauxText("Looking"), fauxToolCall("read", { path: "b.txt" })]);
	const running = ask(child, [read("a.txt"), prose]);
	await pause.reached.promise;
	const painter = Painter.open(parent, child.session);
	pause.release.resolve();
	await running;
	expect(painter.lines()).toEqual([ONE, "● Read b.txt · 2 lines"]);
});

it("reads the calls of a message it only sees the end of", async () => {
	const parent = await parentSession();
	const painter = Painter.open(parent, (await childSession()).session);
	// An update whose start it never saw counts as the start.
	const first = read("a.txt");
	painter.follow({ type: "message_update", message: first, assistantMessageEvent: {} as never });
	painter.follow({ type: "message_end", message: first });
	painter.follow({ type: "message_end", message: read("b.txt") });
	await Promise.resolve();
	expect(painter.lines()).toEqual(["○ 2 calls · Reading b.txt"]);
});

it("does not split a run at the notices the parent shows", async () => {
	const second = pauseAt("tool_call", (event) => (event as { input: { path: string } }).input.path === "b.txt");
	const parent = await parentSession({ notices: { cacheWarming: true, cacheMisses: true, reasoningDrops: true } });
	const child = await childSession([second]);
	const painter = Painter.open(parent, child.session);
	const running = ask(child, [read("a.txt"), read("b.txt"), read("c.txt")]);
	await second.reached.promise;
	const usage = done().usage;
	child.sessionManager.appendUsage("cache_warm", child.getModel().provider, child.getModel().id, usage);
	painter.follow({ type: "entry_appended", entry: child.sessionManager.getLeafEntry() as never });
	second.release.resolve();
	await running;
	const all = ["● Read 3 files (a.txt, +2)"];
	expect(painter.lines()).toEqual(all);
	painter.replay();
	expect(painter.lines()).toEqual(all);
});

it("splits a run at an entry the painter draws, live and replayed", async () => {
	const parent = await parentSession();
	const child = await childSession();
	const painter = Painter.open(parent, child.session, new Set(["custom"]));
	child.setResponses([read("a.txt"), done()]);
	await child.session.prompt("go");
	child.sessionManager.appendCustomEntry("card", {});
	painter.follow({ type: "entry_appended", entry: child.sessionManager.getLeafEntry() as never });
	child.setResponses([read("b.txt"), done()]);
	await child.session.prompt("go");
	const split = painter.lines();
	expect(split).toHaveLength(2);
	painter.replay();
	expect(painter.lines()).toEqual(split);
});

it.each([
	["hidden", {}, "", [BOTH]],
	["shown", { hideThinkingBlock: false }, "", [ONE, "● Read b.txt · 2 lines"]],
])("follows the parent when it has thinking %s", async (_name, settings, label, lines) => {
	const pondering = (path: string) => turn([fauxThinking("Considering"), fauxToolCall("read", { path })]);
	const child = await childSession();
	await ask(child, [pondering("a.txt"), pondering("b.txt")]);
	const painter = Painter.open(await parentSession(settings), child.session);
	expect(painter.lines()).toEqual(lines);
	expect(painter.rows.hiddenThinkingLabel).toBe(label);
});

it("keeps the label Pi shows for hidden thinking when thinking is not compact", async () => {
	const parent = await parentSession();
	await parent.host.submit("/compact-tools thinking native");
	const painter = Painter.open(parent, (await childWithReads("a.txt")).session);
	expect(painter.rows.hiddenThinkingLabel).toBeUndefined();
});

it("regroups after the child compacts", async () => {
	const parent = await parentSession();
	const child = await childSession();
	const painter = Painter.open(parent, child.session);
	await ask(child, [turn([fauxText("Looking"), fauxToolCall("read", { path: "a.txt" })]), read("b.txt")]);
	const kept = child.sessionManager.getLeafId() as string;
	child.sessionManager.appendCompaction("summary", kept, 1);
	painter.follow({ type: "compaction_end", reason: "manual", result: undefined, aborted: true, willRetry: false });
	painter.follow({
		type: "compaction_end",
		reason: "manual",
		result: { summary: "summary", firstKeptEntryId: kept, tokensBefore: 1 },
		aborted: false,
		willRetry: false,
	});
	expect(painter.lines().join()).not.toContain("a.txt");
});

it("keeps two rows of one call ID, as providers may reuse them", async () => {
	const parent = await parentSession();
	const reused = () => turn([fauxText("Looking"), fauxToolCall("read", { path: "a.txt" }, { id: "call_0" })]);
	const painter = Painter.open(parent, savedSession(reused()));
	const definition = painter.session.getToolDefinition("read");
	const [first, second] = [0, 1].map(
		() =>
			new ToolExecutionComponent(
				"read",
				"call_0",
				{ path: "a.txt" },
				{},
				painter.rows.renderers("read", unwrapCompactRenderers(definition, definition)),
				tui,
				cwd,
			),
	) as [ToolExecutionComponent, ToolExecutionComponent];
	first.setExpanded(true);
	second.setExpanded(true);
	first.setExpanded(false);
	expect(first.render(100).map(plain).filter(Boolean)).not.toEqual([]);
});

it("gives a tool without renderers a row of its own", async () => {
	const parent = await parentSession();
	const painter = Painter.open(parent, (await childWithReads("a.txt")).session);
	const layered = painter.rows.renderers("unheard_of", undefined);
	expect(layered).toBeDefined();
	// A painter can still remove the compact layer from what it was given.
	expect(unwrapCompactRenderers(layered, undefined)).toBeUndefined();
	// What the base renderers say besides drawing is kept, also when they are frozen.
	const base = Object.freeze({ renderShell: "self" as const });
	expect({ ...painter.rows.renderers("Agent", base) }.renderShell).toBe("self");
});

it("ignores a query it cannot read", async () => {
	const parent = await parentSession();
	const source = Painter.source((await childSession()).session);
	expect(parent.query({ ...source, drawsEntry: undefined as never })).toEqual([]);
});

it("answers once, also after /reload", async () => {
	const parent = await parentSession();
	const source = Painter.source((await childSession()).session);
	expect(parent.query(source)).toHaveLength(1);
	await parent.host.harness.session.reload();
	expect(parent.query(source)).toHaveLength(1);
});

it("keeps what a compaction retained above the summary when thinking visibility regroups later", async () => {
	const parent = await parentSession();
	const child = await childSession();
	const painter = Painter.open(parent, child.session);
	/** A turn that no user message starts, so only the summary can end the run before it. */
	const proceed = async (path: string) => {
		child.setResponses([read(path), done()]);
		await child.session.sendCustomMessage({ customType: "go", content: "go", display: false }, { triggerTurn: true });
		await child.session.waitForIdle();
	};
	await proceed("a.txt");
	const kept = child.sessionManager
		.buildContextEntries()
		.find((entry) => entry.type === "message" && entry.message.role === "assistant");
	child.sessionManager.appendCompaction("summary", (kept as { id: string }).id, 1);
	painter.follow({
		type: "compaction_end",
		reason: "manual",
		result: { summary: "summary", firstKeptEntryId: "", tokensBefore: 1 },
		aborted: false,
		willRetry: false,
	});
	await proceed("b.txt");
	expect(painter.lines()).toEqual([ONE, "● Read b.txt · 2 lines"]);
	parent.host.harness.session.settingsManager.setHideThinkingBlock(false);
	await proceed("c.txt");
	expect(painter.lines()).toEqual([ONE, "● Read 2 files (b.txt, +1)"]);
});

it("cuts the result text it draws itself with the cap the painter passed", async () => {
	const parent = await parentSession();
	const session = savedSession(turn([fauxToolCall("unheard_of", {}, { id: "call_0" })]));
	(session.sessionManager as SessionManager).appendMessage({
		role: "toolResult",
		toolCallId: "call_0",
		toolName: "unheard_of",
		content: [{ type: "text", text: "whole" }],
		isError: false,
		timestamp: 0,
	});
	const [rows] = parent.query({
		...Painter.source(session),
		capResult: (result) => ({ ...result, content: [{ type: "text", text: "capped" }] }),
	});
	const painter = new Painter(session, rows as TranscriptRows);
	painter.attach();
	painter.expand(true);
	expect(painter.lines()).toContain("capped");
	expect(painter.lines()).not.toContain("whole");
});

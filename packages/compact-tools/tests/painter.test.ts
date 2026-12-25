/**
 * The painter's own rules, driven with a real extension runner and session manager behind a
 * scripted session: renderer base, result cap, timers, failures and a test-only grouping provider.
 * Parity with `InteractiveMode` is in `host/painter.test.ts`.
 */
import {
	type AgentSessionEvent,
	AssistantMessageComponent,
	BashExecutionComponent,
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	CustomMessageComponent,
	createBashToolDefinition,
	type ExtensionAPI,
	initTheme,
	SessionManager,
	SkillInvocationMessageComponent,
	type ToolDefinition,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { type Component, stripTerminalSequences, Text, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { createHarness } from "@nredd/pi-test-lib/harness";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultConfig, setConfig } from "../src/config.ts";
import { resetGrouping } from "../src/grouping.ts";
import registerCompactTools from "../src/index.ts";
import {
	openTranscript,
	TRANSCRIPT_ROWS_QUERY_EVENT,
	type TranscriptRows,
	type TranscriptSession,
} from "../src/transcript.ts";
import { reachable } from "./test-helpers.ts";

const WIDTH = 100;
const cleanups: (() => unknown)[] = [];
beforeAll(() => initTheme("dark"));
beforeEach(() => {
	setConfig(createDefaultConfig());
	resetGrouping({ repaint: false });
});
afterEach(async () => {
	vi.useRealTimers();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const plain = (lines: readonly string[]) => stripTerminalSequences(lines.join("\n")).replace(/ +$/gm, "");

const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: {} };
const assistant = (content: unknown[], extra: object = {}) =>
	({ role: "assistant", content, usage, stopReason: "toolUse", timestamp: 1, ...extra }) as never;
const call = (id: string, name: string, args: object = {}) => ({ type: "toolCall", id, name, arguments: args });
const output = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });
const toolResult = (id: string, name: string, text: string) =>
	({ role: "toolResult", toolCallId: id, toolName: name, ...output(text), isError: false, timestamp: 2 }) as never;
const lines = (count: number) => Array.from({ length: count }, (_, i) => `line ${i}`).join("\n");

type Definitions = Record<string, Partial<ToolDefinition>>;

async function scene(factories: ((pi: ExtensionAPI) => void)[] = []) {
	const scratch = makeOwnedTempDir("painter-");
	cleanups.push(scratch.remove);
	const cwd = scratch.dir;
	const harness = await createHarness({ cwd, extensionFactories: factories });
	cleanups.push(() => harness.cleanup());

	const sessionManager = SessionManager.inMemory(cwd);
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const definitions: Definitions = {};
	const state = { pendingToolCalls: new Set<string>(), streamingMessage: undefined as unknown };
	const session = {
		subscribe: (listener: (event: AgentSessionEvent) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		sessionManager,
		state: state as unknown as TranscriptSession["state"],
		getToolDefinition: (name: string) => definitions[name] as ToolDefinition | undefined,
		extensionRunner: harness.session.extensionRunner,
		retryAttempt: 0,
	};
	const providers: ((query: { provide(rows: unknown): void }) => void)[] = [];
	const host = {
		events: {
			emit: (channel: string, data: unknown) => {
				if (channel !== TRANSCRIPT_ROWS_QUERY_EVENT) return;
				for (const provide of providers) provide(data as never);
			},
			on: () => () => {},
		},
		getSettings: () => ({}),
	};
	const tui = { requestRender: vi.fn() } as unknown as TUI;
	const open = () => {
		const painter = openTranscript({ session, tui, host });
		cleanups.push(() => painter.dispose());
		return painter;
	};
	const emit = (event: object) => {
		for (const listener of [...listeners]) listener(event as AgentSessionEvent);
	};
	/** A turn that has announced `calls` and started running them. */
	const start = (...calls: ReturnType<typeof call>[]) => {
		const message = assistant(calls);
		emit({ type: "message_start", message });
		emit({ type: "message_end", message });
		for (const { id, name, arguments: args } of calls) {
			emit({ type: "tool_execution_start", toolCallId: id, toolName: name, args });
		}
	};
	const end = (id: string, text: string) =>
		emit({ type: "tool_execution_end", toolCallId: id, result: output(text), isError: false, durationMs: 5 });
	const save = (message: unknown) => sessionManager.appendMessage(message as never);
	return { cwd, session, sessionManager, state, definitions, providers, listeners, tui, open, emit, start, end, save };
}

/** A grouping stand-in that records what the painter asks of it. */
function provider(overrides: Partial<TranscriptRows> = {}) {
	const log: string[] = [];
	const rows: TranscriptRows = {
		hiddenThinkingLabel: undefined,
		rebuild: (snapshot) => void log.push(`rebuild ${snapshot.streaming ? "streaming " : ""}${[...snapshot.running]}`),
		observe: (event) => void log.push(event.type),
		renderers: (name, base) => ({ ...base, renderCall: () => new Text(`GROUPED ${name}`, 0, 0) }),
		dispose: () => void log.push("dispose"),
		...overrides,
	};
	return { log, rows, answer: (query: { provide(rows: unknown): void }) => query.provide(rows) };
}

const throwing = (message = "boom") => {
	throw new Error(message);
};

describe("renderers", () => {
	it("lets go of what a tool drew before, and still hands the tool its last component", async () => {
		const { definitions, providers, open, start, emit } = await scene();
		providers.push(provider({ renderers: (_name, base) => base }).answer);
		const drawn: WeakRef<Component>[] = [];
		const handed: boolean[] = [];
		const draw = (context: { lastComponent?: Component | undefined }) => {
			handed.push(context.lastComponent === drawn.at(-1)?.deref());
			const component = new Text("kept", 0, 0);
			Object.assign(component, { context });
			drawn.push(new WeakRef(component));
			return component;
		};
		definitions.probe = {
			renderCall: () => new Text("call", 0, 0),
			renderResult: (_r, _o, _t, context) => draw(context),
		};
		const painter = open();
		start(call("1", "probe"));
		for (let n = 0; n < 40; n++)
			emit({ type: "tool_execution_update", toolCallId: "1", toolName: "probe", partialResult: output(`${n}`) });
		expect(drawn.length).toBeGreaterThanOrEqual(40);
		expect(await reachable(drawn)).toBeLessThanOrEqual(6);
		expect(handed).not.toContain(false);
		expect(plain(painter.render(WIDTH))).toContain("kept");
	});

	it("keeps the built-in's renderers for a built-in overridden without any", async () => {
		const { definitions, save, open, cwd } = await scene();
		save(assistant([call("1", "bash", { command: "echo hi" })]));
		save(toolResult("1", "bash", "hi"));
		const stock = plain(open().render(WIDTH));
		definitions.bash = { name: "bash" };
		expect(plain(open().render(WIDTH))).toBe(stock);
		expect(stock).toContain("$ echo hi");
		definitions.bash = { name: "bash", renderCall: createBashToolDefinition(cwd).renderCall as never };
		expect(plain(open().render(WIDTH))).toBe(stock);
	});

	it("paints Pi's rows for a session with compact-tools under a painter without it", async () => {
		const stock = await scene();
		const compact = await scene([registerCompactTools]);
		for (const { save } of [stock, compact]) {
			save(assistant([call("1", "read", { path: "a.txt" }), call("2", "read", { path: "b.txt" })]));
			save(toolResult("1", "read", "alpha"));
			save(toolResult("2", "read", "beta"));
		}
		const painted = plain(compact.open().render(WIDTH));
		expect(painted).toBe(plain(stock.open().render(WIDTH)).replaceAll(stock.cwd, compact.cwd));
		expect(painted).toContain("read a.txt");
	});

	it("caps an expanded result once, whoever draws it, and leaves a collapsed one to Pi", async () => {
		const { definitions, save, open } = await scene();
		definitions.bare = { name: "bare" };
		definitions.drawn = {
			name: "drawn",
			renderResult: (result) => {
				const length = result.content.reduce((sum, part) => sum + (part.type === "text" ? part.text.length : 0), 0);
				return new Text(`${length} chars`, 0, 0);
			},
		};
		save(assistant([call("1", "bare"), call("2", "drawn"), call("3", "bare"), call("4", "bare")]));
		save(toolResult("1", "bare", `${"x".repeat(17_000)}\nTAIL`));
		save({
			role: "toolResult",
			toolCallId: "2",
			toolName: "drawn",
			content: [
				{ type: "text", text: "y" },
				{ type: "text", text: "y".repeat(15_999) },
				{ type: "image", data: "", mimeType: "image/png" },
				{ type: "text", text: "z".repeat(5) },
			],
			details: {},
			isError: false,
			timestamp: 2,
		});
		save(toolResult("3", "bare", lines(30)));
		save(toolResult("4", "bare", ""));
		const painter = open();
		const collapsed = plain(painter.render(WIDTH));
		expect(collapsed).toContain("16005 chars");
		expect(collapsed).toContain("... (20 more lines, ");
		painter.toggleExpanded();
		const expanded = plain(painter.render(WIDTH));
		expect(expanded).toContain("... (truncated, 1005 more characters)");
		expect(expanded).not.toContain("TAIL");
		// A block after the cut is dropped, and the note counts it.
		expect(expanded).toContain(`${16_000 + "\n... (truncated, 5 more characters)".length} chars`);
		expect(expanded).toContain("line 29");
		painter.toggleExpanded();
		expect(plain(painter.render(WIDTH))).toBe(collapsed);
	});

	it("keeps Pi's capped fallback where grouping leaves a tool to Pi", async () => {
		// A tool in `native` density gets its input back.
		const { definitions, providers, save, open } = await scene();
		definitions.bare = { name: "bare" };
		providers.push(provider({ renderers: (_name, base) => base }).answer);
		save(assistant([call("1", "bare")]));
		save(toolResult("1", "bare", `${"x".repeat(17_000)}TAIL`));
		const painter = open();
		painter.toggleExpanded();
		expect(plain(painter.render(WIDTH))).toContain("truncated, 1004 more characters");
	});

	it("shows an image as its text fallback", async () => {
		const { definitions, save, open } = await scene();
		definitions.bare = { name: "bare" };
		save(assistant([call("1", "bare")]));
		save({
			role: "toolResult",
			toolCallId: "1",
			toolName: "bare",
			content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
			isError: false,
			timestamp: 2,
		});
		expect(plain(open().render(WIDTH))).toContain("image/png");
	});
});

describe("timers", () => {
	const bash = call("1", "bash", { command: "sleep 9" });
	const partial = { type: "tool_execution_update", toolCallId: "1", partialResult: output("tick") };

	it.each([
		["native", false, false],
		["grouped", true, false],
		["expanded then collapsed", false, true],
	])("leaves none after disposing %s rows", async (_name, grouped, toggled) => {
		const { providers, open, start, emit } = await scene();
		if (grouped) providers.push(provider({ renderers: (_tool, base) => base }).answer);
		const painter = open();
		vi.useFakeTimers();
		start(bash);
		emit(partial);
		if (toggled) {
			painter.toggleExpanded();
			painter.toggleExpanded();
		}
		painter.render(WIDTH);
		expect(vi.getTimerCount()).toBe(1);
		painter.dispose();
		painter.dispose();
		expect(vi.getTimerCount()).toBe(0);
		expect(painter.render(WIDTH)).toEqual([]);
	});

	it("leaves none from the rows a rebuild drops, even when the final call fails", async () => {
		const { definitions, open, start, emit } = await scene();
		let fail = false;
		definitions.slow = {
			name: "slow",
			renderResult: (_result, options) => {
				if (fail && !options.isPartial) throwing();
				return new Text("slow", 0, 0);
			},
		};
		const painter = open();
		vi.useFakeTimers();
		start(bash, call("2", "slow"));
		emit(partial);
		emit({ type: "tool_execution_update", toolCallId: "2", partialResult: output("tick") });
		fail = true;
		emit({ type: "compaction_end", reason: "manual", result: { summary: "s" }, aborted: false, willRetry: false });
		expect(vi.getTimerCount()).toBe(0);
		expect(plain(painter.render(WIDTH))).not.toContain("boom");
	});
});

describe("events", () => {
	it("follows streamed arguments, retries, errors and ignored events", async () => {
		const { session, open, emit, end } = await scene();
		const painter = open();
		const streamed = (path: string) => assistant([call("1", "read", { path })]);
		emit({ type: "message_update", message: streamed("a") });
		emit({ type: "message_update", message: streamed("a.txt") });
		expect(plain(painter.render(WIDTH))).toContain("read a.txt");
		emit({ type: "tool_execution_start", toolCallId: "n", toolName: "read", args: {}, parentToolCallId: "1" });
		emit({ type: "tool_execution_update", toolCallId: "gone", partialResult: output("x") });
		end("gone", "x");
		emit({ type: "message_update", message: { role: "user", content: "no" } });
		emit({ type: "message_start", message: { role: "system", content: "no" } });
		emit({ type: "message_start", message: { role: "user", content: [] } });
		emit({ type: "entry_appended", entry: { type: "model_change", id: "m" } });
		const hidden = { type: "custom_message", id: "h", customType: "n", content: "secret", display: false };
		emit({ type: "entry_appended", entry: { ...hidden, timestamp: new Date().toISOString() } });
		const note = { ...hidden, id: "v", content: "shown note", display: true, timestamp: new Date().toISOString() };
		emit({ type: "entry_appended", entry: note });
		emit({ type: "entry_appended", entry: note });
		session.retryAttempt = 2;
		emit({ type: "message_end", message: assistant([], { stopReason: "aborted" }) });
		session.retryAttempt = 1;
		emit({ type: "message_end", message: assistant([], { stopReason: "aborted" }) });
		emit({ type: "auto_retry_end", success: true, attempt: 1 });
		emit({ type: "auto_retry_end", success: false, attempt: 2, finalError: "overloaded" });
		emit({ type: "auto_retry_end", success: false, attempt: 3 });
		emit({ type: "summarization_retry_scheduled", errorMessage: "summary hiccup" });
		const compaction = { type: "compaction_end", willRetry: false, result: undefined };
		emit({ ...compaction, reason: "manual", aborted: true });
		emit({ ...compaction, reason: "threshold", aborted: true });
		emit({ ...compaction, reason: "manual", aborted: false, errorMessage: "manual failed" });
		emit({ ...compaction, reason: "threshold", aborted: false, errorMessage: "auto failed" });
		emit({ ...compaction, reason: "threshold", aborted: false });
		emit({ type: "message_update", message: streamed("z") });
		emit({ type: "agent_end", messages: [], willRetry: false });
		const shown = plain(painter.render(WIDTH));
		for (const text of [
			"Aborted after 2 retry attempts",
			"Aborted after 1 retry attempt\n",
			"Error: Retry failed after 2 attempts: overloaded",
			"Error: Retry failed after 3 attempts: Unknown error",
			"Error: summary hiccup",
			"Error: Compaction cancelled",
			"Auto-compaction cancelled",
			"Error: manual failed",
			"auto failed",
		]) {
			expect(shown).toContain(text);
		}
		expect(shown.split("shown note")).toHaveLength(2);
		expect(shown).not.toContain("secret");
	});

	it("stops following the session once disposed", async () => {
		const { open, listeners } = await scene();
		const painter = open();
		const [listener] = [...listeners];
		painter.dispose();
		expect(listeners.size).toBe(0);
		listener?.({ type: "agent_end" } as never);
	});

	it("seeds an unfinished saved turn with what is still running", async () => {
		const { save, state, open, end } = await scene();
		save(assistant([call("1", "bash", { command: "sleep 1" }), call("2", "read", { path: "a" })]));
		state.pendingToolCalls.add("1");
		const painter = open();
		end("1", "slept");
		expect(plain(painter.render(WIDTH))).toContain("slept");
	});
});

describe("failures", () => {
	it("shows one error row for whatever the session or the provider list throws", async () => {
		const { session, open, emit } = await scene();
		session.sessionManager.buildContextEntries = () => throwing("no entries");
		const broken = open();
		expect(plain(broken.render(WIDTH))).toContain("Error: no entries");
		session.subscribe = () => throwing("no events");
		expect(plain(open().render(WIDTH))).toContain("Error: no events");
		expect(() => emit({ type: "message_update", message: { role: "assistant" } })).not.toThrow();
		expect(plain(broken.render(WIDTH)).match(/Error:/g)).toHaveLength(1);
	});

	it("survives a resolver that throws, keeping the unresolved renderers", async () => {
		const { save, open } = await scene([
			(pi) => {
				pi.registerToolRenderer(() => {
					throw "bad resolver";
				});
			},
		]);
		save(assistant([call("1", "read", { path: "a.txt" })]));
		const shown = plain(open().render(WIDTH));
		expect(shown).toContain("read a.txt");
		expect(shown).toContain("Error: bad resolver");
	});

	it("never lets a listener failure out", async () => {
		const { open, emit } = await scene();
		const painter = open();
		expect(() => emit({ type: "message_end", message: { role: "assistant", content: null } })).not.toThrow();
		expect(plain(painter.render(WIDTH))).toContain("Error: ");
		painter.invalidate();
		painter.toggleExpanded();
		expect(painter.handleMouse({ row: 0 } as never)).toBeUndefined();
	});

	it("shows a throwing row as its literal text and tries it again at each render", async () => {
		let broken = true;
		const clicked = vi.fn();
		const { definitions, open, emit } = await scene();
		definitions.frail = {
			name: "frail",
			renderShell: "self",
			renderCall: () => ({
				render: () => (broken ? throwing("Maximum call stack size exceeded") : ["mended"]),
				handleMouse: () => void clicked(),
				invalidate() {},
			}),
		};
		const painter = open();
		const announce = (v: string) => emit({ type: "message_update", message: assistant([call("1", "frail", { v })]) });
		announce("\x1b[31mone");
		expect(plain(painter.render(WIDTH))).toContain('frail {"v":');
		// A click on the literal text is not the component's.
		painter.handleMouse({ type: "click", x: 0, y: 1, width: WIDTH, height: 9 } as never);
		expect(clicked).not.toHaveBeenCalled();
		broken = false;
		expect(plain(painter.render(WIDTH))).toContain("mended");
		painter.handleMouse({ type: "click", x: 0, y: 1, width: WIDTH, height: 9 } as never);
		expect(clicked).toHaveBeenCalled();
	});

	it("hands a tool's component back to it while grouping, with clicks and redraws", async () => {
		const reused: boolean[] = [];
		const clicked = vi.fn();
		const invalidated = vi.fn();
		const own = { render: () => ["own call"], handleMouse: () => void clicked(), invalidate: invalidated };
		const { definitions, providers, open, emit } = await scene();
		providers.push(provider({ renderers: (_name, base) => base }).answer);
		definitions.frail = {
			name: "frail",
			renderShell: "self",
			renderCall: (_args, _theme, context) => {
				if (context.lastComponent) reused.push(context.lastComponent === own);
				return own;
			},
		};
		const painter = open();
		const announce = (v: string) => emit({ type: "message_update", message: assistant([call("1", "frail", { v })]) });
		announce("one");
		announce("two");
		painter.render(WIDTH);
		painter.handleMouse({ type: "click", x: 0, y: 1, width: WIDTH, height: 2 } as never);
		painter.invalidate();
		expect(reused.length).toBeGreaterThan(0);
		expect(reused).not.toContain(false);
		expect(clicked).toHaveBeenCalled();
		expect(invalidated).toHaveBeenCalled();
	});

	it("caps a literal row and keeps control characters out of it", async () => {
		const { definitions, open, start, emit } = await scene();
		definitions.frail = {
			name: "frail",
			renderShell: "self",
			renderCall: () => ({
				render: () => {
					return throwing();
				},
				invalidate() {},
			}),
		};
		const painter = open();
		start(call("1", "frail"));
		expect(plain(painter.render(WIDTH))).toContain("frail {}");
		emit({ type: "tool_execution_update", toolCallId: "1", partialResult: output(`more\x07 ${"w".repeat(20_000)}`) });
		const shown = painter.render(WIDTH);
		expect(plain(shown)).toContain("more");
		expect(plain(shown)).toContain("wwww");
		expect(shown.length).toBeLessThan(200);
		expect(Math.max(...shown.map((line) => visibleWidth(line)))).toBeLessThanOrEqual(WIDTH);
	});

	it("turns grouping off once, at whichever step it fails", async () => {
		const failing: Partial<TranscriptRows>[] = [
			{ rebuild: () => throwing() },
			{ observe: () => throwing() },
			{ renderers: () => throwing() },
			{ renderers: () => ({ renderCall: () => throwing() }) },
			{ renderers: () => ({ renderCall: () => ({ render: () => throwing(), invalidate() {} }) }) },
			{
				get hiddenThinkingLabel(): string {
					return throwing();
				},
			},
		];
		for (const overrides of failing) {
			const { providers, open, start, end } = await scene();
			const stub = provider();
			Object.defineProperties(stub.rows, Object.getOwnPropertyDescriptors(overrides));
			providers.push(stub.answer);
			const painter = open();
			start(call("1", "read", { path: "a.txt" }));
			end("1", "alpha");
			// Pi has saved the turn by the time a frame is drawn; the scripted session saves it here.
			const shown = plain(painter.render(WIDTH));
			expect(shown.match(/Grouped rows are off for this transcript: boom/g)).toHaveLength(1);
			expect(shown).not.toContain("GROUPED");
			expect(stub.log).toContain("dispose");
		}
	});
});

describe("every row type", () => {
	it("falls back to its own literal text", async () => {
		const { sessionManager, save, state, open, emit } = await scene([
			(pi) => {
				pi.registerEntryRenderer("card", () => ({ render: () => throwing(), invalidate() {} }));
			},
		]);
		const components = [
			AssistantMessageComponent,
			BashExecutionComponent,
			BranchSummaryMessageComponent,
			CompactionSummaryMessageComponent,
			CustomMessageComponent,
			SkillInvocationMessageComponent,
			UserMessageComponent,
		];
		for (const component of components) {
			const spy = vi.spyOn(component.prototype as Component, "render").mockImplementation(() => throwing());
			cleanups.push(() => spy.mockRestore());
		}
		const root = sessionManager.appendMessage({
			role: "user",
			content: '<skill name="tidy" location="/tidy.md">\nskill body\n</skill>\n\ntyped after',
			timestamp: 1,
		});
		save(assistant([{ type: "thinking", thinking: "thought" }, { type: "text", text: "said" }, call("1", "read")]));
		save({ role: "bashExecution", command: "make it", output: "", cancelled: false, truncated: true, timestamp: 2 });
		sessionManager.appendCustomEntry("card", {});
		sessionManager.appendCustomMessageEntry("note", [{ type: "text", text: "a note" }], true);
		sessionManager.appendCompaction("the summary", root, 10);
		sessionManager.branchWithSummary(sessionManager.getLeafId(), "the branch");
		const painter = open();
		emit({ type: "compaction_end", reason: "manual", aborted: true, willRetry: false });
		const streaming = assistant([{ type: "text", text: "arriving" }]);
		emit({ type: "message_update", message: streaming });
		painter.toggleExpanded();
		painter.invalidate();
		const text = vi.spyOn(Text.prototype, "render").mockImplementation(() => throwing());
		cleanups.push(() => text.mockRestore());
		const shown = plain(painter.render(WIDTH));
		expect(shown).toContain("Compaction cancelled");
		for (const text of ["skill body", "typed after", "thought", "said", "make it", "card", "a note", "arriving"]) {
			expect(shown).toContain(text);
		}
		expect(shown).toContain("the summary");
		expect(shown).toContain("the branch");
		state.streamingMessage = undefined;
	});

	it("handles the less common message shapes", async () => {
		const { sessionManager, save, state, open, emit, providers } = await scene();
		const stub = provider({ renderers: (_name, base) => base });
		providers.push(stub.answer);
		const failed = assistant([call("9", "read", { path: "a" })], { stopReason: "error" });
		save(failed);
		save({ role: "bashExecution", command: "ls", output: "out", exitCode: 0, cancelled: false, truncated: false });
		sessionManager.appendCustomMessageEntry("n", "saved", true);
		state.streamingMessage = assistant([{ type: "text", text: "arriving" }]);
		const painter = open();
		emit({ type: "message_end", message: failed });
		emit({ type: "message_start", message: { role: "custom", customType: "n", content: "other", display: true } });
		const shown = plain(painter.render(WIDTH));
		expect(stub.log[0]).toBe("rebuild streaming ");
		expect(shown).toContain(" Error");
		expect(shown).toContain("other");
	});

	it("repaints around a compaction entry an extension appends", async () => {
		const { sessionManager, save, open, emit } = await scene();
		const kept = sessionManager.appendMessage({ role: "user", content: "kept", timestamp: 1 });
		const painter = open();
		sessionManager.appendCompaction("the summary", kept, 10);
		const entry = sessionManager.getEntries().at(-1);
		save({ role: "user", content: "later", timestamp: 2 });
		emit({ type: "entry_appended", entry });
		const shown = plain(painter.render(WIDTH));
		expect(shown.indexOf("kept")).toBeLessThan(shown.indexOf("[compaction]"));
		expect(shown.indexOf("[compaction]")).toBeLessThan(shown.indexOf("later"));
	});
});

describe("turn outcomes, grouping loss and echoes", () => {
	it("leaves an earlier turn's unresolved call alone when a new turn fails", async () => {
		// Seen by a painter from before the new run, and one opened after it started.
		for (const opened of ["before", "after"]) {
			const { save, state, open, emit, start, end } = await scene();
			save(assistant([call("old", "read", { path: "old.txt" })]));
			if (opened === "after") save({ role: "user", content: "again", timestamp: 3 });
			const painter = open();
			const before = painter.render(WIDTH);
			if (opened === "before") emit({ type: "agent_start" });
			const failed = assistant([], { stopReason: "error", errorMessage: "new failure" });
			state.streamingMessage = undefined;
			emit({ type: "message_start", message: failed });
			emit({ type: "message_end", message: failed });
			const after = painter.render(WIDTH);
			expect(after.slice(0, before.length)).toEqual(before);
			expect(plain(after).match(/new failure/g)).toHaveLength(1);
			// A reused ID gets a row of its own.
			start(call("old", "read", { path: "new.txt" }));
			end("old", "fresh");
			expect(plain(painter.render(WIDTH))).toContain("read new.txt");
		}
	});

	it("keeps only the current turn open when attaching", async () => {
		const reused = assistant([call("x", "read", { path: "new.txt" })]);
		for (const follows of ["a streaming message", "a user message"]) {
			const { save, state, open, emit } = await scene();
			save(assistant([call("x", "read", { path: "old.txt" })]));
			if (follows === "a user message") save({ role: "user", content: "again", timestamp: 3 });
			else state.streamingMessage = reused;
			const painter = open();
			emit({ type: "message_update", message: reused });
			const shown = plain(painter.render(WIDTH));
			expect(shown).toContain("read old.txt");
			expect(shown).toContain("read new.txt");
		}
	});

	it("fails announced and running calls when a run fails with an empty message", async () => {
		const { open, emit } = await scene();
		const painter = open();
		vi.useFakeTimers();
		emit({ type: "agent_start" });
		const announced = assistant([call("1", "bash", { command: "announced" })]);
		emit({ type: "message_update", message: announced });
		emit({ type: "tool_execution_start", toolCallId: "1", toolName: "bash", args: { command: "announced" } });
		emit({ type: "tool_execution_update", toolCallId: "1", partialResult: output("tick") });
		painter.render(WIDTH);
		const failed = assistant([{ type: "text", text: "" }], { stopReason: "error", errorMessage: "stream broke" });
		emit({ type: "message_start", message: failed });
		emit({ type: "message_end", message: failed });
		emit({ type: "agent_end", messages: [], willRetry: false });
		expect(plain(painter.render(WIDTH))).toContain("stream broke");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("drops grouping without losing unsaved results, order or lines", async () => {
		const { providers, sessionManager, open, start, emit, end } = await scene();
		let fail = false;
		const stub = provider({
			hiddenThinkingLabel: "Grouped thought",
			observe: () => {
				if (fail) throwing();
			},
		});
		providers.push(stub.answer);
		const kept = sessionManager.appendMessage({ role: "user", content: "kept words", timestamp: 1 });
		const painter = open();
		sessionManager.appendCompaction("the summary", kept, 10);
		emit({ type: "compaction_end", reason: "manual", result: { summary: "s" }, aborted: false, willRetry: false });
		emit({ type: "auto_retry_end", success: false, attempt: 1, finalError: "a line" });
		start(call("1", "bash", { command: "echo" }), call("2", "bash", { command: "sleep 9" }));
		end("1", "first result");
		emit({ type: "tool_execution_update", toolCallId: "2", partialResult: output("second partial") });
		// A call still streaming has not started and has no result.
		emit({ type: "message_update", message: assistant([call("3", "bash", { command: "streaming still" })]) });
		fail = true;
		emit({ type: "queue_update" });
		const shown = plain(painter.render(WIDTH));
		for (const text of ["first result", "second partial", "streaming still", "a line", "Grouped rows are off"]) {
			expect(shown).toContain(text);
		}
		expect(shown.indexOf("kept words")).toBeLessThan(shown.indexOf("[compaction]"));
		expect(shown).not.toContain("GROUPED");
	});

	it("skips only the saved message's own echo", async () => {
		const { sessionManager, open, emit } = await scene();
		sessionManager.appendCustomMessageEntry("n", "twice", true);
		const painter = open();
		const echo = { role: "custom", customType: "n", content: "twice", display: true };
		emit({ type: "message_start", message: echo });
		emit({ type: "message_end", message: echo });
		const next = { ...echo };
		emit({ type: "message_start", message: next });
		emit({ type: "message_end", message: next });
		expect(plain(painter.render(WIDTH)).match(/twice/g)).toHaveLength(2);
	});
});

describe("grouping provider", () => {
	it("takes the first complete answer and drives it", async () => {
		const { providers, save, state, open, emit, start, end } = await scene();
		const first = provider({ hiddenThinkingLabel: "Grouped thought" });
		const second = provider();
		providers.push((query) => query.provide({ rebuild() {} }), first.answer, second.answer);
		save(assistant([call("0", "read", { path: "old" })]));
		state.pendingToolCalls.add("0");
		const painter = open();
		start(call("1", "read", { path: "a.txt" }));
		end("1", "alpha");
		expect(plain(painter.render(WIDTH))).toContain("GROUPED read");
		painter.dispose();
		expect(first.log.slice(0, 2)).toEqual(["rebuild 0", "message_start"]);
		expect(first.log.at(-1)).toBe("dispose");
		expect(second.log).toEqual([]);
		emit({ type: "agent_end" });
	});

	it("reports which saved entries it draws", async () => {
		const { providers, open } = await scene([
			(pi) => {
				pi.registerEntryRenderer("card", () => new Text("card", 0, 0));
				pi.registerEntryRenderer("silent", () => undefined);
			},
		]);
		let draws: ((entry: never) => boolean) | undefined;
		providers.push((query) => {
			draws = (query as unknown as { source: { drawsEntry(entry: never): boolean } }).source.drawsEntry;
		});
		open();
		const entries = [
			[{ type: "custom", customType: "card" }, true],
			[{ type: "custom", customType: "silent" }, false],
			[{ type: "custom", customType: "none" }, false],
			[{ type: "custom_message", display: true }, true],
			[{ type: "custom_message", display: false }, false],
			[{ type: "compaction" }, true],
			[{ type: "branch_summary", summary: "s" }, true],
			[{ type: "branch_summary", summary: "" }, false],
			[{ type: "message" }, false],
		] as const;
		for (const [entry, drawn] of entries) expect(draws?.(entry as never)).toBe(drawn);
	});

	it("re-renders custom entry rows on expand and invalidate", async () => {
		const seen: boolean[] = [];
		const { sessionManager, open, emit } = await scene([
			(pi) => {
				pi.registerEntryRenderer("card", (_entry, options): Component => {
					seen.push(options.expanded);
					return new Text(options.expanded ? "open card" : "shut card", 0, 0);
				});
			},
		]);
		sessionManager.appendCustomEntry("card", {});
		const painter = open();
		painter.toggleExpanded();
		expect(plain(painter.render(WIDTH))).toContain("open card");
		painter.invalidate();
		painter.handleMouse({ type: "click", x: 0, y: 1, width: WIDTH, height: 3 } as never);
		expect(seen).toEqual([false, true, true]);
		// An entry that arrives while a message streams goes above it.
		emit({ type: "message_update", message: assistant([{ type: "text", text: "streaming" }]) });
		sessionManager.appendCustomEntry("card", {});
		emit({ type: "entry_appended", entry: sessionManager.getEntries().at(-1) });
		const shown = plain(painter.render(WIDTH));
		expect(shown.lastIndexOf("open card")).toBeLessThan(shown.indexOf("streaming"));
	});
});

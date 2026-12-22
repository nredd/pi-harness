/** Session lifecycle hooks and the exit summary, with the model call replaced by a scripted `complete`. */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const { complete } = vi.hoisted(() => ({ complete: vi.fn() }));
vi.mock("@earendil-works/pi-ai/compat", () => ({ complete }));

import registerExtension, {
	_getUpdateTimer,
	_setQmdAvailable,
	dailyPath,
	scheduleQmdUpdate,
	todayStr,
} from "../src/index.ts";
import { createCtx, createMockPi, type Loose, messageBranch, stubQmd, useMemoryDir } from "./fixtures/harness.ts";

let memory: ReturnType<typeof useMemoryDir>;
let hooks: Record<string, Loose>;

beforeEach(() => {
	memory = useMemoryDir();
	complete.mockReset();
	const mockPi = createMockPi();
	hooks = mockPi.hooks;
	registerExtension(mockPi.pi);
});
afterEach(() => {
	memory.teardown();
	vi.unstubAllEnvs();
});

const AUTH_OK = { ok: true, apiKey: "key", headers: { "x-test": "1" } };

/** A shutdown context whose registry resolves `auth` and whose branch has enough messages to summarize. */
function summaryCtx(overrides: Loose = {}): Loose {
	return createCtx({
		sessionManager: { getSessionId: () => "abcdef1234567890", getBranch: () => messageBranch(4) },
		model: { provider: "openai", id: "gpt-test" },
		modelRegistry: { getApiKeyAndHeaders: vi.fn(async () => AUTH_OK) },
		...overrides,
	});
}

/** Four messages the LLM conversion drops entirely (bash output excluded from context). */
const blankBranch = (): Loose[] =>
	Array.from({ length: 4 }, () => ({
		type: "message",
		message: {
			role: "bashExecution",
			command: "ls",
			output: "x",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: 1,
			excludeFromContext: true,
		},
	}));

const summaryReply = (text: string) => ({ content: [{ type: "text", text }] });
const dailyFile = () => dailyPath(todayStr());

describe("exit summary generation", () => {
	test("writes a model summary under the daily log and updates qmd", async () => {
		complete.mockResolvedValue(summaryReply("### Decisions\n- Use SQLite"));
		const qmd = stubQmd();
		_setQmdAvailable(true);

		await hooks.session_shutdown({ reason: "quit" }, summaryCtx());

		const written = fs.readFileSync(dailyFile(), "utf-8");
		expect(written).toContain("## Session Summary (auto, exit: session-end)");
		expect(written).toContain("- Use SQLite");
		expect(complete).toHaveBeenCalledOnce();
		const [model, context, options] = complete.mock.calls[0] as Loose[];
		expect(model).toEqual({ provider: "openai", id: "gpt-test" });
		expect(context.systemPrompt).toContain("session recap assistant");
		expect(context.messages[0].content[0].text).toContain("We decided to use SQLite");
		expect(options).toEqual({ apiKey: "key", headers: { "x-test": "1" }, reasoningEffort: "low" });
		expect(qmd.calls).toContainEqual(["update"]);
	});

	test("appends to an existing daily log after a blank line", async () => {
		fs.mkdirSync(path.dirname(dailyFile()), { recursive: true });
		fs.writeFileSync(dailyFile(), "earlier note", "utf-8");
		complete.mockResolvedValue(summaryReply("### Notes\n- later"));
		await hooks.session_shutdown({ reason: "quit" }, summaryCtx());
		const written = fs.readFileSync(dailyFile(), "utf-8");
		expect(written.startsWith("earlier note\n\n<!--")).toBe(true);
	});

	test("never writes a summary the model left empty or all None", async () => {
		complete.mockResolvedValue(summaryReply("   "));
		await hooks.session_shutdown({ reason: "quit" }, summaryCtx());
		complete.mockResolvedValue(summaryReply("### Decisions\nNone.\n### Notes\n- None"));
		await hooks.session_shutdown({ reason: "quit" }, summaryCtx());
		expect(fs.existsSync(dailyFile())).toBe(false);
	});

	test("swallows model failures, Error or not", async () => {
		complete.mockRejectedValueOnce(new Error("provider down"));
		await hooks.session_shutdown({ reason: "quit" }, summaryCtx());
		complete.mockRejectedValueOnce("plain string failure");
		await hooks.session_shutdown({ reason: "quit" }, summaryCtx());
		expect(fs.existsSync(dailyFile())).toBe(false);
		expect(complete).toHaveBeenCalledTimes(2);
	});

	test("does not call the model without a session model, usable auth or transcript text", async () => {
		await hooks.session_shutdown({ reason: "quit" }, summaryCtx({ model: undefined }));
		const registryWith = (reply: () => Promise<unknown>) => ({ getApiKeyAndHeaders: vi.fn(reply) });
		await hooks.session_shutdown(
			{ reason: "quit" },
			summaryCtx({ modelRegistry: registryWith(async () => ({ ok: false, error: "no login" })) }),
		);
		await hooks.session_shutdown(
			{ reason: "quit" },
			summaryCtx({ modelRegistry: registryWith(async () => ({ ok: true })) }),
		);
		await hooks.session_shutdown(
			{ reason: "quit" },
			summaryCtx({
				modelRegistry: registryWith(async () => {
					throw new Error("keychain locked");
				}),
			}),
		);
		await hooks.session_shutdown(
			{ reason: "quit" },
			summaryCtx({
				modelRegistry: registryWith(async () => {
					throw "plain";
				}),
			}),
		);
		await hooks.session_shutdown(
			{ reason: "quit" },
			summaryCtx({
				sessionManager: { getSessionId: () => "abcdef1234567890", getBranch: () => blankBranch() },
			}),
		);
		expect(complete).not.toHaveBeenCalled();
		expect(fs.existsSync(dailyFile())).toBe(false);
	});

	test("an unresolvable summary model warns in the UI and falls back to the session model", async () => {
		vi.stubEnv("PI_MEMORY_EXIT_SUMMARY_MODEL", "provider/missing");
		complete.mockResolvedValue(summaryReply("### Notes\n- fallback"));
		const notify = vi.fn();
		const registry = { find: () => undefined, getApiKeyAndHeaders: vi.fn(async () => AUTH_OK) };
		await hooks.session_shutdown(
			{ reason: "quit" },
			summaryCtx({ hasUI: true, ui: { notify }, modelRegistry: registry }),
		);
		expect(notify).toHaveBeenCalledWith(expect.stringContaining('"provider/missing" not resolved'), "warning");
		expect((complete.mock.calls[0] as Loose[])[0]).toEqual({ provider: "openai", id: "gpt-test" });
	});

	test("an unresolvable summary model warns on stderr without a UI", async () => {
		vi.stubEnv("PI_MEMORY_EXIT_SUMMARY_MODEL", "provider/missing");
		complete.mockResolvedValue(summaryReply("### Notes\n- fallback"));
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			await hooks.session_shutdown({ reason: "quit" }, summaryCtx());
			expect(stderr).toHaveBeenCalledWith(
				expect.stringContaining('"provider/missing" not resolved; using session model'),
			);
		} finally {
			stderr.mockRestore();
		}
	});

	test("a UI that is tearing down cannot break the fallback, nor can a registry without find", async () => {
		vi.stubEnv("PI_MEMORY_EXIT_SUMMARY_MODEL", "provider/missing");
		complete.mockResolvedValue(summaryReply("### Notes\n- still works"));
		const notify = vi.fn(() => {
			throw new Error("torn down");
		});
		await hooks.session_shutdown({ reason: "quit" }, summaryCtx({ hasUI: true, ui: { notify } }));
		expect(notify).toHaveBeenCalled();
		expect(fs.readFileSync(dailyFile(), "utf-8")).toContain("still works");
	});

	test("a model spec without a provider prefix is not looked up", async () => {
		vi.stubEnv("PI_MEMORY_EXIT_SUMMARY_MODEL", "no-slash");
		const find = vi.fn();
		complete.mockResolvedValue(summaryReply("### Notes\n- x"));
		await hooks.session_shutdown(
			{ reason: "quit" },
			summaryCtx({ modelRegistry: { find, getApiKeyAndHeaders: async () => AUTH_OK } }),
		);
		expect(find).not.toHaveBeenCalled();
	});

	test("omits the reasoning effort when configured off", async () => {
		vi.stubEnv("PI_MEMORY_EXIT_SUMMARY_REASONING_EFFORT", "off");
		complete.mockResolvedValue(summaryReply("### Notes\n- x"));
		await hooks.session_shutdown({ reason: "quit" }, summaryCtx());
		expect((complete.mock.calls[0] as Loose[])[2].reasoningEffort).toBeUndefined();
	});

	test("skips qmd work when updates are not in background mode", async () => {
		vi.stubEnv("PI_MEMORY_QMD_UPDATE", "manual");
		complete.mockResolvedValue(summaryReply("### Notes\n- x"));
		const qmd = stubQmd();
		await hooks.session_shutdown({ reason: "quit" }, summaryCtx());
		expect(qmd.calls).toEqual([]);
	});

	test("skips the final update when qmd cannot be found", async () => {
		complete.mockResolvedValue(summaryReply("### Notes\n- x"));
		const qmd = stubQmd(() => ({ error: new Error("missing") }));
		await hooks.session_shutdown({ reason: "quit" }, summaryCtx());
		expect(qmd.calls).toEqual([["collection", "list"]]);
		expect(fs.readFileSync(dailyFile(), "utf-8")).toContain("- x");
	});

	test("detects qmd on demand before the final update", async () => {
		complete.mockResolvedValue(summaryReply("### Notes\n- x"));
		const qmd = stubQmd();
		await hooks.session_shutdown({ reason: "quit" }, summaryCtx());
		expect(qmd.calls.map((c) => c.join(" "))).toEqual(["collection list", "update"]);
	});

	test("clears a pending qmd update timer on a skipped shutdown", async () => {
		vi.stubEnv("PI_MEMORY_EXIT_SUMMARY", "off");
		stubQmd();
		_setQmdAvailable(true);
		scheduleQmdUpdate();
		expect(_getUpdateTimer()).not.toBeNull();
		await hooks.session_shutdown({ reason: "quit" }, createCtx());
		expect(_getUpdateTimer()).toBeNull();
		expect(complete).not.toHaveBeenCalled();
	});

	test("clears a pending qmd update timer after a summary run", async () => {
		complete.mockResolvedValue(summaryReply("None."));
		stubQmd();
		_setQmdAvailable(true);
		scheduleQmdUpdate();
		await hooks.session_shutdown({ reason: "quit" }, summaryCtx());
		expect(_getUpdateTimer()).toBeNull();
	});
});

describe("exit reasons", () => {
	test("Ctrl+D on an idle, empty editor marks the summary as ctrl+d", async () => {
		stubQmd();
		const unsubscribe = vi.fn();
		let onInput: Loose;
		const ui = {
			notify: vi.fn(),
			onTerminalInput: vi.fn((handler: Loose) => {
				onInput = handler;
				return unsubscribe;
			}),
			getEditorText: () => "",
		};
		await hooks.session_start({}, createCtx({ hasUI: true, ui }));
		expect(onInput("a")).toBeUndefined();
		expect(onInput("\u0004")).toBeUndefined();
		complete.mockResolvedValue(summaryReply("### Notes\n- bye"));
		await hooks.session_shutdown({ reason: "quit" }, summaryCtx());
		expect(unsubscribe).toHaveBeenCalledOnce();
		expect(fs.readFileSync(dailyFile(), "utf-8")).toContain("exit: ctrl+d");
	});

	test("Ctrl+D is ignored while busy or with text in the editor", async () => {
		stubQmd();
		const handlers: Loose[] = [];
		const ui = (editorText: string) => ({
			notify: vi.fn(),
			onTerminalInput: vi.fn((handler: Loose) => {
				handlers.push(handler);
				return vi.fn();
			}),
			getEditorText: () => editorText,
		});
		await hooks.session_start({}, createCtx({ hasUI: true, ui: ui(""), isIdle: () => false }));
		await hooks.session_start({}, createCtx({ hasUI: true, ui: ui("draft") }));
		for (const handler of handlers) handler("\u0004");
		complete.mockResolvedValue(summaryReply("### Notes\n- bye"));
		await hooks.session_shutdown({ reason: "quit" }, summaryCtx());
		expect(fs.readFileSync(dailyFile(), "utf-8")).toContain("exit: session-end");
	});

	test("the /quit command marks the summary, other input does not", async () => {
		const quit = { source: "interactive", text: " /quit " };
		expect(await hooks.input({ source: "extension", text: "/quit" }, createCtx())).toEqual({ action: "continue" });
		expect(await hooks.input({ source: "interactive", text: "hello" }, createCtx())).toEqual({ action: "continue" });
		complete.mockResolvedValue(summaryReply("### Notes\n- first"));
		await hooks.session_shutdown({ reason: "quit" }, summaryCtx());
		expect(fs.readFileSync(dailyFile(), "utf-8")).toContain("exit: session-end");
		fs.rmSync(dailyFile());
		await hooks.input(quit, createCtx());
		await hooks.session_shutdown({ reason: "quit" }, summaryCtx());
		expect(fs.readFileSync(dailyFile(), "utf-8")).toContain("exit: /quit");
	});

	test("a lifecycle transition drops the stale terminal listener without summarizing", async () => {
		const unsubscribe = vi.fn();
		const ui = { notify: vi.fn(), onTerminalInput: vi.fn(() => unsubscribe), getEditorText: () => "" };
		stubQmd();
		await hooks.session_start({}, createCtx({ hasUI: true, ui }));
		await hooks.session_shutdown({ reason: "reload" }, summaryCtx());
		expect(unsubscribe).toHaveBeenCalledOnce();
		expect(complete).not.toHaveBeenCalled();
	});
});

describe("session_start", () => {
	test("tells a UI user how to install qmd, and stays quiet headless", async () => {
		stubQmd(() => ({ error: new Error("no qmd") }));
		const notify = vi.fn();
		await hooks.session_start({}, createCtx({ hasUI: true, ui: { notify, onTerminalInput: () => vi.fn() } }));
		expect(notify).toHaveBeenCalledWith(expect.stringContaining("memory_search requires qmd"), "info");
		await hooks.session_start(
			{ reason: "reload" },
			createCtx({ hasUI: true, ui: { notify, onTerminalInput: () => vi.fn() } }),
		);
		expect(notify).toHaveBeenCalledOnce();
		await hooks.session_start({}, createCtx());
		const setWidget = vi.fn();
		await hooks.session_start(
			{ reason: "reload" },
			createCtx({ mode: "tui", hasUI: true, ui: { notify, setWidget, onTerminalInput: () => vi.fn() } }),
		);
		expect(notify).toHaveBeenCalledOnce();
		const lines = setWidget.mock.calls[0]?.[1] as string[];
		expect(lines[0]).toBe("memory_search requires qmd.");
		expect(lines.at(-1)).toContain("qmd embed");
		expect(lines.length).toBeLessThanOrEqual(10);
	});

	test("creates the collection when it is missing and starts the catch-up embed", async () => {
		const qmd = stubQmd((args) => (args[1] === "list" && args[2] === "--json" ? { stdout: "[]" } : {}));
		await hooks.session_start({}, createCtx());
		const verbs = qmd.calls.map((c) => c.slice(0, 2).join(" "));
		expect(verbs).toContain("collection add");
		expect(verbs).toContain("embed");
	});

	test("skips setup when the collection already exists", async () => {
		const qmd = stubQmd((args) => (args[2] === "--json" ? { stdout: '["pi-memory"]' } : {}));
		await hooks.session_start({}, createCtx());
		expect(qmd.calls.map((c) => c.slice(0, 2).join(" "))).not.toContain("collection add");
	});
});

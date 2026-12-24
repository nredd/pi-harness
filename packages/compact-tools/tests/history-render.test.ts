import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import {
	createReadToolDefinition,
	type ExtensionAPI,
	initTheme,
	type SessionEntry,
	ToolExecutionComponent,
	type ToolRendererResolver,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { test } from "vitest";
import { createDefaultConfig, setConfig } from "../src/config.ts";
import { resetGrouping } from "../src/grouping.ts";
import extension from "../src/index.ts";

initTheme("dark", false);

const cwd = process.cwd();
const ui = { requestRender() {} } as unknown as TUI;
const plain = (lines: readonly string[]) => lines.map((line) => stripTerminalSequences(line).trim());

type EventHandler = (event: unknown, ctx: unknown) => void;

function makeResolver() {
	let resolver: ToolRendererResolver | undefined;
	const handlers = new Map<string, EventHandler>();
	const target: Record<string, unknown> = {
		events: { on() {}, emit() {} },
		getSettings: () => ({}),
		registerToolRenderer(fn: ToolRendererResolver) {
			resolver = fn;
		},
		registerCommand() {},
		on(event: string, handler: EventHandler) {
			handlers.set(event, handler);
		},
	};
	const pi = new Proxy(target, {
		get(obj, prop) {
			return typeof prop === "string" && prop in obj ? obj[prop] : () => undefined;
		},
	}) as unknown as ExtensionAPI;
	extension(pi);
	assert.ok(resolver);
	return { resolver, handlers };
}

function historyEntries(): SessionEntry[] {
	return [
		{
			type: "message",
			id: "e1",
			parentId: null,
			timestamp: "2026-12-12T00:00:00.000Z",
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "a", name: "read", arguments: { path: "a.ts" } },
					{ type: "toolCall", id: "b", name: "read", arguments: { path: "b.ts" } },
				],
				api: "openai-completions",
				provider: "test",
				model: "test",
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: Date.parse("2026-12-12T00:00:00.000Z"),
			},
		},
	];
}

test("session_start seeds historical members that render as a group", () => {
	setConfig(createDefaultConfig());
	resetGrouping();

	const agentDir = makeOwnedTempDir("pi-compact-tools-history-").dir;
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		const { resolver, handlers } = makeResolver();
		const sessionStart = handlers.get("session_start");
		assert.equal(typeof sessionStart, "function");
		sessionStart?.(
			{ reason: "resume" },
			{ ui: { notify() {} }, sessionManager: { buildContextEntries: historyEntries } },
		);

		const base = createReadToolDefinition(cwd) as unknown as ToolRenderers;
		const definition = resolver("read", () => base);
		const head = new ToolExecutionComponent("read", "a", { path: "a.ts" }, {}, definition, ui, cwd);
		const hidden = new ToolExecutionComponent("read", "b", { path: "b.ts" }, {}, definition, ui, cwd);
		const result = { content: [{ type: "text" as const, text: "ok" }], details: {}, isError: false };

		head.updateResult(result, false);
		hidden.updateResult(result, false);

		assert.match(plain(head.render(78))[1] ?? "", /^● Read 2 files/);
		assert.equal(hidden.render(78).length, 0);
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
	}
});

test("a restored group never shows running without results", () => {
	setConfig(createDefaultConfig());
	resetGrouping();

	const agentDir = makeOwnedTempDir("pi-compact-tools-history-").dir;
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		const { resolver, handlers } = makeResolver();
		handlers.get("session_start")?.(
			{ reason: "resume" },
			{ ui: { notify() {} }, sessionManager: { buildContextEntries: historyEntries } },
		);

		const definition = resolver("read", () => createReadToolDefinition(cwd) as unknown as ToolRenderers);
		const head = new ToolExecutionComponent("read", "a", { path: "a.ts" }, {}, definition, ui, cwd);
		new ToolExecutionComponent("read", "b", { path: "b.ts" }, {}, definition, ui, cwd);

		const line = plain(head.render(78))[1] ?? "";
		assert.match(line, /^● Read 2 files/);
		assert.doesNotMatch(line, /running|reading/i);
		// Replay paints the same quiet line as a live run: indented, no block.
		const raw = head.render(78)[1] ?? "";
		assert.ok(!raw.includes("\x1b[48;"));
		assert.equal(stripTerminalSequences(raw).trimEnd(), "   ● Read 2 files (a.ts, +1)");
		assert.equal(stripTerminalSequences(head.render(30)[1] ?? "").trimEnd(), " ● Read 2 files (a.ts, +1)");
		assert.equal(stripTerminalSequences(head.render(20)[1] ?? "").trimEnd(), " ● Read 2 files");
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
	}
});

test("session_start after a resume render keeps the history group", async () => {
	setConfig(createDefaultConfig());
	resetGrouping();
	// Flush repaint microtasks queued by earlier tests so their stale components
	// cannot register rows into this test's fresh grouping state.
	await new Promise<void>((resolve) => setImmediate(resolve));

	const agentDir = makeOwnedTempDir("pi-compact-tools-history-").dir;
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		const { resolver, handlers } = makeResolver();
		const definition = resolver("read", () => createReadToolDefinition(cwd) as unknown as ToolRenderers);

		// Pi renders the resumed transcript before session_start. Both rows go
		// through their first paint and are registered as a live run.
		const head = new ToolExecutionComponent("read", "a", { path: "a.ts" }, {}, definition, ui, cwd);
		const hidden = new ToolExecutionComponent("read", "b", { path: "b.ts" }, {}, definition, ui, cwd);
		head.render(78);
		hidden.render(78);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.match(plain(head.render(78))[1] ?? "", /^○ 2 calls · Reading…/);

		handlers.get("session_start")?.(
			{ reason: "resume" },
			{ ui: { notify() {} }, sessionManager: { buildContextEntries: historyEntries } },
		);
		await new Promise<void>((resolve) => setImmediate(resolve));

		assert.match(plain(head.render(78))[1] ?? "", /^● Read 2 files/);
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
	}
});

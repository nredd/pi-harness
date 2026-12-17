import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { createReadToolDefinition, initTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { test } from "vitest";
import { createDefaultConfig, setConfig } from "../src/config.ts";
import { resetGrouping } from "../src/grouping.ts";
import extension from "../src/index.ts";

initTheme("dark", false);

const cwd = process.cwd();
const ui = { requestRender() {} };
const plain = (lines) => lines.map((line) => stripTerminalSequences(line).trim());

function makeResolver() {
	let resolver;
	const handlers = new Map();
	const pi = new Proxy(
		{
			registerToolRenderer(fn) {
				resolver = fn;
			},
			registerCommand() {},
			on(event, handler) {
				handlers.set(event, handler);
			},
		},
		{
			get(target, prop) {
				return prop in target ? target[prop] : () => undefined;
			},
		},
	);
	extension(pi);
	return { resolver, handlers };
}

function historyEntries() {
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
		sessionStart(
			{ reason: "resume" },
			{ ui: { notify() {} }, sessionManager: { buildContextEntries: historyEntries } },
		);

		const base = createReadToolDefinition(cwd);
		const definition = resolver("read", () => base);
		const head = new ToolExecutionComponent("read", "a", { path: "a.ts" }, {}, definition, ui, cwd);
		const hidden = new ToolExecutionComponent("read", "b", { path: "b.ts" }, {}, definition, ui, cwd);
		const result = { content: [{ type: "text", text: "ok" }], details: {} };

		head.updateResult(result, false);
		hidden.updateResult(result, false);

		assert.match(plain(head.render(78))[1], /^▸ 2 calls/);
		assert.equal(hidden.render(78).length, 0);
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
	}
});

test("a historical closed group never shows running without results", () => {
	setConfig(createDefaultConfig());
	resetGrouping();

	const agentDir = makeOwnedTempDir("pi-compact-tools-history-").dir;
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		const { resolver, handlers } = makeResolver();
		handlers.get("session_start")(
			{ reason: "resume" },
			{ ui: { notify() {} }, sessionManager: { buildContextEntries: historyEntries } },
		);

		const definition = resolver("read", () => createReadToolDefinition(cwd));
		const head = new ToolExecutionComponent("read", "a", { path: "a.ts" }, {}, definition, ui, cwd);
		new ToolExecutionComponent("read", "b", { path: "b.ts" }, {}, definition, ui, cwd);

		const line = plain(head.render(78))[1];
		assert.match(line, /^▸ 2 calls/);
		assert.doesNotMatch(line, /running/);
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
	await new Promise((resolve) => setImmediate(resolve));

	const agentDir = makeOwnedTempDir("pi-compact-tools-history-").dir;
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		const { resolver, handlers } = makeResolver();
		const definition = resolver("read", () => createReadToolDefinition(cwd));

		// Pi renders the resumed transcript before session_start. Both rows go
		// through their first paint and are registered as a live run.
		const head = new ToolExecutionComponent("read", "a", { path: "a.ts" }, {}, definition, ui, cwd);
		const hidden = new ToolExecutionComponent("read", "b", { path: "b.ts" }, {}, definition, ui, cwd);
		head.render(78);
		hidden.render(78);
		await new Promise((resolve) => setImmediate(resolve));
		assert.match(plain(head.render(78))[1], /^▸ 2 calls/);

		handlers.get("session_start")(
			{ reason: "resume" },
			{ ui: { notify() {} }, sessionManager: { buildContextEntries: historyEntries } },
		);
		await new Promise((resolve) => setImmediate(resolve));

		assert.match(plain(head.render(78))[1], /^▸ 2 calls/);
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
	}
});

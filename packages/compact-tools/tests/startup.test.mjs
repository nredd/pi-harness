import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { test } from "vitest";
import { getConfig } from "../src/config.ts";
import { activeGroup, beginTool, memberOf, resetGrouping, trackRenderedRow } from "../src/grouping.ts";
import register from "../src/index.ts";

test("session events report invalid configuration and rebuild history", async () => {
	const { dir, remove } = makeOwnedTempDir("compact-events-");
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const configDir = join(dir, "extensions", "pi-compact-tools");
		mkdirSync(configDir, { recursive: true });
		writeFileSync(join(configDir, "config.json"), "{");
		const handlers = new Map();
		const notifications = [];
		register(
			new Proxy(
				{
					registerToolRenderer() {},
					registerCommand() {},
					on(name, handler) {
						const list = handlers.get(name) ?? [];
						list.push(handler);
						handlers.set(name, list);
					},
				},
				{ get: (target, prop) => (prop in target ? target[prop] : () => undefined) },
			),
		);
		const ctx = {
			ui: { notify: (...args) => notifications.push(args) },
			sessionManager: { buildContextEntries: () => [] },
		};
		for (const handler of handlers.get("session_start")) await handler({}, ctx);
		for (const handler of handlers.get("session_tree")) await handler({}, ctx);
		assert.equal(notifications.length, 1);
		assert.equal(notifications[0][1], "warning");

		// Compaction clears stale painted callbacks and reseeds only kept entries.
		resetGrouping();
		let repainted = 0;
		trackRenderedRow("compacted-head", () => {
			repainted += 1;
		});
		beginTool("compacted-head", "read", { path: "old.ts" });
		beginTool("kept-tail", "read", { path: "kept.ts" });
		ctx.sessionManager.buildContextEntries = () => [
			{ type: "compaction", id: "c1", parentId: null, timestamp: "2026-12-16T00:00:00.000Z", summary: "compact" },
			{
				type: "message",
				id: "m1",
				parentId: "c1",
				timestamp: "2026-12-16T00:00:01.000Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "kept-tail", name: "read", arguments: { path: "kept.ts" } }],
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
					timestamp: Date.parse("2026-12-16T00:00:01.000Z"),
				},
			},
		];
		for (const handler of handlers.get("session_compact")) await handler({}, ctx);
		assert.equal(memberOf("compacted-head"), undefined);
		assert.equal(activeGroup(memberOf("kept-tail")), undefined);
		const { repaintRenderedRows } = await import("../src/grouping.ts");
		repaintRenderedRows();
		assert.equal(repainted, 0);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		remove();
	}
});

test("the extension factory loads config.json before Pi rebuilds the chat", async () => {
	const dir = makeOwnedTempDir("pi-compact-boot-").dir;
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const configDir = join(dir, "extensions", "pi-compact-tools");
		mkdirSync(configDir, { recursive: true });
		writeFileSync(
			join(configDir, "config.json"),
			JSON.stringify({ tools: { read: { mode: "native" } }, grouping: { enabled: false } }),
			"utf8",
		);

		// Pi re-imports the extension module on /reload, so a fresh module instance is
		// what sees the file before the transcript is rebuilt.
		const url = new URL("../src/index.ts", import.meta.url);
		url.search = `?boot=${Date.now()}`;
		const { default: register } = await import(url.href);
		const pi = new Proxy(
			{ registerToolRenderer() {}, registerCommand() {}, on() {} },
			{ get: (target, prop) => (prop in target ? target[prop] : () => undefined) },
		);
		register(pi);

		assert.equal(getConfig().tools.read?.mode, "native");
		assert.equal(getConfig().grouping.enabled, false);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

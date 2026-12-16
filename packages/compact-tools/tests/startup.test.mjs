import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { test } from "vitest";
import { getConfig } from "../src/config.ts";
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

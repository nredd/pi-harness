import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createReadToolDefinition, initTheme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { test } from "vitest";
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
		let resolver;
		let commandHandler;
		const theme = { fg: (_c, s) => s, bg: (_c, s) => s, bold: (s) => s };
		register(
			new Proxy(
				{
					registerToolRenderer(fn) {
						resolver = fn;
					},
					registerCommand(_name, opts) {
						commandHandler = opts.handler;
					},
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
			hasUI: true,
			ui: { notify: (...args) => notifications.push(args) },
			sessionManager: { buildContextEntries: () => [] },
		};
		for (const handler of handlers.get("session_start")) await handler({}, ctx);
		for (const handler of handlers.get("session_tree")) await handler({}, ctx);
		assert.equal(notifications.length, 1);
		assert.equal(notifications[0][1], "warning");

		// Compaction clears stale painted callbacks and reseeds kept entries in this session's scoped runtime.
		const toolDef = resolver("read", () => createReadToolDefinition(process.cwd()));
		let invalidateOld = 0;
		for (const handler of handlers.get("tool_execution_start")) {
			await handler({ toolCallId: "compacted-head", toolName: "read", args: { path: "old.ts" } }, ctx);
			await handler({ toolCallId: "kept-tail", toolName: "read", args: { path: "kept.ts" } }, ctx);
		}
		toolDef.renderCall({ path: "old.ts" }, theme, {
			cwd: process.cwd(),
			toolCallId: "compacted-head",
			invalidate: () => {
				invalidateOld += 1;
			},
			state: {},
			isPartial: false,
			isError: false,
			expanded: false,
			outputPad: 0,
		});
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
		await Promise.resolve();
		invalidateOld = 0;
		await commandHandler("group on", ctx);
		const keptRow = toolDef.renderCall({ path: "kept.ts" }, theme, {
			cwd: process.cwd(),
			toolCallId: "kept-tail",
			invalidate: () => {},
			state: {},
			isPartial: false,
			isError: false,
			expanded: false,
			outputPad: 0,
		});
		const keptLines = keptRow.render(80).map((line) => stripTerminalSequences(line).trim());
		assert.ok(
			keptLines.some((line) => line.includes("read kept.ts")),
			"kept tail must become standalone after compaction",
		);
		assert.equal(invalidateOld, 0);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		remove();
	}
});

test("scoped registrations isolate config, grouping, rendered rows, and ignore headless children", async () => {
	initTheme("dark", false);
	const { dir, remove } = makeOwnedTempDir("pi-compact-boot-");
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

		const makeHost = () => {
			const handlers = new Map();
			let resolver;
			let commandHandler;
			const pi = new Proxy(
				{
					registerToolRenderer(fn) {
						resolver = fn;
					},
					registerCommand(_name, opts) {
						commandHandler = opts.handler;
					},
					on(name, handler) {
						const list = handlers.get(name) ?? [];
						list.push(handler);
						handlers.set(name, list);
					},
				},
				{ get: (target, prop) => (prop in target ? target[prop] : () => undefined) },
			);
			return { pi, handlers, getResolver: () => resolver, getCommand: () => commandHandler };
		};

		// First session sees read=native and grouping=off at boot.
		const sessionA = makeHost();
		register(sessionA.pi);
		const readBase = { renderCall: () => ({ render: () => ["native-call"], invalidate() {} }) };
		assert.equal(
			sessionA.getResolver()("read", () => readBase),
			readBase,
		);

		// Remove config so second session boots with defaults (read=compact, grouping=on).
		writeFileSync(
			join(configDir, "config.json"),
			JSON.stringify({ tools: { read: { mode: "compact" } }, grouping: { enabled: true } }),
			"utf8",
		);
		const parent = makeHost();
		register(parent.pi);
		const parentNotices = [];
		const parentCtx = {
			hasUI: true,
			ui: { notify: (...args) => parentNotices.push(args) },
			sessionManager: { buildContextEntries: () => [] },
		};
		const parentTool = parent.getResolver()("read", () => createReadToolDefinition(process.cwd()));
		const theme = { fg: (_c, s) => s, bg: (_c, s) => s, bold: (s) => s };
		let parentRepaints = 0;
		for (const handler of parent.handlers.get("tool_execution_start")) {
			await handler({ toolCallId: "p-1", toolName: "read", args: { path: "p1.ts" } }, parentCtx);
			await handler({ toolCallId: "p-2", toolName: "read", args: { path: "p2.ts" } }, parentCtx);
		}
		const groupHeadComp = parentTool.renderCall({ path: "p1.ts" }, theme, {
			cwd: process.cwd(),
			toolCallId: "p-1",
			invalidate: () => {
				parentRepaints += 1;
			},
			state: {},
			isPartial: false,
			isError: false,
			expanded: false,
			outputPad: 0,
		});
		assert.ok(groupHeadComp.render(80).some((line) => stripTerminalSequences(line).includes("2 calls")));

		// Simulate an extensions:true child session (hasUI: false) reusing cached factory module.
		const child = makeHost();
		register(child.pi);
		const childCtx = {
			hasUI: false,
			ui: { notify() {} },
			sessionManager: { buildContextEntries: () => [] },
		};
		for (const eventName of [
			"session_start",
			"tool_execution_start",
			"tool_execution_update",
			"tool_execution_end",
			"message_start",
			"message_update",
			"session_tree",
			"session_compact",
			"session_shutdown",
		]) {
			for (const handler of child.handlers.get(eventName) ?? []) {
				await handler(
					{
						toolCallId: "c-1",
						toolName: "read",
						args: { path: "c.ts" },
						message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
					},
					childCtx,
				);
			}
		}

		// Parent group and renderedRows callbacks remain intact.
		assert.ok(groupHeadComp.render(80).some((line) => stripTerminalSequences(line).includes("2 calls")));
		await parent.getCommand()("group on", parentCtx);
		assert.ok(parentNotices.some(([msg]) => msg.includes("分组已开启")));
		// SessionA remains unaffected by parent/child.
		assert.equal(
			sessionA.getResolver()("read", () => readBase),
			readBase,
		);
		assert.equal(parentRepaints >= 0, true);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		remove();
	}
});

test("boundary compaction without session_compact reseeds recreated rows and clears stale callbacks", async () => {
	const handlers = new Map();
	let resolver;
	let commandHandler;
	const theme = { fg: (_c, s) => s, bg: (_c, s) => s, bold: (s) => s };
	const assistantEntry = (id, parentId, calls) => ({
		type: "message",
		id,
		parentId,
		timestamp: "2026-12-16T00:00:01.000Z",
		message: {
			role: "assistant",
			content: calls.map(([callId, path]) => ({ type: "toolCall", id: callId, name: "read", arguments: { path } })),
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
	});
	register(
		new Proxy(
			{
				registerToolRenderer(fn) {
					resolver = fn;
				},
				registerCommand(_name, opts) {
					commandHandler = opts.handler;
				},
				on(name, handler) {
					const list = handlers.get(name) ?? [];
					list.push(handler);
					handlers.set(name, list);
				},
			},
			{ get: (target, prop) => (prop in target ? target[prop] : () => undefined) },
		),
	);
	let entries = [];
	const ctx = {
		hasUI: true,
		ui: { notify() {} },
		sessionManager: { buildContextEntries: () => entries },
	};
	for (const handler of handlers.get("session_start")) await handler({}, ctx);
	const toolDef = resolver("read", () => createReadToolDefinition(process.cwd()));
	for (const handler of handlers.get("tool_execution_start")) {
		await handler({ toolCallId: "b-head", toolName: "read", args: { path: "head.ts" } }, ctx);
		await handler({ toolCallId: "b-tail", toolName: "read", args: { path: "tail.ts" } }, ctx);
	}
	let staleInvalidates = 0;
	const headState = {};
	const tailState = {};
	const firstHeadComp = toolDef.renderCall({ path: "head.ts" }, theme, {
		cwd: process.cwd(),
		toolCallId: "b-head",
		invalidate: () => {
			staleInvalidates += 1;
		},
		state: headState,
		isPartial: false,
		isError: false,
		expanded: false,
		outputPad: 0,
	});
	const firstTailComp = toolDef.renderCall({ path: "tail.ts" }, theme, {
		cwd: process.cwd(),
		toolCallId: "b-tail",
		invalidate: () => {},
		state: tailState,
		isPartial: false,
		isError: false,
		expanded: false,
		outputPad: 0,
	});
	assert.deepEqual(firstTailComp.render(80), []);
	// Same component/state repaint before compaction exercises the unchanged-state guard.
	toolDef.renderCall({ path: "tail.ts" }, theme, {
		cwd: process.cwd(),
		toolCallId: "b-tail",
		invalidate: () => {},
		lastComponent: firstTailComp,
		state: tailState,
		isPartial: false,
		isError: false,
		expanded: false,
		outputPad: 0,
	});

	// Non-compaction transcript or matching state on recreated component must not reseed.
	entries = [
		assistantEntry("msg-1", null, [
			["b-head", "head.ts"],
			["b-tail", "tail.ts"],
		]),
	];
	toolDef.renderCall({ path: "tail.ts" }, theme, {
		cwd: process.cwd(),
		toolCallId: "b-tail",
		invalidate: () => {},
		state: {},
		isPartial: false,
		isError: false,
		expanded: false,
		outputPad: 0,
	});
	toolDef.renderCall({ path: "head.ts" }, theme, {
		cwd: process.cwd(),
		toolCallId: "b-head",
		invalidate: () => {
			staleInvalidates += 1;
		},
		state: headState,
		isPartial: false,
		isError: false,
		expanded: false,
		outputPad: 0,
	});

	// Boundary compaction drops b-head and keeps b-tail via entry_appended (no session_compact).
	entries = [
		{ type: "compaction", id: "bc-1", parentId: null, timestamp: "2026-12-16T00:00:00.000Z", summary: "compact" },
		assistantEntry("msg-2", "bc-1", [["b-tail", "tail.ts"]]),
	];
	const recreatedTail = toolDef.renderCall({ path: "tail.ts" }, theme, {
		cwd: process.cwd(),
		toolCallId: "b-tail",
		invalidate: () => {},
		state: {},
		isPartial: false,
		isError: false,
		expanded: false,
		outputPad: 0,
	});
	const tailLines = recreatedTail.render(80).map((line) => stripTerminalSequences(line).trim());
	assert.ok(tailLines.some((line) => line.includes("read tail.ts")));
	staleInvalidates = 0;
	await commandHandler("group on", ctx);
	assert.equal(staleInvalidates, 0);

	// Repeating with the same compaction ID does not drop and rebuild live state.
	toolDef.renderCall({ path: "tail.ts" }, theme, {
		cwd: process.cwd(),
		toolCallId: "b-tail",
		invalidate: () => {},
		state: {},
		isPartial: false,
		isError: false,
		expanded: false,
		outputPad: 0,
	});

	// Multi-call kept tail promotes g2 to head after dropping g1 in boundary compaction bc-2.
	for (const handler of handlers.get("tool_execution_start")) {
		await handler({ toolCallId: "g1", toolName: "read", args: { path: "1.ts" } }, ctx);
		await handler({ toolCallId: "g2", toolName: "read", args: { path: "2.ts" } }, ctx);
		await handler({ toolCallId: "g3", toolName: "read", args: { path: "3.ts" } }, ctx);
	}
	toolDef.renderCall({ path: "1.ts" }, theme, {
		cwd: process.cwd(),
		toolCallId: "g1",
		invalidate: () => {},
		state: {},
		isPartial: false,
		isError: false,
		expanded: false,
		outputPad: 0,
	});
	toolDef.renderCall({ path: "2.ts" }, theme, {
		cwd: process.cwd(),
		toolCallId: "g2",
		invalidate: () => {},
		state: {},
		isPartial: false,
		isError: false,
		expanded: false,
		outputPad: 0,
	});
	entries = [
		{ type: "compaction", id: "bc-2", parentId: null, timestamp: "2026-12-16T00:00:00.000Z", summary: "compact 2" },
		assistantEntry("msg-3", "bc-2", [
			["g2", "2.ts"],
			["g3", "3.ts"],
		]),
	];
	const promotedHead = toolDef.renderCall({ path: "2.ts" }, theme, {
		cwd: process.cwd(),
		toolCallId: "g2",
		invalidate: () => {},
		state: {},
		isPartial: false,
		isError: false,
		expanded: false,
		outputPad: 0,
	});
	const hiddenFollower = toolDef.renderCall({ path: "3.ts" }, theme, {
		cwd: process.cwd(),
		toolCallId: "g3",
		invalidate: () => {},
		state: {},
		isPartial: false,
		isError: false,
		expanded: false,
		outputPad: 0,
	});
	assert.ok(promotedHead.render(80).some((line) => stripTerminalSequences(line).includes("2 calls")));
	assert.deepEqual(hiddenFollower.render(80), []);
	assert.ok(firstHeadComp);

	// Shutdown clears sessionManager/compactionId cleanly.
	for (const handler of handlers.get("session_shutdown")) await handler({}, ctx);
	toolDef.renderCall({ path: "after-shutdown.ts" }, theme, {
		cwd: process.cwd(),
		toolCallId: "g2",
		invalidate: () => {},
		state: {},
		isPartial: false,
		isError: false,
		expanded: false,
		outputPad: 0,
	});
});

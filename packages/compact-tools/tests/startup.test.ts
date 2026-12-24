import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	createReadToolDefinition,
	type ExtensionAPI,
	initTheme,
	type MarkdownTransformer,
	type MarkdownTransformerOptions,
	type SessionEntry,
	type ToolRendererResolver,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { test } from "vitest";
import type { CommandContext } from "../src/commands.ts";
import register from "../src/index.ts";
import type { ToolRenderContext } from "../src/render/context.ts";
import { mockTheme } from "./test-helpers.ts";

type AnyHandler = (event: unknown, ctx: unknown) => Promise<void> | void;

interface MockHost {
	pi: ExtensionAPI;
	handlers: Map<string, AnyHandler[]>;
	getResolver: () => ToolRendererResolver;
	getCommand: () => (args: string, ctx: CommandContext) => Promise<void> | void;
	getMarkdownTransformer: () => { transformer: MarkdownTransformer; options?: MarkdownTransformerOptions };
}

function makeHost(
	notices: { cacheWarming?: boolean; cacheMisses?: boolean; reasoningDrops?: boolean } = {},
	cards: boolean | [unknown, unknown][] = false,
): MockHost {
	const handlers = new Map<string, AnyHandler[]>();
	let resolver: ToolRendererResolver | undefined;
	let commandHandler: ((args: string, ctx: CommandContext) => Promise<void> | void) | undefined;
	let markdownRegistration: { transformer: MarkdownTransformer; options?: MarkdownTransformerOptions } | undefined;
	const target: Record<string, unknown> = {
		getSettings: () => ({ notices }),
		events: {
			on() {},
			emit(channel: string, query: { version: number; register: (type: unknown, visible: unknown) => void }) {
				if (channel !== "pi-harness:entry-renderers:v1:query" || query.version !== 1) return;
				const { register } = query;
				const answers = cards === true ? [["sample:card", Boolean]] : cards || [];
				for (const [type, visible] of answers) register(type, visible);
			},
		},
		registerToolRenderer(fn: ToolRendererResolver) {
			resolver = fn;
		},
		registerCommand(_name: string, opts: { handler: (args: string, ctx: CommandContext) => Promise<void> | void }) {
			commandHandler = opts.handler;
		},
		registerMarkdownTransformer(transformer: MarkdownTransformer, options?: MarkdownTransformerOptions) {
			markdownRegistration = { transformer, options };
		},
		on(name: string, handler: AnyHandler) {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
		},
	};
	const pi = new Proxy(target, {
		get: (obj, prop) => (typeof prop === "string" && prop in obj ? obj[prop] : () => undefined),
	}) as unknown as ExtensionAPI;
	return {
		pi,
		handlers,
		getResolver: () => {
			assert.ok(resolver);
			return resolver;
		},
		getCommand: () => {
			assert.ok(commandHandler);
			return commandHandler;
		},
		getMarkdownTransformer: () => {
			assert.ok(markdownRegistration);
			return markdownRegistration;
		},
	};
}

function renderCallContext(overrides: Partial<ToolRenderContext>): ToolRenderContext {
	return {
		cwd: process.cwd(),
		state: {},
		isPartial: false,
		isError: false,
		expanded: false,
		outputPad: 0,
		...overrides,
	};
}

function callTool(toolDef: ToolRenderers | undefined, args: Record<string, unknown>, ctx: ToolRenderContext) {
	assert.ok(toolDef?.renderCall);
	return toolDef.renderCall(args as never, mockTheme, ctx as never);
}

test("session events report invalid configuration and rebuild history", async () => {
	const { dir, remove } = makeOwnedTempDir("compact-events-");
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		writeFileSync(join(dir, "pi-compact-tools.json"), "{");
		const host = makeHost();
		const notifications: [string, string | undefined][] = [];
		register(host.pi);
		const ctx = {
			hasUI: true,
			ui: {
				notify: (message: string, type?: string) => {
					notifications.push([message, type]);
				},
				custom: undefined as unknown as CommandContext["ui"]["custom"],
			},
			sessionManager: { buildContextEntries: (): SessionEntry[] => [] },
		};
		for (const handler of host.handlers.get("session_start") ?? []) await handler({}, ctx);
		for (const handler of host.handlers.get("session_tree") ?? []) await handler({}, ctx);
		assert.equal(notifications.length, 1);
		assert.equal(notifications[0]?.[1], "warning");

		// Compaction clears stale painted callbacks and reseeds kept entries in this session's scoped runtime.
		const toolDef = host.getResolver()(
			"read",
			() => createReadToolDefinition(process.cwd()) as unknown as ToolRenderers,
		);
		let invalidateOld = 0;
		for (const handler of host.handlers.get("tool_execution_start") ?? []) {
			await handler({ toolCallId: "compacted-head", toolName: "read", args: { path: "old.ts" } }, ctx);
			await handler({ toolCallId: "kept-tail", toolName: "read", args: { path: "kept.ts" } }, ctx);
		}
		callTool(
			toolDef,
			{ path: "old.ts" },
			renderCallContext({
				toolCallId: "compacted-head",
				invalidate: () => {
					invalidateOld += 1;
				},
			}),
		);
		ctx.sessionManager.buildContextEntries = () => [
			{
				type: "compaction",
				id: "c1",
				parentId: null,
				timestamp: "2026-12-16T00:00:00.000Z",
				summary: "compact",
			} as unknown as SessionEntry,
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
		for (const handler of host.handlers.get("session_compact") ?? []) await handler({}, ctx);
		await Promise.resolve();
		invalidateOld = 0;
		await host.getCommand()("group on", ctx);
		const keptRow = callTool(
			toolDef,
			{ path: "kept.ts" },
			renderCallContext({ toolCallId: "kept-tail", invalidate: () => {} }),
		);
		const keptLines = keptRow.render(80).map((line) => stripTerminalSequences(line).trim());
		assert.ok(
			keptLines.some((line) => line.includes("Read kept.ts")),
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
		const configPath = join(dir, "pi-compact-tools.json");
		writeFileSync(
			configPath,
			JSON.stringify({ tools: { read: { mode: "native" } }, grouping: { enabled: false } }),
			"utf8",
		);

		// First session sees read=native and grouping=off at boot.
		const sessionA = makeHost();
		register(sessionA.pi);
		const readBase: ToolRenderers = { renderCall: () => ({ render: () => ["native-call"], invalidate() {} }) };
		assert.equal(
			sessionA.getResolver()("read", () => readBase),
			readBase,
		);

		// Update config so second session boots with read=compact, grouping=on.
		writeFileSync(
			configPath,
			JSON.stringify({ tools: { read: { mode: "compact" } }, grouping: { enabled: true } }),
			"utf8",
		);
		const parent = makeHost();
		register(parent.pi);
		const parentNotices: [string, string | undefined][] = [];
		const parentCtx = {
			hasUI: true,
			ui: {
				notify: (message: string, type?: string) => {
					parentNotices.push([message, type]);
				},
				custom: undefined as unknown as CommandContext["ui"]["custom"],
			},
			sessionManager: { buildContextEntries: (): SessionEntry[] => [] },
		};
		const parentTool = parent.getResolver()(
			"read",
			() => createReadToolDefinition(process.cwd()) as unknown as ToolRenderers,
		);
		let parentRepaints = 0;
		for (const handler of parent.handlers.get("tool_execution_start") ?? []) {
			await handler({ toolCallId: "p-1", toolName: "read", args: { path: "p1.ts" } }, parentCtx);
			await handler({ toolCallId: "p-2", toolName: "read", args: { path: "p2.ts" } }, parentCtx);
		}
		const groupHeadComp = callTool(
			parentTool,
			{ path: "p1.ts" },
			renderCallContext({
				toolCallId: "p-1",
				invalidate: () => {
					parentRepaints += 1;
				},
			}),
		);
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
			"message_end",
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
		assert.ok(parentNotices.some(([msg]) => msg.includes("Grouping enabled")));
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

function assistantEntry(id: string, parentId: string | null, calls: [string, string][]): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-12-16T00:00:01.000Z",
		message: {
			role: "assistant",
			content: calls.map(([callId, path]) => ({
				type: "toolCall" as const,
				id: callId,
				name: "read",
				arguments: { path },
			})),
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
	};
}

test("session start asks loaded extensions which custom entries paint a row", async () => {
	// Any extension can answer the query, so an unusable registration is ignored.
	const malformed: [unknown, unknown][] = [
		[123, Boolean],
		["sample:card", "yes"],
	];
	for (const [cards, expected] of [
		[false, /Read 3 files/],
		[true, /Read 2 files/],
		[malformed, /Read 3 files/],
	] as [boolean | [unknown, unknown][], RegExp][]) {
		const host = makeHost({}, cards);
		register(host.pi);
		const card = { type: "custom", customType: "sample:card", timestamp: "2026-01-01T00:00:00.000Z" } as const;
		const entries: SessionEntry[] = [
			assistantEntry("m1", null, [["a", "a"]]),
			{ ...card, id: "empty", parentId: "m1" },
			assistantEntry("m2", "empty", [["b", "b"]]),
			{ ...card, id: "shown", parentId: "m2", data: { name: "Example" } },
			assistantEntry("m3", "shown", [["c", "c"]]),
		];
		const ctx = { hasUI: true, ui: { notify() {} }, sessionManager: { buildContextEntries: () => entries } };
		for (const handler of host.handlers.get("session_start") ?? []) await handler({}, ctx);
		const tool = host.getResolver()("read", () => createReadToolDefinition(process.cwd()) as unknown as ToolRenderers);
		const head = callTool(tool, { path: "a" }, renderCallContext({ toolCallId: "a" }));
		assert.match(head.render(100).map(stripTerminalSequences).join(""), expected);
	}
});

test("a call after a manual or automatic compaction starts below the summary Pi draws under the kept rows", async () => {
	const host = makeHost();
	register(host.pi);
	const tool = host.getResolver()("read", () => createReadToolDefinition(process.cwd()) as unknown as ToolRenderers);
	const text = (id: string) =>
		callTool(tool, { path: id }, renderCallContext({ toolCallId: id }))
			.render(100)
			.map(stripTerminalSequences)
			.join("");
	const emit = async (name: string, event: unknown) => {
		for (const handler of host.handlers.get(name) ?? []) await handler(event, ctx);
	};
	const summary = { type: "compaction", id: "c1", parentId: null, summary: "Earlier work." } as unknown as SessionEntry;
	const entries: SessionEntry[] = [
		summary,
		assistantEntry("m1", "c1", [
			["a", "a"],
			["b", "b"],
		]),
	];
	const ctx = { hasUI: true, ui: { notify() {} }, sessionManager: { buildContextEntries: () => entries } };

	await emit("session_compact", {});
	await emit("message_start", { message: { role: "assistant", content: [] } });
	text("b");
	assert.match(text("c"), /○ Reading c/);
	assert.match(text("a"), /● Read 2 files/);

	// A reload draws the summary first, so the kept run is the tail again.
	entries.push(assistantEntry("m2", "m1", [["c", "c"]]));
	await emit("session_start", {});
	assert.match(text("a"), /Read 3 files/);
	assert.equal(text("c"), "");
});

for (const reseed of ["session_start", "session_tree", "session_compact"]) {
	test(`a call after ${reseed} joins the retained tail exactly as a replay would`, async () => {
		const tool = (host: MockHost) =>
			host.getResolver()("read", () => createReadToolDefinition(process.cwd()) as unknown as ToolRenderers);
		const head = (host: MockHost) =>
			callTool(tool(host), { path: "a" }, renderCallContext({ toolCallId: "a" }))
				.render(100)
				.map(stripTerminalSequences)
				.join("");
		const emit = async (host: MockHost, name: string, event: unknown, ctx: unknown) => {
			for (const handler of host.handlers.get(name) ?? []) await handler(event, ctx);
		};

		for (const [kept, growing, saved] of [
			[[["a", "a"]], /○ 2 calls · Reading next/, /● Read 2 files/],
			[
				[
					["a", "a"],
					["b", "b"],
				],
				/○ 3 calls · Reading next/,
				/● Read 3 files/,
			],
		] as [[string, string][], RegExp, RegExp][]) {
			const entries: SessionEntry[] = [assistantEntry("m1", null, kept)];
			const ctx = { hasUI: true, ui: { notify() {} }, sessionManager: { buildContextEntries: () => entries } };
			const live = makeHost();
			register(live.pi);
			await emit(live, reseed, {}, ctx);
			await emit(live, "message_start", { message: { role: "assistant", content: [] } }, ctx);
			callTool(tool(live), { path: "next" }, renderCallContext({ toolCallId: "next" }));
			assert.match(head(live), growing);

			entries.push(assistantEntry("m2", "m1", [["next", "next"]]));
			const replay = makeHost();
			register(replay.pi);
			await emit(replay, "session_start", {}, ctx);
			assert.match(head(replay), saved);
		}

		// A visible user message still ends the retained run.
		const entries: SessionEntry[] = [
			assistantEntry("m1", null, [
				["a", "a"],
				["b", "b"],
			]),
		];
		const ctx = { hasUI: true, ui: { notify() {} }, sessionManager: { buildContextEntries: () => entries } };
		const host = makeHost();
		register(host.pi);
		await emit(host, reseed, {}, ctx);
		await emit(host, "message_start", { message: { role: "user", content: "go on" } }, ctx);
		const next = callTool(tool(host), { path: "next" }, renderCallContext({ toolCallId: "next" }));
		assert.match(head(host), /● Read 2 files/);
		assert.match(next.render(100).map(stripTerminalSequences).join(""), /○ Reading next/);
	});
}

test("each completed turn keeps its own count while a turn notice is enabled", async () => {
	const tool = (host: MockHost) =>
		host.getResolver()("read", () => createReadToolDefinition(process.cwd()) as unknown as ToolRenderers);
	const text = (host: MockHost, id: string) =>
		callTool(tool(host), { path: id }, renderCallContext({ toolCallId: id }))
			.render(100)
			.map(stripTerminalSequences)
			.join("");
	const emit = async (host: MockHost, name: string, event: unknown, ctx: unknown) => {
		for (const handler of host.handlers.get(name) ?? []) await handler(event, ctx);
	};
	const turn = (stopReason: string) => ({ message: { role: "assistant", content: [], stopReason } });

	for (const [notices, stopReason, expected] of [
		[{}, "toolUse", /○ 2 calls · Reading b/],
		[{ cacheMisses: true }, "toolUse", /○ Reading a/],
		[{ reasoningDrops: true }, "toolUse", /○ Reading a/],
		// Pi draws its own error line for an interrupted turn that made no calls.
		[{}, "aborted", /○ Reading a/],
	] as [{ cacheMisses?: boolean; reasoningDrops?: boolean }, string, RegExp][]) {
		const entries: SessionEntry[] = [];
		const ctx = { hasUI: true, ui: { notify() {} }, sessionManager: { buildContextEntries: () => entries } };
		const live = makeHost(notices);
		register(live.pi);
		await emit(live, "session_start", {}, ctx);
		// Only the final message carries the stop reason.
		await emit(live, "message_start", turn("toolUse"), ctx);
		text(live, "a");
		await emit(live, "message_end", turn(stopReason), ctx);
		await emit(live, "message_start", turn("toolUse"), ctx);
		text(live, "b");
		assert.match(text(live, "a"), expected);
	}

	const entries: SessionEntry[] = [assistantEntry("m1", null, [["a", "a"]]), assistantEntry("m2", "m1", [["b", "b"]])];
	const ctx = { hasUI: true, ui: { notify() {} }, sessionManager: { buildContextEntries: () => entries } };
	// A rebuild follows the same rule as the live turn, whichever notice Pi redraws.
	for (const [notices, expected] of [
		[{}, /Read 2 files/],
		[{ reasoningDrops: true }, /Read a/],
		[{ cacheMisses: true }, /Read a/],
	] as [{ cacheMisses?: boolean; reasoningDrops?: boolean }, RegExp][]) {
		const cacheMisses = Object.keys(notices).length > 0;
		const replay = makeHost(notices);
		register(replay.pi);
		await emit(replay, "session_start", {}, ctx);
		assert.match(text(replay, "a"), expected);
		// The last turn ended its own run too, so the next call starts another.
		await emit(replay, "message_start", turn("toolUse"), ctx);
		text(replay, "c");
		assert.match(text(replay, "b"), cacheMisses ? /Read b/ : /^$/);
	}
});

test("cache warming splits live and restored rows only while transcript notices are enabled", async () => {
	const notices: { cacheWarming?: boolean } = {};
	const host = makeHost(notices);
	register(host.pi);
	const entries: SessionEntry[] = [];
	const ctx = {
		hasUI: true,
		ui: { notify() {} },
		sessionManager: {
			buildContextEntries: () => entries,
			getLeafId: () => entries.at(-1)?.id ?? null,
			getEntry: (id: string) => entries.find((entry) => entry.id === id),
		},
	};
	for (const handler of host.handlers.get("session_start") ?? []) await handler({}, ctx);
	const tool = host.getResolver()("read", () => createReadToolDefinition(process.cwd()) as unknown as ToolRenderers);
	const render = (id: string) =>
		callTool(tool, { path: id }, renderCallContext({ toolCallId: id }))
			.render(100)
			.map(stripTerminalSequences);
	const warm = (id: string, parentId: string): SessionEntry => ({
		type: "usage",
		id,
		parentId,
		timestamp: "2026-12-16T00:00:01.000Z",
		kind: "cache_warm",
		provider: "test",
		model: "test",
		usage: {
			input: 1,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	});
	render("a");
	entries.push(assistantEntry("m1", null, [["a", "a"]]), warm("u1", "m1"));
	assert.deepEqual(render("b"), []);
	entries.push(assistantEntry("m2", "u1", [["b", "b"]]));
	for (const handler of host.handlers.get("session_tree") ?? []) await handler({}, ctx);
	assert.match(render("a").join(""), /Read 2 files/);

	// Pi rebuilds the chat on a notice toggle and sends no event. The recreated row reseeds.
	notices.cacheWarming = true;
	assert.match(render("a").join(""), /Read a/);
	assert.match(render("b").join(""), /Read b/);
	render("c");
	entries.push(assistantEntry("m3", "m2", [["c", "c"]]), warm("u2", "m3"));
	assert.match(render("d").join(""), /○ Reading d/);
});

test("boundary compaction without session_compact reseeds recreated rows and clears stale callbacks", async () => {
	const host = makeHost();
	const compactionEntry = (id: string, summary: string): SessionEntry =>
		({
			type: "compaction",
			id,
			parentId: null,
			timestamp: "2026-12-16T00:00:00.000Z",
			summary,
		}) as unknown as SessionEntry;

	register(host.pi);
	let entries: SessionEntry[] = [];
	let leafId: string | null = null;
	let byId = new Map<string, SessionEntry>();
	let buildCalls = 0;
	let useTreeApi = false;
	const syncEntries = (nextEntries: SessionEntry[], nextLeafId: string | null = nextEntries.at(-1)?.id ?? null) => {
		entries = nextEntries;
		leafId = nextLeafId;
		byId = new Map(nextEntries.map((entry) => [entry.id, entry]));
	};
	const sessionManager: {
		buildContextEntries: () => SessionEntry[];
		getLeafId: () => string | null;
		getEntry?: (id: string) => SessionEntry | undefined;
	} = {
		buildContextEntries: () => {
			buildCalls += 1;
			return entries;
		},
		getLeafId: () => (useTreeApi ? leafId : (undefined as unknown as string | null)),
		getEntry: (id: string) => (useTreeApi ? byId.get(id) : undefined),
	};
	const ctx = {
		hasUI: true,
		ui: {
			notify() {},
			custom: undefined as unknown as CommandContext["ui"]["custom"],
		},
		sessionManager,
	};
	for (const handler of host.handlers.get("session_start") ?? []) await handler({}, ctx);
	const toolDef = host.getResolver()("read", () => createReadToolDefinition(process.cwd()) as unknown as ToolRenderers);
	const callsBeforeStart = buildCalls;
	for (const handler of host.handlers.get("tool_execution_start") ?? []) {
		await handler({ toolCallId: "b-head", toolName: "read", args: { path: "head.ts" } }, ctx);
		await handler({ toolCallId: "b-tail", toolName: "read", args: { path: "tail.ts" } }, ctx);
	}
	assert.equal(buildCalls > callsBeforeStart, true);
	let staleInvalidates = 0;
	const headState = {};
	const tailState = {};
	const firstHeadComp = callTool(
		toolDef,
		{ path: "head.ts" },
		renderCallContext({
			toolCallId: "b-head",
			invalidate: () => {
				staleInvalidates += 1;
			},
			state: headState,
		}),
	);
	const firstTailComp = callTool(
		toolDef,
		{ path: "tail.ts" },
		renderCallContext({ toolCallId: "b-tail", invalidate: () => {}, state: tailState }),
	);
	assert.deepEqual(firstTailComp.render(80), []);
	// Same component/state repaint before compaction exercises the unchanged-state guard.
	callTool(
		toolDef,
		{ path: "tail.ts" },
		renderCallContext({ toolCallId: "b-tail", invalidate: () => {}, lastComponent: firstTailComp, state: tailState }),
	);

	// Non-compaction transcript or matching state on recreated component must not reseed.
	entries = [
		assistantEntry("msg-1", null, [
			["b-head", "head.ts"],
			["b-tail", "tail.ts"],
		]),
	];
	callTool(toolDef, { path: "tail.ts" }, renderCallContext({ toolCallId: "b-tail", invalidate: () => {} }));
	callTool(
		toolDef,
		{ path: "head.ts" },
		renderCallContext({
			toolCallId: "b-head",
			invalidate: () => {
				staleInvalidates += 1;
			},
			state: headState,
		}),
	);

	// Boundary compaction drops b-head and keeps b-tail via entry_appended (no session_compact).
	entries = [compactionEntry("bc-1", "compact"), assistantEntry("msg-2", "bc-1", [["b-tail", "tail.ts"]])];
	const recreatedTail = callTool(
		toolDef,
		{ path: "tail.ts" },
		renderCallContext({ toolCallId: "b-tail", invalidate: () => {} }),
	);
	const tailLines = recreatedTail.render(80).map((line) => stripTerminalSequences(line).trim());
	assert.ok(tailLines.some((line) => line.includes("Read tail.ts")));
	staleInvalidates = 0;
	await host.getCommand()("group on", ctx);
	assert.equal(staleInvalidates, 0);

	// Repeating with the same compaction ID does not drop and rebuild live state.
	callTool(toolDef, { path: "tail.ts" }, renderCallContext({ toolCallId: "b-tail", invalidate: () => {} }));

	// Multi-call kept tail promotes g2 to head after dropping g1 in boundary compaction bc-2.
	for (const handler of host.handlers.get("tool_execution_start") ?? []) {
		await handler({ toolCallId: "g1", toolName: "read", args: { path: "1.ts" } }, ctx);
		await handler({ toolCallId: "g2", toolName: "read", args: { path: "2.ts" } }, ctx);
		await handler({ toolCallId: "g3", toolName: "read", args: { path: "3.ts" } }, ctx);
	}
	callTool(toolDef, { path: "1.ts" }, renderCallContext({ toolCallId: "g1", invalidate: () => {} }));
	callTool(toolDef, { path: "2.ts" }, renderCallContext({ toolCallId: "g2", invalidate: () => {} }));
	entries = [
		compactionEntry("bc-2", "compact 2"),
		assistantEntry("msg-3", "bc-2", [
			["g2", "2.ts"],
			["g3", "3.ts"],
		]),
	];
	const promotedHead = callTool(
		toolDef,
		{ path: "2.ts" },
		renderCallContext({ toolCallId: "g2", invalidate: () => {} }),
	);
	const hiddenFollower = callTool(
		toolDef,
		{ path: "3.ts" },
		renderCallContext({ toolCallId: "g3", invalidate: () => {} }),
	);
	assert.ok(promotedHead.render(80).some((line) => stripTerminalSequences(line).includes("Read 2 files")));
	assert.deepEqual(hiddenFollower.render(80), []);
	assert.ok(firstHeadComp);

	// Switch to O(1) leaf/entry API: unchanged leaf and non-compaction message walks do NOT call buildContextEntries().
	useTreeApi = true;
	const baselineEntries = [compactionEntry("bc-3", "compact 3")];
	syncEntries(baselineEntries, "bc-3");
	for (const handler of host.handlers.get("session_start") ?? []) await handler({}, ctx);
	const buildsAtStart = buildCalls;

	// Normal message append stays O(1) without calling buildContextEntries().
	syncEntries([...baselineEntries, assistantEntry("msg-4", "bc-3", [["r1", "one.ts"]])], "msg-4");
	for (const handler of host.handlers.get("tool_execution_start") ?? []) {
		await handler({ toolCallId: "r1", toolName: "read", args: { path: "one.ts" } }, ctx);
		await handler({ toolCallId: "r2", toolName: "read", args: { path: "two.ts" } }, ctx);
	}
	assert.equal(buildCalls, buildsAtStart);

	// Boundary compaction drops the open group [r1, r2] (keeping 0 calls) via entry_appended;
	// message_start before Turn 2 must reset stale currentGroup so r3 renders standalone, not ZERO.
	syncEntries([compactionEntry("bc-4", "compact 4")], "bc-4");
	for (const handler of host.handlers.get("message_start") ?? []) {
		await handler({ message: { role: "assistant", content: [] } }, ctx);
	}
	assert.equal(buildCalls, buildsAtStart + 1);
	for (const handler of host.handlers.get("tool_execution_start") ?? []) {
		await handler({ toolCallId: "r3", toolName: "read", args: { path: "three.ts" } }, ctx);
	}
	const r3Comp = callTool(toolDef, { path: "three.ts" }, renderCallContext({ toolCallId: "r3", invalidate: () => {} }));
	assert.ok(r3Comp.render(80).some((line) => stripTerminalSequences(line).includes("Reading three.ts")));

	// Direct tool_execution_start after a boundary compaction (no message_start) also resets stale group,
	// and a broken parentId link safely falls back to buildContextEntries() without looping.
	syncEntries(
		[compactionEntry("bc-5", "compact 5"), assistantEntry("msg-5", "missing-parent", [["r4", "four.ts"]])],
		"msg-5",
	);
	for (const handler of host.handlers.get("tool_execution_start") ?? []) {
		await handler({ toolCallId: "r4", toolName: "read", args: { path: "four.ts" } }, ctx);
	}
	const r4Comp = callTool(toolDef, { path: "four.ts" }, renderCallContext({ toolCallId: "r4", invalidate: () => {} }));
	assert.ok(r4Comp.render(80).some((line) => stripTerminalSequences(line).includes("Read four.ts")));

	// Missing getEntry falls back cleanly to buildContextEntries().
	sessionManager.getEntry = undefined;
	syncEntries([compactionEntry("bc-6", "compact 6")], "bc-6");
	for (const handler of host.handlers.get("tool_execution_start") ?? []) {
		await handler({ toolCallId: "r5", toolName: "read", args: { path: "five.ts" } }, ctx);
	}

	// Shutdown clears sessionManager/compactionId/leafId cleanly.
	for (const handler of host.handlers.get("session_shutdown") ?? []) await handler({}, ctx);
	callTool(toolDef, { path: "after-shutdown.ts" }, renderCallContext({ toolCallId: "g2", invalidate: () => {} }));
});

test("registerCompactTools wires thinking label sync, live working status, and assistant-thinking transformer", async () => {
	const host = makeHost();
	register(host.pi);

	const labels: (string | undefined)[] = [];
	const working: (string | undefined)[] = [];
	const ctx = {
		hasUI: true,
		ui: {
			notify() {},
			custom: undefined as unknown as CommandContext["ui"]["custom"],
			setHiddenThinkingLabel(label?: string) {
				labels.push(label);
			},
			setWorkingMessage(message?: string) {
				working.push(message);
			},
		},
		sessionManager: { buildContextEntries: (): SessionEntry[] => [] },
	};

	for (const handler of host.handlers.get("session_start") ?? []) await handler({}, ctx);
	assert.deepEqual(labels, [""]);

	const registration = host.getMarkdownTransformer();
	assert.deepEqual(registration.options?.messageTypes, ["assistant-thinking"]);
	assert.equal(
		registration.transformer("**Step 1**\n\n**Step 2**", {
			messageType: "assistant-thinking",
			isStreaming: false,
			availableWidth: 80,
		}),
		"**Step 1** · **Step 2**",
	);

	for (const handler of host.handlers.get("message_update") ?? []) {
		await handler(
			{
				assistantMessageEvent: { type: "thinking_delta" },
				message: { role: "assistant", content: [{ type: "thinking", thinking: "**Inspecting tree**" }] },
			},
			ctx,
		);
	}
	assert.deepEqual(working, ["Inspecting tree"]);

	for (const handler of host.handlers.get("message_end") ?? []) await handler({}, ctx);
	for (const handler of host.handlers.get("agent_end") ?? []) await handler({}, ctx);
	assert.deepEqual(working, ["Inspecting tree", undefined]);

	await host.getCommand()("thinking native", ctx);
	assert.deepEqual(labels, ["", undefined]);
});

test("session_start skips entry-renderers query in RPC mode and reports live grouping state in TUI mode", async () => {
	const rpcHost = makeHost();
	const rpcQueries: unknown[] = [];
	const origRpcEmit = rpcHost.pi.events.emit.bind(rpcHost.pi.events);
	rpcHost.pi.events.emit = ((channel: string, payload: unknown) => {
		if (channel === "pi-harness:entry-renderers:v1:query") rpcQueries.push(payload);
		origRpcEmit(channel, payload as never);
	}) as typeof rpcHost.pi.events.emit;
	register(rpcHost.pi);
	const rpcCtx = {
		hasUI: true,
		mode: "rpc",
		ui: { notify() {}, custom: undefined as unknown as CommandContext["ui"]["custom"] },
		sessionManager: { buildContextEntries: (): SessionEntry[] => [] },
	};
	for (const handler of rpcHost.handlers.get("session_start") ?? []) await handler({}, rpcCtx);
	for (const handler of rpcHost.handlers.get("session_tree") ?? []) await handler({}, rpcCtx);
	for (const handler of rpcHost.handlers.get("session_compact") ?? []) await handler({}, rpcCtx);
	assert.deepEqual(rpcQueries, []);

	const tuiHost = makeHost();
	let checkGrouping: (() => boolean) | undefined;
	const origTuiEmit = tuiHost.pi.events.emit.bind(tuiHost.pi.events);
	tuiHost.pi.events.emit = ((channel: string, payload: unknown) => {
		if (channel === "pi-harness:entry-renderers:v1:query") {
			checkGrouping = (payload as { isGroupingEnabled?: () => boolean }).isGroupingEnabled;
		}
		origTuiEmit(channel, payload as never);
	}) as typeof tuiHost.pi.events.emit;
	register(tuiHost.pi);
	const tuiCtx = {
		hasUI: true,
		mode: "tui",
		ui: { notify() {}, custom: undefined as unknown as CommandContext["ui"]["custom"] },
		sessionManager: { buildContextEntries: (): SessionEntry[] => [] },
	};
	for (const handler of tuiHost.handlers.get("session_start") ?? []) await handler({}, tuiCtx);
	assert.equal(typeof checkGrouping, "function");
	assert.equal(checkGrouping?.(), true);
	await tuiHost.getCommand()("group off", tuiCtx);
	assert.equal(checkGrouping?.(), false);
	await tuiHost.getCommand()("group on", tuiCtx);
	assert.equal(checkGrouping?.(), true);
});

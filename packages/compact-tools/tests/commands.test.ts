import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { beforeEach, test } from "vitest";
import { type CommandContext, type CommandUi, handleCompactCommand, registerCommands } from "../src/commands.ts";
import { createDefaultConfig, setConfig, setGroupingEnabled } from "../src/config.ts";
import { memberOf, resetGrouping, trackRenderedRow } from "../src/grouping.ts";
import { isGroupKind, resolvePolicy } from "../src/policy.ts";
import { mockTheme } from "./test-helpers.ts";

beforeEach(() => {
	delete process.env.PI_COMPACT_TOOLS_CONFIG;
	setConfig(createDefaultConfig());
});

function readCalls(...ids: string[]): SessionEntry {
	return {
		type: "message",
		id: `e${Math.random()}`,
		parentId: null,
		timestamp: "2026-12-12T00:00:00.000Z",
		message: {
			role: "assistant",
			content: ids.map((id) => ({ type: "toolCall" as const, id, name: "read", arguments: { path: `${id}.ts` } })),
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
	};
}

interface Notice {
	message: string;
	type: string;
}

function makeContext(): { messages: Notice[]; customCalls: unknown[]; ctx: CommandContext } {
	const messages: Notice[] = [];
	const customCalls: unknown[] = [];
	const custom = (async (factory: (...args: unknown[]) => unknown) => {
		customCalls.push(factory);
		try {
			factory({ requestRender() {} }, mockTheme, {}, () => {});
		} catch {
			// The page itself is covered by config-page-ui.test.ts.
		}
		return undefined;
	}) as unknown as CommandUi["custom"];
	return {
		messages,
		customCalls,
		ctx: {
			ui: {
				notify(message: string, type = "info") {
					messages.push({ message, type });
				},
				custom,
			},
		},
	};
}

test("registered command completes options and delegates its handler", async () => {
	let command:
		| {
				getArgumentCompletions?: (prefix: string) => { value: string; label: string }[] | null;
				handler: (args: string, ctx: CommandContext) => Promise<void> | void;
		  }
		| undefined;
	registerCommands({
		registerCommand(name, options) {
			assert.equal(name, "compact-tools");
			command = options;
		},
	});
	assert.ok(command);
	assert.deepEqual(command.getArgumentCompletions?.("preset b"), [
		{ value: "preset balanced", label: "preset balanced" },
	]);
	assert.deepEqual(command.getArgumentCompletions?.("verbosity m"), [
		{ value: "verbosity medium", label: "verbosity medium" },
	]);
	assert.deepEqual(command.getArgumentCompletions?.("thinking c"), [
		{ value: "thinking compact", label: "thinking compact" },
	]);
	assert.equal(command.getArgumentCompletions?.("missing"), null);
	const { ctx, messages } = makeContext();
	await command.handler("show", ctx);
	assert.match(messages[0]?.message ?? "", /grouping on/);
	assert.match(messages[0]?.message ?? "", /thinking=compact\(live=on\)/);
	await command.handler("thinking native", ctx);
	assert.match(messages.at(-1)?.message ?? "", /Thinking set to native/);
	await command.handler("thinking bogus", ctx);
	assert.equal(messages.at(-1)?.type, "warning");
});

test("reload reports malformed config and changes requiring a restart", async () => {
	const { dir, remove } = makeOwnedTempDir("compact-reload-");
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const path = join(dir, "pi-compact-tools.json");
		const { ctx, messages } = makeContext();
		writeFileSync(path, "{");
		await handleCompactCommand("reload", ctx);
		assert.equal(messages.at(-1)?.type, "warning");
		writeFileSync(path, JSON.stringify({ grouping: { enabled: false }, tools: { read: { mode: "native" } } }));
		await handleCompactCommand("reload", ctx);
		assert.equal(messages.at(-1)?.type, "warning");
		assert.match(messages.at(-1)?.message ?? "", /reload/);
		await handleCompactCommand("reload", ctx);
		assert.equal(messages.at(-1)?.type, "info");
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		remove();
	}
});

test("show reports the current config via inspector when claimed and falls back to notify", async () => {
	const { ctx, messages } = makeContext();
	const opened: { title: string; body: string; copyText: string }[] = [];
	await handleCompactCommand("show", {
		...ctx,
		openInspector: (report) => {
			opened.push(report);
			return true;
		},
	});
	assert.equal(opened.length, 1);
	assert.equal(opened[0]?.title, "Compact tools");
	assert.match(opened[0]?.body ?? "", /grouping on/);
	assert.equal(opened[0]?.copyText, opened[0]?.body);
	assert.equal(messages.length, 0);

	// Falls back to notify when inspector declines or is absent.
	await handleCompactCommand("show", { ...ctx, openInspector: () => false });
	assert.equal(messages.length, 1);
	assert.match(messages[0]?.message ?? "", /grouping on/);
	assert.match(messages[0]?.message ?? "", /verbosity=medium/);

	await handleCompactCommand("show", ctx);
	assert.equal(messages.length, 2);
});

test("empty command opens the config page", async () => {
	const { ctx, customCalls, messages } = makeContext();
	await handleCompactCommand("", ctx);
	assert.equal(customCalls.length, 1);
	assert.equal(messages.length, 0);
});

test("config subcommand opens the config page", async () => {
	const { ctx, customCalls } = makeContext();
	await handleCompactCommand("config", ctx);
	assert.equal(customCalls.length, 1);
});

test("group off and on take effect immediately", async () => {
	const { ctx } = makeContext();
	assert.equal(isGroupKind("read"), true);
	await handleCompactCommand("group off", ctx);
	assert.equal(isGroupKind("read"), false);
	await handleCompactCommand("group on", ctx);
	assert.equal(isGroupKind("read"), true);
});

test("verbosity command switches between low, medium, and high", async () => {
	const { ctx, messages } = makeContext();
	await handleCompactCommand("verbosity low", ctx);
	assert.equal(resolvePolicy("edit").density, "compact");
	assert.equal(resolvePolicy("get_subagent_result").density, "compact");
	assert.equal(messages.at(-1)?.type, "info");

	await handleCompactCommand("verbosity high", ctx);
	assert.equal(resolvePolicy("read").density, "native");
	assert.equal(messages.at(-1)?.type, "warning");

	await handleCompactCommand("verbosity medium", ctx);
	assert.equal(resolvePolicy("edit").density, "diff");
	assert.equal(messages.at(-1)?.type, "warning");

	await handleCompactCommand("verbosity invalid", ctx);
	assert.equal(messages.at(-1)?.type, "warning");
});

test("preset quiet keeps grouping and changes densities", async () => {
	const { ctx } = makeContext();
	await handleCompactCommand("group off", ctx);
	await handleCompactCommand("preset quiet", ctx);
	assert.equal(isGroupKind("read"), false);
	assert.equal(resolvePolicy("bash").density, "compact");
	assert.equal(resolvePolicy("read").density, "compact");
	assert.equal(resolvePolicy("edit").density, "compact");
	assert.equal(resolvePolicy("SubagentWorkflow").density, "native");
});

test("preset verbose shows previews for known tools", async () => {
	const { ctx, messages } = makeContext();
	await handleCompactCommand("preset verbose", ctx);
	assert.equal(resolvePolicy("read").density, "preview");
	assert.equal(resolvePolicy("bash").density, "preview");
	assert.equal(resolvePolicy("SubagentWorkflow").density, "native");

	await handleCompactCommand("verbosity high", ctx);
	await handleCompactCommand("preset balanced", ctx);
	assert.equal(messages.at(-1)?.type, "warning");
});

test("config page falls back to a warning when the UI cannot mount it", async () => {
	const messages: Notice[] = [];
	await handleCompactCommand("", {
		ui: {
			notify(message: string, type = "info") {
				messages.push({ message, type });
			},
			custom: undefined as unknown as CommandUi["custom"],
		},
	});
	assert.equal(messages.at(-1)?.type, "warning");
	assert.match(messages.at(-1)?.message ?? "", /interactive terminal/);

	const rpcMessages: Notice[] = [];
	await handleCompactCommand("config", {
		ui: {
			notify(message: string, type = "info") {
				rpcMessages.push({ message, type });
			},
			custom: (async () => undefined) as unknown as CommandUi["custom"],
		},
	});
	assert.equal(rpcMessages.at(-1)?.type, "warning");
	assert.match(rpcMessages.at(-1)?.message ?? "", /unsupported/);
});

test("a custom() failure is reported instead of escaping the command", async () => {
	const messages: Notice[] = [];
	await handleCompactCommand("", {
		ui: {
			notify(message: string, type = "info") {
				messages.push({ message, type });
			},
			custom: (async () => {
				throw new Error("dialog busy");
			}) as unknown as CommandUi["custom"],
		},
	});
	assert.equal(messages.at(-1)?.type, "warning");
	assert.match(messages.at(-1)?.message ?? "", /failed to open.*dialog busy/);
});

test("unknown command and invalid preset are warnings", async () => {
	const { ctx, messages } = makeContext();
	await handleCompactCommand("nope", ctx);
	assert.equal(messages.at(-1)?.type, "warning");
	await handleCompactCommand("preset loud", ctx);
	assert.equal(messages.at(-1)?.type, "warning");
	await handleCompactCommand("group maybe", ctx);
	assert.equal(messages.at(-1)?.type, "warning");
});

test("group on rebuilds existing history groups instead of dropping them", async () => {
	setGroupingEnabled(false);
	resetGrouping();
	const ctx: CommandContext = {
		ui: {
			notify() {},
			custom: (async () => undefined) as unknown as CommandUi["custom"],
		},
		sessionManager: { buildContextEntries: () => [readCalls("t1", "t2")] },
	};
	// A row Pi drew with its native renderer cannot paint a group, so only rows
	// that registered a compact repaint take part in an in-place regroup.
	await handleCompactCommand("group on", ctx);
	assert.equal(memberOf("t1"), undefined);
	let repainted = 0;
	trackRenderedRow("t1", () => {
		repainted += 1;
	});
	trackRenderedRow("t2", () => {});
	setGroupingEnabled(false);
	// Without a re-seed the rows would stay standalone forever: a repaint never
	// re-registers a historical member.
	await handleCompactCommand("group on", ctx);
	const first = memberOf("t1");
	const second = memberOf("t2");
	assert.ok(first?.group, "history member must join a group");
	assert.equal(first.group, second?.group);
	assert.equal(first.group.members.length, 2);

	repainted = 0;
	setGroupingEnabled(false);
	await handleCompactCommand("group on", ctx);
	assert.equal(repainted, 1, "group toggle must repaint already-mounted standalone rows");
});

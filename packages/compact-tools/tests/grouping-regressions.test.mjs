import assert from "node:assert/strict";
import {
	createBashToolDefinition,
	createGrepToolDefinition,
	createReadToolDefinition,
	initTheme,
	ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { beforeEach, test } from "vitest";
import { createDefaultConfig, setConfig } from "../src/config.ts";
import {
	clearRenderedRows,
	closeGroup,
	memberOf,
	registerGroupingEvents,
	repaintRenderedRows,
	resetGrouping,
	seedHistoricalGroups,
	trackRenderedRow,
} from "../src/grouping.ts";
import extension from "../src/index.ts";

initTheme("dark", false);

const cwd = process.cwd();
const ui = { requestRender() {} };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const plain = (lines) => lines.map((line) => stripTerminalSequences(line).trim());

function makeHarness() {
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
	registerGroupingEvents(pi);
	return {
		resolver,
		emit(event) {
			handlers.get(event.type)?.(event);
		},
	};
}

const harness = makeHarness();
const readDefinition = harness.resolver("read", () => createReadToolDefinition(cwd));
const grepDefinition = harness.resolver("grep", () => createGrepToolDefinition(cwd));
harness.resolver("bash", () => createBashToolDefinition(cwd));
const mcpDefinition = harness.resolver("mcp__docs__search", () => createReadToolDefinition(cwd));

// The extension factory loads config.json; render tests must start from defaults.
beforeEach(() => setConfig(createDefaultConfig()));

const readResult = (name) => ({ content: [{ type: "text", text: `${name}\n1|line` }], details: {} });

function row(toolName, id, args, definition, result = readResult(`${id}.ts`)) {
	harness.emit({ type: "tool_execution_start", toolCallId: id, toolName, args });
	const component = new ToolExecutionComponent(toolName, id, args, {}, definition, ui, cwd);
	component.updateResult(result, false);
	return component;
}

function assistantCall(...ids) {
	return assistantMessage(ids.map((id) => ({ type: "toolCall", id, name: "read", arguments: { path: `${id}.ts` } })));
}

function assistantText(text) {
	return assistantMessage([{ type: "text", text }]);
}

function assistantMessage(content) {
	return {
		type: "message",
		id: `e${Math.random()}`,
		parentId: null,
		timestamp: "2026-12-12T00:00:00.000Z",
		message: {
			role: "assistant",
			content,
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

test("native read keeps rendering when a compact run starts after it", async () => {
	setConfig({ ...createDefaultConfig(), tools: { ...createDefaultConfig().tools, read: { mode: "native" } } });
	try {
		resetGrouping();
		const read = row("read", "native-r1", { path: "a.ts" }, readDefinition);
		assert.equal(memberOf("native-r1"), undefined, "native tools must not join a run");

		const grep = row("grep", "compact-g1", { pattern: "x" }, grepDefinition, {
			content: [{ type: "text", text: "a.ts:1:x" }],
			details: {},
		});
		await tick();

		assert.ok(read.render(78).length > 0, "native read row must stay visible");
		const lines = plain(grep.render(78));
		assert.ok(lines.length > 0, "compact grep row must not vanish behind a missing head");
		assert.match(lines[1] ?? "", /^▸ grep "x"/);
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("nested tool calls never join a run and never close it", async () => {
	resetGrouping();
	const a1 = row("read", "a1", { path: "a1.ts" }, readDefinition);
	row("read", "a2", { path: "a2.ts" }, readDefinition);

	harness.emit({
		type: "tool_execution_start",
		toolCallId: "nested-r",
		parentToolCallId: "a2",
		toolName: "read",
		args: { path: "n.ts" },
	});
	harness.emit({ type: "tool_execution_end", toolCallId: "nested-r", parentToolCallId: "a2", toolName: "read" });
	harness.emit({
		type: "tool_execution_start",
		toolCallId: "nested-b",
		parentToolCallId: "a2",
		toolName: "bash",
		args: { command: "echo hi" },
	});
	await tick();

	assert.equal(memberOf("nested-r"), undefined);
	assert.equal(memberOf("nested-b"), undefined);
	assert.equal(memberOf("a1")?.group?.members.length, 2, "nested calls must not add members");
	assert.equal(memberOf("a1")?.group?.closed, false, "nested bash must not cut the run");
	assert.match(plain(a1.render(78))[1], /^▸ 2 calls · read 2/);
});

test("wildcard kinds cover MCP tools and keep header order", async () => {
	const config = createDefaultConfig();
	config.grouping.kinds = ["read", "mcp"];
	setConfig(config);
	try {
		resetGrouping();
		const head = row("read", "k1", { path: "a.ts" }, readDefinition);
		row("mcp__docs__search", "k2", { query: "x" }, mcpDefinition, {
			content: [{ type: "text", text: "hit" }],
			details: {},
		});
		row("read", "k3", { path: "b.ts" }, readDefinition);
		await tick();

		assert.match(
			plain(head.render(78))[1],
			/^▸ 3 calls · read 2 · mcp 1/,
			"wildcard kind is the label, not the raw tool name",
		);

		config.grouping.kinds = ["mcp", "read"];
		setConfig(config);
		assert.match(plain(head.render(78))[1], /^▸ 3 calls · mcp 1 · read 2/);
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("repainting historical rows does not adopt them into a live run", async () => {
	setConfig(createDefaultConfig());
	try {
		resetGrouping();
		seedHistoricalGroups([
			assistantCall("h1"),
			assistantText("one"),
			assistantCall("h2"),
			assistantText("two"),
			assistantCall("h3"),
			assistantText("three"),
		]);

		const live1 = row("read", "live1", { path: "live1.ts" }, readDefinition);
		row("read", "live2", { path: "live2.ts" }, readDefinition);

		const historical = ["h1", "h2", "h3"].map((id) => {
			const component = new ToolExecutionComponent("read", id, { path: `${id}.ts` }, {}, readDefinition, ui, cwd);
			component.updateResult(readResult(`${id}.ts`), false);
			return component;
		});
		await tick();

		for (const component of historical) component.setShowImages(true);
		await tick();

		for (const [index, component] of historical.entries()) {
			const lines = plain(component.render(78));
			assert.equal(lines.length, 2, `historical row h${index + 1} must render standalone`);
			assert.match(lines[1] ?? "", new RegExp(`^▸ read h${index + 1}\\.ts`));
		}
		assert.match(plain(live1.render(78))[1], /^▸ 2 calls · read 2/);
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("resetGrouping lets every repainted row fall back to standalone", async () => {
	resetGrouping();
	const rows = ["a", "b", "c"].map((id) => row("read", `r-${id}`, { path: `${id}.ts` }, readDefinition));
	await tick();
	assert.match(plain(rows[0].render(78))[1], /^▸ 3 calls/);

	resetGrouping();
	await tick();

	for (const component of rows) component.setShowImages(true);
	await tick();

	for (const component of rows) {
		const lines = plain(component.render(78));
		assert.ok(lines.length > 0, "a reset row must repaint instead of staying at zero rows");
		assert.ok(!lines.some((line) => /^[▸▾] \d+ calls/.test(line)), "no group card may survive the reset");
	}
});

test("closeGroup repaints the head so running and duration update", async () => {
	resetGrouping();
	row("read", "c1", { path: "c1.ts" }, readDefinition);
	row("read", "c2", { path: "c2.ts" }, readDefinition);
	await tick();

	let invalidations = 0;
	memberOf("c1").invalidate = () => invalidations++;
	closeGroup();
	await tick();
	assert.ok(invalidations > 0, "closing a run must repaint its head");
	assert.equal(memberOf("c1")?.group?.closed, true);
});

test("a long run stays a single card with every later row hidden", async () => {
	resetGrouping();
	const rows = [];
	for (let index = 0; index < 30; index++) {
		rows.push(row("read", `long-${index}`, { path: `file-${index}.ts` }, readDefinition));
	}
	await tick();

	assert.match(plain(rows[0].render(78))[1], /^▸ 30 calls · read 30/);
	for (const component of rows.slice(1)) assert.equal(component.render(78).length, 0);
});

test("a live run after restored history starts its own group", async () => {
	resetGrouping();
	seedHistoricalGroups([assistantCall("h1", "h2"), assistantText("done")]);
	const historical = ["h1", "h2"].map((id) => {
		const component = new ToolExecutionComponent("read", id, { path: `${id}.ts` }, {}, readDefinition, ui, cwd);
		component.updateResult(readResult(`${id}.ts`), false);
		return component;
	});

	const live = row("read", "l1", { path: "l1.ts" }, readDefinition);
	row("read", "l2", { path: "l2.ts" }, readDefinition);
	await tick();

	assert.match(plain(historical[0].render(78))[1], /^▸ 2 calls · read 2/);
	assert.equal(historical[1].render(78).length, 0);
	assert.match(plain(live.render(78))[1], /^▸ 2 calls · read 2/);
	assert.notEqual(memberOf("l1")?.group, memberOf("h1")?.group);
	assert.equal(memberOf("l1")?.group?.members.length, 2);
});

test("preserveMembers rebinds the seeded plan to already-rendered members", async () => {
	resetGrouping();
	row("read", "p1", { path: "p1.ts" }, readDefinition);
	row("read", "p2", { path: "p2.ts" }, readDefinition);
	await tick();

	let invalidations = 0;
	for (const id of ["p1", "p2"]) memberOf(id).invalidate = () => invalidations++;

	seedHistoricalGroups([assistantCall("p1", "p2"), assistantText("done")], { preserveMembers: true });
	await tick();

	const group = memberOf("p1")?.group;
	assert.ok(group);
	assert.equal(group.closed, true);
	assert.deepEqual(
		group.members.map((member) => member.id),
		["p1", "p2"],
	);
	assert.ok(invalidations > 0, "a preserved rebind must repaint its members");
	assert.match(
		plain(new ToolExecutionComponent("read", "p1", { path: "p1.ts" }, {}, readDefinition, ui, cwd).render(78))[1] ?? "",
		/^▸ 2 calls · read 2/,
	);
});

test("a native read is not seeded into the historical plan", () => {
	setConfig({ ...createDefaultConfig(), tools: { ...createDefaultConfig().tools, read: { mode: "native" } } });
	try {
		resetGrouping();
		seedHistoricalGroups([assistantCall("n1", "n2"), assistantText("done")]);
		assert.equal(memberOf("n1"), undefined);
		assert.equal(memberOf("n2"), undefined);
	} finally {
		setConfig(createDefaultConfig());
	}
});

test("an image detach repaints every member of the trailing run", async () => {
	resetGrouping();
	const components = ["a", "b", "c", "d", "e"].map((id) =>
		row("read", `i-${id}`, { path: `${id}.ts` }, readDefinition),
	);
	await tick();

	const invalidated = new Set();
	for (const id of ["d", "e"]) memberOf(`i-${id}`).invalidate = () => invalidated.add(id);

	const image = components[2];
	image.updateResult({ content: [{ type: "image", data: "abc", mimeType: "image/png" }], details: {} }, false);
	await tick();

	assert.ok(invalidated.has("d"), "the new head of the trailing run must repaint");
	assert.ok(invalidated.has("e"), "every hidden member of the trailing run must repaint too");
	assert.equal(memberOf("i-c").group, undefined, "the image row stands alone");
	assert.deepEqual(
		memberOf("i-d").group.members.map((member) => member.id),
		["i-d", "i-e"],
	);
});

test("the row registry repaints standalone rows after a density change", () => {
	clearRenderedRows();
	let first = 0;
	let second = 0;
	trackRenderedRow("a", () => first++);
	trackRenderedRow("b", () => second++);
	// A later paint replaces the callback instead of stacking a second one.
	trackRenderedRow("a", () => first++);
	repaintRenderedRows();
	assert.equal(first, 1);
	assert.equal(second, 1);
	clearRenderedRows();
	repaintRenderedRows();
	assert.equal(first, 1, "shutdown clears the registry");
});

test("preserveMembers drops rows that left the rebuilt transcript", async () => {
	resetGrouping();
	row("read", "ghost", { path: "ghost.ts" }, readDefinition);
	seedHistoricalGroups([assistantCall("h1", "h2"), assistantText("done")], { preserveMembers: true });
	await tick();

	assert.equal(memberOf("ghost"), undefined, "a member outside the new plan must not accumulate");
	assert.ok(memberOf("h1")?.group, "the seeded plan still binds its own members");
});

test("a restored call without a result shows its real target, not the streaming placeholder", async () => {
	resetGrouping();
	seedHistoricalGroups([assistantCall("orphan")]);
	// Pi restores a row by building the component and calling updateResult only;
	// setArgsComplete() never runs, so argsComplete stays false forever.
	const component = new ToolExecutionComponent("read", "orphan", { path: "orphan.ts" }, {}, readDefinition, ui, cwd);
	await tick();

	const line = plain(component.render(78))[1] ?? "";
	assert.match(line, /^▸ read orphan\.ts$/);
	assert.doesNotMatch(line, /…/);
});

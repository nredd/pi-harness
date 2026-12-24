import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import type { ExtensionAPI, SessionEntry, ToolRenderers } from "@earendil-works/pi-coding-agent";
import { createReadToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Component, stripTerminalSequences, Text } from "@earendil-works/pi-tui";
import { beforeEach, test } from "vitest";
import { createDefaultConfig, setConfig } from "../src/config.ts";
import { activeGroup, beginTool, type GroupMember, memberOf, resetGrouping, type ToolGroup } from "../src/grouping.ts";
import { planHistoricalGroups } from "../src/history.ts";
import registerCompactTools from "../src/index.ts";
import { compactToolsResolver } from "../src/render/compact.ts";
import { Frame } from "../src/render/frame.ts";
import { GroupCard } from "../src/render/group.ts";
import { BLOCK_ROWS_QUERY_EVENT, type BlockRowJoinable, isBlockRowsQuery, isExportCall } from "../src/row.ts";
import { setBlockRows } from "../src/runtime.ts";
import { stockTheme } from "./test-helpers.ts";

const cwd = tmpdir();
const theme = stockTheme();

function readBase(): ToolRenderers {
	return createReadToolDefinition(cwd) as unknown as ToolRenderers;
}

function mustResolve(toolName: string, next: () => ToolRenderers | undefined): ToolRenderers {
	const resolved = compactToolsResolver(toolName, next);
	assert.ok(resolved, `expected resolved renderer for ${toolName}`);
	return resolved;
}

function mustBegin(id: string, toolName: string, args: unknown): GroupMember {
	const member = beginTool(id, toolName, args);
	assert.ok(member, `expected member for ${id}`);
	return member;
}

function mustGroup(member: GroupMember | undefined): ToolGroup {
	const group = activeGroup(member);
	assert.ok(group, "expected active group");
	return group;
}

function renderCall(def: ToolRenderers, args: unknown, ctx: never) {
	assert.ok(def.renderCall);
	return def.renderCall(args, theme, ctx);
}

function renderResult(
	def: ToolRenderers,
	result: {
		content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
		details: unknown;
	},
	options: { expanded: boolean; isPartial: boolean },
	ctx: never,
) {
	assert.ok(def.renderResult);
	return def.renderResult(result, options, theme, ctx);
}

function plain(lines: readonly string[]): string[] {
	return lines.map((line) => stripTerminalSequences(line).trimEnd());
}

function makeContext(
	toolCallId: string,
	overrides: Partial<{
		args: unknown;
		expanded: boolean;
		isPartial: boolean;
		isError: boolean;
		outputPad: number;
		state: Record<string, unknown>;
		invalidate: () => void;
		executionStarted: boolean;
		argsComplete: boolean;
		lastComponent: unknown;
	}> = {},
) {
	return {
		cwd,
		toolCallId,
		args: overrides.args ?? {},
		expanded: overrides.expanded ?? false,
		isPartial: overrides.isPartial ?? false,
		isError: overrides.isError ?? false,
		outputPad: overrides.outputPad ?? 1,
		state: overrides.state ?? {},
		invalidate: overrides.invalidate ?? (() => {}),
		executionStarted: overrides.executionStarted ?? false,
		argsComplete: overrides.argsComplete ?? false,
		lastComponent: overrides.lastComponent,
		showImages: false,
		keyText: () => "",
		keyHint: () => "",
	} as never;
}

function makeAgentBase(
	options: { label?: () => string; onInvalidate?: (fn: (() => void) | undefined) => void } = {},
): ToolRenderers {
	return {
		renderShell: "self",
		renderCall(args, _theme, context) {
			options.onInvalidate?.(context.invalidate);
			const task = (args as { description?: string } | undefined)?.description ?? "task";
			const suffix = options.label ? ` ${options.label()}` : "";
			return new Text(context.expanded ? ` ▾ Explore  ${task}${suffix}` : `   ● Explore  ${task}${suffix}`, 0, 0);
		},
		renderResult(result, { expanded }, _theme, context) {
			options.onInvalidate?.(context.invalidate);
			const text =
				result.content.find((part): part is { type: "text"; text: string } => part.type === "text")?.text ?? "";
			if (!expanded) return new Text("", 0, 0);
			return new Text(`   ${text}`, 0, 0);
		},
	};
}

beforeEach(() => {
	setConfig(createDefaultConfig());
	setBlockRows(new Map());
	resetGrouping({ repaint: false });
});

test("isBlockRowsQuery validates v1 query payloads", () => {
	assert.equal(isBlockRowsQuery(null), false);
	assert.equal(isBlockRowsQuery("bad"), false);
	assert.equal(isBlockRowsQuery({ version: 2, register: () => {} }), false);
	assert.equal(isBlockRowsQuery({ version: 1, register: "nope" }), false);
	assert.equal(isBlockRowsQuery({ version: 1, register: () => {} }), true);
});

test("registerCompactTools discovers block-row tools lazily and on session_start", async () => {
	let resolver: ((toolName: string, next: () => ToolRenderers | undefined) => ToolRenderers | undefined) | undefined;
	const eventListeners = new Map<string, Array<(payload: unknown) => void>>();
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const pi = {
		events: {
			on(channel: string, fn: (payload: unknown) => void) {
				const list = eventListeners.get(channel) ?? [];
				list.push(fn);
				eventListeners.set(channel, list);
				return () => {};
			},
			emit(channel: string, payload: unknown) {
				for (const fn of eventListeners.get(channel) ?? []) fn(payload);
			},
		},
		on(event: string, fn: (event: unknown, ctx: unknown) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		registerToolRenderer(fn: typeof resolver) {
			resolver = fn;
		},
		registerMarkdownTransformer() {},
		registerCommand() {},
		getSettings: () => ({}),
	} as unknown as ExtensionAPI;

	let registeredCount = 0;
	pi.events.on(BLOCK_ROWS_QUERY_EVENT, (payload) => {
		if (!isBlockRowsQuery(payload)) return;
		registeredCount += 1;
		payload.register("Agent", (ctx) => !ctx.isError);
		// Invalid registrations are safely ignored.
		(payload.register as (a: unknown, b: unknown) => void)(123, () => true);
		(payload.register as (a: unknown, b: unknown) => void)("BadTool", "not-a-fn");
	});

	registerCompactTools(pi);
	assert.ok(resolver);

	// Lazy query runs on first resolver call (before session_start, e.g. during /reload).
	const base = makeAgentBase();
	const wrapped = resolver("Agent", () => base);
	assert.ok(wrapped);
	assert.notEqual(wrapped, base);
	assert.equal(registeredCount, 1);

	// Subsequent resolver calls do not re-emit until session_start.
	resolver("Agent", () => base);
	assert.equal(registeredCount, 1);

	// session_start refreshes the registry in TUI sessions.
	for (const fn of handlers.get("session_start") ?? []) {
		await fn(
			{ reason: "startup" },
			{
				hasUI: true,
				ui: { notify: () => {} },
				sessionManager: {
					buildContextEntries: () => [],
					getEntry: () => undefined,
					getLeafId: () => null,
				},
			},
		);
	}
	assert.equal(registeredCount, 2);
});

test("block-row member joins compact block collapsed and expanded with zero internal blanks", () => {
	const joinable: BlockRowJoinable = (ctx) => {
		if (ctx.isError) return false;
		const details = ctx.result?.details as { status?: string } | undefined;
		return details?.status !== "error";
	};
	setBlockRows(new Map([["Agent", joinable]]));

	const readDef = mustResolve("read", readBase);
	const agentDef = mustResolve("Agent", () => makeAgentBase());

	const ctx1 = makeContext("r1", { args: { path: "a.ts" } });
	const ctx2 = makeContext("a1", { args: { description: "inspect" } });
	const ctx3 = makeContext("r2", { args: { path: "b.ts" } });

	const headComp = renderCall(readDef, { path: "a.ts" }, ctx1);
	const agentComp = renderCall(agentDef, { description: "inspect" }, ctx2);
	const tailComp = renderCall(readDef, { path: "b.ts" }, ctx3);

	renderResult(
		readDef,
		{ content: [{ type: "text", text: "line a" }], details: {} },
		{ expanded: false, isPartial: false },
		ctx1,
	);
	renderResult(
		agentDef,
		{ content: [{ type: "text", text: "found it" }], details: { status: "completed" } },
		{ expanded: false, isPartial: false },
		ctx2,
	);
	renderResult(
		readDef,
		{ content: [{ type: "text", text: "line b" }], details: {} },
		{ expanded: false, isPartial: false },
		ctx3,
	);

	// Hidden members draw nothing.
	assert.deepEqual(agentComp.render(80), []);
	assert.deepEqual(tailComp.render(80), []);

	// Re-render head after members joined to obtain the GroupCard (reusing ctx1's state).
	const groupHead = renderCall(readDef, { path: "a.ts" }, Object.assign(ctx1, { lastComponent: headComp }));

	// Collapsed head paints 3 lines with zero blank lines between them.
	const collapsed = plain(groupHead.render(80));
	assert.equal(collapsed.length, 3);
	assert.match(collapsed[0] ?? "", /● Read a\.ts/);
	assert.match(collapsed[1] ?? "", /● Explore {2}inspect/);
	assert.match(collapsed[2] ?? "", /● Read b\.ts/);

	// Expanded head paints compact segments + expanded Agent with zero blanks and no trailing blank.
	const expandedCard = new GroupCard(mustGroup(memberOf("r1")), theme, true, 1);
	const expanded = plain(expandedCard.render(80));
	assert.ok(expanded.some((line) => line.includes("▾ Explore  inspect")));
	assert.ok(expanded.some((line) => line.includes("found it")));
	assert.notEqual(expanded.at(-1)?.trim(), "");
});

test("first paint of a running block member is not an export snapshot", () => {
	setBlockRows(new Map([["Agent", () => true]]));
	const head = mustBegin("r1", "read", { path: "a.ts" });
	const member = mustBegin("a1", "Agent", {});
	member.base = {
		renderCall(_args, _theme, context) {
			return new Text(isExportCall(context) ? "export" : "live", 0, 0);
		},
	};
	member.context = makeContext("a1", { executionStarted: true, argsComplete: true, isPartial: true });
	const card = new GroupCard(mustGroup(head), theme, false, 1);

	assert.deepEqual(plain(card.render(80)).slice(1), ["live"]);
});

test("block-row tool as group head paints its own row followed by compact members", () => {
	setBlockRows(new Map([["Agent", (ctx) => !ctx.isError]]));
	const readDef = mustResolve("read", readBase);
	const agentDef = mustResolve("Agent", () => makeAgentBase());

	const ctx1 = makeContext("a1", { args: { description: "first" } });
	const ctx2 = makeContext("r1", { args: { path: "a.ts" } });
	const ctx3 = makeContext("r2", { args: { path: "b.ts" } });

	const headComp = renderCall(agentDef, { description: "first" }, ctx1);
	const r1Comp = renderCall(readDef, { path: "a.ts" }, ctx2);
	const r2Comp = renderCall(readDef, { path: "b.ts" }, ctx3);

	renderResult(
		agentDef,
		{ content: [{ type: "text", text: "done" }], details: {} },
		{ expanded: false, isPartial: false },
		ctx1,
	);
	renderResult(
		readDef,
		{ content: [{ type: "text", text: "1\n2\n3\n4\n5\n6" }], details: {} },
		{ expanded: false, isPartial: false },
		ctx2,
	);
	renderResult(
		readDef,
		{ content: [{ type: "text", text: "b" }], details: {} },
		{ expanded: false, isPartial: false },
		ctx3,
	);

	assert.deepEqual(r1Comp.render(80), []);
	assert.deepEqual(r2Comp.render(80), []);

	// Re-render head now that r1/r2 joined it.
	const headWithGroup = renderCall(
		agentDef,
		{ description: "first" },
		Object.assign(ctx1, { lastComponent: headComp }),
	);
	const lines = plain(headWithGroup.render(80));
	assert.equal(lines.length, 2);
	assert.match(lines[0] ?? "", /● Explore {2}first/);
	assert.match(lines[1] ?? "", /● Read 2 files/);

	// Expanded view with multi-member compact segment includes its group header and no trailing blank.
	let headInvalidations = 0;
	const expandedHead = renderCall(
		agentDef,
		{ description: "first" },
		Object.assign(ctx1, {
			expanded: true,
			lastComponent: headWithGroup,
			invalidate: () => {
				headInvalidations += 1;
			},
		}),
	);
	const expanded = plain(expandedHead.render(80));
	assert.ok(expanded.some((line) => line.includes("▾ Explore  first")));
	assert.ok(expanded.some((line) => line.includes("Read 2 files")));
	assert.notEqual(expanded.at(-1)?.trim(), "");
	// Clicking a compact member row inside a block-row-headed GroupCard triggers the head's onInvalidate.
	const readRowIndex = expanded.findIndex((line) => line.includes("read a.ts"));
	assert.ok(readRowIndex > 0);
	expandedHead.handleMouse?.({ type: "click", button: "left", x: 2, y: readRowIndex } as never);
	assert.equal(headInvalidations, 1);
});

test("ticking hidden block-row member repaints the head in place", async () => {
	setBlockRows(new Map([["Agent", (ctx) => !ctx.isError]]));
	let tickLabel = "0s";
	let capturedInvalidate: (() => void) | undefined;
	const agentBase = makeAgentBase({
		label: () => tickLabel,
		onInvalidate: (fn) => {
			capturedInvalidate = fn;
		},
	});
	const readDef = mustResolve("read", readBase);
	const agentDef = mustResolve("Agent", () => agentBase);

	let headInvalidated = 0;
	let agentInvalidated = 0;
	const ctx1 = makeContext("r1", {
		args: { path: "a.ts" },
		invalidate: () => {
			headInvalidated += 1;
		},
	});
	const ctx2 = makeContext("a1", {
		args: { description: "tick" },
		isPartial: true,
		invalidate: () => {
			agentInvalidated += 1;
		},
	});

	const headComp = renderCall(readDef, { path: "a.ts" }, ctx1);
	renderCall(agentDef, { description: "tick" }, ctx2);
	renderResult(
		agentDef,
		{ content: [{ type: "text", text: "running" }], details: {} },
		{ expanded: false, isPartial: true },
		ctx2,
	);
	const resultInvalidate = capturedInvalidate;
	assert.ok(resultInvalidate);
	resultInvalidate();

	const groupHead = renderCall(readDef, { path: "a.ts" }, Object.assign(ctx1, { lastComponent: headComp }));
	const before = plain(groupHead.render(80));
	assert.match(before[1] ?? "", /tick 0s/);
	assert.ok(capturedInvalidate);

	const prevHeadInvalidated = headInvalidated;
	tickLabel = "3s";
	capturedInvalidate();
	assert.ok(agentInvalidated >= 1);

	// Flush microtask scheduled by requestHeadRender.
	await Promise.resolve();
	assert.ok(headInvalidated > prevHeadInvalidated);
	const after = plain(groupHead.render(80));
	assert.match(after[1] ?? "", /tick 3s/);

	// Also exercise memberInvalidate when the block-row tool itself is the head.
	resetGrouping({ repaint: false });
	let headAgentInvalidate: (() => void) | undefined;
	const headAgentDef = mustResolve("Agent", () =>
		makeAgentBase({
			onInvalidate: (fn) => {
				headAgentInvalidate = fn;
			},
		}),
	);
	const hc1 = makeContext("ha1", { args: { description: "head" } });
	const hc2 = makeContext("hr1", { args: { path: "a.ts" } });
	const h1Comp = renderCall(headAgentDef, { description: "head" }, hc1);
	renderCall(readDef, { path: "a.ts" }, hc2);
	renderResult(
		headAgentDef,
		{ content: [{ type: "text", text: "ok" }], details: {} },
		{ expanded: false, isPartial: false },
		Object.assign(hc1, { args: undefined }),
	);
	assert.ok(headAgentInvalidate);
	headAgentInvalidate();
	// Also invoke the memberInvalidate created inside GroupCard.renderBlockMemberLines for a head member.
	const hGroupComp = renderCall(headAgentDef, { description: "head" }, Object.assign(hc1, { lastComponent: h1Comp }));
	hGroupComp.render(80);
	headAgentInvalidate();
});

test("failed or image-carrying block-row member detaches from the group", () => {
	setBlockRows(
		new Map([
			[
				"Agent",
				(ctx) => {
					if (ctx.isError) return false;
					const details = ctx.result?.details as { status?: string } | undefined;
					return details?.status !== "error";
				},
			],
		]),
	);
	const readDef = mustResolve("read", readBase);
	const agentDef = mustResolve("Agent", () => makeAgentBase());

	const ctx1 = makeContext("r1", { args: { path: "a.ts" } });
	const ctx2 = makeContext("a1", { args: { description: "fail" } });
	const ctx3 = makeContext("r2", { args: { path: "b.ts" } });

	renderCall(readDef, { path: "a.ts" }, ctx1);
	renderCall(agentDef, { description: "fail" }, ctx2);
	renderCall(readDef, { path: "b.ts" }, ctx3);
	assert.equal(activeGroup(memberOf("a1"))?.members.length, 3);

	// Child fails with status: "error" even though isError is false.
	const resComp = renderResult(
		agentDef,
		{ content: [{ type: "text", text: "boom" }], details: { status: "error" } },
		{ expanded: true, isPartial: false },
		ctx2,
	);
	assert.equal(activeGroup(memberOf("a1")), undefined);
	assert.ok(plain(resComp.render(80)).some((line) => line.includes("boom")));
});

test("standalone block-row tool, export snapshot, and missing base hooks behave safely", () => {
	setBlockRows(new Map([["Agent", (ctx) => !ctx.isError]]));
	const agentDef = mustResolve("Agent", () => makeAgentBase());

	// Standalone (single call): delegates directly to base.
	const ctx = makeContext("solo", { args: { description: "solo" } });
	assert.match(plain(renderCall(agentDef, { description: "solo" }, ctx).render(80))[0] ?? "", /Explore {2}solo/);
	assert.match(
		plain(
			renderResult(
				agentDef,
				{ content: [{ type: "text", text: "solo-out" }], details: {} },
				{ expanded: true, isPartial: false },
				ctx,
			).render(80),
		)[0] ?? "",
		/solo-out/,
	);

	// Export snapshot skips grouping in both renderCall and renderResult.
	const exportCtx = makeContext("exp", {
		args: { description: "export" },
		executionStarted: true,
		argsComplete: true,
		isPartial: true,
	});
	assert.match(
		plain(renderCall(agentDef, { description: "export" }, exportCtx).render(80))[0] ?? "",
		/Explore {2}export/,
	);
	assert.match(
		plain(
			renderResult(
				agentDef,
				{ content: [{ type: "text", text: "exp-out" }], details: {} },
				{ expanded: true, isPartial: false },
				exportCtx,
			).render(80),
		)[0] ?? "",
		/exp-out/,
	);
	assert.equal(memberOf("exp"), undefined);

	// If block-row registration is cleared after wrapping, new calls stay native and in-flight members detach on result.
	resetGrouping({ repaint: false });
	const readDef = mustResolve("read", () => undefined);
	renderCall(readDef, { path: "before.ts" }, makeContext("r-pre", { args: { path: "before.ts" } }));
	const clearedCtx = makeContext("cleared", { args: { description: "cleared" } });
	renderCall(agentDef, { description: "cleared" }, clearedCtx);
	assert.ok(activeGroup(memberOf("cleared")));
	setBlockRows(new Map());
	assert.match(
		plain(
			renderResult(
				agentDef,
				{ content: [{ type: "text", text: "cleared-out" }], details: {} },
				{ expanded: true, isPartial: false },
				clearedCtx,
			).render(80),
		)[0] ?? "",
		/cleared-out/,
	);
	assert.equal(activeGroup(memberOf("cleared")), undefined);
	setBlockRows(new Map([["Agent", (c) => !c.isError]]));

	// A block-row tool whose base has neither renderCall nor renderResult falls through to compact renderers.
	const emptyBaseDef = mustResolve("Agent", () => ({}));
	assert.ok(emptyBaseDef.renderCall);

	// Non-joinable at renderCall detaches immediately.
	const errCtx = makeContext("err", { args: { description: "err" }, isError: true });
	renderCall(agentDef, { description: "err" }, errCtx);
	assert.equal(activeGroup(memberOf("err")), undefined);

	// Base with only renderCall or only renderResult returns ZERO for missing hook.
	const callOnlyDef = mustResolve("Agent", () => ({ renderCall: () => new Text("only-call", 0, 0) }));
	const resOnlyDef = mustResolve("Agent", () => ({ renderResult: () => new Text("only-res", 0, 0) }));
	const c1 = makeContext("co", {});
	assert.deepEqual(
		renderResult(callOnlyDef, { content: [], details: {} }, { expanded: false, isPartial: false }, c1).render(80),
		[],
	);
	const c2 = makeContext("ro", {});
	assert.deepEqual(renderCall(resOnlyDef, {}, c2).render(80), []);
});

test("GroupCard and Frame row counts have no unwanted vertical padding", () => {
	// Frame with top=false, bottom=false emits exact inner rows; top/bottom add 1 row each.
	const inner = new Text("line1\nline2", 0, 0);
	const paint = (s: string) => s;
	assert.equal(new Frame(inner, paint, false, () => false, 1).render(40).length, 2);
	assert.equal(new Frame(inner, paint, true, () => false, 1).render(40).length, 3);
	assert.equal(new Frame(inner, paint, false, () => true, 1).render(40).length, 3);
	assert.equal(new Frame(inner, paint, true, () => true, 1).render(40).length, 4);

	// Expanded pure-compact GroupCard has 1 title row + (1 title + 1 body) per member = 5 rows, no trailing blank.
	const r1 = mustBegin("g1", "read", { path: "a.ts" });
	const r2 = mustBegin("g2", "read", { path: "b.ts" });
	r1.state.hasResult = true;
	r1.state.result = { content: [{ type: "text", text: "a" }], details: {} };
	r2.state.hasResult = true;
	r2.state.result = { content: [{ type: "text", text: "b" }], details: {} };
	const card = new GroupCard(mustGroup(r1), theme, true, 1);
	const lines = plain(card.render(60));
	assert.equal(lines.length, 5);
	assert.notEqual(lines.at(-1)?.trim(), "");
});

test("memberView skips caching for live unsettled members", () => {
	const r1 = mustBegin("live1", "read", { path: "a.ts" });
	const r2 = mustBegin("live2", "read", { path: "b.ts" });
	r1.state.hasResult = true;
	r1.state.isPartial = true;
	r1.state.result = { content: [{ type: "text", text: "chunk 1" }], details: {} };
	r2.state.hasResult = true;
	r2.state.result = { content: [{ type: "text", text: "done" }], details: {} };
	const card = new GroupCard(mustGroup(r1), theme, true, 1);
	card.render(60);
	assert.equal(r1.viewCache, undefined);
	assert.ok(r2.viewCache !== undefined);
});

test("planHistoricalGroups keeps joinable block rows in the group and detaches failed ones", () => {
	const blockRows = new Map<string, BlockRowJoinable>([
		[
			"Agent",
			(ctx) => {
				if (ctx.isError) return false;
				const details = ctx.result?.details as { status?: string } | undefined;
				return details?.status !== "error";
			},
		],
	]);
	const entries = (agentStatus: "completed" | "error"): SessionEntry[] =>
		[
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
						{ type: "toolCall", id: "c2", name: "Agent", arguments: { description: "explore" } },
						{ type: "toolCall", id: "c3", name: "read", arguments: { path: "b.ts" } },
					],
				},
			},
			{
				type: "message",
				id: "m2",
				parentId: "m1",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "a" }], isError: false },
			},
			{
				type: "message",
				id: "m3",
				parentId: "m2",
				timestamp: "2026-01-01T00:00:02.000Z",
				message: {
					role: "toolResult",
					toolCallId: "c2",
					content: [{ type: "text", text: "agent" }],
					details: { status: agentStatus },
					isError: false,
				},
			},
			{
				type: "message",
				id: "m4",
				parentId: "m3",
				timestamp: "2026-01-01T00:00:03.000Z",
				message: { role: "toolResult", toolCallId: "c3", content: [{ type: "text", text: "b" }], isError: false },
			},
		] as unknown as SessionEntry[];

	const okPlan = planHistoricalGroups(entries("completed"), { blockRows });
	assert.deepEqual(
		okPlan.groups.map((g) => g.members.map((m) => m.id)),
		[["c1", "c2", "c3"]],
	);

	// Absent a block-row registration, Agent stays native and splits the historical run.
	const unregisteredPlan = planHistoricalGroups(entries("completed"), { blockRows: new Map() });
	assert.deepEqual(
		unregisteredPlan.groups.map((g) => g.members.map((m) => m.id)),
		[["c1"], ["c3"]],
	);

	// Explicit user overrides take precedence over registration state on both live and replay.
	const nativeOverride = createDefaultConfig();
	nativeOverride.tools.Agent = { mode: "native" };
	setConfig(nativeOverride);
	setBlockRows(blockRows);
	const agentBase = makeAgentBase();
	assert.equal(
		compactToolsResolver("Agent", () => agentBase),
		agentBase,
		"explicit native override keeps base renderer even when registered",
	);
	assert.deepEqual(
		planHistoricalGroups(entries("completed"), { blockRows }).groups.map((g) => g.members.map((m) => m.id)),
		[["c1"], ["c3"]],
		"explicit native override keeps replay native even when registered",
	);

	const compactOverride = createDefaultConfig();
	compactOverride.tools.Agent = { mode: "compact" };
	setConfig(compactOverride);
	setBlockRows(new Map());
	assert.notEqual(
		compactToolsResolver("Agent", () => agentBase),
		agentBase,
		"explicit compact override wraps even when unregistered",
	);
	assert.deepEqual(
		planHistoricalGroups(entries("completed"), { blockRows: new Map() }).groups.map((g) => g.members.map((m) => m.id)),
		[["c1", "c2", "c3"]],
		"explicit compact override groups on replay even when unregistered",
	);
	setConfig(createDefaultConfig());

	const failPlan = planHistoricalGroups(entries("error"), { blockRows });
	assert.deepEqual(
		failPlan.groups.map((g) => g.members.map((m) => m.id)),
		[["c1"], ["c3"]],
	);

	// Non-array content on a toolResult entry is passed as undefined to joinable.
	const nonArrayEntries = entries("completed");
	const agentResult = nonArrayEntries[2] as unknown as { message: { content: unknown } };
	agentResult.message.content = undefined;
	const nonArrayPlan = planHistoricalGroups(nonArrayEntries, { blockRows });
	assert.deepEqual(
		nonArrayPlan.groups.map((g) => g.members.map((m) => m.id)),
		[["c1", "c2", "c3"]],
	);
});

test("renderBlockMemberLines handles missing context fallback and result-only base renderers", () => {
	setBlockRows(new Map([["Agent", () => true]]));
	const m1 = mustBegin("m1", "read", { path: "a.ts" });
	const m2 = mustBegin("m2", "Agent", { description: "no-ctx" });
	m2.base = makeAgentBase();
	m2.context = undefined;
	m2.state.hasResult = true;
	m2.state.result = { content: [{ type: "text", text: "ok" }], details: {} };
	const m3 = mustBegin("m3", "Agent", { description: "result-only" });
	m3.base = { renderResult: () => new Text("   ● result-only", 0, 0) };
	m3.state.hasResult = true;
	m3.state.result = { content: [{ type: "text", text: "ok" }], details: {} };
	const m4 = mustBegin("m4", "Agent", { description: "running-no-result" });
	m4.base = makeAgentBase();
	const card = new GroupCard(mustGroup(m1), theme, false, 1);
	const lines = plain(card.render(80));
	assert.equal(lines.length, 4);
	assert.match(lines[1] ?? "", /Explore {2}no-ctx/);
	assert.match(lines[2] ?? "", /result-only/);
	assert.match(lines[3] ?? "", /Explore {2}running-no-result/);
});

// A component kept from before a reset gets Pi's updates with no member left to take out of a run.
test("a block row in no run hands Pi a throwing renderer's error and repaints once", async () => {
	setBlockRows(new Map([["Agent", () => true]]));
	const agentDef = mustResolve("Agent", () => ({
		...makeAgentBase(),
		renderResult: () => {
			throw new Error("boom");
		},
	}));
	let repaints = 0;
	const ctx = makeContext("gone", { lastComponent: new Text(), invalidate: () => void repaints++ });
	const result = { content: [{ type: "text" as const, text: "done" }], details: {} };

	for (let update = 0; update < 3; update++) {
		assert.throws(() => renderResult(agentDef, result, { expanded: false, isPartial: false }, ctx), /boom/);
		await Promise.resolve();
	}
	assert.equal(repaints, 1);
});

// Pi hands a row's component back as it is, and invalidates it on a theme change itself.
test("a block row of its own does not invalidate the component it hands back", () => {
	setBlockRows(new Map([["Agent", () => true]]));
	let invalidated = 0;
	const own: Component = { render: () => ["own"], invalidate: () => void invalidated++ };
	const handed: (Component | undefined)[] = [];
	const agentDef = mustResolve("Agent", () => ({
		...makeAgentBase(),
		renderResult: (_result, _options, _theme, context) => {
			handed.push(context.lastComponent);
			return own;
		},
	}));
	const ctx = makeContext("alone", { lastComponent: new Text() });
	const result = { content: [{ type: "text" as const, text: "done" }], details: {} };

	renderResult(agentDef, result, { expanded: false, isPartial: true }, ctx);
	renderResult(agentDef, result, { expanded: false, isPartial: false }, ctx);

	assert.deepEqual(handed, [undefined, own]);
	assert.equal(invalidated, 0);
});

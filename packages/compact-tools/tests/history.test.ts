import assert from "node:assert/strict";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { test } from "vitest";

import { createDefaultConfig, setConfig } from "../src/config.ts";
import { activeGroup, beginTool, memberOf, resetGrouping, seedHistoricalGroups } from "../src/grouping.ts";
import { callsReadyAt, messageBreaksGroup, planHistoricalGroups, resultAt, runSpan } from "../src/history.ts";

const BASE_TIME = Date.parse("2026-12-12T00:00:00.000Z");
let nextEntryId = 1;

function resetTestConfig() {
	setConfig(createDefaultConfig());
	resetGrouping();
	nextEntryId = 1;
}

function entry(message: unknown, timestampOffset = 0): SessionEntry {
	const id = `entry-${nextEntryId++}`;
	const time = BASE_TIME + timestampOffset * 1000;
	return {
		type: "message",
		id,
		parentId: nextEntryId === 2 ? null : `entry-${nextEntryId - 2}`,
		timestamp: new Date(time).toISOString(),
		// Pi stamps a message when it is created, just before the entry is written.
		message: { ...(message as object), timestamp: time },
	} as unknown as SessionEntry;
}

function assistant(content: unknown[]) {
	return {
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
		timestamp: BASE_TIME,
	};
}

function toolCall(id: string, name: string, args: Record<string, unknown> = {}) {
	return { type: "toolCall", id, name, arguments: args };
}

function calls(ids: string[]) {
	return assistant(ids.map((id) => toolCall(id, "read", { path: `${id}.ts` })));
}

function text(value: string) {
	return assistant([{ type: "text", text: value }]);
}

function result(toolCallId: string, content: unknown[] = [{ type: "text", text: "ok" }], isError = false) {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content,
		details: {},
		isError,
		timestamp: BASE_TIME,
	};
}

function groupShapes(plan: ReturnType<typeof planHistoricalGroups>): [boolean, string[]][] {
	return plan.groups.map((group) => [group.open === true, group.members.map((member) => member.id)]);
}

function compaction(): SessionEntry {
	return {
		type: "compaction",
		id: `compaction-${nextEntryId++}`,
		parentId: null,
		timestamp: new Date(BASE_TIME + 30_000).toISOString(),
		summary: "summary",
		firstKeptEntryId: "entry-1",
		tokensBefore: 100,
	} as unknown as SessionEntry;
}

test("message boundaries tolerate malformed content and recognize visible messages", () => {
	for (const message of [
		null,
		{},
		{ role: "assistant", content: null },
		{ role: "assistant", content: "  " },
		{ role: "toolResult" },
		{ role: "custom" },
		{ role: "custom", display: false },
	]) {
		assert.equal(messageBreaksGroup(message), false);
	}
	for (const message of [
		{ role: "user" },
		{ role: "custom", display: true },
		{ role: "bashExecution" },
		{ role: "compactionSummary" },
		{ role: "branchSummary" },
		{ role: "assistant", content: "visible" },
		{ role: "assistant", content: [{ type: "text", text: "visible" }] },
		// Pi adds a truncation line to any length stop, and an error line to a failure without calls.
		{ role: "assistant", content: [toolCall("a", "read", {})], stopReason: "length" },
		{ role: "assistant", content: [], stopReason: "aborted" },
		{ role: "assistant", content: [{ type: "thinking", thinking: "hm" }], stopReason: "error" },
	]) {
		assert.equal(messageBreaksGroup(message), true);
	}
	// The rows of a failed turn's calls carry the failure themselves.
	assert.equal(
		messageBreaksGroup({ role: "assistant", content: [toolCall("a", "read", {})], stopReason: "error" }),
		false,
	);
	assert.equal(messageBreaksGroup({ role: "assistant", content: [], stopReason: "stop" }), false);
});

test("thinking separates runs only while Pi draws a row for it", () => {
	const thought = (thinking: string) => ({
		role: "assistant",
		content: [{ type: "thinking", thinking }, toolCall("a", "read", {})],
	});
	const shown = { showThinking: () => true };
	assert.equal(messageBreaksGroup(thought("hm")), false);
	assert.equal(messageBreaksGroup(thought("hm"), { showThinking: () => false }), false);
	assert.equal(messageBreaksGroup(thought("hm"), shown), true);
	// Pi skips a thinking block that holds only whitespace, as it skips blank text.
	assert.equal(messageBreaksGroup(thought("  "), shown), false);
	assert.equal(messageBreaksGroup({ role: "assistant", content: [{ type: "thinking" }] }, shown), false);

	const entries = [
		entry({ role: "assistant", content: [{ type: "thinking", thinking: "hm" }, toolCall("a", "read")] }),
		entry(result("a")),
		entry({ role: "assistant", content: [{ type: "thinking", thinking: "hm" }, toolCall("b", "read")] }),
		entry(result("b")),
	];
	assert.deepEqual(groupShapes(planHistoricalGroups(entries)), [[true, ["a", "b"]]]);
	assert.deepEqual(groupShapes(planHistoricalGroups(entries, shown)), [
		[false, ["a"]],
		[true, ["b"]],
	]);
});

test("a failed or truncated turn without prose separates the runs around it", () => {
	resetTestConfig();
	for (const failure of [
		{ ...assistant([]), stopReason: "error" },
		{ ...assistant([]), stopReason: "aborted" },
	]) {
		const plan = planHistoricalGroups([entry(calls(["a", "b"]), 0), entry(failure, 1), entry(calls(["c", "d"]), 2)]);
		assert.deepEqual(groupShapes(plan), [
			[false, ["a", "b"]],
			[true, ["c", "d"]],
		]);
	}
	const truncated = planHistoricalGroups([
		entry(calls(["a", "b"]), 0),
		entry({ ...calls(["c", "d"]), stopReason: "length" }, 1),
	]);
	assert.deepEqual(groupShapes(truncated), [
		[false, ["a", "b"]],
		[true, ["c", "d"]],
	]);
});

test("history ignores malformed, duplicate, and unrelated tool entries", () => {
	resetTestConfig();
	const mixedCalls = assistant([
		{ type: "toolCall", id: "a", name: "read" },
		{ type: "toolCall", id: "a", name: "read" },
		null,
		{ type: "toolCall", id: 5, name: "read" },
		{ type: "toolCall", id: "b", name: "read" },
	]);
	const plan = planHistoricalGroups([
		{ type: "custom", timestamp: "invalid" } as unknown as SessionEntry,
		{ type: "message", message: null, timestamp: null } as unknown as SessionEntry,
		entry(mixedCalls),
		entry({ role: "toolResult", toolCallId: 5 }),
		entry({ role: "toolResult", toolCallId: "unknown", content: [] }),
	]);
	assert.deepEqual([...plan.toolCallIds], ["a", "b"]);
	assert.equal(plan.groups.length, 1);
});

test("three historical reads become one group seed", () => {
	resetTestConfig();
	const plan = planHistoricalGroups([
		entry(calls(["a", "b", "c"]), 0),
		entry(result("a"), 1),
		entry(result("b"), 2),
		entry(result("c"), 3),
	]);

	assert.equal(plan.toolCallIds.size, 3);
	assert.equal(plan.groups.length, 1);
	assert.deepEqual(
		plan.groups[0]?.members.map((member) => member.id),
		["a", "b", "c"],
	);
	assert.equal(runSpan(plan.groups[0]?.members ?? []), 3000);
});

test("historical text and non-group tools break the run, while compact tools group together", () => {
	resetTestConfig();
	const withText = planHistoricalGroups([
		entry(calls(["a"]), 0),
		entry(result("a"), 1),
		entry(text("done"), 2),
		entry(calls(["b"]), 3),
		entry(result("b"), 4),
	]);
	assert.deepEqual(groupShapes(withText), [
		[false, ["a"]],
		[true, ["b"]],
	]);
	assert.equal(withText.toolCallIds.size, 2);

	const withBash = planHistoricalGroups([
		entry(calls(["a"]), 0),
		entry(assistant([toolCall("bash", "bash", { command: "echo hi" })]), 1),
		entry(calls(["b"]), 2),
	]);
	assert.equal(withBash.groups.length, 1);
	assert.deepEqual(
		withBash.groups[0]?.members.map((member) => member.id),
		["a", "bash", "b"],
	);

	const withEdit = planHistoricalGroups([
		entry(calls(["a"]), 0),
		entry(assistant([toolCall("edit-1", "edit", { path: "a.ts" })]), 1),
		entry(calls(["b"]), 2),
	]);
	assert.deepEqual(groupShapes(withEdit), [
		[false, ["a"]],
		[true, ["b"]],
	]);
	assert.equal(withEdit.toolCallIds.size, 3);
});

test("errored historical tool results detach while keeping valid prefix and suffix grouped", () => {
	resetTestConfig();
	const plan = planHistoricalGroups([
		entry(calls(["a", "b", "c", "d", "e"]), 0),
		entry(result("a"), 1),
		entry(result("b"), 2),
		entry(result("c", [{ type: "text", text: "boom" }], true), 3),
		entry(result("d"), 4),
		entry(result("e"), 5),
	]);
	assert.deepEqual(
		plan.groups.map((group) => group.members.map((member) => member.id)),
		[
			["a", "b"],
			["d", "e"],
		],
	);
});

test("the calls of an interrupted assistant message stay standalone", () => {
	resetTestConfig();
	for (const stopReason of ["aborted", "error"]) {
		const interrupted = entry({ ...calls(["c", "d"]), stopReason }, 3);
		const plan = planHistoricalGroups([
			entry(calls(["a", "b"]), 0),
			entry(result("a"), 1),
			entry(result("b"), 2),
			interrupted,
		]);
		assert.deepEqual(groupShapes(plan), [[false, ["a", "b"]]]);
		assert.equal(plan.toolCallIds.size, 4);
	}
});

test("a regroup leaves rows Pi drew natively out of every run", () => {
	resetTestConfig();
	const entries = [entry(calls(["a"]), 0), entry(calls(["b", "c"]), 1)];
	assert.deepEqual(groupShapes(planHistoricalGroups(entries, {}, (id) => id === "a")), [[true, ["b", "c"]]]);
	assert.deepEqual(groupShapes(planHistoricalGroups(entries, {}, (id) => id === "b")), [
		[false, ["a"]],
		[true, ["c"]],
	]);
});

test("historical compaction is a boundary", () => {
	resetTestConfig();
	const plan = planHistoricalGroups([entry(calls(["a"]), 0), compaction(), entry(calls(["b"]), 31)]);
	assert.deepEqual(groupShapes(plan), [
		[false, ["a"]],
		[true, ["b"]],
	]);
	assert.equal(plan.toolCallIds.size, 2);
});

test("branch summaries only break a run when Pi has a summary to show", () => {
	resetTestConfig();
	const branch = {
		type: "branch_summary",
		parentId: null,
		fromId: "root",
		timestamp: new Date(BASE_TIME).toISOString(),
	} as const;
	const plan = planHistoricalGroups([
		entry(calls(["a"])),
		{ ...branch, id: "empty", summary: "" },
		entry(calls(["b"])),
		{ ...branch, id: "visible", summary: "Earlier work" },
		entry(calls(["c"])),
	]);
	assert.deepEqual(groupShapes(plan), [
		[false, ["a", "b"]],
		[true, ["c"]],
	]);
});

test("only visible entries split consecutive calls on replay", () => {
	resetTestConfig();
	const meta = {
		parentId: "entry-1",
		timestamp: new Date(BASE_TIME + 1000).toISOString(),
	};
	const notice = { ...meta, type: "custom_message", customType: "notice", content: "Progress" } as const;
	const plan = planHistoricalGroups(
		[
			entry(calls(["a"])),
			entry(result("a")),
			{ ...meta, type: "custom", id: "state", customType: "preset:footer-request", data: {} },
			entry(assistant([toolCall("b", "update_steps")])),
			{ ...meta, type: "custom", id: "steps", customType: "pi-steps-state" },
			{ ...notice, id: "hidden", display: false },
			entry({ role: "custom", display: false }),
			entry(assistant([toolCall("c", "memory_write"), toolCall("d", "update_steps")])),
			{ ...notice, id: "shown", display: true },
			entry(calls(["e", "f"])),
			{ ...meta, type: "custom", id: "card", customType: "sample:card", data: { name: "build" } },
			entry(calls(["g", "h"])),
		],
		{ entryRenderers: new Map([["sample:card", Boolean]]) },
	);
	assert.deepEqual(
		plan.groups.map((group) => group.members.map((member) => member.id)),
		[
			["a", "b", "c", "d"],
			["e", "f"],
			["g", "h"],
		],
	);
	assert.equal(plan.toolCallIds.size, 8);
});

test("a single success after a failed read joins later turns on replay", () => {
	resetTestConfig();
	const batch = [
		entry(calls(["a", "b", "c"]), 0),
		entry(result("a"), 1),
		entry(result("b", [{ type: "text", text: "missing file" }], true), 2),
		entry(result("c"), 3),
	];
	const later = [entry(calls(["d"]), 4), entry(result("d"), 5), entry(calls(["e"]), 6), entry(result("e"), 7)];
	const ids = (entries: SessionEntry[]) =>
		planHistoricalGroups(entries).groups.map((group) => group.members.map((member) => member.id));

	// The lone trailing call is the open tail, so it paints alone and accepts the next call.
	// The call before the failure keeps its own closed row.
	assert.deepEqual(planHistoricalGroups(batch).groups, [
		{
			open: false,
			members: [
				{ id: "a", toolName: "read", args: { path: "a.ts" }, startedAt: BASE_TIME, finishedAt: BASE_TIME + 1000 },
			],
		},
		{
			open: true,
			members: [
				{ id: "c", toolName: "read", args: { path: "c.ts" }, startedAt: BASE_TIME, finishedAt: BASE_TIME + 3000 },
			],
		},
	]);
	assert.deepEqual(ids([...batch, ...later]), [["a"], ["c", "d", "e"]]);
	assert.deepEqual(ids([...batch, entry(text("Next.")), ...later]), [["a"], ["c"], ["d", "e"]]);

	seedHistoricalGroups([...batch, ...later]);
	assert.equal(activeGroup(memberOf("a")), undefined);
	assert.equal(memberOf("b"), undefined);
	assert.deepEqual(
		activeGroup(memberOf("c"))?.members.map((member) => member.id),
		["c", "d", "e"],
	);
	assert.equal(beginTool("f", "read", {})?.group, memberOf("c")?.group);
});

test("a single success after an image joins the next turn on replay", () => {
	resetTestConfig();
	const plan = planHistoricalGroups([
		entry(calls(["a", "b"]), 0),
		entry(result("a", [{ type: "image", data: "", mimeType: "image/png" }]), 1),
		entry(result("b"), 2),
		entry(calls(["c"]), 3),
		entry(result("c"), 4),
	]);
	assert.deepEqual(
		plan.groups.map((group) => group.members.map((member) => member.id)),
		[["b", "c"]],
	);
});

test("a trailing call that also fails stays out of the next group", () => {
	resetTestConfig();
	const plan = planHistoricalGroups([
		entry(calls(["a", "b", "c", "d"])),
		entry(result("c", [], true), 1),
		entry(result("d", [], true), 2),
		entry(calls(["e"]), 3),
		entry(calls(["f"]), 4),
	]);
	assert.deepEqual(
		plan.groups.map((group) => group.members.map((member) => member.id)),
		[
			["a", "b"],
			["e", "f"],
		],
	);
});

test("an image in the middle keeps the prefix grouped", () => {
	resetTestConfig();
	const plan = planHistoricalGroups([
		entry(calls(["a", "b", "c", "d"]), 0),
		entry(result("a"), 1),
		entry(result("b"), 2),
		entry(result("c", [{ type: "image", data: "abc", mimeType: "image/png" }]), 3),
		entry(result("d"), 4),
	]);

	assert.equal(plan.toolCallIds.size, 4);
	assert.deepEqual(groupShapes(plan), [
		[false, ["a", "b"]],
		[true, ["d"]],
	]);
});

test("an image at the head starts a new group for later members", () => {
	resetTestConfig();
	const plan = planHistoricalGroups([
		entry(calls(["a", "b", "c"]), 0),
		entry(result("a", [{ type: "image", data: "abc", mimeType: "image/png" }]), 1),
		entry(result("b"), 2),
		entry(result("c"), 3),
	]);
	assert.equal(plan.groups.length, 1);
	assert.deepEqual(
		plan.groups[0]?.members.map((member) => member.id),
		["b", "c"],
	);
});

test("an image in the middle keeps the prefix and starts a later group", () => {
	resetTestConfig();
	const plan = planHistoricalGroups([
		entry(calls(["a", "b", "c", "d", "e"]), 0),
		entry(result("a"), 1),
		entry(result("b"), 2),
		entry(result("c", [{ type: "image", data: "abc", mimeType: "image/png" }]), 3),
		entry(result("d"), 4),
		entry(result("e"), 5),
	]);
	assert.deepEqual(
		plan.groups.map((group) => group.members.map((member) => member.id)),
		[
			["a", "b"],
			["d", "e"],
		],
	);
});

test("a later group after an image starts at its own first call", () => {
	resetTestConfig();
	const plan = planHistoricalGroups([
		entry(calls(["a", "b"]), 0),
		entry(calls(["c", "d", "e"]), 2),
		entry(result("a"), 3),
		entry(result("b"), 4),
		entry(result("c", [{ type: "image", data: "abc", mimeType: "image/png" }]), 5),
		entry(result("d"), 6),
		entry(result("e"), 7),
	]);

	assert.equal(plan.groups.length, 2);
	assert.equal(plan.groups[1]?.members[0]?.startedAt, BASE_TIME + 2000);
	assert.deepEqual(
		plan.groups.map((group) => runSpan(group.members)),
		[4000, 5000],
	);
});

test("seeded history is reused by beginTool and the next live calls join its tail", () => {
	resetTestConfig();
	const entries = [
		entry(calls(["a", "b", "c"]), 0),
		entry(result("a"), 1),
		entry(result("b"), 2),
		entry(result("c"), 3),
	];
	seedHistoricalGroups(entries);

	const first = beginTool("a", "read", { path: "a.ts" });
	assert.equal(activeGroup(first)?.members.length, 3);
	assert.equal(first?.group?.closed, false);
	assert.equal(beginTool("b", "read", { path: "b.ts" }), memberOf("b"));

	const live = beginTool("live-1", "read", { path: "live.ts" });
	assert.equal(live?.group, first?.group);
	const live2 = beginTool("live-2", "read", { path: "live2.ts" });
	assert.equal(live2?.group, live?.group);
	assert.equal(activeGroup(live)?.members.length, 5);
});

test("preserveMembers rebinds history on members already rendered by Pi", () => {
	resetTestConfig();
	const a = beginTool("a", "read", { path: "a.ts" });
	beginTool("b", "read", { path: "b.ts" });
	beginTool("c", "read", { path: "c.ts" });
	assert.equal(activeGroup(a)?.members.length, 3);

	seedHistoricalGroups([entry(calls(["a"]), 0), entry(text("between"), 1), entry(calls(["b", "c"]), 2)], {
		preserveMembers: true,
	});

	assert.equal(activeGroup(memberOf("a")), undefined);
	assert.deepEqual([memberOf("a")?.group?.members.length, memberOf("a")?.group?.closed], [1, true]);
	assert.equal(activeGroup(memberOf("b"))?.members.length, 2);
	assert.deepEqual(
		activeGroup(memberOf("b"))?.members.map((member) => member.id),
		["b", "c"],
	);
	assert.equal(memberOf("c")?.group, memberOf("b")?.group);
});

test("a historical call above prose stays standalone while live calls join the trailing one", () => {
	resetTestConfig();
	seedHistoricalGroups([entry(calls(["a"]), 0), entry(text("done"), 1), entry(calls(["b"]), 2)]);

	// The call above the prose is a closed run of one, so nothing joins it.
	const above = beginTool("a", "read", {});
	assert.deepEqual([above?.restored, above?.group?.closed, activeGroup(above)], [true, true, undefined]);
	const tail = beginTool("b", "read", {});
	assert.equal(tail?.restored, true);
	const live = beginTool("live-1", "read", {});
	assert.equal(live?.group, tail?.group);
	assert.equal(live?.restored, undefined);
	const live2 = beginTool("live-2", "read", {});
	assert.deepEqual(
		activeGroup(live2)?.members.map((member) => member.id),
		["b", "live-1", "live-2"],
	);
});

test("grouping off makes historical calls standalone", () => {
	resetTestConfig();
	const config = createDefaultConfig();
	config.grouping.enabled = false;
	setConfig(config);

	const plan = planHistoricalGroups([entry(calls(["a", "b", "c"]), 0)]);
	assert.equal(plan.groups.length, 0);
	seedHistoricalGroups([entry(calls(["a", "b", "c"]), 0)]);
	assert.equal(beginTool("a", "read", {}), undefined);
	assert.equal(beginTool("b", "read", {}), undefined);
	assert.equal(beginTool("c", "read", {}), undefined);
});

test("history tolerates invalid and numeric timestamps", () => {
	resetTestConfig();
	const first = entry(assistant([{ type: "toolCall", id: "a", name: "read", arguments: {} }])) as unknown as {
		timestamp: unknown;
	};
	const second = entry(assistant([{ type: "toolCall", id: "b", name: "read", arguments: {} }])) as unknown as {
		timestamp: unknown;
	};
	first.timestamp = "not-a-date";
	second.timestamp = BASE_TIME;
	const plan = planHistoricalGroups([first as unknown as SessionEntry, second as unknown as SessionEntry]);
	assert.equal(plan.groups.length, 1);
	assert.ok(plan.groups[0]?.members.every((member) => Number.isFinite(member.startedAt)));
	assert.equal(plan.groups[0]?.members[1]?.startedAt, BASE_TIME);
});

test("history with no result keeps a pending group without a span", () => {
	resetTestConfig();
	const plan = planHistoricalGroups([entry(calls(["a", "b"]), 0)]);
	assert.equal(plan.groups.length, 1);
	assert.equal(runSpan(plan.groups[0]?.members ?? []), 0);

	seedHistoricalGroups([entry(calls(["a", "b"]), 0)]);
	const first = beginTool("a", "read", {});
	assert.equal(activeGroup(first)?.members.length, 2);
	assert.equal(runSpan(first?.group?.members ?? []), 0);
});

test("history tolerates non-array contents, non-result roles, and image detach after run closed", () => {
	resetTestConfig();
	const plan = planHistoricalGroups([
		{
			type: "message",
			id: "str-assistant",
			parentId: null,
			timestamp: BASE_TIME,
			message: { role: "assistant", content: "   ", timestamp: BASE_TIME },
		} as unknown as SessionEntry,
		{
			type: "message",
			id: "other-role",
			parentId: null,
			timestamp: BASE_TIME,
			message: { role: "system", content: "ok", timestamp: BASE_TIME },
		} as unknown as SessionEntry,
		entry(calls(["a", "b", "c"]), 0),
		entry(text("closed before image result"), 1),
		entry(
			{
				role: "toolResult",
				toolCallId: "a",
				toolName: "read",
				content: "not-an-array",
				isError: false,
				timestamp: BASE_TIME + 2000,
			},
			2,
		),
		entry(result("b", [{ type: "image", data: "abc", mimeType: "image/png" }]), 3),
	]);
	// The calls on either side of the image keep their own rows.
	assert.deepEqual(groupShapes(plan), [
		[false, ["a"]],
		[false, ["c"]],
	]);
});

test("a run is timed by its stored messages, not by when their entries were written", () => {
	resetTestConfig();
	// The response took four seconds and its entry landed after the first call had appeared.
	const turn = { ...calls(["a", "b"]), timestamp: BASE_TIME, durationMs: 4000 };
	const stamped = (message: object, written: number): SessionEntry =>
		({ ...entry(message, written), message }) as unknown as SessionEntry;
	const done = (id: string, at: number) => ({ ...result(id), timestamp: BASE_TIME + at });
	const plan = planHistoricalGroups([
		stamped(turn, 4.3),
		stamped(done("a", 5000), 5.2),
		stamped(done("b", 9000), 9.4),
		entry(text("Done.")),
	]);
	assert.deepEqual(plan.groups[0]?.members, [
		{ id: "a", toolName: "read", args: { path: "a.ts" }, startedAt: BASE_TIME + 4000, finishedAt: BASE_TIME + 5000 },
		{ id: "b", toolName: "read", args: { path: "b.ts" }, startedAt: BASE_TIME + 4000, finishedAt: BASE_TIME + 9000 },
	]);
	assert.equal(runSpan(plan.groups[0]?.members ?? []), 5000);
});

test("missing and invalid message times fall back to the caller's clock", () => {
	assert.equal(callsReadyAt({ timestamp: 1000, durationMs: 250 }, 7), 1250);
	// A response saved without a usable duration counts from the start of its request.
	for (const durationMs of [undefined, "250", Number.NaN, Number.POSITIVE_INFINITY]) {
		assert.equal(callsReadyAt({ timestamp: 1000, durationMs }, 7), 1000);
	}
	for (const message of [
		undefined,
		{},
		{ durationMs: 250 },
		{ timestamp: "1000", durationMs: 250 },
		{ timestamp: Number.POSITIVE_INFINITY, durationMs: 250 },
		{ timestamp: Number.NaN, durationMs: 250 },
	]) {
		assert.equal(callsReadyAt(message, 7), 7);
	}
	assert.equal(resultAt({ timestamp: 1000 }, 7), 1000);
	assert.equal(resultAt({ timestamp: "2026-12-12T00:00:01.000Z" }, 7), BASE_TIME + 1000);
	for (const message of [undefined, {}, { timestamp: Number.NaN }, { timestamp: "soon" }]) {
		assert.equal(resultAt(message, 7), 7);
	}
	assert.equal(runSpan([]), 0);
	assert.equal(runSpan([{ startedAt: 5 }, { startedAt: 9 }]), 4);
	assert.equal(
		runSpan([
			{ startedAt: 5, finishedAt: 20 },
			{ startedAt: 9, finishedAt: 12 },
		]),
		15,
	);
});

test("a detached call does not extend the run on either side of it", () => {
	resetTestConfig();
	const plan = planHistoricalGroups([
		entry(calls(["a", "b", "error", "c", "d"]), 2),
		entry(result("a"), 3),
		entry(result("b"), 4),
		entry(result("d"), 7),
		entry(result("c"), 6),
		entry(result("error", [], true), 9),
	]);
	assert.deepEqual(groupShapes(plan), [
		[false, ["a", "b"]],
		[true, ["c", "d"]],
	]);
	assert.deepEqual(
		plan.groups.map((group) => runSpan(group.members)),
		[2000, 5000],
	);
});

import assert from "node:assert/strict";
import { test } from "vitest";

import {
	activeGroup,
	attachMember,
	beginTool,
	closeGroup,
	detachFrom,
	isGroupHead,
	isHiddenMember,
	memberOf,
	noteResult,
	registerGroupingEvents,
	regroupFromTranscript,
	resetGrouping,
	seedHistoricalGroups,
	trackRenderedRow,
} from "../src/grouping.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));

function state(overrides = {}) {
	return {
		hasResult: false,
		isError: false,
		hasImage: false,
		durationMs: undefined,
		executionStarted: false,
		...overrides,
	};
}

function context(overrides = {}) {
	return { expanded: false, invalidate: () => undefined, ...overrides };
}

test("orphaned members and missing repaint callbacks are harmless", async () => {
	resetGrouping();
	const first = beginTool("orphan-a", "read", {});
	const second = beginTool("orphan-b", "read", {});
	trackRenderedRow("missing", undefined);
	first.group.members = [second];
	detachFrom(first);
	first.group = undefined;
	detachFrom(first);
	await tick();
	resetGrouping({ repaint: false });
});

test("event handlers ignore nested calls and reset on transcript failures", async () => {
	resetGrouping();
	const handlers = new Map();
	registerGroupingEvents({ on: (name, handler) => handlers.set(name, handler) });
	handlers.get("tool_execution_start")({ parentToolCallId: "outer", toolCallId: "nested", toolName: "read" });
	assert.equal(memberOf("nested"), undefined);
	handlers.get("tool_execution_start")({ toolCallId: "a", toolName: "read", args: {} });
	handlers.get("tool_execution_start")({ toolCallId: "b", toolName: "read", args: {} });
	assert.ok(activeGroup(memberOf("a")));
	for (const event of ["tool_execution_update", "tool_execution_end"]) {
		handlers.get(event)({ parentToolCallId: "outer", toolCallId: "nested" });
		handlers.get(event)({ toolCallId: "b" });
	}
	await tick();
	regroupFromTranscript({
		buildContextEntries() {
			throw new Error("broken transcript");
		},
	});
	assert.equal(memberOf("a"), undefined);
	handlers.get("session_shutdown")();
});

test("two consecutive exploration calls form a group", () => {
	resetGrouping();
	const first = beginTool("a", "read", { path: "a.ts" });
	assert.ok(first);
	assert.equal(activeGroup(first), undefined);

	const second = beginTool("b", "grep", { pattern: "x" });
	assert.ok(second);
	const group = activeGroup(first);
	assert.ok(group);
	assert.equal(group.members.length, 2);
	assert.equal(isGroupHead(first), true);
	assert.equal(isHiddenMember(second), true);
});

test("a non-group tool closes the run so the next read starts fresh", () => {
	resetGrouping();
	const first = beginTool("a", "read", {});
	beginTool("b", "read", {});
	beginTool("bash", "bash", { command: "echo hi" });
	const third = beginTool("c", "read", {});

	assert.equal(activeGroup(first)?.members.length, 2);
	assert.ok(third?.group);
	assert.notEqual(third.group, first?.group);
});

test("user/custom/assistant text closes the run, tool-result messages do not", () => {
	resetGrouping();
	const handlers = new Map();
	registerGroupingEvents({
		on(event, handler) {
			handlers.set(event, handler);
			return () => undefined;
		},
	});
	beginTool("a", "read", {});
	beginTool("b", "read", {});
	handlers.get("message_start")({ message: { role: "toolResult", content: [{ type: "text", text: "ok" }] } });
	assert.equal(activeGroup(memberOf("a"))?.members.length, 2);

	handlers.get("message_start")({ message: { role: "assistant", content: [{ type: "text", text: "done" }] } });
	assert.equal(memberOf("a")?.group?.closed, true);
	const c = beginTool("c", "read", {});
	assert.notEqual(c?.group, memberOf("a")?.group);
});

test("streaming assistant text closes the run once and tolerates later updates", () => {
	resetGrouping();
	const handlers = new Map();
	registerGroupingEvents({
		on(event, handler) {
			handlers.set(event, handler);
			return () => undefined;
		},
	});
	beginTool("s1", "read", {});
	beginTool("s2", "read", {});

	const message = { role: "assistant", content: [] };
	handlers.get("message_start")({ message });
	handlers.get("message_update")({ message });
	assert.equal(memberOf("s1")?.group?.closed, false, "an empty message must not close the run");

	message.content.push({ type: "text", text: "done" });
	handlers.get("message_update")({ message });
	assert.equal(memberOf("s1")?.group?.closed, true);

	// Repeated updates for the same message are deduplicated by the handler.
	handlers.get("message_update")({ message });
	assert.equal(memberOf("s1")?.group?.closed, true);
	assert.equal(memberOf("s1")?.group?.members.length, 2);
});

test("turn_end does not break a run; a user message still does", () => {
	resetGrouping();
	const handlers = new Map();
	registerGroupingEvents({
		on(event, handler) {
			handlers.set(event, handler);
			return () => undefined;
		},
	});
	beginTool("d", "read", {});
	beginTool("e", "read", {});
	handlers.get("turn_end")?.();
	assert.equal(memberOf("d")?.group?.closed, false);

	const f = beginTool("f", "read", {});
	assert.equal(f?.group, memberOf("d")?.group);
	assert.equal(activeGroup(memberOf("d"))?.members.length, 3);

	handlers.get("message_start")({ message: { role: "user", content: "next turn" } });
	assert.equal(memberOf("d")?.group?.closed, true);
	const g = beginTool("g", "read", {});
	assert.notEqual(g?.group, memberOf("d")?.group);
});

test("a first read stays in the run when four more reads arrive after turn_end", () => {
	resetGrouping();
	const handlers = new Map();
	registerGroupingEvents({
		on(event, handler) {
			handlers.set(event, handler);
			return () => undefined;
		},
	});

	const first = beginTool("r1", "read", { path: "probe.txt" });
	handlers.get("turn_end")?.();
	for (const id of ["r2", "r3", "r4", "r5"]) {
		beginTool(id, "read", { path: "probe.txt" });
		handlers.get("turn_end")?.();
	}

	const group = activeGroup(first);
	assert.ok(group);
	assert.equal(group.members.map((member) => member.id).join(","), "r1,r2,r3,r4,r5");
	assert.equal(isGroupHead(first), true);
	assert.equal(group.closed, false);
});

test("result changes invalidate the group head once", async () => {
	resetGrouping();
	const first = beginTool("a", "read", {});
	const second = beginTool("b", "read", {});
	let invalidations = 0;
	attachMember(first, undefined, state({ hasResult: true }), context({ invalidate: () => invalidations++ }));
	const secondState = state();
	attachMember(second, undefined, secondState, context());
	await tick();
	invalidations = 0;
	secondState.hasResult = true;
	secondState.isError = true;
	noteResult(second, false);
	await tick();
	assert.equal(invalidations, 1);
});

test("an image detaches itself and leaves a single later member standalone", async () => {
	resetGrouping();
	const first = beginTool("a", "read", {});
	const second = beginTool("b", "read", {});
	const third = beginTool("c", "read", {});
	assert.equal(activeGroup(first)?.members.length, 3);
	noteResult(second, true);
	await tick();
	assert.equal(second?.group, undefined);
	assert.equal(third?.group, undefined);
	assert.equal(second?.detached, true);
	assert.equal(activeGroup(first), undefined);
	const next = beginTool("d", "read", {});
	assert.ok(next?.group);
	assert.notEqual(next?.group, first?.group);
});

test("an image result leaves later members grouped when at least two remain", async () => {
	resetGrouping();
	const first = beginTool("a", "read", {});
	const second = beginTool("b", "read", {});
	const third = beginTool("c", "read", {});
	const fourth = beginTool("d", "read", {});
	noteResult(second, true);
	await tick();

	assert.equal(first?.group, undefined);
	assert.equal(second?.group, undefined);
	assert.equal(
		activeGroup(third)
			?.members.map((member) => member.id)
			.join(","),
		"c,d",
	);
	assert.equal(activeGroup(fourth), activeGroup(third));

	const next = beginTool("e", "read", {});
	assert.equal(next?.group, activeGroup(third));
	assert.equal(activeGroup(third)?.members.length, 3);
});

test("a later live group keeps its own start time and closes when results already exist", async () => {
	resetGrouping();
	beginTool("a", "read", {});
	const image = beginTool("b", "read", {});
	const third = beginTool("c", "read", {});
	const fourth = beginTool("d", "read", {});
	assert.ok(third && fourth);
	third.startedAt = 2_000;
	fourth.startedAt = 2_100;
	attachMember(third, undefined, state({ hasResult: true }), context());
	attachMember(fourth, undefined, state({ hasResult: true }), context());

	noteResult(image, true);
	await tick();

	const next = activeGroup(third);
	assert.ok(next);
	assert.equal(next.startedAt, 2_000);
	assert.equal(typeof next.endedAt, "number");
});

test("close preserves the historical group for its head", () => {
	resetGrouping();
	const first = beginTool("a", "read", {});
	beginTool("b", "read", {});
	closeGroup();
	assert.equal(memberOf("a")?.group?.closed, true);
	assert.equal(activeGroup(first)?.members.length, 2);
});

test("grouping handles deduped invalidations, undefined args, detached members, and sparse events", async () => {
	resetGrouping();
	const handlers = new Map();
	registerGroupingEvents({
		on(event, handler) {
			handlers.set(event, handler);
		},
	});

	// Events missing toolCallId or toolName are ignored safely.
	handlers.get("tool_execution_start")?.({});
	handlers.get("tool_execution_update")?.({});
	handlers.get("tool_execution_end")?.({});

	const a = beginTool("a", "read", { path: "a.ts" });
	const b = beginTool("b", "read", { path: "b.ts" });
	const c = beginTool("c", "read", { path: "c.ts" });
	const d = beginTool("d", "read", { path: "d.ts" });
	assert.equal(beginTool("a", "read", undefined), a);

	let bInvalidations = 0;
	let cInvalidations = 0;
	attachMember(a, undefined, state({ hasResult: true }), context({ invalidate: () => {} }));
	attachMember(b, undefined, state(), context({ invalidate: () => bInvalidations++ }));
	attachMember(c, undefined, state(), context({ invalidate: () => cInvalidations++ }));
	attachMember(d, undefined, state(), context({ invalidate: () => {} }));
	closeGroup();

	// Repeated detach on closed group deduplicates scheduled group/member invalidations, and
	// detaching a member out of a group before microtask flush skips stale group member repaints.
	noteResult(b, true);
	noteResult(c, true);
	// Now b is detached: noteResult(b, false) returns early because b.group is undefined.
	noteResult(b, false);
	await tick();
	assert.equal(bInvalidations, 1);
	assert.equal(cInvalidations, 1);

	// Two detaches on the same group in one tick hit scheduledGroups deduplication and skip members that left.
	resetGrouping();
	const m1 = beginTool("m1", "read", {});
	const m2 = beginTool("m2", "read", {});
	const m3 = beginTool("m3", "read", {});
	const m4 = beginTool("m4", "read", {});
	const m5 = beginTool("m5", "read", {});
	const m6 = beginTool("m6", "read", {});
	let m1Repaints = 0;
	let m3Repaints = 0;
	attachMember(m1, undefined, state({ hasResult: true }), context({ invalidate: () => m1Repaints++ }));
	attachMember(m2, undefined, state({ hasResult: true }), context({ invalidate: () => {} }));
	attachMember(m3, undefined, state(), context({ invalidate: () => m3Repaints++ }));
	attachMember(m4, undefined, state(), context({ invalidate: () => {} }));
	attachMember(m5, undefined, state(), context({ invalidate: () => {} }));
	attachMember(m6, undefined, state(), context({ invalidate: () => {} }));
	// First detach trims [m1..m4] (len 4 >= 2) so group stays scheduled; second detach drops m3/m4 out of group.
	// Rebinding via seedHistoricalGroups changes m1.group before the microtask flushes, exercising member.group === group false.
	closeGroup();
	await tick();
	m1Repaints = 0;
	m3Repaints = 0;
	noteResult(m5, true);
	noteResult(m3, true);
	seedHistoricalGroups([], { preserveMembers: true });
	await tick();
	assert.equal(m1Repaints, 0);
	assert.equal(m3Repaints, 1);
});

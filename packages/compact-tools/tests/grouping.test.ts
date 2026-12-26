import assert from "node:assert/strict";
import { test } from "vitest";

import {
	activeGroup,
	activeRun,
	attachMember,
	beginTool,
	closeGroup,
	detachFrom,
	type GroupingEvent,
	type GroupingEventName,
	isGroupHead,
	isHiddenMember,
	memberOf,
	noteResult,
	registerGroupingEvents,
	regroupFromTranscript,
	requestMemberHeadRender,
	resetGrouping,
	seedHistoricalGroups,
	setMemberSuspended,
	trackRenderedRow,
} from "../src/grouping.ts";
import type { ToolRenderContext } from "../src/render/context.ts";
import type { RowState } from "../src/state.ts";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function state(overrides: Partial<RowState> = {}): RowState {
	return {
		hasResult: false,
		isError: false,
		...overrides,
	};
}

function context(overrides: Partial<ToolRenderContext> = {}): ToolRenderContext {
	return {
		cwd: process.cwd(),
		isPartial: false,
		isError: false,
		expanded: false,
		outputPad: 0,
		state: {},
		invalidate: () => undefined,
		...overrides,
	};
}

type GroupingHandler = (event: GroupingEvent, ctx?: { hasUI?: boolean }) => void;

test("orphaned members and missing repaint callbacks are harmless", async () => {
	resetGrouping();
	const first = beginTool("orphan-a", "read", {});
	const second = beginTool("orphan-b", "read", {});
	assert.ok(first?.group && second);
	trackRenderedRow("missing", undefined);
	const group = first.group;
	group.members = [second];
	detachFrom(first);
	// A member its run no longer lists is left alone, and so is the run.
	assert.deepEqual(group.members, [second]);
	assert.equal(first.group, group);
	assert.equal(first.detached, false);
	first.group = undefined;
	detachFrom(first);
	await tick();
	resetGrouping({ repaint: false });
});

test("event handlers ignore nested calls and reset on transcript failures", async () => {
	resetGrouping();
	const handlers = new Map<GroupingEventName, GroupingHandler>();
	registerGroupingEvents({ on: (name, handler) => handlers.set(name, handler) });
	handlers.get("tool_execution_start")?.({ parentToolCallId: "outer", toolCallId: "nested", toolName: "read" });
	assert.equal(memberOf("nested"), undefined);
	handlers.get("tool_execution_start")?.({ toolCallId: "a", toolName: "read", args: {} });
	handlers.get("tool_execution_start")?.({ toolCallId: "b", toolName: "read", args: {} });
	assert.ok(activeGroup(memberOf("a")));
	for (const event of ["tool_execution_update", "tool_execution_end"] as const) {
		handlers.get(event)?.({ parentToolCallId: "outer", toolCallId: "nested" });
		handlers.get(event)?.({ toolCallId: "b" });
	}
	await tick();
	regroupFromTranscript({
		buildContextEntries() {
			throw new Error("broken transcript");
		},
	});
	assert.equal(memberOf("a"), undefined);
	handlers.get("session_shutdown")?.({});
});

test("a hidden member repaints its active head across suspension and rejoin", async () => {
	resetGrouping();
	const first = beginTool("a", "read", {});
	const suspended = beginTool("b", "read", {});
	const head = beginTool("c", "read", {});
	const last = beginTool("d", "read", {});
	let firstPaints = 0;
	let headPaints = 0;
	attachMember(first, undefined, state(), context({ invalidate: () => firstPaints++ }));
	attachMember(head, undefined, state(), context({ invalidate: () => headPaints++ }));
	await tick();
	setMemberSuspended(suspended, true);
	await tick();
	firstPaints = 0;
	headPaints = 0;
	requestMemberHeadRender(last);
	await tick();
	assert.equal(firstPaints, 0);
	assert.equal(headPaints, 1);
	setMemberSuspended(suspended, false);
	await tick();
	firstPaints = 0;
	requestMemberHeadRender(last);
	await tick();
	assert.equal(firstPaints, 1);
	resetGrouping({ repaint: false });
});

test("appending after a suspended member invalidates the active run head", async () => {
	resetGrouping({ repaint: false });
	const first = beginTool("a", "read", {});
	const suspended = beginTool("b", "read", {});
	let firstPaints = 0;
	let activePaints = 0;
	attachMember(first, undefined, state(), context({ invalidate: () => firstPaints++ }));
	setMemberSuspended(suspended, true);
	const active = beginTool("c", "read", {});
	attachMember(active, undefined, state(), context({ invalidate: () => activePaints++ }));
	await tick();
	firstPaints = 0;
	activePaints = 0;
	beginTool("d", "read", {});
	await tick();
	assert.equal(firstPaints, 0);
	assert.equal(activePaints, 1);
	resetGrouping({ repaint: false });
});

test("appending after a suspended member starts a new cached run", () => {
	resetGrouping({ repaint: false });
	const first = beginTool("a", "read", {});
	const suspended = beginTool("b", "read", {});
	setMemberSuspended(suspended, true);
	assert.deepEqual(activeRun(undefined), []);
	assert.deepEqual(activeRun(suspended), []);
	assert.equal(activeGroup(first), undefined);
	const next = beginTool("c", "read", {});
	assert.equal(activeGroup(next), undefined);
	const last = beginTool("d", "read", {});
	assert.equal(activeGroup(next), activeGroup(last));
	assert.ok(activeGroup(last));
	resetGrouping({ repaint: false });
});

test("active membership stays fast as a long run grows", () => {
	resetGrouping({ repaint: false });
	const started = performance.now();
	for (let index = 0; index < 8000; index++) {
		const member = beginTool(`long-${index}`, "read", {});
		if (index > 0) assert.ok(activeGroup(member));
	}
	assert.ok(performance.now() - started < 5000);
	resetGrouping({ repaint: false });
});

test("two consecutive compact calls form a group", () => {
	resetGrouping();
	const first = beginTool("a", "read", { path: "a.ts" });
	assert.ok(first);
	assert.equal(activeGroup(first), undefined);

	const second = beginTool("b", "bash", { command: "echo hi" });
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
	beginTool("question-1", "plan_mode_question", {});
	const third = beginTool("c", "read", {});

	assert.equal(activeGroup(first)?.members.length, 2);
	assert.ok(third?.group);
	assert.notEqual(third.group, first?.group);
});

test("user/custom/assistant text closes the run, tool-result messages do not", () => {
	resetGrouping();
	const handlers = new Map<GroupingEventName, GroupingHandler>();
	registerGroupingEvents({
		on(event, handler) {
			handlers.set(event, handler);
			return () => undefined;
		},
	});
	beginTool("a", "read", {});
	beginTool("b", "read", {});
	handlers.get("message_start")?.({ message: { role: "toolResult", content: [{ type: "text", text: "ok" }] } });
	assert.equal(activeGroup(memberOf("a"))?.members.length, 2);

	handlers.get("message_start")?.({ message: { role: "assistant", content: [{ type: "text", text: "done" }] } });
	assert.equal(memberOf("a")?.group?.closed, true);
	const c = beginTool("c", "read", {});
	assert.notEqual(c?.group, memberOf("a")?.group);
});

test("assistant prose and visible custom messages break once, hidden messages pass through", () => {
	resetGrouping();
	const handlers = new Map<GroupingEventName, GroupingHandler>();
	registerGroupingEvents({ on: (name, handler) => handlers.set(name, handler) });
	const start = (message: unknown) => handlers.get("message_start")?.({ message });
	const update = (content: unknown) => handlers.get("message_update")?.({ message: { role: "assistant", content } });
	const a = beginTool("a", "read", {});
	start({ role: "custom", display: false });
	assert.equal(beginTool("b", "read", {})?.group, activeGroup(a));
	start({ role: "custom", display: true });
	assert.equal(a?.group?.closed, true);

	const call = { type: "toolCall", id: "c", name: "read", arguments: {} };
	start({ role: "assistant", content: [] });
	update([call]);
	update([call, { type: "text", text: "Late text" }]);
	const c = beginTool("c", "read", {});
	assert.equal(beginTool("d", "read", {})?.group, activeGroup(c));
	start({ role: "assistant", content: "Next" });
	const e = beginTool("e", "read", {});
	update("Next sentence.");
	assert.equal(c?.group?.closed, true);
	assert.equal(beginTool("f", "read", {})?.group, activeGroup(e));
});

test("streaming assistant text closes the run once and tolerates later updates", () => {
	resetGrouping();
	const handlers = new Map<GroupingEventName, GroupingHandler>();
	registerGroupingEvents({
		on(event, handler) {
			handlers.set(event, handler);
			return () => undefined;
		},
	});
	beginTool("s1", "read", {});
	beginTool("s2", "read", {});

	const message: { role: string; content: { type: string; text: string }[] } = { role: "assistant", content: [] };
	handlers.get("message_start")?.({ message });
	handlers.get("message_update")?.({ message });
	assert.equal(memberOf("s1")?.group?.closed, false, "an empty message must not close the run");

	message.content.push({ type: "text", text: "done" });
	handlers.get("message_update")?.({ message });
	assert.equal(memberOf("s1")?.group?.closed, true);

	// Repeated updates for the same message are deduplicated by the handler.
	handlers.get("message_update")?.({ message });
	assert.equal(memberOf("s1")?.group?.closed, true);
	assert.equal(memberOf("s1")?.group?.members.length, 2);
});

test("consecutive calls across turns stay grouped until a user message arrives", () => {
	resetGrouping();
	const handlers = new Map<GroupingEventName, GroupingHandler>();
	registerGroupingEvents({
		on(event, handler) {
			handlers.set(event, handler);
			return () => undefined;
		},
	});
	beginTool("d", "read", {});
	beginTool("e", "read", {});
	assert.equal(memberOf("d")?.group?.closed, false);

	const f = beginTool("f", "read", {});
	assert.equal(f?.group, memberOf("d")?.group);
	assert.equal(activeGroup(memberOf("d"))?.members.length, 3);

	handlers.get("message_start")?.({ message: { role: "user", content: "next turn" } });
	assert.equal(memberOf("d")?.group?.closed, true);
	const g = beginTool("g", "read", {});
	assert.notEqual(g?.group, memberOf("d")?.group);
});

test("a first read stays in the run when four more reads arrive", () => {
	resetGrouping();
	const first = beginTool("r1", "read", { path: "probe.txt" });
	for (const id of ["r2", "r3", "r4", "r5"]) {
		beginTool(id, "read", { path: "probe.txt" });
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
	noteResult(second, false);
	await tick();
	assert.equal(invalidations, 1);
});

test("a failed result stays in its run, and one that only its own row can show leaves it", async () => {
	resetGrouping();
	const first = beginTool("a", "read", {});
	beginTool("b", "read", {});
	const third = beginTool("c", "bash", {});
	const fourth = beginTool("d", "read", {});
	const fifth = beginTool("e", "read", {});
	assert.ok(third);
	third.state = { hasResult: true, isError: true };
	noteResult(third, false);
	await tick();
	assert.equal(activeGroup(first)?.members.length, 5);
	assert.equal(third.detached, false);
	assert.ok(third.finishedAt, "a failure ends the call");

	noteResult(third, false, true);
	await tick();
	assert.equal(third.group, undefined);
	assert.equal(third.detached, true);
	assert.deepEqual(
		activeGroup(first)?.members.map((member) => member.id),
		["a", "b"],
	);
	assert.deepEqual(
		activeGroup(fourth)?.members.map((member) => member.id),
		["d", "e"],
	);
	assert.equal(activeGroup(fifth), activeGroup(fourth));
});

test("one call after an image paints alone until the next call joins it", async () => {
	resetGrouping();
	const first = beginTool("a", "read", {});
	const second = beginTool("b", "read", {});
	const third = beginTool("c", "read", {});
	assert.equal(activeGroup(first)?.members.length, 3);
	noteResult(second, true);
	await tick();
	assert.equal(second?.group, undefined);
	assert.equal(second?.detached, true);
	assert.equal(third?.detached, false);
	assert.equal(activeGroup(third), undefined);
	assert.equal(isHiddenMember(third), false);
	assert.equal(activeGroup(first), undefined);
	const next = beginTool("d", "read", {});
	assert.ok(isGroupHead(third));
	assert.ok(isHiddenMember(next));
	assert.deepEqual(
		activeGroup(next)?.members.map((member) => member.id),
		["c", "d"],
	);
	assert.equal(activeGroup(first), undefined);
});

test("a call that leaves late cannot reopen an earlier run across a visible boundary", async () => {
	resetGrouping();
	const leaving = beginTool("a", "read", {});
	const last = beginTool("b", "read", {});
	closeGroup();
	const next = beginTool("c", "read", {});
	noteResult(leaving, false, true);
	const tail = beginTool("d", "read", {});
	await tick();

	assert.equal(activeGroup(leaving), undefined);
	assert.equal(activeGroup(last), undefined);
	assert.equal(last?.group?.closed, true);
	assert.ok(isGroupHead(next));
	assert.deepEqual(
		activeGroup(tail)?.members.map((member) => member.id),
		["c", "d"],
	);
});

test("an image result leaves later members grouped when at least two remain", async () => {
	resetGrouping();
	const first = beginTool("a", "read", {});
	const second = beginTool("b", "read", {});
	const third = beginTool("c", "read", {});
	const fourth = beginTool("d", "read", {});
	noteResult(second, true);
	await tick();

	// The call before the image keeps a row of its own in a closed run of one.
	assert.equal(activeGroup(first), undefined);
	assert.deepEqual([first?.group?.members.length, first?.group?.closed, first?.detached], [1, true, false]);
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

test("a later live group keeps the times of its own calls", async () => {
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
	assert.deepEqual(
		next.members.map((member) => member.startedAt),
		[2_000, 2_100],
	);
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
	const handlers = new Map<GroupingEventName, GroupingHandler>();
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

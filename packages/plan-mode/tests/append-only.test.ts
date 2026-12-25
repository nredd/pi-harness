/** What a request held stays in it: nothing that was sent is taken out or moved later (#2026). */
import assert from "node:assert/strict";
import { test } from "vitest";
import { buildDeclineContract, DECLINE_CONTRACT_MESSAGE_TYPE, declineSaid } from "../src/decline-contract.ts";
import { PLAN_CLEARED_MESSAGE } from "../src/message-transform.ts";
import planMode from "../src/plan-mode.ts";
import { replaySentContext, SENT_CONTEXT_ENTRY_TYPE, sentContext } from "../src/sent-context.ts";
import type { ImplementationPlanRetention } from "../src/settings.ts";
import { createPlanContext, createPlanPi } from "./fixtures/support.ts";

const PLAN = "# Retained plan\n\n1. Keep the complete handoff.";
const CONTEXT_TYPE = "plan-mode-implementation-context";

type Message = Record<string, unknown>;

async function start(retention: ImplementationPlanRetention) {
	const mock = createPlanPi({ activeTools: ["read", "edit"] });
	planMode(mock.pi, {
		readSettings: async () => ({
			kind: "loaded" as const,
			settings: { thinkingLevel: "inherit" as const, implementationPlanRetention: retention },
		}),
	});
	// The session keeps what the extension appends, so a reload finds it on the branch again.
	const branch = () => mock.entries.map((entry) => ({ type: "custom", ...entry }));
	const context = createPlanContext({
		sessionManager: { getBranch: branch, getEntries: branch, getSessionId: () => "session" },
	});
	await mock.handlers.get("session_start")?.[0]?.({}, context.ctx);
	const plan = (args: string) => mock.commands.get("plan")?.handler(args, context.ctx);
	const complete = () => run("plan_mode_complete", { plan: PLAN });
	const request = async (messages: Message[]): Promise<Message[]> => {
		const hook = mock.handlers.get("context_with_system")?.[0];
		assert.ok(hook);
		return ((await hook({ messages }, context.ctx)) as { messages: Message[] }).messages;
	};
	const settle = (event: { aborted?: boolean } = {}) => mock.handlers.get("agent_settled")?.[0]?.(event, context.ctx);
	const run = async (name: string, params: object) => {
		const tool = [...mock.tools.values()].find((candidate) => candidate.name === name);
		assert.ok(tool);
		await (tool.execute as (...args: unknown[]) => Promise<unknown>)(name, params, undefined, undefined, context.ctx);
	};
	/** The `/plan auto` hand-off, as the session holds it. */
	const handoffMessage = (): Message => ({
		...(mock.sentMessages.at(-1)?.message as object),
		role: "custom",
		timestamp: 1,
	});
	const implement = async () => {
		await plan("start");
		await complete();
		await plan("implement");
		return { role: "user", content: mock.sentUserMessages.at(-1)?.content, timestamp: 10 };
	};
	return { mock, context, plan, complete, request, settle, implement, run, handoffMessage };
}

/** A planning turn and what older hand-offs and proposals leave in a history. */
const planning: Message[] = [
	{ role: "user", content: "Plan it", timestamp: 1 },
	{
		role: "assistant",
		content: [
			{ type: "text", text: "<proposed_plan>\n# Older\n</proposed_plan>" },
			{ type: "toolCall", id: "call", name: "plan_mode_complete", arguments: { plan: PLAN } },
		],
		timestamp: 2,
	},
	{
		role: "toolResult",
		toolCallId: "call",
		toolName: "plan_mode_complete",
		content: [{ type: "text", text: `**Proposed Plan**\n\n${PLAN}` }],
		timestamp: 3,
	},
];

/** Each request starts with the previous one. */
const assertStartsWith = (next: Message[], previous: Message[]) =>
	assert.deepEqual(next.slice(0, previous.length), previous);
const contexts = (messages: Message[]) => messages.filter((message) => message.customType === CONTEXT_TYPE);

for (const retention of ["clear-on-start", "clear-after-first-run", "keep"] as const)
	test(`${retention} keeps what was sent after the run, on /plan exit and in Plan mode again`, async () => {
		const session = await start(retention);
		const handoff = await session.implement();
		let history = [...planning, handoff];
		let previous = await session.request(history);
		for (const message of history) assert.ok(previous.includes(message));
		assert.equal(contexts(previous).length, 0);

		const step = async (content: string, timestamp: number) => {
			history = [...history, { role: "user", content, timestamp }];
			const next = await session.request(history);
			// A contract of the new mode is part of the session, so here only the order of what was sent counts.
			assertStartsWith(
				next.filter((message) => history.includes(message)),
				previous.filter((message) => history.includes(message)),
			);
			for (const message of history) assert.ok(next.includes(message), JSON.stringify(message));
			previous = next;
		};
		await session.settle();
		await step("Follow up", 11);
		await session.plan("exit");
		await step("After exit", 12);
		await session.plan("start");
		await step("Plan again", 13);
		assert.equal(contexts(previous).length, 0);
	});

test("the plan put back during the first run stays in its place, until the next compaction", async () => {
	const session = await start("clear-after-first-run");
	// The run has had the hand-off, and compacts in the middle of the work.
	await session.request([await session.implement()]);
	const summary = { role: "compactionSummary", summary: "lossy", timestamp: 20 };
	const kept = { role: "assistant", content: "Working.", timestamp: 19 };
	const first = await session.request([summary, kept]);
	assert.equal(contexts(first).length, 1);
	await session.settle();

	const follow = { role: "user", content: "Follow up", timestamp: 22 };
	const second = await session.request([summary, kept, follow]);
	assertStartsWith(second, first);
	assert.equal(second.at(-1), follow);
	// Recorded once, however often it's sent again.
	const recorded = () => session.mock.entries.filter((entry) => entry.customType === SENT_CONTEXT_ENTRY_TYPE);
	const count = recorded().length;
	await session.request([summary, kept, follow]);
	assert.equal(recorded().length, count);

	// A later compaction rewrites the history anyway, and the guarantee is over.
	const later = await session.request([{ ...summary, timestamp: 30 }, follow]);
	assert.equal(contexts(later).length, 0);
});

test("keep puts the plan back after each compaction until /plan exit, and takes nothing back", async () => {
	const session = await start("keep");
	await session.implement();
	const summary = { role: "compactionSummary", summary: "lossy", timestamp: 20 };
	const first = await session.request([summary]);
	await session.settle();
	const again = await session.request([{ ...summary, timestamp: 30 }]);
	assert.equal(contexts(again).length, 1);
	await session.plan("exit");
	assert.deepEqual(contexts(await session.request([{ ...summary, timestamp: 30 }])), contexts(again));
	assert.equal(contexts(await session.request([{ ...summary, timestamp: 40 }])).length, 0);
	assert.equal(contexts(first).length, 1);
});

test("the contract put back after a compaction stays when Plan mode starts again", async () => {
	const session = await start("clear-on-start");
	await session.implement();
	const summary = { role: "compactionSummary", summary: "lossy", timestamp: 20 };
	const first = await session.request([summary]);
	await session.plan("start");
	const contract = { ...(session.mock.sentMessages.at(-1) as object), role: "custom", timestamp: 21 } as Message;
	assertStartsWith(await session.request([summary, contract]), first);
});

test("a decline contract stays where it was first sent", async () => {
	const session = await start("clear-after-first-run");
	await session.plan("start");
	await session.complete();
	await session.settle();
	await session.mock.handlers.get("input")?.[0]?.({ text: "why?", source: "interactive" }, session.context.ctx);
	const declined = (messages: Message[]) =>
		messages.filter((message) => message.customType === DECLINE_CONTRACT_MESSAGE_TYPE);
	const history = [...planning, { role: "user", content: "why?", timestamp: 4 }];
	const first = await session.request(history);
	assert.equal(declined(first).length, 1);
	const second = await session.request([...history, { role: "assistant", content: "Because.", timestamp: 5 }]);
	assertStartsWith(second, first);
	assert.equal(declined(second).length, 1);
	// Also once the gate is lifted.
	await session.plan("finalize");
	const third = await session.request([...history, { role: "assistant", content: "Because.", timestamp: 5 }]);
	assertStartsWith(third, first);
});

test("messages that only older versions saved are left out of every request", async () => {
	const session = await start("keep");
	const legacy = ["plan-mode-context", "proposed-plan"].map((customType) => ({
		role: "custom",
		customType,
		content: "# Old",
		timestamp: 1,
	}));
	const user = { role: "user", content: "Go on", timestamp: 2 };
	for (const enter of [false, true]) {
		if (enter) await session.plan("start");
		const messages = await session.request([...legacy, user]);
		assert.equal(JSON.stringify(messages).includes("# Old"), false);
	}
});

test("a remembered message without its place is left out", () => {
	const entry = { type: "custom", customType: SENT_CONTEXT_ENTRY_TYPE };
	const record = { summary: "", after: ["a message that another extension removed"], message: { role: "custom" } };
	// Data that isn't a record, such as an older or damaged entry holds, is not put into a request.
	const damaged = [{ summary: "", after: [] }, { after: [], message: {} }, { summary: "", message: {} }, "text"];
	damaged.push({ summary: "", after: [1] as never, message: {} });
	const sent = sentContext([
		entry,
		...damaged.map((data) => ({ ...entry, data })),
		{ ...entry, data: record },
		{ type: "message" },
	]);
	assert.deepEqual(sent, [record]);
	const messages = [{ role: "user", content: "Go on" }];
	assert.deepEqual(replaySentContext(messages, sent), messages);
});

test("a decline is found in a history without a mode contract", () => {
	assert.equal(declineSaid([{ role: "custom", content: buildDeclineContract(1) }], 1), true);
	assert.equal(declineSaid([{ role: "custom", content: buildDeclineContract(1) }], 2), false);
});

test("an added message keeps its place when Pi gives a custom message before it another timestamp", async () => {
	const session = await start("clear-after-first-run");
	await session.plan("start");
	await session.complete();
	await session.settle();
	await session.mock.handlers.get("input")?.[0]?.({ text: "why?", source: "interactive" }, session.context.ctx);
	// The live message of a run that a custom message started has another time than the one the session stores.
	const wake = { role: "custom", customType: "subagent-notification", content: "Done.", timestamp: 1 };
	const first = await session.request([...planning, wake, wake]);
	const stored = { ...wake, timestamp: 2 };
	const reply = { role: "assistant", content: "Noted.", timestamp: 3 };
	const second = await session.request([...planning, stored, stored, reply]);
	assert.deepEqual(
		second.map((message) => message.customType),
		[...first.map((message) => message.customType), undefined],
	);
});

for (const retention of ["clear-on-start", "clear-after-first-run"] as const)
	test(`the /plan auto hand-off shows its plan under ${retention}, and a retry keeps its text`, async () => {
		const session = await start(retention);
		await session.plan("auto");
		await session.run("exit_plan_mode", { plan: PLAN });
		const handoff = session.handoffMessage();
		const first = await session.request([handoff]);
		assert.equal(contexts(first).length, 0);
		// Pi retries a failed request with the same history, which the hand-off still ends.
		assert.deepEqual(await session.request([handoff]), first);
		// A run settles while background workers go on, so the plan is still guaranteed while it executes.
		await session.settle();
		const summary = { role: "compactionSummary", summary: "lossy", timestamp: 20 };
		assert.equal(contexts(await session.request([summary])).length, retention === "clear-on-start" ? 0 : 1);
		// Once all steps are done it isn't.
		session.mock.bus.emit("pi-harness:steps:v1:changed", { steps: [{ status: "done" }] });
		assert.equal(contexts(await session.request([{ ...summary, timestamp: 30 }])).length, 0);
	});

test("/plan exit tells the model that a guaranteed plan is cleared, after what it was sent", async () => {
	const session = await start("keep");
	await session.implement();
	await session.plan("exit");
	const notice = session.mock.sentMessages.at(-1)?.message;
	assert.equal(notice?.customType, "plan-mode-plan-cleared");
	assert.match(String(notice?.content), /no longer applies\. Don't carry it out/u);
	// Without a guaranteed plan there is nothing to take back.
	const history = await start("clear-on-start");
	await history.implement();
	const sent = history.mock.sentMessages.length;
	await history.plan("exit");
	assert.equal(history.mock.sentMessages.length, sent);
});

test("a plan put back after a message that one request alone held keeps a place before what followed", async () => {
	const session = await start("clear-after-first-run");
	await session.request([await session.implement()]);
	const summary = { role: "compactionSummary", summary: "lossy", timestamp: 20 };
	const kept = { role: "assistant", content: "Working.", timestamp: 19 };
	// As `todo` adds after a compaction, to this request only.
	const reminder = { role: "custom", customType: "todo-reminder", content: "Open steps.", timestamp: 22 };
	const first = await session.request([summary, kept, reminder]);
	await session.settle();
	const follow = { role: "user", content: "Follow up", timestamp: 23 };
	const second = await session.request([summary, kept, follow]);
	assert.deepEqual(second, [...first.filter((message) => message !== reminder), follow]);
});

for (const way of ["start", "a prompt"])
	test(`Plan mode again by /plan ${way} tells the model that the guaranteed plan no longer applies`, async () => {
		const session = await start("keep");
		await session.implement();
		await session.plan(way === "start" ? "start" : "design a replacement");
		const notices = session.mock.sentMessages.filter(({ message }) => message.customType === "plan-mode-plan-cleared");
		assert.equal(notices.length, 1);
		await session.plan("exit");
		assert.equal(
			session.mock.sentMessages.filter(({ message }) => message.customType === "plan-mode-plan-cleared").length,
			1,
		);
	});

for (const [retention, way] of [
	["keep", "exit"],
	["keep", "save"],
	["clear-after-first-run", "exit"],
	["clear-on-start", "exit"],
] as const)
	test(`the plan under an /plan auto review is guaranteed under ${retention} until /plan ${way}`, async () => {
		const session = await start(retention);
		const guaranteed = retention !== "clear-on-start";
		const notices = () =>
			session.mock.sentMessages.filter(({ message }) => message.customType === PLAN_CLEARED_MESSAGE.customType).length;
		await session.plan("auto");
		await session.run("exit_plan_mode", { plan: PLAN });
		// The request with the hand-off, and the settled run that would end a first-run guarantee elsewhere.
		await session.request([session.handoffMessage()]);
		await session.run("request_plan_review", { reason: "synthetic", summary: "synthetic" });
		await session.settle();
		assert.equal(notices(), 0);
		// Also after a reload in the middle of the review, and a compaction there.
		await session.mock.handlers.get("session_start")?.[0]?.({ reason: "reload" }, session.context.ctx);
		const summary = { role: "compactionSummary", summary: "lossy", timestamp: 20 };
		assert.equal(contexts(await session.request([summary])).length, guaranteed ? 1 : 0);
		if (way === "save") await session.run("plan_mode_complete", { plan: "# Revised" });
		await session.plan(way);
		if (way === "exit" && guaranteed)
			assert.equal(
				session.context.notifications.at(-1)?.message,
				"Plan mode disabled. Active implementation plan cleared.",
			);
		assert.equal(notices(), guaranteed ? 1 : 0);
		// A later workflow has nothing to take back.
		await session.plan(way === "save" ? "exit" : "start");
		await session.plan("exit");
		assert.equal(notices(), guaranteed ? 1 : 0);
	});

for (const how of ["aborted", "failed"] as const)
	test(`a first run that ${how} leaves the plan guaranteed until a run finishes`, async () => {
		const session = await start("clear-after-first-run");
		await session.request([await session.implement()]);
		if (how === "failed") {
			const reply = { role: "assistant", content: [], stopReason: "error" };
			session.mock.entries.push({ type: "message", message: reply } as never);
		}
		await session.settle({ aborted: how === "aborted" });
		const summary = { role: "compactionSummary", summary: "lossy", timestamp: 20 };
		assert.equal(contexts(await session.request([summary])).length, 1);
		await session.plan("exit");
		assert.equal(session.mock.sentMessages.at(-1)?.message.customType, PLAN_CLEARED_MESSAGE.customType);
	});

test("a plan put back goes right behind the summary, and to the end without one", async () => {
	const session = await start("keep");
	await session.implement();
	const stop = { role: "user", content: "Stop, only explain.", timestamp: 22 };
	const kept = { role: "assistant", content: "Working.", timestamp: 19 };
	const summary = { role: "compactionSummary", summary: "lossy", timestamp: 20 };
	const compacted = await session.request([summary, kept, stop]);
	assert.equal(compacted.at(-1), stop);
	assert.equal(contexts(compacted.slice(0, compacted.indexOf(kept))).length, 1);
	// A compaction can keep an older branch summary and what was answered since that one.
	const branch = { role: "branchSummary", summary: "other branch", timestamp: 10 };
	const both = await session.request([{ ...summary, timestamp: 30 }, branch, kept, stop]);
	assert.equal(both.at(-1), stop);
	assert.equal(contexts(both.slice(0, both.indexOf(kept))).length, 1);
	const plain = await session.request([kept, stop]);
	assert.equal(plain.at(-1)?.customType, CONTEXT_TYPE);
});

test("a plan missing from a history the model has answered since its compaction goes to the end", async () => {
	const session = await start("keep");
	await session.plan("auto");
	const summary = { role: "compactionSummary", summary: "older work", timestamp: 20 };
	const history = [
		summary,
		{ role: "user", content: "Plan it", timestamp: 21 },
		{ role: "assistant", content: "Looked around.", timestamp: 22 },
		{ role: "user", content: "One more thing", timestamp: 23 },
	];
	const first = await session.request(history);
	await session.run("exit_plan_mode", { plan: PLAN });
	// A steer queued before the call is delivered first, one at a time, so the hand-off isn't in yet.
	const steer = { role: "user", content: "And this", timestamp: 24 };
	const second = await session.request([...history, steer]);
	assert.equal(second.at(-1)?.customType, CONTEXT_TYPE);
	assertStartsWith(
		second.filter((message) => history.includes(message as never)),
		first.filter((message) => history.includes(message as never)),
	);
});

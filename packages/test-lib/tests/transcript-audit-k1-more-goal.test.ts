import { join } from "node:path";
import { type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { FakeClock } from "../src/clock.ts";
import { nextEvent } from "../src/faux.ts";
import { fauxAssistantMessage } from "../src/harness.ts";
import { createInteractiveHarness } from "../src/interactive.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";
import {
	kit,
	QUESTION,
	readSession,
	rpcAgentEnd,
	runHeadless,
	runRpc,
	spyStderr,
} from "./transcript-audit-k1-support.ts";

test("goal syncUi, commit, settle nudge (display:false), reload restore and tool activation", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-k1-goal-nudge-", onTestFinished);
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [kit(root, ["goal"], { clock })],
	});
	const errSpy = spyStderr();
	try {
		// Before goal starts, goal_update is NOT active
		expect(host.harness.session.getActiveToolNames()).not.toContain("goal_update");

		const contexts: string[] = [];
		host.harness.setResponses([
			(ctx) => {
				contexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage("goal-turn-1");
			},
			(ctx) => {
				contexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage("goal-turn-2");
			},
		]);

		// Start goal with 2-turn budget -> kicks off user message -> turn 1 settles -> agent_before_settle nudges (display:false) -> turn 2 hits budget stop
		await host.submit("/goal synthetic-objective --turns 2");
		await host.harness.session.waitForIdle();
		await host.settle();

		// Kickoff ran and settle nudge triggered turn 2
		expect(contexts.length).toBe(2);
		expect(contexts[0]).toContain("synthetic-objective");
		// Settle nudge delivered to turn 2 context
		expect(contexts[1]).toContain("Not complete yet: synthetic-objective");
		// Settle nudge is display:false -> hidden from TUI viewport
		expect(host.viewport().join("\n")).not.toContain("Not complete yet: synthetic-objective");
		// JSONL has both custom state snapshot (session-kit:goal) and custom_message nudge (display:false)
		const jsonl = readSession(manager);
		expect(jsonl).toContain('"customType":"session-kit:goal"');
		expect(jsonl).toContain('"customType":"session-kit:goal-nudge"');
		expect(jsonl).toContain('"display":false');
		// Budget stop warning painted in viewport, notify text NOT persisted (reason is only in session-kit:goal custom entry)
		expect(host.viewport().join("\n")).toContain("goal stopped: turns budget exhausted");
		expect(jsonl).not.toContain("goal stopped:");
		// After budget stop, goal_update is deactivated
		expect(host.harness.session.getActiveToolNames()).not.toContain("goal_update");

		// Custom state entry and budget warning are NOT sent to next provider request
		let afterBudget = "";
		host.harness.setResponses([
			(ctx) => {
				afterBudget = JSON.stringify(ctx);
				return fauxAssistantMessage("after-budget");
			},
		]);
		await host.submit(QUESTION);
		expect(afterBudget).not.toContain("turns budget exhausted");
		expect(afterBudget).not.toContain("goal stopped:");

		// Reload preserves custom_message nudge in session.messages
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).toContain("Not complete yet: synthetic-objective");
		expect(errSpy.stderr).toBe("");
	} finally {
		errSpy.restore();
		await host.dispose();
	}
});

test("goal delayed subagent wake fires sendUserMessage after WAKE_MS when subagent completes", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-k1-goal-wake-", onTestFinished);
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	let bus: ExtensionAPI["events"] | undefined;
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			kit(root, ["goal"], { clock }),
			(pi) => {
				bus = pi.events;
			},
		],
		allowedToolNames: ["goal_update"],
	});
	const errSpy = spyStderr();
	try {
		// Mark a background subagent running before kickoff settles -> settle nudge is suppressed (skippedForAgents = true)
		bus?.emit("subagents:started", { id: "bg-1", isBackground: true });
		const contexts: string[] = [];
		host.harness.setResponses([
			(ctx) => {
				contexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage("waiting-on-subagent");
			},
			(ctx) => {
				contexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage("woke-after-subagent");
			},
		]);

		await host.submit("/goal synthetic-wake-obj --turns 2");
		await host.harness.session.waitForIdle();
		await host.settle();
		// Only 1 turn ran because subagent suppressed settle nudge, and status chip is active in viewport
		expect(contexts.length).toBe(1);
		expect(host.harness.session.getActiveToolNames()).toContain("goal_update");
		expect(host.viewport().join("\n")).toContain("goal 1/2");

		// Subagent finishes -> arms WAKE_MS (4000ms) delayed wake timer
		bus?.emit("subagents:completed", { id: "bg-1" });
		const settled = nextEvent(host.harness, "agent_settled");
		clock.advance(4_000);
		await settled;
		await host.settle();

		expect(contexts.length).toBe(2);
		expect(contexts[1]).toContain("Not complete yet: synthetic-wake-obj");
		expect(readSession(manager)).toContain("Not complete yet: synthetic-wake-obj");
		expect(errSpy.stderr).toBe("");
	} finally {
		errSpy.restore();
		await host.dispose();
	}
});

test("goal kickoff fires immediately in RPC and defers in print text and print JSON", async ({ onTestFinished }) => {
	// Print text: /goal sets state and defers kickoff (no extra kickoff turn before QUESTION)
	const rootText = makeTestTempDir("audit-k1-goal-text-", onTestFinished);
	const textRes = await runHeadless("text", {
		root: rootText,
		factories: [kit(rootText, ["goal"], { clock: new FakeClock() })],
		commands: ["/goal synthetic-print-obj --turns 1", QUESTION],
	});
	expect(textRes.code).toBe(0);
	expect(textRes.requests.length).toBe(1);
	expect(textRes.requests[0]).toContain(QUESTION);
	expect(textRes.stderr).toBe("");
	expect(textRes.persisted).toContain('"customType":"session-kit:goal"');

	// Print JSON: /goal sets state and defers kickoff
	const rootJson = makeTestTempDir("audit-k1-goal-json-", onTestFinished);
	const jsonRes = await runHeadless("json", {
		root: rootJson,
		factories: [kit(rootJson, ["goal"], { clock: new FakeClock() })],
		commands: ["/goal synthetic-json-obj --turns 1", QUESTION],
	});
	expect(jsonRes.code).toBe(0);
	expect(jsonRes.requests.length).toBe(1);
	expect(jsonRes.stderr).toBe("");
	expect(jsonRes.persisted).toContain('"customType":"session-kit:goal"');

	// Stock RPC: /goal immediately kicks off a user message turn
	const rootRpc = makeTestTempDir("audit-k1-goal-rpc-", onTestFinished);
	const rpcRes = await runRpc({
		root: rootRpc,
		factories: [kit(rootRpc, ["goal"], { clock: new FakeClock() })],
		commands: [{ message: "/goal synthetic-rpc-obj --turns 1", settled: rpcAgentEnd(1) }],
	});
	expect(rpcRes.stderr).toBe("");
	expect(rpcRes.requests.length).toBeGreaterThanOrEqual(1);
	expect(rpcRes.requests[0]).toContain("synthetic-rpc-obj");
	expect(rpcRes.persisted).toContain('"customType":"session-kit:goal"');
});

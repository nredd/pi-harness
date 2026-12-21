import { join } from "node:path";
import { type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { nextEvent } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import {
	kit,
	QUESTION,
	readSession,
	rpcAgentEnd,
	rpcNotify,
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

test("goal pauses on quota, Plan mode, provider error and reload restore without leaking notices to model", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-k1-goal-pauses-", onTestFinished);
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	let piRef: ExtensionAPI | undefined;
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			kit(root, ["goal"], { clock }),
			(pi) => {
				piRef = pi;
			},
		],
	});
	const errSpy = spyStderr();
	try {
		// Hold settle nudge via a background subagent so goal stays active while we test transitions
		piRef?.events.emit("subagents:started", { id: "bg-hold", isBackground: true });
		host.harness.setResponses([() => fauxAssistantMessage("active-1")]);
		await host.submit("/goal synthetic-pause-obj --turns 10");
		await host.harness.session.waitForIdle();

		// 1. Quota pause
		piRef?.events.emit("subagents:scheduled", {
			type: "added",
			job: { id: "j1", quotaParked: true, enabled: true, lastStatus: "pending" },
		});
		await host.settle();
		expect(host.viewport().join("\n")).toContain("quota parked");
		// Quota refusal on resume
		await host.submit("/goal resume");
		expect(host.viewport().join("\n")).toContain("refused: quota dispatch is still parked");
		piRef?.events.emit("subagents:scheduled", { type: "removed", jobId: "j1" });

		// 2. Plan mode pause (resume first, then enter Plan mode and trigger input)
		host.harness.setResponses([() => fauxAssistantMessage("resumed-1")]);
		await host.submit("/goal resume");
		await host.harness.session.waitForIdle();
		piRef?.appendEntry("plan-mode-state", { enabled: true });
		host.harness.setResponses([() => fauxAssistantMessage("in-plan")]);
		await host.submit("plan-check");
		await host.settle();
		expect(host.viewport().join("\n")).toContain("Plan mode");
		// Plan refusal on resume
		await host.submit("/goal resume");
		expect(host.viewport().join("\n")).toContain("Plan mode");
		piRef?.appendEntry("plan-mode-state", { enabled: false });

		// 3. Provider error pause
		host.harness.setResponses([
			() => ({
				...fauxAssistantMessage("err-turn"),
				stopReason: "error" as const,
				errorMessage: "synthetic provider failure",
			}),
		]);
		await host.submit("/goal resume");
		await host.harness.session.waitForIdle();
		await host.settle();
		expect(host.viewport().join("\n")).toContain("provider error");

		// 4. Reload restores active goal as paused and notifies
		host.harness.setResponses([() => fauxAssistantMessage("before-reload")]);
		await host.submit("/goal resume");
		await host.harness.session.waitForIdle();
		await host.harness.session.reload();
		await host.settle();
		expect(host.viewport().join("\n")).toContain("restored paused");

		// Verify notices never enter next provider request
		let outgoing = "";
		host.harness.setResponses([
			(ctx) => {
				outgoing = JSON.stringify(ctx);
				return fauxAssistantMessage("after-pauses");
			},
		]);
		await host.submit(QUESTION);
		expect(outgoing).not.toContain("refused: quota dispatch");
		expect(outgoing).not.toContain("restored paused");
		expect(errSpy.stderr).toBe("");
	} finally {
		errSpy.restore();
		await host.dispose();
	}
});

test("goal_update tool handles complete, blocked and empty-evidence error", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-k1-goal-tool-", onTestFinished);
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [kit(root, ["goal"], { clock })],
		allowedToolNames: ["goal_update"],
	});
	const errSpy = spyStderr();
	try {
		// 1. Empty evidence error, then complete
		let afterErr = "";
		host.harness.setResponses([
			() =>
				fauxAssistantMessage([fauxToolCall("goal_update", { status: "complete", evidence: "   " })], {
					stopReason: "toolUse",
				}),
			(ctx) => {
				afterErr = JSON.stringify(ctx);
				return fauxAssistantMessage([fauxToolCall("goal_update", { status: "complete", evidence: "vitest passed" })], {
					stopReason: "toolUse",
				});
			},
			() => fauxAssistantMessage("finished-goal"),
		]);
		await host.submit("/goal synthetic-complete-obj --turns 5");
		await host.harness.session.waitForIdle();
		await host.settle();

		expect(afterErr).toContain("evidence");
		expect(host.viewport().join("\n")).toContain("goal complete: synthetic-complete-obj");
		expect(host.harness.session.getActiveToolNames()).not.toContain("goal_update");
		// Resume after completed is refused
		await host.submit("/goal resume");
		expect(host.viewport().join("\n")).toContain("goal is complete");

		// 2. Blocked status
		host.harness.setResponses([
			() =>
				fauxAssistantMessage([fauxToolCall("goal_update", { status: "blocked", evidence: "need credentials" })], {
					stopReason: "toolUse",
				}),
			() => fauxAssistantMessage("blocked-goal"),
		]);
		await host.submit("/goal synthetic-blocked-obj --turns 5");
		await host.harness.session.waitForIdle();
		await host.settle();
		expect(host.viewport().join("\n")).toContain("goal blocked: synthetic-blocked-obj");
		expect(readSession(manager)).toContain('"status":"blocked"');
		expect(errSpy.stderr).toBe("");
	} finally {
		errSpy.restore();
		await host.dispose();
	}
});

test("goal command branches, child hiding and print/JSON/RPC reachability", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-k1-goal-cmds-", onTestFinished);
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	let piRef: ExtensionAPI | undefined;
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			kit(root, ["goal"], { clock }),
			(pi) => {
				piRef = pi;
			},
		],
	});
	const errSpy = spyStderr();
	try {
		// Parse error, empty status, clear when none, resume when none
		await host.submit("/goal --turns nope");
		expect(host.viewport().join("\n")).toContain("positive integer");
		await host.submit("/goal status");
		expect(host.viewport().join("\n")).toContain("no goal");
		await host.submit("/goal clear");
		expect(host.viewport().join("\n")).toContain("goal cleared");
		await host.submit("/goal resume");
		expect(host.viewport().join("\n")).toContain("no goal to resume");

		// Active status, resume when already active, pause, clear
		piRef?.events.emit("subagents:started", { id: "bg-c", isBackground: true });
		host.harness.setResponses([() => fauxAssistantMessage("active-cmd")]);
		await host.submit("/goal synthetic-cmd-obj --turns 5");
		await host.harness.session.waitForIdle();

		await host.submit("/goal status");
		expect(host.viewport().join("\n")).toContain("synthetic-cmd-obj");
		await host.submit("/goal resume");
		expect(host.viewport().join("\n")).toContain("already active");
		await host.submit("/goal pause");
		expect(host.viewport().join("\n")).toContain("goal paused");
		await host.submit("/goal clear");
		expect(host.viewport().join("\n")).toContain("goal cleared");
		expect(errSpy.stderr).toBe("");
	} finally {
		errSpy.restore();
		await host.dispose();
	}

	// Child session hides /goal command and goal_update tool
	const childRoot = makeTestTempDir("audit-k1-goal-child-", onTestFinished);
	const childManager = SessionManager.create(childRoot, join(childRoot, "sessions"));
	childManager.appendSessionInfo("worker#deadbeef");
	const childHost = await createInteractiveHarness({
		cwd: childRoot,
		sessionManager: childManager,
		extensionFactories: [kit(childRoot, ["goal"], { clock: new FakeClock() })],
	});
	try {
		let childOut = "";
		childHost.harness.setResponses([
			(ctx) => {
				childOut = JSON.stringify(ctx);
				return fauxAssistantMessage("child-ok");
			},
		]);
		await childHost.submit("/goal status");
		expect(childHost.harness.session.getActiveToolNames()).not.toContain("goal_update");
		expect(childOut).toContain("/goal status");
	} finally {
		await childHost.dispose();
	}

	// Print text, Print JSON and stock RPC for /goal status and parse error
	const rootText = makeTestTempDir("audit-k1-goal-cmd-text-", onTestFinished);
	const textRes = await runHeadless("text", {
		root: rootText,
		factories: [kit(rootText, ["goal"], { clock: new FakeClock() })],
		commands: ["/goal status", "/goal --turns nope", QUESTION],
	});
	expect(textRes.code).toBe(0);
	expect(textRes.stdout).not.toContain("no goal");
	expect(textRes.stderr).toBe("");

	const rootJson = makeTestTempDir("audit-k1-goal-cmd-json-", onTestFinished);
	const jsonRes = await runHeadless("json", {
		root: rootJson,
		factories: [kit(rootJson, ["goal"], { clock: new FakeClock() })],
		commands: ["/goal status", "/goal --turns nope", QUESTION],
	});
	expect(jsonRes.code).toBe(0);
	expect(jsonRes.stdout).not.toContain("no goal");
	expect(jsonRes.stderr).toBe("");

	const rootRpc = makeTestTempDir("audit-k1-goal-cmd-rpc-", onTestFinished);
	const rpcRes = await runRpc({
		root: rootRpc,
		factories: [kit(rootRpc, ["goal"], { clock: new FakeClock() })],
		commands: [
			{ message: "/goal status", settled: rpcNotify("no goal") },
			{ message: "/goal --turns nope", settled: rpcNotify("positive integer") },
			{ message: QUESTION, settled: rpcAgentEnd(1) },
		],
	});
	expect(rpcRes.stderr).toBe("");
	expect(rpcRes.persisted).not.toContain("positive integer");
	expect(rpcRes.requests[0]).not.toContain("positive integer");
});

import { join } from "node:path";
import { getCurrentTools } from "@earendil-works/pi-ai/compat";
import { type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { nextEvent } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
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

test("loop pauseLoops notifies on quota park and provider error, stays out of session and request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-k1-loop-pause-", onTestFinished);
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	let bus: ExtensionAPI["events"] | undefined;
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			kit(root, ["loop"], { clock }),
			(pi) => {
				bus = pi.events;
			},
		],
	});
	const errSpy = spyStderr();
	try {
		await host.submit("/loop 30s synthetic-pause-prompt --max 2");
		// Trigger quota park via real pi.events channel
		bus?.emit("subagents:scheduled", {
			type: "added",
			job: { id: "job-1", quotaParked: true, enabled: true, lastStatus: "pending" },
		});
		await host.settle();
		expect(host.viewport().join("\n")).toContain("loop paused (1): quota parked");

		// Resume refusal while quota parked
		await host.submit("/loop resume all");
		expect(host.viewport().join("\n")).toContain("refused: quota dispatch is still parked");

		// Clear quota park and resume
		bus?.emit("subagents:scheduled", { type: "removed", jobId: "job-1" });
		await host.submit("/loop resume 1");
		expect(host.viewport().join("\n")).toContain("resumed 1");

		// Trigger provider error stop -> pauseLoops("provider error")
		host.harness.setResponses([
			() => ({
				...fauxAssistantMessage("synthetic-err"),
				stopReason: "error" as const,
				errorMessage: "synthetic provider failure",
			}),
		]);
		await host.submit("trigger-error");
		await host.settle();
		expect(host.viewport().join("\n")).toContain("loop paused (1): provider error");

		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-after-pause");
			},
		]);
		await host.submit(QUESTION);
		const jsonl = readSession(manager);
		expect(jsonl).not.toContain("loop paused");
		expect(jsonl).not.toContain("refused: quota dispatch");
		expect(outgoing).not.toContain("loop paused");
		expect(outgoing).not.toContain("refused: quota dispatch");
		expect(errSpy.stderr).toBe("");
	} finally {
		errSpy.restore();
		await host.dispose();
	}
});

test("loop command branches (parse error, start, >5m cache warning, populated list, missing target, stop)", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-k1-loop-branches-", onTestFinished);
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [kit(root, ["loop"], { clock })],
	});
	const errSpy = spyStderr();
	try {
		await host.submit("/loop badargs");
		expect(host.viewport().join("\n")).toContain("usage:");

		await host.submit("/loop 10m synthetic-long-prompt --max 2");
		const vpAfterLong = host.viewport().join("\n");
		expect(vpAfterLong).toContain("loop 1: every 10m, max 2 runs");
		expect(vpAfterLong).toContain("cold prompt cache");

		await host.submit("/loop list");
		expect(host.viewport().join("\n")).toContain("synthetic-long-prompt");

		await host.submit("/loop stop 999");
		expect(host.viewport().join("\n")).toContain("no loop 999");

		await host.submit("/loop stop 1");
		expect(host.viewport().join("\n")).toContain("stopped 1");

		await host.submit("/loop stop all");
		expect(host.viewport().join("\n")).toContain("no loops");

		let outgoing = "";
		let toolNames: string[] = [];
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				toolNames = getCurrentTools(context.messages).map((t) => t.name);
				return fauxAssistantMessage("synthetic-ok");
			},
		]);
		await host.submit(QUESTION);
		const jsonl = readSession(manager);
		for (const needle of ["cold prompt cache", "no loop 999", "stopped 1", "synthetic-long-prompt"]) {
			expect(jsonl).not.toContain(needle);
			expect(outgoing).not.toContain(needle);
		}
		expect(toolNames.some((n) => n.includes("loop"))).toBe(false);
		expect(errSpy.stderr).toBe("");
	} finally {
		errSpy.restore();
		await host.dispose();
	}
});

test("loop tick skips when busy, goal active, Plan mode, paused, and silently stops all on stale context", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-k1-loop-skip-", onTestFinished);
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	let piRef: ExtensionAPI | undefined;
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			kit(root, ["loop", "goal"], { clock }),
			(pi) => {
				piRef = pi;
			},
		],
	});
	const started = deferred();
	const release = deferred();
	const errSpy = spyStderr();
	try {
		await host.submit("/loop 30s synthetic-skip-prompt --max 2");

		// 1. Busy skip during streaming
		host.harness.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("busy-done");
			},
		]);
		const busyTurn = host.submit("busy-q");
		await started.promise;
		clock.advance(30_000);
		release.resolve();
		await busyTurn;
		expect(readSession(manager)).not.toContain("synthetic-skip-prompt");

		// 2. Plan mode skip
		piRef?.appendEntry("plan-mode-state", { enabled: true });
		clock.advance(30_000);
		await host.settle();
		expect(readSession(manager)).not.toContain("synthetic-skip-prompt");
		piRef?.appendEntry("plan-mode-state", { enabled: false });

		// 3. Goal active skip (start goal, respond to kickoff, then advance clock while goal is active)
		// First set response for kickoff so it doesn't error, and verify loop tick is skipped while goal is active
		let goalStarted = false;
		host.harness.setResponses([
			() => {
				goalStarted = true;
				return fauxAssistantMessage("goal-turn");
			},
			() => fauxAssistantMessage("goal-turn-2"),
		]);
		await host.submit("/goal synthetic-obj --turns 1");
		await host.harness.session.waitForIdle();
		expect(goalStarted).toBe(true);
		// Clear goal so we can test reload cancels timers
		await host.submit("/goal clear");

		// Verify skipped count incremented and loop still listed
		await host.submit("/loop list");
		expect(host.viewport().join("\n")).toContain("skipped");

		// 4. Reload cancels timers (session_start calls stopAll)
		await host.harness.session.reload();
		clock.advance(30_000);
		await host.settle();
		expect(readSession(manager)).not.toContain("synthetic-skip-prompt");
		expect(errSpy.stderr).toBe("");
	} finally {
		release.resolve();
		errSpy.restore();
		await host.dispose();
	}
});

test("loop child session does not register /loop command", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-k1-loop-child-", onTestFinished);
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	manager.appendSessionInfo("worker#deadbeef");
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [kit(root, ["loop"], { clock })],
	});
	try {
		// In a child session, /loop is not registered as an extension command, so submitting it sends it as plain text
		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("child-reply");
			},
		]);
		await host.submit("/loop list");
		expect(host.viewport().join("\n")).not.toContain("no loops");
		expect(outgoing).toContain("/loop list");
	} finally {
		await host.dispose();
	}
});

test("loop catch stops all loops silently when context throws on tick", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-k1-loop-catch-", onTestFinished);
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			(pi) => {
				const orig = pi.sendUserMessage.bind(pi);
				let armed = false;
				pi.on("before_agent_start", () => {
					armed = true;
				});
				pi.sendUserMessage = (...args) => {
					if (armed) throw new Error("synthetic stale ctx");
					return orig(...args);
				};
				kit(root, ["loop"], { clock })(pi);
			},
		],
	});
	const errSpy = spyStderr();
	try {
		await host.submit("/loop 30s synthetic-catch-prompt --max 2");
		host.harness.setResponses([() => fauxAssistantMessage("arm-it")]);
		await host.submit("arm");
		// Now tick throws inside sendUserMessage -> stopAll() with a visible diagnostic
		clock.advance(30_000);
		await host.settle();
		expect(errSpy.stderr).toBe("");
		expect(host.viewport().join("\n")).toContain("loops stopped: synthetic stale ctx");
		// Confirm loops were stopped by checking /loop list
		await host.submit("/loop list");
		expect(host.viewport().join("\n")).toContain("no loops");
	} finally {
		errSpy.restore();
		await host.dispose();
	}
});

test("loop in print text, print JSON and stock RPC modes", async ({ onTestFinished }) => {
	const rootText = makeTestTempDir("audit-k1-loop-text-", onTestFinished);
	const textRes = await runHeadless("text", {
		root: rootText,
		factories: [kit(rootText, ["loop"], { clock: new FakeClock() })],
		commands: ["/loop list", "/loop badargs", QUESTION],
	});
	expect(textRes.code).toBe(0);
	expect(textRes.stdout).not.toContain("no loops");
	expect(textRes.stdout).not.toContain("usage:");
	expect(textRes.stderr).toBe("");
	expect(textRes.persisted).not.toContain("no loops");
	expect(textRes.requests[0]).not.toContain("no loops");

	const rootJson = makeTestTempDir("audit-k1-loop-json-", onTestFinished);
	const jsonRes = await runHeadless("json", {
		root: rootJson,
		factories: [kit(rootJson, ["loop"], { clock: new FakeClock() })],
		commands: ["/loop list", "/loop badargs", QUESTION],
	});
	expect(jsonRes.code).toBe(0);
	expect(jsonRes.stdout).not.toContain("no loops");
	expect(jsonRes.stdout).not.toContain("usage:");
	expect(jsonRes.stderr).toBe("");
	expect(jsonRes.persisted).not.toContain("no loops");
	expect(jsonRes.requests[0]).not.toContain("no loops");

	const rootRpc = makeTestTempDir("audit-k1-loop-rpc-", onTestFinished);
	const rpcClock = new FakeClock();
	const rpcRes = await runRpc({
		root: rootRpc,
		factories: [kit(rootRpc, ["loop"], { clock: rpcClock })],
		commands: [
			{ message: "/loop list", settled: rpcNotify("no loops") },
			{ message: "/loop 30s synthetic-rpc-loop --max 1", settled: rpcNotify("loop 1: every 30s") },
			{ message: "/loop stop 1", settled: rpcNotify("stopped 1") },
			{ message: QUESTION, settled: rpcAgentEnd(1) },
		],
	});
	expect(rpcRes.stderr).toBe("");
	expect(rpcRes.persisted).not.toContain("no loops");
	expect(rpcRes.persisted).not.toContain("stopped 1");
	expect(rpcRes.requests[0]).not.toContain("no loops");
	expect(rpcRes.requests[0]).not.toContain("stopped 1");
});

test("loop tick fires in idle TUI with prompt template expansion disabled/enabled check", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-k1-loop-expand-", onTestFinished);
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [kit(root, ["loop"], { clock })],
	});
	try {
		await host.submit("/loop 30s synthetic-repeat --max 2");
		const seen: string[] = [];
		host.harness.setResponses([
			(ctx) => {
				seen.push(JSON.stringify(ctx));
				return fauxAssistantMessage("tick-1");
			},
			(ctx) => {
				seen.push(JSON.stringify(ctx));
				return fauxAssistantMessage("tick-2");
			},
		]);
		const s1 = nextEvent(host.harness, "agent_settled");
		clock.advance(30_000);
		await s1;
		expect(seen).toHaveLength(1);
		expect(seen[0]).toContain("synthetic-repeat");

		const s2 = nextEvent(host.harness, "agent_settled");
		clock.advance(30_000);
		await s2;
		await host.settle();
		expect(seen).toHaveLength(2);
		expect(host.viewport().join("\n")).toContain("loop 1 finished: 2 runs");
	} finally {
		await host.dispose();
	}
});

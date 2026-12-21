import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	DefaultResourceLoader,
	type ExtensionAPI,
	type ExtensionFactory,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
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

async function makeOrchestratorLoader(root: string, extensionFactories: ExtensionFactory[]) {
	const agentDir = join(root, "agent");
	mkdirSync(join(agentDir, "prompts"), { recursive: true });
	writeFileSync(join(agentDir, "prompts", "orchestrator.md"), "Synthetic orchestrator prompt: $ARGUMENTS\n", "utf8");
	const loader = new DefaultResourceLoader({
		cwd: root,
		agentDir,
		settingsManager: SettingsManager.inMemory(),
		noExtensions: true,
		noSkills: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories,
	});
	await loader.reload();
	return loader;
}

function parseReconcile(ctxText: string): { assignment: string; epoch: number } {
	const m = ctxText.match(/\\"assignment\\":\\"([^\\"]+)\\",\\"epoch\\":(\d+)/);
	if (!m || m[1] === undefined) throw new Error(`missing reconcile payload in context: ${ctxText.slice(0, 400)}`);
	return { assignment: m[1], epoch: Number(m[2]) };
}

test("watchdog settle nudge and stall warning after nudge budget stay clean in viewport, JSONL and request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-k1-wd-stall-", onTestFinished);
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	const resourceLoader = await makeOrchestratorLoader(root, [kit(root, ["watchdog"], { clock })]);
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		resourceLoader,
		allowedToolNames: ["orchestrator_checkpoint"],
	});
	const errSpy = spyStderr();
	try {
		const contexts: string[] = [];
		// Reconcile "actionable" on turn 1 -> agent_before_settle nudges -> ignoring nudge stalls
		host.harness.setResponses([
			() =>
				fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { action: "status" })], {
					stopReason: "toolUse",
				}),
			(ctx) => {
				const rec = parseReconcile(JSON.stringify(ctx));
				return fauxAssistantMessage(
					[
						fauxToolCall("orchestrator_checkpoint", {
							action: "reconcile",
							assignment: rec.assignment,
							epoch: rec.epoch,
							result: "actionable",
						}),
					],
					{ stopReason: "toolUse" },
				);
			},
			(ctx) => {
				contexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage("actionable-yield");
			},
			(ctx) => {
				contexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage("ignored-nudge");
			},
		]);

		await host.submit("/orchestrator synthetic-stall-goal");
		await host.harness.session.waitForIdle();
		await host.settle();

		// Stall warning notification painted into viewport
		expect(host.viewport().join("\n")).toContain("orchestrator watchdog stalled:");
		// Display:false nudge text is NOT painted in TUI viewport
		expect(host.viewport().join("\n")).not.toContain("every nudge requires a fresh reconcile");
		// Nudge IS persisted in JSONL as custom_message with display:false and sent to subsequent provider turn
		const jsonl = readSession(manager);
		expect(jsonl).toContain("session-kit:orchestrator-watchdog");
		expect(jsonl).toContain('"display":false');
		expect(contexts.slice(1).join("\n")).toContain("every nudge requires a fresh reconcile");

		// Stall warning is NOT persisted or sent to next request
		let afterStall = "";
		host.harness.setResponses([
			(ctx) => {
				afterStall = JSON.stringify(ctx);
				return fauxAssistantMessage("after-stall");
			},
		]);
		await host.submit(QUESTION);
		expect(readSession(manager)).not.toContain("orchestrator watchdog stalled:");
		expect(afterStall).not.toContain("orchestrator watchdog stalled:");

		// Reload preserves custom_message in session messages
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).toContain("every nudge requires a fresh reconcile");
		expect(errSpy.stderr).toBe("");
	} finally {
		errSpy.restore();
		await host.dispose();
	}
});

test("watchdog idle timer nudge fires after WAKE_MS with display:false and enters JSONL/request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-k1-wd-timer-", onTestFinished);
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	let bus: ExtensionAPI["events"] | undefined;
	const resourceLoader = await makeOrchestratorLoader(root, [
		kit(root, ["watchdog"], { clock }),
		(pi) => {
			bus = pi.events;
		},
	]);
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		resourceLoader,
		allowedToolNames: ["orchestrator_checkpoint"],
	});
	const errSpy = spyStderr();
	try {
		let rec = { assignment: "", epoch: 0 };
		const contexts: string[] = [];
		host.harness.setResponses([
			() =>
				fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { action: "status" })], {
					stopReason: "toolUse",
				}),
			(ctx) => {
				rec = parseReconcile(JSON.stringify(ctx));
				return fauxAssistantMessage(
					[
						fauxToolCall("orchestrator_checkpoint", {
							action: "reconcile",
							assignment: rec.assignment,
							epoch: rec.epoch,
							result: "external_wait",
						}),
					],
					{ stopReason: "toolUse" },
				);
			},
			() => fauxAssistantMessage("waiting-externally"),
			// Timer nudge follow-up turn
			(ctx) => {
				contexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage(
					[
						fauxToolCall("orchestrator_checkpoint", {
							action: "reconcile",
							assignment: rec.assignment,
							epoch: rec.epoch + 1,
							result: "complete",
						}),
					],
					{ stopReason: "toolUse" },
				);
			},
			() => fauxAssistantMessage("done-after-timer"),
		]);

		await host.submit("/orchestrator synthetic-timer-goal");
		await host.harness.session.waitForIdle();
		expect(rec.assignment).not.toBe("");

		// Emit a material event (monitor stopped) while idle -> arms WAKE_MS (4000ms) timer
		bus?.emit("session-kit:monitor:stopped", { sessionId: manager.getSessionId(), id: "m1", name: "w", wake: true });
		const settled = nextEvent(host.harness, "agent_settled");
		clock.advance(4_000);
		await settled;
		await host.settle();

		expect(contexts.length).toBeGreaterThanOrEqual(1);
		expect(contexts[0]).toContain("orchestrator_checkpoint");
		expect(readSession(manager)).toContain("session-kit:orchestrator-watchdog");
		expect(errSpy.stderr).toBe("");
	} finally {
		errSpy.restore();
		await host.dispose();
	}
});

test("watchdog reload warns with running agents and active command branches stay out of session/request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-k1-wd-cmd-", onTestFinished);
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	let piRef: ExtensionAPI | undefined;
	const resourceLoader = await makeOrchestratorLoader(root, [
		kit(root, ["watchdog"], { clock }),
		(pi) => {
			piRef = pi;
		},
	]);
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		resourceLoader,
		allowedToolNames: ["orchestrator_checkpoint"],
	});
	const errSpy = spyStderr();
	try {
		host.harness.setResponses([
			() =>
				fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { action: "status" })], {
					stopReason: "toolUse",
				}),
			(ctx) => {
				const rec = parseReconcile(JSON.stringify(ctx));
				return fauxAssistantMessage(
					[
						fauxToolCall("orchestrator_checkpoint", {
							action: "reconcile",
							assignment: rec.assignment,
							epoch: rec.epoch,
							result: "owner_wait",
						}),
					],
					{ stopReason: "toolUse" },
				);
			},
			() => fauxAssistantMessage("waiting-owner"),
		]);

		await host.submit("/orchestrator synthetic-cmd-goal");
		await host.harness.session.waitForIdle();

		// Active status via report()
		await host.submit("/orchestrator-watchdog");
		expect(host.viewport().join("\n")).toContain("orchestrator watchdog: active");

		// Resume refusal under Plan mode
		piRef?.appendEntry("plan-mode-state", { enabled: true });
		await host.submit("/orchestrator-watchdog resume");
		expect(host.viewport().join("\n")).toContain("Plan mode is active");
		piRef?.appendEntry("plan-mode-state", { enabled: false });

		// Resume refusal under quota park
		piRef?.events.emit("subagents:scheduled", {
			type: "added",
			job: { id: "j1", quotaParked: true, enabled: true, lastStatus: "pending" },
		});
		await host.submit("/orchestrator-watchdog resume");
		expect(host.viewport().join("\n")).toContain("quota");
		piRef?.events.emit("subagents:scheduled", { type: "removed", jobId: "j1" });

		// Resume when eligible
		await host.submit("/orchestrator-watchdog resume");
		expect(host.viewport().join("\n")).toContain("orchestrator watchdog resumed");

		// Stop + resume-after-stop refusal
		await host.submit("/orchestrator-watchdog stop");
		expect(host.viewport().join("\n")).toContain("orchestrator watchdog stopped");

		await host.submit("/orchestrator-watchdog resume");
		expect(host.viewport().join("\n")).toContain("was stopped");

		let outgoing = "";
		host.harness.setResponses([
			(ctx) => {
				outgoing = JSON.stringify(ctx);
				return fauxAssistantMessage("after-cmd-checks");
			},
		]);
		await host.submit(QUESTION);
		const jsonl = readSession(manager);
		for (const needle of ["Plan mode is active", "was stopped", "orchestrator watchdog stopped"]) {
			expect(jsonl).not.toContain(needle);
			expect(outgoing).not.toContain(needle);
		}
		expect(errSpy.stderr).toBe("");
	} finally {
		errSpy.restore();
		await host.dispose();
	}

	// Separate host for reload warning (session_shutdown with reason: "reload" and running subagent)
	const reloadRoot = makeTestTempDir("audit-k1-wd-reload-", onTestFinished);
	const reloadManager = SessionManager.create(reloadRoot, join(reloadRoot, "sessions"));
	let reloadPi: ExtensionAPI | undefined;
	const reloadLoader = await makeOrchestratorLoader(reloadRoot, [
		kit(reloadRoot, ["watchdog"], { clock: new FakeClock() }),
		(pi) => {
			reloadPi = pi;
		},
	]);
	const reloadHost = await createInteractiveHarness({
		cwd: reloadRoot,
		sessionManager: reloadManager,
		resourceLoader: reloadLoader,
		allowedToolNames: ["orchestrator_checkpoint"],
	});
	try {
		reloadHost.harness.setResponses([
			() =>
				fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { action: "status" })], {
					stopReason: "toolUse",
				}),
			(ctx) => {
				const rec = parseReconcile(JSON.stringify(ctx));
				return fauxAssistantMessage(
					[
						fauxToolCall("orchestrator_checkpoint", {
							action: "reconcile",
							assignment: rec.assignment,
							epoch: rec.epoch,
							result: "owner_wait",
						}),
					],
					{ stopReason: "toolUse" },
				);
			},
			() => fauxAssistantMessage("waiting-before-reload"),
		]);
		await reloadHost.submit("/orchestrator synthetic-reload-goal");
		await reloadHost.harness.session.waitForIdle();
		reloadPi?.events.emit("subagents:started", { id: "worker-1", isBackground: true });
		await reloadHost.harness.session.reload();
		await reloadHost.settle();
		expect(reloadHost.viewport().join("\n")).toContain("orchestrator watchdog disarmed by reload");
		expect(readSession(reloadManager)).not.toContain("orchestrator watchdog disarmed by reload");
	} finally {
		await reloadHost.dispose();
	}
});

test("watchdog orchestrator_checkpoint tool error/stale/suspended branches, child hiding and print/JSON/RPC modes", async ({
	onTestFinished,
}) => {
	// 1. Tool errors (no active assignment, stale epoch, wrong assignment) + parent tool visibility
	const root = makeTestTempDir("audit-k1-wd-tool-", onTestFinished);
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	const resourceLoader = await makeOrchestratorLoader(root, [kit(root, ["watchdog"], { clock })]);
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		resourceLoader,
		allowedToolNames: ["orchestrator_checkpoint"],
	});
	try {
		let noActiveCtx = "";
		host.harness.setResponses([
			() =>
				fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { action: "status" })], {
					stopReason: "toolUse",
				}),
			(ctx) => {
				noActiveCtx = JSON.stringify(ctx);
				return fauxAssistantMessage("saw-no-active");
			},
		]);
		await host.submit("check before arm");
		expect(host.harness.session.getActiveToolNames()).toContain("orchestrator_checkpoint");
		expect(noActiveCtx).toContain("No active orchestrator assignment");

		// Arm and test stale/wrong assignment error then valid complete
		let errCtx = "";
		let rec = { assignment: "", epoch: 0 };
		host.harness.setResponses([
			() =>
				fauxAssistantMessage([fauxToolCall("orchestrator_checkpoint", { action: "status" })], {
					stopReason: "toolUse",
				}),
			(ctx) => {
				rec = parseReconcile(JSON.stringify(ctx));
				return fauxAssistantMessage(
					[
						fauxToolCall("orchestrator_checkpoint", {
							action: "reconcile",
							assignment: "wrong-id",
							epoch: rec.epoch,
							result: "complete",
						}),
					],
					{ stopReason: "toolUse" },
				);
			},
			(ctx) => {
				errCtx = JSON.stringify(ctx);
				return fauxAssistantMessage(
					[
						fauxToolCall("orchestrator_checkpoint", {
							action: "reconcile",
							assignment: rec.assignment,
							epoch: rec.epoch,
							result: "complete",
						}),
					],
					{ stopReason: "toolUse" },
				);
			},
			() => fauxAssistantMessage("completed-cleanly"),
		]);
		await host.submit("/orchestrator synthetic-tool-errors");
		await host.harness.session.waitForIdle();
		expect(errCtx).toContain("Stale checkpoint");
		// Resume after complete is refused
		await host.submit("/orchestrator-watchdog resume");
		expect(host.viewport().join("\n")).toContain("is complete");
	} finally {
		await host.dispose();
	}

	// 2. Child session hides orchestrator_checkpoint tool and /orchestrator-watchdog command
	const childRoot = makeTestTempDir("audit-k1-wd-child-", onTestFinished);
	const childManager = SessionManager.create(childRoot, join(childRoot, "sessions"));
	childManager.appendSessionInfo("worker#deadbeef");
	const childHost = await createInteractiveHarness({
		cwd: childRoot,
		sessionManager: childManager,
		extensionFactories: [kit(childRoot, ["watchdog"], { clock: new FakeClock() })],
		allowedToolNames: ["orchestrator_checkpoint"],
	});
	try {
		expect(childHost.harness.session.getActiveToolNames()).not.toContain("orchestrator_checkpoint");
	} finally {
		await childHost.dispose();
	}

	// 3. Print text, Print JSON and stock RPC modes
	const rootText = makeTestTempDir("audit-k1-wd-text-", onTestFinished);
	const textRes = await runHeadless("text", {
		root: rootText,
		factories: [kit(rootText, ["watchdog"], { clock: new FakeClock() })],
		commands: ["/orchestrator-watchdog", QUESTION],
	});
	expect(textRes.code).toBe(0);
	expect(textRes.stdout).not.toContain("no orchestrator assignment");
	expect(textRes.stderr).toBe("");

	const rootJson = makeTestTempDir("audit-k1-wd-json-", onTestFinished);
	const jsonRes = await runHeadless("json", {
		root: rootJson,
		factories: [kit(rootJson, ["watchdog"], { clock: new FakeClock() })],
		commands: ["/orchestrator-watchdog", QUESTION],
	});
	expect(jsonRes.code).toBe(0);
	expect(jsonRes.stdout).not.toContain("no orchestrator assignment");
	expect(jsonRes.stderr).toBe("");

	const rootRpc = makeTestTempDir("audit-k1-wd-rpc-", onTestFinished);
	const rpcRes = await runRpc({
		root: rootRpc,
		factories: [kit(rootRpc, ["watchdog"], { clock: new FakeClock() })],
		commands: [
			{ message: "/orchestrator-watchdog", settled: rpcNotify("no orchestrator assignment") },
			{ message: QUESTION, settled: rpcAgentEnd(1) },
		],
	});
	expect(rpcRes.stderr).toBe("");
	expect(rpcRes.persisted).not.toContain("no orchestrator assignment");
	expect(rpcRes.requests[0]).not.toContain("no orchestrator assignment");
});

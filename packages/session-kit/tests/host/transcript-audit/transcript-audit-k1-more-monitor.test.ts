import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { nextEvent } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import {
	kit,
	QUESTION,
	readSession,
	rpcAgentEnd,
	rpcNotify,
	runHeadless,
	runRpc,
	spyStderr,
} from "../../../../test-lib/tests/transcript-audit-k1-support.ts";
import { TASKS_QUERY_EVENT } from "../../../src/contracts.ts";

test("monitor root creation failure warns in root, suppresses in child, and stays out of session/request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-k1-mon-rootfail-", onTestFinished);
	const badRoot = join(root, "not-a-dir");
	writeFileSync(badRoot, "blocker", "utf8");

	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [kit(root, ["monitor"], { monitorRoot: badRoot })],
	});
	const errSpy = spyStderr();
	try {
		expect(host.viewport().join("\n")).toContain("/monitor: cannot create");
		let outgoing = "";
		host.harness.setResponses([
			(ctx) => {
				outgoing = JSON.stringify(ctx);
				return fauxAssistantMessage("synthetic-ok");
			},
		]);
		await host.submit(QUESTION);
		expect(readSession(manager)).not.toContain("/monitor: cannot create");
		expect(outgoing).not.toContain("/monitor: cannot create");
		expect(errSpy.stderr).toBe("");
	} finally {
		errSpy.restore();
		await host.dispose();
	}

	// Child session suppresses root failure warning
	const childRoot = makeTestTempDir("audit-k1-mon-rootfail-child-", onTestFinished);
	const childBadRoot = join(childRoot, "not-a-dir");
	writeFileSync(childBadRoot, "blocker", "utf8");
	const childManager = SessionManager.create(childRoot, join(childRoot, "sessions"));
	childManager.appendSessionInfo("worker#deadbeef");
	const childHost = await createInteractiveHarness({
		cwd: childRoot,
		sessionManager: childManager,
		extensionFactories: [kit(childRoot, ["monitor"], { monitorRoot: childBadRoot })],
	});
	try {
		expect(childHost.viewport().join("\n")).not.toContain("/monitor: cannot create");
	} finally {
		await childHost.dispose();
	}
});

test("monitor orphan cleanup failure warns on busy sweep guard and stays out of session/request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-k1-mon-orphan-", onTestFinished);
	const monRoot = join(root, "monitors");
	const orphanDir = join(monRoot, "dead-session");
	mkdirSync(join(orphanDir, "m1.json.sweep"), { recursive: true });
	writeFileSync(
		join(orphanDir, "m1.json"),
		JSON.stringify({
			ownerPid: 999_999_999,
			childPid: 999_999_998,
			pgid: 999_999_998,
			startedAt: Date.now() - 10_000,
			name: "orphan-mon",
			command: "sleep 60",
		}),
		"utf8",
	);
	// Live owner file inside sweep guard directory forces busy-guard retention -> failed warning
	writeFileSync(join(orphanDir, "m1.json.sweep", `${process.pid}.busy`), "", "utf8");

	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [kit(root, ["monitor"], { monitorRoot: monRoot })],
	});
	const errSpy = spyStderr();
	try {
		await vi.waitFor(() => {
			expect(host.viewport().join("\n")).toContain("retained uncertain or busy orphan records");
		});
		let outgoing = "";
		host.harness.setResponses([
			(ctx) => {
				outgoing = JSON.stringify(ctx);
				return fauxAssistantMessage("synthetic-ok");
			},
		]);
		await host.submit(QUESTION);
		expect(readSession(manager)).not.toContain("retained uncertain or busy orphan records");
		expect(outgoing).not.toContain("retained uncertain or busy orphan records");
		expect(errSpy.stderr).toBe("");
	} finally {
		errSpy.restore();
		await host.dispose();
	}
});

test("monitor armed-on-settle notification, match wake, exit wake, passive output and reload replay", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-k1-mon-wake-", onTestFinished);
	const monRoot = join(root, "monitors");
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [kit(root, ["monitor"], { monitorRoot: monRoot })],
		allowedToolNames: ["monitor_start", "monitor_read", "monitor_stop"],
	});
	const errSpy = spyStderr();
	try {
		const seenContexts: string[] = [];
		// Turn 1: model calls monitor_start with a script that prints passive line, then matching line after 200ms, then exits
		host.harness.setResponses([
			(ctx) => {
				seenContexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage([
					fauxToolCall("monitor_start", {
						name: "watcher",
						argv: [
							process.execPath,
							"-e",
							"console.log('PASSIVE_' + 'NOISE_' + 'LINE'); setTimeout(() => { console.log('MATCH_' + 'TRIGGER_' + 'LINE'); }, 250); setTimeout(() => process.exit(0), 500);",
						],
						match: "MATCH_TRIGGER_LINE",
					}),
				]);
			},
			(ctx) => {
				seenContexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage("armed-and-settling");
			},
			// Follow-up turn triggered by match/exit wake
			(ctx) => {
				seenContexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage("handled-wake-1");
			},
			// Possible second follow-up turn if match and exit arrive in separate batches
			(ctx) => {
				seenContexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage("handled-wake-2");
			},
		]);

		const firstSettle = nextEvent(host.harness, "agent_settled");
		await host.submit("start the monitor");
		await firstSettle;
		// While watcher is running on first settle, root gets info notify naming armed monitor
		expect(host.viewport().join("\n")).toContain("Run ended with 1 monitor running");
		expect(host.viewport().join("\n")).toContain("watcher");

		// Wait for watcher to match and exit, triggering followUp custom message session-kit:monitor
		await vi.waitFor(
			() => {
				const jsonl = readSession(manager);
				expect(jsonl).toContain("session-kit:monitor");
				expect(jsonl).toContain("MATCH_TRIGGER_LINE");
			},
			{ timeout: 10_000 },
		);
		await host.harness.session.waitForIdle();
		await host.settle();

		const jsonl = readSession(manager);
		// Armed-on-settle notify is NOT persisted
		expect(jsonl).not.toContain("Run ended with 1 monitor running");
		// Passive non-matching line is NOT persisted in wake message
		expect(jsonl).not.toContain("PASSIVE_NOISE_LINE");
		// Match wake IS persisted as custom_message session-kit:monitor and rendered in viewport
		expect(host.viewport().join("\n")).toContain("MATCH_TRIGGER_LINE");
		// Next request after wake received the custom message content, not passive noise or running notify
		const wakeCtx = seenContexts.slice(2).join("\n");
		expect(wakeCtx).toContain("MATCH_TRIGGER_LINE");
		expect(wakeCtx).not.toContain("PASSIVE_NOISE_LINE");
		expect(wakeCtx).not.toContain("Run ended with 1 monitor running");

		// Reload preserves session-kit:monitor custom message in session messages
		await host.harness.session.reload();
		const reloaded = JSON.stringify(host.harness.session.messages);
		expect(reloaded).toContain("MATCH_TRIGGER_LINE");
		expect(reloaded).not.toContain("Run ended with 1 monitor running");
		expect(errSpy.stderr).toBe("");
	} finally {
		errSpy.restore();
		await host.dispose();
	}
});

test("monitor tools (start, read, stop, validation/unknown/unavailable errors) persist tool results and stay clean", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-k1-mon-tools-", onTestFinished);
	const monRoot = join(root, "monitors");
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [kit(root, ["monitor"], { monitorRoot: monRoot })],
		allowedToolNames: ["monitor_start", "monitor_read", "monitor_stop"],
	});
	const errSpy = spyStderr();
	try {
		const toolContexts: string[] = [];
		let firstCtx = "";
		host.harness.setResponses([
			(ctx) => {
				firstCtx = JSON.stringify(ctx);
				return fauxAssistantMessage([
					// Valid start with passive output
					fauxToolCall("monitor_start", {
						name: "buf-mon",
						argv: [process.execPath, "-e", "console.log('RING_LINE_ONE'); setInterval(() => {}, 1000);"],
						match: "NEVER_MATCHES",
					}),
					// Validation error: invalid name
					fauxToolCall("monitor_start", {
						name: "bad name!",
						argv: [process.execPath, "-e", "process.exit(0)"],
					}),
					// Unknown monitor error
					fauxToolCall("monitor_read", { id: "m999" }),
					fauxToolCall("monitor_stop", { id: "m999" }),
				]);
			},
			(ctx) => {
				toolContexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage([
					fauxToolCall("monitor_read", { id: "buf-mon", since: 0 }),
					fauxToolCall("monitor_stop", { id: "buf-mon" }),
				]);
			},
			(ctx) => {
				toolContexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage("tools-complete");
			},
		]);

		await host.submit("exercise monitor tools");
		await host.harness.session.waitForIdle();

		// All 3 tool schemas exposed to parent model request (active tools + serialized provider context)
		expect(host.harness.session.getActiveToolNames()).toEqual(
			expect.arrayContaining(["monitor_start", "monitor_read", "monitor_stop"]),
		);
		expect(toolContexts.length).toBeGreaterThan(0);
		expect(firstCtx).toContain("monitor_start");
		expect(firstCtx).toContain("monitor_read");
		expect(firstCtx).toContain("monitor_stop");

		const jsonl = readSession(manager);
		expect(jsonl).toContain("monitor_start");
		expect(jsonl).toContain("monitor_read");
		expect(jsonl).toContain("monitor_stop");
		expect(jsonl).toContain("no monitor");
		expect(toolContexts.join("\n")).toContain("no monitor");
		expect(errSpy.stderr).toBe("");
	} finally {
		errSpy.restore();
		await host.dispose();
	}

	// Unavailable error when monitorRoot failed
	const failRoot = makeTestTempDir("audit-k1-mon-tools-unavail-", onTestFinished);
	const badRoot = join(failRoot, "not-a-dir");
	writeFileSync(badRoot, "blocker", "utf8");
	const failManager = SessionManager.create(failRoot, join(failRoot, "sessions"));
	const failHost = await createInteractiveHarness({
		cwd: failRoot,
		sessionManager: failManager,
		extensionFactories: [kit(failRoot, ["monitor"], { monitorRoot: badRoot })],
		allowedToolNames: ["monitor_start", "monitor_read", "monitor_stop"],
	});
	try {
		let afterErr = "";
		failHost.harness.setResponses([
			() =>
				fauxAssistantMessage([
					fauxToolCall("monitor_start", { name: "x", argv: [process.execPath, "-e", "process.exit(0)"] }),
				]),
			(ctx) => {
				afterErr = JSON.stringify(ctx);
				return fauxAssistantMessage("handled-unavail");
			},
		]);
		await failHost.submit("try start");
		expect(afterErr).toContain("monitors are not available in this session");
		// Command unavailable branch
		await failHost.submit("/monitor list");
		expect(failHost.viewport().join("\n")).toContain("monitors are not available in this session");
		expect(readSession(failManager)).not.toContain("/monitor list");
	} finally {
		await failHost.dispose();
	}
});

test("monitor command branches (populated list, stop id/missing/all/none, usage), events, shutdown and child gate", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-k1-mon-cmds-", onTestFinished);
	const monRoot = join(root, "monitors");
	const manager = SessionManager.create(root, join(root, "sessions"));
	let bus: ExtensionAPI["events"] | undefined;
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			kit(root, ["monitor"], { monitorRoot: monRoot }),
			(pi) => {
				bus = pi.events;
			},
		],
		allowedToolNames: ["monitor_start", "monitor_read", "monitor_stop"],
	});
	const errSpy = spyStderr();
	try {
		host.harness.setResponses([
			() =>
				fauxAssistantMessage([
					fauxToolCall("monitor_start", {
						name: "long-mon",
						argv: [process.execPath, "-e", "setInterval(() => {}, 1000);"],
						match: "NEVER",
					}),
				]),
			() => fauxAssistantMessage("started-long"),
		]);
		await host.submit("start long monitor");
		await host.harness.session.waitForIdle();

		// Populated /monitor list
		await host.submit("/monitor list");
		expect(host.viewport().join("\n")).toContain("long-mon");

		// Tasks query event returns running monitor
		let queried: { tasks?: unknown[] } | undefined;
		bus?.emit(TASKS_QUERY_EVENT, {
			version: 1,
			reply(state: { tasks?: unknown[] } | undefined) {
				queried = state;
			},
		});
		expect(queried?.tasks?.length).toBeGreaterThanOrEqual(1);

		// Usage error and missing target
		await host.submit("/monitor bogus");
		expect(host.viewport().join("\n")).toContain("usage:");
		await host.submit("/monitor stop m999");
		expect(host.viewport().join("\n")).toContain("no monitor");

		// Stop by name
		await host.submit("/monitor stop long-mon");
		expect(host.viewport().join("\n")).toContain("stopped");

		// Stop all when none running
		await host.submit("/monitor stop all");
		expect(host.viewport().join("\n")).toContain("no running monitors");

		let outgoing = "";
		host.harness.setResponses([
			(ctx) => {
				outgoing = JSON.stringify(ctx);
				return fauxAssistantMessage("after-cmds");
			},
		]);
		await host.submit(QUESTION);
		const jsonl = readSession(manager);
		for (const needle of ["usage:", "no running monitors"]) {
			expect(jsonl).not.toContain(needle);
			expect(outgoing).not.toContain(needle);
		}
		expect(errSpy.stderr).toBe("");
		expect(existsSync(monRoot)).toBe(true);
	} finally {
		errSpy.restore();
		await host.dispose();
	}

	// Child session registers monitor tools but gates monitor_start through MONITOR_CHILD_GATE_EVENT
	const childRoot = makeTestTempDir("audit-k1-mon-child-", onTestFinished);
	const childManager = SessionManager.create(childRoot, join(childRoot, "sessions"));
	childManager.appendSessionInfo("worker#deadbeef");
	const childHost = await createInteractiveHarness({
		cwd: childRoot,
		sessionManager: childManager,
		extensionFactories: [kit(childRoot, ["monitor"], { monitorRoot: join(childRoot, "monitors") })],
		allowedToolNames: ["monitor_start", "monitor_read", "monitor_stop"],
	});
	try {
		let childAfter = "";
		childHost.harness.setResponses([
			() =>
				fauxAssistantMessage([
					fauxToolCall("monitor_start", {
						name: "child-mon",
						argv: [process.execPath, "-e", "process.exit(0)"],
					}),
				]),
			(ctx) => {
				childAfter = JSON.stringify(ctx);
				return fauxAssistantMessage("child-ok");
			},
		]);
		await childHost.submit(QUESTION);
		expect(childHost.harness.session.getActiveToolNames()).toEqual(
			expect.arrayContaining(["monitor_start", "monitor_read", "monitor_stop"]),
		);
		expect(childAfter).toContain("monitor_start");
	} finally {
		await childHost.dispose();
	}
});

test("monitor in print text, print JSON and stock RPC modes", async ({ onTestFinished }) => {
	const rootText = makeTestTempDir("audit-k1-mon-text-", onTestFinished);
	const textRes = await runHeadless("text", {
		root: rootText,
		factories: [kit(rootText, ["monitor"], { monitorRoot: join(rootText, "monitors") })],
		commands: ["/monitor list", "/monitor bogus", QUESTION],
	});
	expect(textRes.code).toBe(0);
	expect(textRes.stdout).not.toContain("no monitors");
	expect(textRes.stderr).toBe("");
	expect(textRes.persisted).not.toContain("no monitors");

	const rootJson = makeTestTempDir("audit-k1-mon-json-", onTestFinished);
	const jsonRes = await runHeadless("json", {
		root: rootJson,
		factories: [kit(rootJson, ["monitor"], { monitorRoot: join(rootJson, "monitors") })],
		commands: ["/monitor list", "/monitor bogus", QUESTION],
	});
	expect(jsonRes.code).toBe(0);
	expect(jsonRes.stdout).not.toContain("no monitors");
	expect(jsonRes.stderr).toBe("");
	expect(jsonRes.persisted).not.toContain("no monitors");

	const rootRpc = makeTestTempDir("audit-k1-mon-rpc-", onTestFinished);
	const rpcRes = await runRpc({
		root: rootRpc,
		factories: [kit(rootRpc, ["monitor"], { monitorRoot: join(rootRpc, "monitors") })],
		commands: [
			{ message: "/monitor list", settled: rpcNotify("no monitors") },
			{ message: "/monitor bogus", settled: rpcNotify("usage:") },
			{ message: QUESTION, settled: rpcAgentEnd(1) },
		],
	});
	expect(rpcRes.stderr).toBe("");
	expect(rpcRes.persisted).not.toContain("no monitors");
	expect(rpcRes.requests[0]).not.toContain("no monitors");
});

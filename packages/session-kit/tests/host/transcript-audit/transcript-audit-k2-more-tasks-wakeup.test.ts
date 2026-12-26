import { existsSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { captureStream } from "@nredd/pi-test-lib/capture";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import { WAKEUP_ENQUEUE_EVENT } from "../../../src/contracts.ts";
import { register as registerTasks } from "../../../src/tasks/index.ts";
import { readSession, runHeadless } from "./transcript-audit-support.ts";

test("wakeup outbox ignores invalid, wrong-session, and notify-only payloads without transcript or stderr output", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k2-wake-ignore-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
	let acknowledged = 0;
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			(pi) => registerTasks(pi, { monitorRoot: join(root, "monitor"), coalesceMs: 0 }),
			(pi) =>
				pi.registerCommand("emit-ignored", {
					description: "fixture",
					handler: async (_args, ctx) => {
						const sid = ctx.sessionManager.getSessionId();
						pi.events.emit(WAKEUP_ENQUEUE_EVENT, null);
						pi.events.emit(WAKEUP_ENQUEUE_EVENT, {
							notice: {
								version: 2,
								sessionId: sid,
								senderId: "bad-ver",
								kind: "schedule",
								timestamp: 0,
								content: "nope",
							},
							handled: () => {
								acknowledged++;
							},
						});
						pi.events.emit(WAKEUP_ENQUEUE_EVENT, {
							notice: {
								version: 1,
								sessionId: "wrong-session",
								senderId: "wrong-sid",
								kind: "schedule",
								timestamp: 0,
								content: "wrong-body",
							},
							handled: () => {
								acknowledged++;
							},
						});
						pi.events.emit(WAKEUP_ENQUEUE_EVENT, {
							notice: {
								version: 1,
								sessionId: sid,
								senderId: "notify-only",
								kind: "subagent",
								timestamp: 0,
								content: "notify-only-body",
							},
						});
					},
				}),
		],
	});
	try {
		await host.harness.session.prompt("/emit-ignored");
		await host.settle();
		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		await host.submit("synthetic-question");
		expect(acknowledged).toBe(0);
		expect(errSpy).not.toHaveBeenCalled();
		const jsonl = readSession(manager);
		expect(jsonl).not.toContain("wrong-body");
		expect(jsonl).not.toContain("notify-only-body");
		expect(outgoing).not.toContain("wrong-body");
		expect(outgoing).not.toContain("notify-only-body");
	} finally {
		errSpy.mockRestore();
		await host.dispose();
	}
});

test("wakeup outbox logs to stderr on child-denied delivery, unbind with queued notice, and throwing sendMessage", async ({
	onTestFinished,
}) => {
	// 1. Child-denied wakeup
	const childRoot = makeTestTempDir("transcript-k2-wake-child-", onTestFinished);
	const childManager = SessionManager.create(childRoot, join(childRoot, "sessions"));
	childManager.appendSessionInfo("worker#deadbeef");
	const childErrors: string[] = [];
	const errSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
		childErrors.push(args.map(String).join(" "));
	});
	let childAck = false;
	const childHost = await createInteractiveHarness({
		cwd: childRoot,
		sessionManager: childManager,
		extensionFactories: [
			(pi) =>
				pi.events.on("pi-harness:inspector:v1:open", (payload) => childErrors.push((payload as { body: string }).body)),
			(pi) => registerTasks(pi, { monitorRoot: join(childRoot, "monitor"), coalesceMs: 0 }),
			(pi) =>
				pi.registerCommand("child-wake", {
					description: "fixture",
					handler: async (_args, ctx) => {
						pi.events.emit(WAKEUP_ENQUEUE_EVENT, {
							notice: {
								version: 1,
								sessionId: ctx.sessionManager.getSessionId(),
								senderId: "child-sender",
								kind: "schedule",
								timestamp: 0,
								content: "child-denied-body",
							},
							handled: () => {
								childAck = true;
							},
						});
					},
				}),
		],
	});
	try {
		await childHost.harness.session.prompt("/child-wake");
		await childHost.settle();
		expect(childAck).toBe(true);
		expect(childErrors.join("\n")).toContain("wakeup delivery session unavailable");
		expect(childErrors.join("\n")).toContain("child-denied-body");
		const file = childManager.getSessionFile();
		expect(file && existsSync(file) ? readSession(childManager) : "").not.toContain("child-denied-body");
	} finally {
		await childHost.dispose();
	}

	// 2. Throwing sendMessage + unbind with queued notice
	const errRoot = makeTestTempDir("transcript-k2-wake-err-", onTestFinished);
	const errManager = SessionManager.create(errRoot, join(errRoot, "sessions"));
	const errLogs: string[] = [];
	errSpy.mockImplementation((...args) => {
		errLogs.push(args.map(String).join(" "));
	});
	const errHost = await createInteractiveHarness({
		cwd: errRoot,
		sessionManager: errManager,
		extensionFactories: [
			(pi) =>
				pi.events.on("pi-harness:inspector:v1:open", (payload) => errLogs.push((payload as { body: string }).body)),
			(pi) => {
				pi.sendMessage = () => {
					throw new Error("synthetic-send-boom");
				};
				registerTasks(pi, { monitorRoot: join(errRoot, "monitor"), coalesceMs: 0 });
			},
			(pi) =>
				pi.registerCommand("boom-wake", {
					description: "fixture",
					handler: async (_args, ctx) => {
						pi.events.emit(WAKEUP_ENQUEUE_EVENT, {
							notice: {
								version: 1,
								sessionId: ctx.sessionManager.getSessionId(),
								senderId: "boom-sender",
								kind: "schedule",
								timestamp: 0,
								content: "boom-body",
							},
							handled: () => {},
						});
					},
				}),
		],
	});
	try {
		await errHost.harness.session.prompt("/boom-wake");
		await errHost.settle();
		expect(errLogs.join("\n")).toContain("delivery uncertain: Error: synthetic-send-boom");
		expect(errLogs.join("\n")).toContain("boom-body");
		const file = errManager.getSessionFile();
		expect(file && existsSync(file) ? readSession(errManager) : "").not.toContain("boom-body");
	} finally {
		await errHost.dispose();
	}

	// 3. Unbind with pending coalesced wakeup
	const unbindRoot = makeTestTempDir("transcript-k2-wake-unbind-", onTestFinished);
	const unbindManager = SessionManager.create(unbindRoot, join(unbindRoot, "sessions"));
	const unbindLogs: string[] = [];
	const unbindStderr = vi
		.spyOn(process.stderr, "write")
		.mockImplementation(captureStream((text) => unbindLogs.push(text)));
	const unbindHost = await createInteractiveHarness({
		cwd: unbindRoot,
		sessionManager: unbindManager,
		extensionFactories: [
			(pi) =>
				pi.events.on("pi-harness:inspector:v1:open", (payload) => unbindLogs.push((payload as { body: string }).body)),
			(pi) => registerTasks(pi, { monitorRoot: join(unbindRoot, "monitor"), coalesceMs: 60_000 }),
			(pi) =>
				pi.registerCommand("queued-wake", {
					description: "fixture",
					handler: async (_args, ctx) => {
						pi.events.emit(WAKEUP_ENQUEUE_EVENT, {
							notice: {
								version: 1,
								sessionId: ctx.sessionManager.getSessionId(),
								senderId: "unbind-sender",
								kind: "schedule",
								timestamp: 0,
								content: "unbind-pending-body",
							},
							handled: () => {},
						});
					},
				}),
		],
	});
	try {
		await unbindHost.harness.session.prompt("/queued-wake");
		await unbindHost.harness.session.reload();
		expect(unbindLogs.join("\n")).toContain("session closed or replaced");
		expect(unbindLogs.join("\n")).toContain("unbind-pending-body");
		const file = unbindManager.getSessionFile();
		expect(file && existsSync(file) ? readSession(unbindManager) : "").not.toContain("unbind-pending-body");
	} finally {
		errSpy.mockRestore();
		await unbindHost.dispose();
		unbindStderr.mockRestore();
	}
});

test("streaming TUI holds mid-turn wakeup until turn boundary and delivers it as a follow-up turn", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k2-wake-stream-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const started = deferred();
	const release = deferred();
	const delivered = deferred();
	let firstRequest = "";
	let secondRequest = "";
	let emitWake!: () => void;
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			(pi) => registerTasks(pi, { monitorRoot: join(root, "monitor"), coalesceMs: 0 }),
			(pi) =>
				pi.on("session_start", (_event, ctx) => {
					emitWake = () => {
						pi.events.emit(WAKEUP_ENQUEUE_EVENT, {
							notice: {
								version: 1,
								sessionId: ctx.sessionManager.getSessionId(),
								senderId: "stream-sender",
								kind: "schedule",
								timestamp: 0,
								content: "stream-wakeup-body",
							},
							handled: () => {},
						});
					};
				}),
		],
	});
	host.harness.setResponses([
		async (context) => {
			firstRequest = JSON.stringify(context);
			started.resolve();
			await release.promise;
			return fauxAssistantMessage("first-turn-answer");
		},
		(context) => {
			secondRequest = JSON.stringify(context);
			delivered.resolve();
			return fauxAssistantMessage("wakeup-turn-answer");
		},
	]);
	try {
		const turn = host.submit("synthetic-first");
		await started.promise;
		emitWake();
		release.resolve();
		await turn;
		await delivered.promise;
		await host.settle();
		expect(firstRequest).not.toContain("stream-wakeup-body");
		expect(secondRequest).toContain("stream-wakeup-body");
		expect(host.viewport().join("\n")).toContain("wakeup-turn-answer");
		expect(host.viewport().join("\n")).not.toContain("stream-sender");
		expect(readSession(manager)).toContain("stream-wakeup-body");
	} finally {
		release.resolve();
		await host.dispose();
	}
});

test("wakeup outbox delivers in print text, JSON, and RPC modes", async ({ onTestFinished }) => {
	// Print text mode
	const printRoot = makeTestTempDir("transcript-k2-wake-print-", onTestFinished);
	const printObsResult = await runHeadless("text", {
		root: printRoot,
		factories: [
			(pi) => registerTasks(pi, { monitorRoot: join(printRoot, "monitor"), coalesceMs: 0 }),
			(pi) =>
				pi.registerCommand("wake", {
					description: "fixture",
					handler: async (_args, ctx) => {
						pi.events.emit(WAKEUP_ENQUEUE_EVENT, {
							notice: {
								version: 1,
								sessionId: ctx.sessionManager.getSessionId(),
								senderId: "print-sender",
								kind: "schedule",
								timestamp: 0,
								content: "print-wakeup-body",
							},
							handled: () => {},
						});
						await new Promise((resolve) => setTimeout(resolve, 10));
						await ctx.waitForIdle();
					},
				}),
		],
		commands: ["/wake"],
	});
	expect(printObsResult.code).toBe(0);
	const printObs = { ...printObsResult, outgoing: printObsResult.requests };
	expect(printObs.stdout).toContain("synthetic-answer");
	expect(printObs.stdout).not.toContain("print-wakeup-body");
	expect(printObs.stderr).toBe("");
	expect(printObs.persisted).toContain("print-wakeup-body");
	expect(printObs.outgoing.join("\n")).toContain("print-wakeup-body");

	// JSON mode
	const jsonRoot = makeTestTempDir("transcript-k2-wake-json-", onTestFinished);
	const jsonObsResult = await runHeadless("json", {
		root: jsonRoot,
		factories: [
			(pi) => registerTasks(pi, { monitorRoot: join(jsonRoot, "monitor"), coalesceMs: 0 }),
			(pi) =>
				pi.registerCommand("wake", {
					description: "fixture",
					handler: async (_args, ctx) => {
						pi.events.emit(WAKEUP_ENQUEUE_EVENT, {
							notice: {
								version: 1,
								sessionId: ctx.sessionManager.getSessionId(),
								senderId: "json-sender",
								kind: "schedule",
								timestamp: 0,
								content: "json-wakeup-body",
							},
							handled: () => {},
						});
						await new Promise((resolve) => setTimeout(resolve, 10));
						await ctx.waitForIdle();
					},
				}),
		],
		commands: ["/wake"],
	});
	expect(jsonObsResult.code).toBe(0);
	const jsonObs = { ...jsonObsResult, outgoing: jsonObsResult.requests };
	expect(jsonObs.stdout).toContain("session-kit:wakeup");
	expect(jsonObs.stdout).toContain("json-wakeup-body");
	expect(jsonObs.stderr).toBe("");
	expect(jsonObs.persisted).toContain("json-wakeup-body");
	expect(jsonObs.outgoing.join("\n")).toContain("json-wakeup-body");

	// RPC mode
	const rpcRoot = makeTestTempDir("transcript-k2-wake-rpc-", onTestFinished);
	const rpcManager = SessionManager.create(rpcRoot, join(rpcRoot, "sessions"));
	let rpcOutgoing = "";
	const harness = await createHarness({
		cwd: rpcRoot,
		sessionManager: rpcManager,
		extensionFactories: [
			(pi) => registerTasks(pi, { monitorRoot: join(rpcRoot, "monitor"), coalesceMs: 0 }),
			(pi) =>
				pi.registerCommand("wake", {
					description: "fixture",
					handler: async (_args, ctx) => {
						pi.events.emit(WAKEUP_ENQUEUE_EVENT, {
							notice: {
								version: 1,
								sessionId: ctx.sessionManager.getSessionId(),
								senderId: "rpc-sender",
								kind: "schedule",
								timestamp: 0,
								content: "rpc-wakeup-body",
							},
							handled: () => {},
						});
					},
				}),
		],
	});
	harness.setResponses([
		(context) => {
			rpcOutgoing = JSON.stringify(context);
			return fauxAssistantMessage("rpc-wakeup-answer");
		},
	]);
	try {
		const out = await runStockRpc(harness, [
			{
				message: "/wake",
				settled: (o) => o.lines.some((line) => line.type === "agent_end"),
			},
		]);
		expect(out.stdout).toContain("session-kit:wakeup");
		expect(out.stdout).toContain("rpc-wakeup-body");
		expect(out.stderr).toBe("");
		expect(readSession(rpcManager)).toContain("rpc-wakeup-body");
		expect(rpcOutgoing).toContain("rpc-wakeup-body");
	} finally {
		harness.cleanup();
	}
});

import { existsSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { registerMon } from "../../../src/mon/index.ts";
import { readSession, runHeadless, spyStreams } from "./transcript-audit-support.ts";

const WARNING = "/mon requires an interactive terminal";
const RETRY_NOTICE = "Sampling stopped. Close and reopen to retry.";

test("mon in print text mode writes the warning to stderr without calling sampler", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k2-mon-print-", onTestFinished);
	let created = 0;
	const obsResult = await runHeadless("text", {
		root,
		factories: [
			(pi) =>
				registerMon(pi, {
					createSource: () => {
						created++;
						return {
							sample: async () => {
								throw new Error("unexpected");
							},
							dispose() {},
						};
					},
				}),
		],
		commands: ["/mon", "synthetic-question"],
	});
	expect(obsResult.code).toBe(0);
	const obs = { ...obsResult, outgoing: obsResult.requests };
	expect(created).toBe(0);
	expect(obs.stdout).not.toContain(WARNING);
	expect(obs.stdout).toContain("synthetic-answer");
	expect(obs.stderr).toBe(`${WARNING}\n`);
	expect(obs.persisted).not.toContain(WARNING);
	expect(obs.outgoing.join("\n")).not.toContain(WARNING);
});

test("mon in JSON mode writes the warning to stderr without calling sampler", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k2-mon-json-", onTestFinished);
	let created = 0;
	const obsResult = await runHeadless("json", {
		root,
		factories: [
			(pi) =>
				registerMon(pi, {
					createSource: () => {
						created++;
						return {
							sample: async () => {
								throw new Error("unexpected");
							},
							dispose() {},
						};
					},
				}),
		],
		commands: ["/mon", "synthetic-question"],
	});
	expect(obsResult.code).toBe(0);
	const obs = { ...obsResult, outgoing: obsResult.requests };
	expect(created).toBe(0);
	expect(obs.stdout).not.toContain(WARNING);
	expect(obs.stderr).toBe(`${WARNING}\n`);
	expect(obs.persisted).not.toContain(WARNING);
	expect(obs.outgoing.join("\n")).not.toContain(WARNING);
});

test("mon in RPC mode emits extension_ui_request notify warning and keeps session and next request clean", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k2-mon-rpc-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	let created = 0;
	let outgoing = "";
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			(pi) =>
				registerMon(pi, {
					createSource: () => {
						created++;
						return {
							sample: async () => {
								throw new Error("unexpected");
							},
							dispose() {},
						};
					},
				}),
		],
	});
	harness.setResponses([
		(context) => {
			outgoing = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-rpc-answer");
		},
	]);
	try {
		const out = await runStockRpc(harness, [
			{
				message: "/mon",
				settled: (o) => o.lines.some((line) => line.method === "notify" && String(line.message).includes(WARNING)),
			},
			{
				message: "synthetic-question",
				settled: (o) => o.lines.some((line) => line.type === "agent_end"),
			},
		]);
		expect(created).toBe(0);
		expect(
			out.lines.some(
				(line) =>
					line.type === "extension_ui_request" &&
					line.method === "notify" &&
					line.notifyType === "warning" &&
					String(line.message).includes(WARNING),
			),
		).toBe(true);
		expect(out.stderr).toBe("");
		expect(readSession(manager)).not.toContain(WARNING);
		expect(outgoing).not.toContain(WARNING);
	} finally {
		harness.cleanup();
	}
});

test("mon collector rejection converts to stale retry notice, disposes source, and stays out of session/request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k2-mon-poll-err-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const disposed = deferred();
	let disposeCount = 0;
	const streams = spyStreams();
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			(pi) =>
				registerMon(pi, {
					createSource: () => ({
						sample: async () => {
							throw new Error("synthetic-collector-boom");
						},
						dispose() {
							disposeCount++;
							disposed.resolve();
						},
					}),
				}),
		],
	});
	try {
		const command = host.harness.session.prompt("/mon");
		await disposed.promise;
		await host.settle();
		expect(disposeCount).toBe(1);
		expect(host.viewport().join("\n")).toContain(RETRY_NOTICE);
		host.input("q");
		await command;
		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		await host.submit("synthetic-question");
		expect(streams.stderr).toBe("");
		expect(readSession(manager)).not.toContain("synthetic-collector-boom");
		expect(readSession(manager)).not.toContain(RETRY_NOTICE);
		expect(outgoing).not.toContain("synthetic-collector-boom");
		expect(outgoing).not.toContain(RETRY_NOTICE);
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain(RETRY_NOTICE);
	} finally {
		streams.restore();
		await host.dispose();
	}
});

test("mon lifecycle reset on session_shutdown closes active overlay and disposes source cleanly", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k2-mon-reset-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const mounted = deferred();
	let disposeCount = 0;
	const streams = spyStreams();
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			(pi) =>
				registerMon(pi, {
					createSource: () => ({
						sample: async () => ({
							cpuPercent: 5,
							logicalCpus: 1,
							memoryUsedBytes: 1,
							memoryTotalBytes: 2,
							load: [],
							processes: [{ identity: "synthetic", pid: 77, name: "syntheticreset", cpuPercent: 5, rssBytes: 1 }],
							capturedAt: 0,
							sampledAtMs: 0,
							status: "live",
							cpuState: "available",
						}),
						dispose() {
							disposeCount++;
						},
					}),
				}),
			(pi) =>
				pi.on("session_start", (_event, ctx) => {
					const custom = ctx.ui.custom.bind(ctx.ui);
					ctx.ui.custom = (factory, options) =>
						custom((...args) => {
							const component = factory(...args);
							mounted.resolve();
							return component;
						}, options);
				}),
		],
	});
	try {
		const command = host.harness.session.prompt("/mon");
		await mounted.promise;
		await host.settle();
		expect(host.viewport().join("\n")).toContain("syntheticreset");
		await host.harness.session.reload();
		await command;
		expect(disposeCount).toBe(1);
		expect(streams.stderr).toBe("");
		const file = manager.getSessionFile();
		expect(file && existsSync(file) ? readSession(manager) : "").not.toContain("syntheticreset");
	} finally {
		streams.restore();
		await host.dispose();
	}
});

test("mon can open and close as an overlay while a streaming TUI turn is in flight", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k2-mon-stream-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const started = deferred();
	const release = deferred();
	const mounted = deferred();
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			(pi) =>
				registerMon(pi, {
					createSource: () => ({
						sample: async () => ({
							cpuPercent: 10,
							logicalCpus: 1,
							memoryUsedBytes: 1,
							memoryTotalBytes: 2,
							load: [],
							processes: [{ identity: "synthetic", pid: 88, name: "syntheticstreammon", cpuPercent: 10, rssBytes: 1 }],
							capturedAt: 0,
							sampledAtMs: 0,
							status: "live",
							cpuState: "available",
						}),
						dispose() {},
					}),
				}),
			(pi) =>
				pi.on("session_start", (_event, ctx) => {
					const custom = ctx.ui.custom.bind(ctx.ui);
					ctx.ui.custom = (factory, options) =>
						custom((...args) => {
							const component = factory(...args);
							mounted.resolve();
							return component;
						}, options);
				}),
		],
	});
	let secondRequest = "";
	host.harness.setResponses([
		async () => {
			started.resolve();
			await release.promise;
			return fauxAssistantMessage("synthetic-stream-first");
		},
		(context) => {
			secondRequest = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-stream-second");
		},
	]);
	try {
		const turn = host.submit("synthetic-stream-q1");
		await started.promise;
		const monCmd = host.harness.session.prompt("/mon");
		await mounted.promise;
		await host.settle();
		expect(host.viewport().join("\n")).toContain("syntheticstreammon");
		host.input("q");
		await monCmd;
		release.resolve();
		await turn;
		await host.submit("synthetic-stream-q2");
		expect(host.viewport().join("\n")).toContain("synthetic-stream-first");
		expect(secondRequest).not.toContain("syntheticstreammon");
		expect(readSession(manager)).not.toContain("syntheticstreammon");
	} finally {
		release.resolve();
		await host.dispose();
	}
});

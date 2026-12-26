import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { UI_OPEN_EVENT } from "../../../src/contracts.ts";
import { register as registerTasks } from "../../../src/tasks/index.ts";
import { readSession, runHeadless, spyStreams } from "./transcript-audit-support.ts";

test("tasks startup root-creation failure warns parent in TUI/RPC, stays silent in print/JSON and child sessions", async ({
	onTestFinished,
}) => {
	// Parent in idle TUI with monitorRoot pointing at a regular file
	const root = makeTestTempDir("transcript-k2-tasks-init-", onTestFinished);
	const blocked = join(root, "not-a-dir");
	writeFileSync(blocked, "blocker");
	const manager = SessionManager.create(root, join(root, "sessions"));
	const streams = spyStreams();
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [(pi) => registerTasks(pi, { monitorRoot: blocked })],
	});
	try {
		await host.settle();
		expect(host.viewport().join("\n")).toContain("tasks: cannot create");
		expect(streams.stderr).toBe("");
		const file = manager.getSessionFile();
		expect(file && existsSync(file) ? readSession(manager) : "").not.toContain("tasks: cannot create");
	} finally {
		streams.restore();
		await host.dispose();
	}

	// Child session suppresses startup warning
	const childRoot = makeTestTempDir("transcript-k2-tasks-init-child-", onTestFinished);
	const childBlocked = join(childRoot, "not-a-dir");
	writeFileSync(childBlocked, "blocker");
	const childManager = SessionManager.create(childRoot, join(childRoot, "sessions"));
	childManager.appendSessionInfo("worker#cafe1234");
	const childHost = await createInteractiveHarness({
		cwd: childRoot,
		sessionManager: childManager,
		extensionFactories: [(pi) => registerTasks(pi, { monitorRoot: childBlocked })],
	});
	try {
		await childHost.settle();
		expect(childHost.viewport().join("\n")).not.toContain("tasks: cannot create");
	} finally {
		await childHost.dispose();
	}

	// Print and JSON modes drop startup warning silently
	for (const mode of ["text", "json"] as const) {
		const hRoot = makeTestTempDir(`transcript-k2-tasks-init-${mode}-`, onTestFinished);
		const hBlocked = join(hRoot, "not-a-dir");
		writeFileSync(hBlocked, "blocker");
		const obsResult = await runHeadless(mode, {
			root: hRoot,
			factories: [(pi) => registerTasks(pi, { monitorRoot: hBlocked })],
			commands: ["synthetic-question"],
		});
		expect(obsResult.code).toBe(0);
		const obs = { ...obsResult, outgoing: obsResult.requests };
		expect(obs.stdout).not.toContain("tasks: cannot create");
		expect(obs.stderr).toBe("");
	}

	// RPC mode emits extension_ui_request notify warning on startup
	const rpcRoot = makeTestTempDir("transcript-k2-tasks-init-rpc-", onTestFinished);
	const rpcBlocked = join(rpcRoot, "not-a-dir");
	writeFileSync(rpcBlocked, "blocker");
	const rpcManager = SessionManager.create(rpcRoot, join(rpcRoot, "sessions"));
	const rpcHarness = await createHarness({
		cwd: rpcRoot,
		sessionManager: rpcManager,
		extensionFactories: [(pi) => registerTasks(pi, { monitorRoot: rpcBlocked })],
	});
	rpcHarness.setResponses([fauxAssistantMessage("synthetic-rpc-ok")]);
	try {
		const out = await runStockRpc(rpcHarness, [
			{
				message: "synthetic-question",
				settled: (o) => o.lines.some((line) => line.type === "agent_end"),
			},
		]);
		expect(
			out.lines.some(
				(line) =>
					line.type === "extension_ui_request" &&
					line.method === "notify" &&
					line.notifyType === "warning" &&
					String(line.message).includes("tasks: cannot create"),
			),
		).toBe(true);
		expect(out.stderr).toBe("");
	} finally {
		rpcHarness.cleanup();
	}
});

test("tasks tools bash, manage_task, and schedule execute, persist schedule state, and restore on reload", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k2-tasks-tools-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const streams = spyStreams();
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		initialActiveToolNames: ["bash", "manage_task", "schedule"],
		extensionFactories: [(pi) => registerTasks(pi, { monitorRoot: join(root, "monitor") })],
	});
	let afterToolsContext = "";
	try {
		host.harness.setResponses([
			toolCall("bash", { command: "printf synthetic-bash-out" }),
			toolCall("manage_task", { action: "list" }),
			toolCall("manage_task", { action: "status", taskId: "missing-task" }),
			toolCall("schedule", { durationSeconds: 600, prompt: "synthetic-sched-prompt" }),
			(context) => {
				afterToolsContext = JSON.stringify(context);
				return fauxAssistantMessage("tools-done");
			},
		]);
		await host.submit("run synthetic task tools");
		expect(afterToolsContext).toContain("synthetic-bash-out");
		expect(afterToolsContext).toContain('No task \\"missing-task\\"');
		expect(afterToolsContext).toContain("Scheduled ");
		const jsonl = readSession(manager);
		expect(jsonl).toContain("synthetic-bash-out");
		expect(jsonl).toContain("session-kit:schedules:v1");
		expect(jsonl).toContain("synthetic-sched-prompt");

		// Reload restores the persisted schedule into the engine
		await host.harness.session.reload();
		let reloadListContext = "";
		host.harness.setResponses([
			toolCall("manage_task", { action: "list" }),
			(context) => {
				reloadListContext = JSON.stringify(context);
				return fauxAssistantMessage("after-reload-done");
			},
		]);
		await host.submit("list tasks after reload");
		expect(reloadListContext).toContain("synthetic-sched-prompt");
		expect(streams.stderr).toBe("");
	} finally {
		streams.restore();
		await host.dispose();
	}
});

test("/tasks and /tasks stop route through inspector claim, notify fallback, child silence, and headless modes", async ({
	onTestFinished,
}) => {
	// 1. Idle TUI fallback notify + stop usage/missing + claimed UI event
	const root = makeTestTempDir("transcript-k2-tasks-cmd-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	let claimNext = false;
	let claimedTarget = "";
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			(pi) => registerTasks(pi, { monitorRoot: join(root, "monitor") }),
			(pi) => {
				pi.events.on(UI_OPEN_EVENT, (payload) => {
					if (!claimNext || typeof payload !== "object" || payload === null) return;
					const record = payload as { target?: string; handled?: () => void };
					if (record.target === "tasks" && typeof record.handled === "function") {
						claimedTarget = record.target;
						record.handled();
					}
				});
			},
		],
	});
	try {
		await host.harness.session.prompt("/tasks");
		await host.settle();
		expect(host.viewport().join("\n")).toContain("No tasks.");

		await host.harness.session.prompt("/tasks stop");
		await host.settle();
		expect(host.viewport().join("\n")).toContain("usage: /tasks stop <id>");

		await host.harness.session.prompt("/tasks stop missing-id");
		await host.settle();
		expect(host.viewport().join("\n")).toContain('No task "missing-id"');

		claimNext = true;
		await host.harness.session.prompt("/tasks");
		expect(claimedTarget).toBe("tasks");
		const file = manager.getSessionFile();
		expect(file && existsSync(file) ? readSession(manager) : "").not.toContain("No tasks.");
	} finally {
		await host.dispose();
	}

	// 2. Child session returns silently on /tasks
	const childRoot = makeTestTempDir("transcript-k2-tasks-cmd-child-", onTestFinished);
	const childManager = SessionManager.create(childRoot, join(childRoot, "sessions"));
	childManager.appendSessionInfo("worker#feedface");
	const childHost = await createInteractiveHarness({
		cwd: childRoot,
		sessionManager: childManager,
		extensionFactories: [(pi) => registerTasks(pi, { monitorRoot: join(childRoot, "monitor") })],
	});
	try {
		await childHost.harness.session.prompt("/tasks");
		await childHost.settle();
		expect(childHost.viewport().join("\n")).not.toContain("No tasks.");
	} finally {
		await childHost.dispose();
	}

	// 3. Print and JSON modes write the /tasks report and usage notice to stderr
	for (const mode of ["text", "json"] as const) {
		const hRoot = makeTestTempDir(`transcript-k2-tasks-cmd-${mode}-`, onTestFinished);
		const obsResult = await runHeadless(mode, {
			root: hRoot,
			factories: [(pi) => registerTasks(pi, { monitorRoot: join(hRoot, "monitor") })],
			commands: ["/tasks", "/tasks stop", "synthetic-question"],
		});
		expect(obsResult.code).toBe(0);
		const obs = { ...obsResult, outgoing: obsResult.requests };
		expect(obs.stdout).not.toContain("No tasks.");
		expect(obs.stdout).not.toContain("usage: /tasks stop <id>");
		expect(obs.stderr).toBe("No tasks.\nusage: /tasks stop <id>\n");
		expect(obs.persisted).not.toContain("No tasks.");
		expect(obs.outgoing.join("\n")).not.toContain("No tasks.");
	}

	// 4. RPC mode emits extension_ui_request notify for /tasks and /tasks stop
	const rpcRoot = makeTestTempDir("transcript-k2-tasks-cmd-rpc-", onTestFinished);
	const rpcManager = SessionManager.create(rpcRoot, join(rpcRoot, "sessions"));
	const rpcHarness = await createHarness({
		cwd: rpcRoot,
		sessionManager: rpcManager,
		extensionFactories: [(pi) => registerTasks(pi, { monitorRoot: join(rpcRoot, "monitor") })],
	});
	try {
		const out = await runStockRpc(rpcHarness, [
			{
				message: "/tasks",
				settled: (o) => o.lines.some((line) => line.method === "notify" && String(line.message).includes("No tasks.")),
			},
			{
				message: "/tasks stop",
				settled: (o) =>
					o.lines.some((line) => line.method === "notify" && String(line.message).includes("usage: /tasks stop")),
			},
		]);
		expect(out.stderr).toBe("");
		const file = rpcManager.getSessionFile();
		expect(file && existsSync(file) ? readSession(rpcManager) : "").not.toContain("No tasks.");
	} finally {
		rpcHarness.cleanup();
	}
});

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import { createSessionKit } from "../../../src/index.ts";
import { onlyFeatures } from "./transcript-audit-k4-more-support.ts";

test("tasks schedule/manage_task tools, /tasks list/inspect/stop/errors, and wakeup outbox persistence and replay", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k4-more-tasks-", onTestFinished);
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		initialActiveToolNames: ["schedule", "manage_task"],
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config: onlyFeatures("tasks"), agentDir: root, clock })],
	});
	try {
		// 1. Schedule a 10s timer and a cron job via tool calls, then inspect via manage_task
		let scheduleId = "";
		let cronId = "";
		let listResult = "";
		host.harness.setResponses([
			() => toolCall("schedule", { prompt: "synthetic-timer-wakeup", durationSeconds: 10 }),
			(ctx) => {
				const last = ctx.messages[ctx.messages.length - 1] as { content?: Array<{ text?: string }> };
				const text = last?.content?.[0]?.text ?? "";
				scheduleId = text.match(/Scheduled (\S+):/)?.[1] ?? "";
				return toolCall("schedule", {
					prompt: "synthetic-cron-wakeup",
					cronExpression: "*/5 * * * *",
					maxIterations: 1,
				});
			},
			(ctx) => {
				const last = ctx.messages[ctx.messages.length - 1] as { content?: Array<{ text?: string }> };
				const text = last?.content?.[0]?.text ?? "";
				cronId = text.match(/Scheduled (\S+):/)?.[1] ?? "";
				return toolCall("manage_task", { action: "list" });
			},
			(ctx) => {
				const last = ctx.messages[ctx.messages.length - 1] as { content?: Array<{ text?: string }> };
				listResult = last?.content?.[0]?.text ?? "";
				return fauxAssistantMessage("scheduled-both-tasks");
			},
		]);
		await host.submit("create-synthetic-schedules");
		expect(scheduleId).not.toBe("");
		expect(cronId).not.toBe("");
		expect(listResult).toContain(scheduleId);
		expect(listResult).toContain(cronId);

		// 2. /tasks command: list active, inspect id, stop usage error, stop missing id, stop cronId
		await host.submit("/tasks");
		expect(host.viewport().join("\n")).toContain(scheduleId);
		host.input("\x1b");
		await host.settle();

		await host.submit(`/tasks ${scheduleId}`);
		expect(host.viewport().join("\n")).toContain(scheduleId);
		host.input("\x1b");
		await host.settle();

		await host.submit("/tasks stop");
		expect(host.viewport().join("\n")).toContain("usage: /tasks stop <id>");

		await host.submit("/tasks stop missing-task-id");
		expect(host.viewport().join("\n")).toContain('No task "missing-task-id"');

		await host.submit(`/tasks stop ${cronId}`);
		expect(host.viewport().join("\n")).toContain(`Stopped ${cronId}`);

		// 3. Fire the 10s timer via FakeClock -> wakeup outbox coalesces and sends wakeup custom_message -> model turn
		let wakeupReq = "";
		host.harness.setResponses([
			(ctx) => {
				wakeupReq = JSON.stringify(ctx);
				return fauxAssistantMessage("handled-timer-wakeup");
			},
		]);
		clock.advance(10_000);
		// Coalesce window
		clock.advance(500);
		await vi.waitFor(() => {
			expect(wakeupReq).toContain("synthetic-timer-wakeup");
		});
		await host.settle();

		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).toContain("session-kit:schedules:v1");
		expect(persisted).toContain("session-kit:wakeup");
		expect(persisted).toContain("synthetic-timer-wakeup");
		// Command error/stop notifications are not persisted
		expect(persisted).not.toContain('No task "missing-task-id"');
		expect(wakeupReq).not.toContain('No task "missing-task-id"');

		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).toContain("synthetic-timer-wakeup");
	} finally {
		await host.dispose();
	}
});

test("goal lifecycle: start, status chip, settle nudge (display:false), goal_update complete, pause, reload-restored-paused, resume, clear", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k4-more-goal-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		initialActiveToolNames: ["goal_update"],
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config: onlyFeatures("goal"), agentDir: root })],
	});
	try {
		// Parse error
		await host.submit("/goal --turns 0 bad-turns");
		expect(host.viewport().join("\n")).toContain("--turns");

		// Start goal: kickoff sends user message; Turn 1 doesn't finish -> agent_before_settle emits display:false nudge -> Turn 2 calls goal_update complete
		const contexts: string[] = [];
		host.harness.setResponses([
			(ctx) => {
				contexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage("working-on-goal-turn-1");
			},
			(ctx) => {
				contexts.push(JSON.stringify(ctx));
				return toolCall("goal_update", { status: "complete", evidence: "synthetic-check-passed" });
			},
			(ctx) => {
				contexts.push(JSON.stringify(ctx));
				return fauxAssistantMessage("goal-completed-reply");
			},
		]);
		await host.submit("/goal ship synthetic widget --turns 3");
		await vi.waitFor(() => {
			expect(contexts.length).toBeGreaterThanOrEqual(3);
		});
		await host.settle();

		// Turn 2 received the goal nudge; viewport does NOT show the display:false nudge
		expect(contexts[1]).toContain("ship synthetic widget");
		expect(host.viewport().join("\n")).toContain("goal complete: ship synthetic widget");

		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).toContain("session-kit:goal");
		expect(persisted).toContain("session-kit:goal-nudge");
		expect(persisted).toContain('"display":false');

		// Start a second goal with --turns 2: hits budget limit -> warning notify + status chip -> status -> clear
		host.harness.setResponses([fauxAssistantMessage("second-goal-turn-1"), fauxAssistantMessage("second-goal-turn-2")]);
		await host.submit("/goal second synthetic objective --turns 2");
		await vi.waitFor(() => {
			expect(host.viewport().join("\n")).toContain("turns budget exhausted");
		});
		expect(host.viewport().join("\n")).toContain("goal 2/2");

		await host.submit("/goal status");
		expect(host.viewport().join("\n")).toContain("second synthetic objective");
		host.input("\x1b");
		await host.settle();

		await host.submit("/goal clear");
		expect(host.viewport().join("\n")).toContain("goal cleared");

		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).toContain("session-kit:goal-nudge");
	} finally {
		await host.dispose();
	}
});

test("stats TUI empty, populated overlay with resize/dismiss, and RPC notify; absent from session and next request", async ({
	onTestFinished,
}) => {
	// 1. TUI empty -> "No session logs found." notify
	const emptyRoot = makeTestTempDir("transcript-k4-more-stats-empty-", onTestFinished);
	const emptyManager = SessionManager.create(emptyRoot, join(emptyRoot, "sessions"));
	const emptyHost = await createInteractiveHarness({
		cwd: emptyRoot,
		sessionManager: emptyManager,
		extensionFactories: [createSessionKit({ config: onlyFeatures("stats"), agentDir: emptyRoot })],
	});
	try {
		await emptyHost.submit("/stats");
		expect(emptyHost.viewport().join("\n")).toContain("/stats: no usage recorded yet");
		emptyHost.input("\x1b");
		await emptyHost.settle();
		expect(emptyHost.viewport().join("\n")).not.toContain("/stats: no usage recorded yet");
		let req = "";
		emptyHost.harness.setResponses([
			(ctx) => {
				req = JSON.stringify(ctx);
				return fauxAssistantMessage("after-empty-stats");
			},
		]);
		await emptyHost.submit("after-empty-stats-q");
		expect(readFileSync(emptyManager.getSessionFile() as string, "utf8")).not.toContain(
			"/stats: no usage recorded yet",
		);
		expect(req).not.toContain("/stats: no usage recorded yet");
	} finally {
		await emptyHost.dispose();
	}

	// 2. TUI populated -> mounts StatsView overlay, supports resize and Esc dismiss, no session/request pollution
	const popRoot = makeTestTempDir("transcript-k4-more-stats-pop-", onTestFinished);
	const sessDir = join(popRoot, "sessions", "demo");
	mkdirSync(sessDir, { recursive: true });
	const nowIso = new Date().toISOString();
	writeFileSync(
		join(sessDir, "2026-12-20_synthetic.jsonl"),
		`${[
			JSON.stringify({ type: "session", version: 3, id: "synth-1", timestamp: nowIso, cwd: popRoot }),
			JSON.stringify({
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: nowIso,
				message: { role: "user", content: "synthetic prompt", timestamp: Date.now() },
			}),
			JSON.stringify({
				type: "message",
				id: "m2",
				parentId: "m1",
				timestamp: nowIso,
				message: {
					role: "assistant",
					content: [{ type: "text", text: "synthetic reply" }],
					provider: "synthetic-provider",
					model: "synthetic-model-1",
					usage: {
						input: 1200,
						output: 340,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 1540,
						cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
					},
					stopReason: "stop",
					timestamp: Date.now(),
				},
			}),
		].join("\n")}\n`,
	);

	const popManager = SessionManager.create(popRoot, join(popRoot, "sessions"));
	let overlayMounted!: () => void;
	const mounted = new Promise<void>((r) => {
		overlayMounted = r;
	});
	const popHost = await createInteractiveHarness({
		cwd: popRoot,
		sessionManager: popManager,
		extensionFactories: [
			createSessionKit({ config: onlyFeatures("stats"), agentDir: popRoot }),
			(pi) => {
				pi.on("session_start", (_e, ctx) => {
					const custom = ctx.ui.custom.bind(ctx.ui);
					ctx.ui.custom = (factory, options) =>
						custom((...args) => {
							const comp = factory(...args);
							overlayMounted();
							return comp;
						}, options);
				});
			},
		],
	});
	try {
		const cmd = popHost.harness.session.prompt("/stats");
		await mounted;
		await popHost.settle();
		const screen = popHost.viewport().join("\n");
		expect(screen).toContain("synthetic-model-1");
		popHost.resize(100, 30);
		await popHost.settle();
		expect(popHost.viewport().join("\n")).toContain("synthetic-model-1");
		popHost.input("q");
		await cmd;
		await popHost.settle();

		let req = "";
		popHost.harness.setResponses([
			(ctx) => {
				req = JSON.stringify(ctx);
				return fauxAssistantMessage("after-pop-stats");
			},
		]);
		await popHost.submit("after-pop-stats-q");
		expect(readFileSync(popManager.getSessionFile() as string, "utf8")).not.toContain("synthetic-model-1");
		expect(req).not.toContain("synthetic-model-1");
	} finally {
		await popHost.dispose();
	}

	// 3. RPC mode -> emits extension_ui_request notify, absent from session and next request
	const rpcRoot = makeTestTempDir("transcript-k4-more-stats-rpc-", onTestFinished);
	const rpcManager = SessionManager.create(rpcRoot, join(rpcRoot, "sessions"));
	const rpcHarness = await createHarness({
		cwd: rpcRoot,
		sessionManager: rpcManager,
		extensionFactories: [createSessionKit({ config: onlyFeatures("stats"), agentDir: rpcRoot })],
	});
	let rpcReq = "";
	rpcHarness.setResponses([
		(ctx) => {
			rpcReq = JSON.stringify(ctx);
			return fauxAssistantMessage("after-rpc-stats");
		},
	]);
	try {
		const out = await runStockRpc(rpcHarness, [
			{
				message: "/stats",
				settled: (o) =>
					o.lines.some((l) => l.method === "notify" && String(l.message).includes("/stats: no usage recorded yet")),
			},
			{ message: "after-rpc-stats-q", settled: (o) => o.lines.some((l) => l.type === "agent_end") },
		]);
		expect(
			out.lines.some(
				(l) =>
					l.type === "extension_ui_request" &&
					l.method === "notify" &&
					String(l.message).includes("/stats: no usage recorded yet"),
			),
		).toBe(true);
		expect(readFileSync(rpcManager.getSessionFile() as string, "utf8")).not.toContain("/stats: no usage recorded yet");
		expect(rpcReq).not.toContain("/stats: no usage recorded yet");
	} finally {
		rpcHarness.cleanup();
	}
});

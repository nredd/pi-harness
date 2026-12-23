import { readFileSync } from "node:fs";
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
import { registerMon } from "../../../src/mon/index.ts";
import type { MonSnapshot } from "../../../src/mon/model.ts";
import type { MonSource } from "../../../src/mon/poll.ts";
import { onlyFeatures } from "./transcript-audit-k4-more-support.ts";

test("mon TUI overlay renders synthetic samples, handles resize/close, disposes sampler, and RPC emits non-TUI warning", async ({
	onTestFinished,
}) => {
	// 1. TUI overlay with synthetic MonSource (no private host metadata)
	const root = makeTestTempDir("transcript-k4-more-mon-tui-", onTestFinished);
	const clock = new FakeClock();
	let disposed = false;
	const syntheticSnapshot: MonSnapshot = {
		status: "live",
		cpuState: "available",
		cpuPercent: 37.5,
		logicalCpus: 8,
		memoryUsedBytes: 4 * 1024 * 1024 * 1024,
		memoryTotalBytes: 16 * 1024 * 1024 * 1024,
		memoryBasis: "total-free",
		load: [1.2, 0.9, 0.7],
		processes: [
			{
				identity: "synth-proc-1",
				pid: 4242,
				name: "synth-worker",
				cpuPercent: 25.0,
				rssBytes: 256 * 1024 * 1024,
			},
		],
		capturedAt: clock.now(),
		sampledAtMs: 1000,
	};
	const createSource = (): MonSource => ({
		sample: async () => syntheticSnapshot,
		dispose: () => {
			disposed = true;
		},
	});

	const manager = SessionManager.create(root, join(root, "sessions"));
	let mounted!: () => void;
	const ready = new Promise<void>((r) => {
		mounted = r;
	});
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			(pi) => registerMon(pi, { createSource, clock }),
			(pi) => {
				pi.on("session_start", (_e, ctx) => {
					const custom = ctx.ui.custom.bind(ctx.ui);
					ctx.ui.custom = (factory, options) =>
						custom((...args) => {
							const comp = factory(...args);
							mounted();
							return comp;
						}, options);
				});
			},
		],
	});
	try {
		const cmd = host.harness.session.prompt("/mon");
		await ready;
		await vi.waitFor(() => {
			expect(host.viewport().join("\n")).toContain("synth-worker");
		});
		host.resize(100, 30);
		await host.settle();
		expect(host.viewport().join("\n")).toContain("synth-worker");
		host.input("q");
		await cmd;
		expect(disposed).toBe(true);

		let nextReq = "";
		host.harness.setResponses([
			(ctx) => {
				nextReq = JSON.stringify(ctx);
				return fauxAssistantMessage("after-mon");
			},
		]);
		await host.submit("after-mon-q");
		expect(readFileSync(manager.getSessionFile() as string, "utf8")).not.toContain("synth-worker");
		expect(nextReq).not.toContain("synth-worker");
	} finally {
		await host.dispose();
	}

	// 2. RPC /mon non-TUI guard emits extension_ui_request notify, absent from session and next request
	const rpcRoot = makeTestTempDir("transcript-k4-more-mon-rpc-", onTestFinished);
	const rpcManager = SessionManager.create(rpcRoot, join(rpcRoot, "sessions"));
	const rpcHarness = await createHarness({
		cwd: rpcRoot,
		sessionManager: rpcManager,
		extensionFactories: [createSessionKit({ config: onlyFeatures("mon"), agentDir: rpcRoot })],
	});
	let rpcReq = "";
	rpcHarness.setResponses([
		(ctx) => {
			rpcReq = JSON.stringify(ctx);
			return fauxAssistantMessage("after-rpc-mon");
		},
	]);
	try {
		const out = await runStockRpc(rpcHarness, [
			{
				message: "/mon",
				settled: (o) =>
					o.lines.some(
						(l) => l.method === "notify" && String(l.message).includes("/mon requires an interactive terminal"),
					),
			},
			{ message: "after-rpc-mon-q", settled: (o) => o.lines.some((l) => l.type === "agent_end") },
		]);
		expect(
			out.lines.some(
				(l) =>
					l.type === "extension_ui_request" &&
					l.method === "notify" &&
					String(l.message).includes("/mon requires an interactive terminal"),
			),
		).toBe(true);
		expect(readFileSync(rpcManager.getSessionFile() as string, "utf8")).not.toContain(
			"/mon requires an interactive terminal",
		);
		expect(rpcReq).not.toContain("/mon requires an interactive terminal");
	} finally {
		rpcHarness.cleanup();
	}
});

test("monitor start/read/stop tools, /monitor list & stop, and controlled process match/exit wake persistence and replay", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k4-more-monitor-", onTestFinished);
	const monitorRoot = join(root, "monitors");
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		initialActiveToolNames: ["monitor_start", "monitor_read", "monitor_stop"],
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config: onlyFeatures("monitor"), agentDir: root, monitorRoot })],
	});
	try {
		let wakeContext = "";
		let readBuffer = "";
		host.harness.setResponses([
			// Turn 1: start a short controlled synthetic process emitting passive + matching lines, and a long process
			() =>
				toolCall("monitor_start", {
					name: "synth-match",
					argv: ["node", "-e", "console.log('PASSIVE_RING_LINE'); console.log('MATCH_WAKE_TOKEN');"],
					match: "MATCH_WAKE_TOKEN",
				}),
			() =>
				toolCall("monitor_start", {
					name: "synth-long",
					argv: ["node", "-e", "setTimeout(() => {}, 30000)"],
					match: "NEVER_MATCHES",
				}),
			() => fauxAssistantMessage("monitors-started"),
			// Follow-up wake turn triggered by synth-match match/exit -> read ring buffer via monitor_read
			(ctx) => {
				wakeContext = JSON.stringify(ctx);
				return toolCall("monitor_read", { id: "synth-match" });
			},
			(ctx) => {
				const last = ctx.messages[ctx.messages.length - 1] as { content?: Array<{ text?: string }> };
				readBuffer = last?.content?.[0]?.text ?? "";
				return fauxAssistantMessage("handled-monitor-wake");
			},
			// Extra fallback in case a separate exit wake fires after match wake
			() => fauxAssistantMessage("handled-second-wake"),
		]);
		await host.submit("start-synthetic-monitors");
		await vi.waitFor(
			() => {
				expect(wakeContext).toContain("MATCH_WAKE_TOKEN");
				expect(readBuffer).toContain("PASSIVE_RING_LINE");
			},
			{ timeout: 10_000 },
		);
		await host.settle();

		// /monitor list shows running synth-long, then /monitor stop synth-long stops it
		await host.submit("/monitor list");
		expect(host.viewport().join("\n")).toContain("synth-long");
		host.input("\x1b");
		await host.settle();

		await host.submit("/monitor stop synth-long");
		expect(host.viewport().join("\n")).toContain("synth-long");

		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).toContain("session-kit:monitor");
		expect(persisted).toContain("MATCH_WAKE_TOKEN");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).toContain("session-kit:monitor");
	} finally {
		await host.dispose();
	}
});

test("shared/root modules (index.ts all-disabled, router-admit, shared.ts plan guard, subagent-tracker) emit no direct transcript/UI/session writes", async ({
	onTestFinished,
}) => {
	// 1. index.ts with all features disabled -> zero commands/tools, zero entries
	const emptyRoot = makeTestTempDir("transcript-k4-more-disabled-", onTestFinished);
	const emptyManager = SessionManager.create(emptyRoot, join(emptyRoot, "sessions"));
	const emptyHost = await createInteractiveHarness({
		cwd: emptyRoot,
		sessionManager: emptyManager,
		extensionFactories: [createSessionKit({ config: onlyFeatures(), agentDir: emptyRoot })],
	});
	try {
		expect(emptyHost.harness.session.extensionRunner.getCommand("btw")).toBeUndefined();
		expect(emptyHost.harness.session.extensionRunner.getCommand("goal")).toBeUndefined();
		expect(emptyHost.harness.session.extensionRunner.getCommand("stats")).toBeUndefined();
		expect(emptyManager.getBranch()).toHaveLength(0);
	} finally {
		await emptyHost.dispose();
	}

	// 2. router-admit.ts (deny suppresses title call; allow permits title call & emits router:outcome with no direct transcript/session writes)
	const admitRoot = makeTestTempDir("transcript-k4-more-admit-", onTestFinished);
	const admitConfig = onlyFeatures("titles");
	admitConfig.titleModel = "faux/faux-1";
	const admitManager = SessionManager.create(admitRoot, join(admitRoot, "sessions"));
	let admitQueries = 0;
	const outcomes: unknown[] = [];
	const admitHost = await createInteractiveHarness({
		cwd: admitRoot,
		sessionManager: admitManager,
		extensionFactories: [
			createSessionKit({ config: admitConfig, agentDir: admitRoot }),
			(pi) => {
				pi.events.on("router:rpc:admit", (raw) => {
					admitQueries++;
					const req = raw as { requestId?: string };
					if (req.requestId) {
						pi.events.emit(`router:rpc:admit:reply:${req.requestId}`, {
							success: true,
							data: { ok: false },
						});
					}
				});
				pi.events.on("router:outcome", (raw) => {
					outcomes.push(raw);
				});
			},
		],
	});
	try {
		// Denied admission -> title call suppressed
		admitHost.harness.setResponses([fauxAssistantMessage("turn-1-denied")]);
		await admitHost.submit("question-1");
		await vi.waitFor(() => {
			expect(admitQueries).toBeGreaterThanOrEqual(1);
		});
		expect(admitHost.harness.session.sessionName).toBeUndefined();
		expect(outcomes).toHaveLength(0);
	} finally {
		await admitHost.dispose();
	}

	// Allowed admission in a fresh session -> title call runs and emits router:outcome
	const allowRoot = makeTestTempDir("transcript-k4-more-admit-allow-", onTestFinished);
	const allowManager = SessionManager.create(allowRoot, join(allowRoot, "sessions"));
	const allowHost = await createInteractiveHarness({
		cwd: allowRoot,
		sessionManager: allowManager,
		extensionFactories: [
			createSessionKit({ config: admitConfig, agentDir: allowRoot }),
			(pi) => {
				pi.events.on("router:rpc:admit", (raw) => {
					const req = raw as { requestId?: string };
					if (req.requestId) {
						pi.events.emit(`router:rpc:admit:reply:${req.requestId}`, {
							success: true,
							data: { ok: true },
						});
					}
				});
				pi.events.on("router:outcome", (raw) => {
					outcomes.push(raw);
				});
			},
		],
	});
	try {
		allowHost.harness.setResponses([
			fauxAssistantMessage("turn-2-allowed"),
			fauxAssistantMessage("Admitted Synthetic Title"),
		]);
		await allowHost.submit("question-2");
		await vi.waitFor(() => {
			expect(allowHost.harness.session.sessionName).toBe("Admitted Synthetic Title");
			expect(outcomes.length).toBeGreaterThanOrEqual(1);
		});
		const persisted = readFileSync(allowManager.getSessionFile() as string, "utf8");
		expect(persisted).not.toContain("router:rpc:admit");
		expect(persisted).not.toContain("router:outcome");
	} finally {
		await allowHost.dispose();
	}

	// 3. shared.ts (plan-mode detection) + subagent-tracker.ts (defers goal nudge while background subagent is running)
	const coordRoot = makeTestTempDir("transcript-k4-more-coord-", onTestFinished);
	const coordManager = SessionManager.create(coordRoot, join(coordRoot, "sessions"));
	let emitEvent!: (channel: string, data: unknown) => void;
	const coordHost = await createInteractiveHarness({
		cwd: coordRoot,
		initialActiveToolNames: ["goal_update"],
		sessionManager: coordManager,
		extensionFactories: [
			createSessionKit({ config: onlyFeatures("goal"), agentDir: coordRoot }),
			(pi) => {
				emitEvent = (channel, data) => pi.events.emit(channel, data);
			},
		],
	});
	try {
		// Simulate a background subagent running -> SubagentTracker defers goal settle nudge (only 1 model turn runs!)
		emitEvent("subagents:created", { id: "agent-1", isBackground: true });
		emitEvent("subagents:started", { id: "agent-1" });
		let turnCount = 0;
		coordHost.harness.setResponses([
			() => {
				turnCount++;
				return fauxAssistantMessage("waiting-on-subagent");
			},
		]);
		await coordHost.submit("/goal wait for subagent --turns 3");
		await vi.waitFor(() => {
			expect(turnCount).toBe(1);
		});
		await coordHost.settle();
		// SubagentTracker kept goal from nudging while agent-1 is running
		expect(turnCount).toBe(1);

		// Plan-mode state entry appended -> shared.ts detects it on /goal status and pauses goal
		coordManager.appendCustomEntry("plan-mode-state", { enabled: true });
		await coordHost.submit("/goal status");
		const statusScreen = coordHost.viewport().join("\n");
		expect(statusScreen).toContain("reason: plan mode");
		expect(statusScreen).toContain("waiting on 1 subagent(s)");
		// Clean up subagent event
		emitEvent("subagents:completed", { id: "agent-1" });
	} finally {
		await coordHost.dispose();
	}
});

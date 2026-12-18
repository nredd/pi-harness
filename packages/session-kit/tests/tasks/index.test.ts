import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { defaultConfig } from "../../src/config.ts";
import {
	PLAN_MODE_STATE_QUERY_EVENT,
	TASKS_CHANGED_EVENT,
	TASKS_QUERY_EVENT,
	type TasksChangedPayload,
} from "../../src/contracts.ts";
import { MESSAGE_TYPE, register as registerMonitor } from "../../src/monitor/index.ts";
import type { ExitInfo, MonitorProcess, SpawnOptions } from "../../src/monitor/process.ts";
import { register as registerTasks } from "../../src/tasks/index.ts";
import { WAKEUP_MESSAGE_TYPE } from "../../src/tasks/wakeup-outbox.ts";

class StubProcess implements MonitorProcess {
	readonly pid: number;
	readonly startedAt: number;
	readonly exited: Promise<ExitInfo>;
	readonly stdin: string[] = [];
	private finish!: (info: ExitInfo) => void;

	constructor(
		pid: number,
		private readonly opts: SpawnOptions,
		now: number,
	) {
		this.pid = pid;
		this.startedAt = now;
		this.exited = new Promise<ExitInfo>((resolve) => {
			this.finish = resolve;
		});
		if (opts.pty) {
			this.writeStdin = (data: string) => {
				this.stdin.push(data);
			};
		}
	}

	writeStdin?: (data: string) => void;
	stdout(text: string): void {
		void this.opts.onStdout(Buffer.from(text));
	}
	exit(code: number | null, signal: NodeJS.Signals | null = null): void {
		this.finish({ exitCode: code, signal });
	}
	terminate(): void {
		this.finish({ exitCode: null, signal: "SIGTERM" });
	}
	killNow(): void {
		this.finish({ exitCode: null, signal: "SIGKILL" });
	}
}

function makeHost(monitorRoot?: string) {
	const root = monitorRoot ?? makeTestTempDir("tasks-ext-", onTestFinished);
	const clock = new FakeClock(Date.UTC(2026, 0, 1, 12, 0, 0));
	const rec = createRecordingPi({
		overrides: {
			getAllTools: () => [{ name: "bash" }] as unknown as ReturnType<ExtensionAPI["getAllTools"]>,
			getSessionName: () => undefined,
			appendEntry: vi.fn(),
		},
	});
	const procs: StubProcess[] = [];
	let pid = 7000;
	const spawnProcess = async (_argv: readonly string[], opts: SpawnOptions): Promise<MonitorProcess> => {
		const proc = new StubProcess(++pid, opts, clock.now());
		procs.push(proc);
		opts.onSpawn?.(proc);
		return proc;
	};
	const terminalListeners = new Set<(data: string) => { consume?: boolean } | undefined>();
	const notify = vi.fn();
	const ctx = {
		cwd: "/tmp",
		hasUI: true,
		sessionManager: {
			getSessionId: () => "sess-1",
			getBranch: () => [],
		},
		ui: {
			notify,
			onTerminalInput: (fn: (data: string) => { consume?: boolean } | undefined) => {
				terminalListeners.add(fn);
				return () => terminalListeners.delete(fn);
			},
		},
	} as unknown as ExtensionToolContext;

	const pi = rec.pi;

	return {
		root,
		clock,
		rec,
		pi,
		ctx,
		procs,
		notify,
		spawnProcess,
		pressKey: (data: string) => {
			for (const fn of terminalListeners) fn(data);
		},
		hasTerminalListener: () => terminalListeners.size > 0,
	};
}

describe("tasks extension module", () => {
	it("runs bash synchronously, supports ctrl+b foreground backgrounding, waitMsBeforeAsync, manage_task, and schedule", async () => {
		const host = makeHost();
		const broadcasts: TasksChangedPayload[] = [];
		host.pi.events.on(TASKS_CHANGED_EVENT, (p) => broadcasts.push(p as TasksChangedPayload));
		registerTasks(host.pi, {
			monitorRoot: host.root,
			clock: host.clock,
			coalesceMs: 0,
			spawnProcess: host.spawnProcess,
		});

		const bash = host.rec.tools.get("bash");
		const manage = host.rec.tools.get("manage_task");
		const schedule = host.rec.tools.get("schedule");
		expect(bash && manage && schedule).toBeDefined();

		// Unavailable before session_start
		expect(await bash?.execute("0", { command: "echo hi" }, undefined, undefined, host.ctx)).toMatchObject({
			isError: true,
		});
		expect(await manage?.execute("0", { action: "list" }, undefined, undefined, host.ctx)).toMatchObject({
			isError: true,
		});
		expect(
			await schedule?.execute("0", { prompt: "x", durationSeconds: 5 }, undefined, undefined, host.ctx),
		).toMatchObject({
			isError: true,
		});

		for (const handler of host.rec.handlers.get("session_start") ?? []) await handler({}, host.ctx);
		expect(await manage?.execute("1", { action: "list" }, undefined, undefined, host.ctx)).toMatchObject({
			isError: false,
			content: [{ type: "text", text: "No tasks." }],
		});

		// Foreground bash + ctrl+b backgrounding
		const fgPromise = bash?.execute("2", { command: "long-job", pty: true }, undefined, undefined, host.ctx);
		await vi.waitFor(() => expect(host.hasTerminalListener()).toBe(true));
		host.procs[0]?.stdout("line1\n");
		host.pressKey("x"); // ignored
		host.pressKey("\x02"); // ctrl+b
		const fgRes = await fgPromise;
		expect(fgRes).toMatchObject({
			isError: false,
			details: { taskId: "cmd-1", status: "running", outputPreview: "line1" },
		});

		// Query tasks via pi-harness:tasks:v1:query
		let queried: TasksChangedPayload | undefined;
		host.pi.events.emit(TASKS_QUERY_EVENT, {
			version: 1,
			sessionId: "sess-1",
			reply: (s: TasksChangedPayload | undefined) => {
				queried = s;
			},
		});
		expect(queried?.tasks).toHaveLength(1);
		expect(broadcasts.length).toBeGreaterThan(0);

		// manage_task list, status, send_input, validation errors, kill
		const listRes = await manage?.execute("3", { action: "list" }, undefined, undefined, host.ctx);
		expect(listRes?.content[0]).toMatchObject({ text: expect.stringContaining("cmd-1") });

		const statusRes = await manage?.execute("4", { action: "status", taskId: "cmd-1" }, undefined, undefined, host.ctx);
		expect(statusRes?.content[0]).toMatchObject({ text: expect.stringContaining("line1") });

		expect(await manage?.execute("5", { action: "status" }, undefined, undefined, host.ctx)).toMatchObject({
			isError: true,
		});
		expect(
			await manage?.execute("6", { action: "status", taskId: "nope" }, undefined, undefined, host.ctx),
		).toMatchObject({
			isError: true,
		});
		expect(
			await manage?.execute("7", { action: "send_input", taskId: "cmd-1" }, undefined, undefined, host.ctx),
		).toMatchObject({ isError: true });
		expect(
			await manage?.execute(
				"8",
				{ action: "send_input", taskId: "cmd-1", input: "go\n" },
				undefined,
				undefined,
				host.ctx,
			),
		).toMatchObject({ isError: false });
		expect(host.procs[0]?.stdin).toEqual(["go\n"]);

		expect(
			await manage?.execute("9", { action: "kill", taskId: "cmd-1" }, undefined, undefined, host.ctx),
		).toMatchObject({
			isError: false,
		});
		expect(
			await manage?.execute("10", { action: "kill", taskId: "nope" }, undefined, undefined, host.ctx),
		).toMatchObject({
			isError: true,
		});

		// Schedule tool + turn_start/turn_end coalescing
		for (const h of host.rec.handlers.get("turn_start") ?? []) await h({}, host.ctx);
		const schedRes = await schedule?.execute(
			"11",
			{ prompt: "ping", durationSeconds: 5 },
			undefined,
			undefined,
			host.ctx,
		);
		expect(schedRes).toMatchObject({ isError: false });
		host.clock.advance(5_000);
		expect(host.rec.sentMessages).toHaveLength(0);
		for (const h of host.rec.handlers.get("turn_end") ?? []) await h({}, host.ctx);
		expect(host.rec.sentMessages).toHaveLength(1);
		for (const h of host.rec.handlers.get("agent_settled") ?? []) await h({}, host.ctx);

		// Invalid schedule
		expect(await schedule?.execute("12", { prompt: "" }, undefined, undefined, host.ctx)).toMatchObject({
			isError: true,
		});

		// Sync bash with exit 0 (non-empty and empty), exit 2, null exit, signal exit, timeout, abort, no-UI, and invalid regex
		const okPromise = bash?.execute("12b", { command: "echo ok" }, undefined, undefined, { ...host.ctx, hasUI: false });
		await vi.waitFor(() => expect(host.procs).toHaveLength(2));
		host.procs[1]?.stdout("ok\n");
		host.procs[1]?.exit(0);
		expect(await okPromise).toMatchObject({ isError: false, content: [{ text: "ok" }] });

		const syncPromise = bash?.execute("13", { command: "false" }, undefined, undefined, { ...host.ctx, hasUI: false });
		await vi.waitFor(() => expect(host.procs).toHaveLength(3));
		host.procs[2]?.exit(2);
		const syncRes = await syncPromise;
		expect(syncRes).toMatchObject({ isError: true, details: { exitCode: 2 } });

		const nullCodePromise = bash?.execute("13a", { command: "null-code" }, undefined, undefined, {
			...host.ctx,
			hasUI: false,
		});
		await vi.waitFor(() => expect(host.procs).toHaveLength(4));
		host.procs[3]?.exit(null);
		expect(await nullCodePromise).toMatchObject({
			isError: true,
			content: [{ text: expect.stringContaining("code ?") }],
		});

		const sigPromise = bash?.execute("13b", { command: "sig" }, undefined, undefined, { ...host.ctx, hasUI: false });
		await vi.waitFor(() => expect(host.procs).toHaveLength(5));
		host.procs[4]?.exit(null, "SIGKILL");
		expect(await sigPromise).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("SIGKILL") }] });

		const toPromise = bash?.execute("13c", { command: "slow", timeout: 1 }, undefined, undefined, {
			...host.ctx,
			hasUI: false,
		});
		await vi.waitFor(() => expect(host.procs).toHaveLength(6));
		host.clock.advance(1_000);
		expect(await toPromise).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("timed out") }] });

		const ac = new AbortController();
		const abPromise = bash?.execute("13d", { command: "ab" }, ac.signal, undefined, { ...host.ctx, hasUI: false });
		await vi.waitFor(() => expect(host.procs).toHaveLength(7));
		ac.abort();
		expect(await abPromise).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("aborted") }] });

		// Backgrounded with empty output preview + manage_task status with (no output) + send_input error
		const bgPromise = bash?.execute("13e", { command: "quiet", waitMsBeforeAsync: 500 }, undefined, undefined, {
			...host.ctx,
			hasUI: false,
		});
		await vi.waitFor(() => expect(host.procs).toHaveLength(8));
		host.clock.advance(500);
		const bgRes = await bgPromise;
		const bgId = (bgRes?.details as { taskId: string } | undefined)?.taskId ?? "";
		expect(
			await manage?.execute("13f", { action: "status", taskId: bgId }, undefined, undefined, host.ctx),
		).toMatchObject({ content: [{ text: expect.stringContaining("(no output)") }] });
		expect(
			await manage?.execute("13g", { action: "send_input", taskId: bgId, input: "x" }, undefined, undefined, host.ctx),
		).toMatchObject({ isError: true });

		// Malformed & mismatched TASKS_QUERY_EVENT queries
		let ignored: unknown;
		host.pi.events.emit(TASKS_QUERY_EVENT, null);
		host.pi.events.emit(TASKS_QUERY_EVENT, { version: 2, reply: (s: unknown) => (ignored = s) });
		host.pi.events.emit(TASKS_QUERY_EVENT, { version: 1, sessionId: "other", reply: (s: unknown) => (ignored = s) });
		expect(ignored).toBeUndefined();

		expect(
			await bash?.execute("14", { command: "echo hi", wakePattern: "[" }, undefined, undefined, host.ctx),
		).toMatchObject({ isError: true });

		for (const h of host.rec.handlers.get("session_shutdown") ?? []) await h({}, host.ctx);

		// Also cover tasks registered BEFORE monitor
		const host2 = makeHost();
		registerTasks(host2.pi, { monitorRoot: host2.root, clock: host2.clock, spawnProcess: host2.spawnProcess });
		registerMonitor(host2.pi, defaultConfig(), host2.root, { clock: host2.clock, spawnMonitor: host2.spawnProcess });
		for (const h of host2.rec.handlers.get("session_start") ?? []) await h({}, host2.ctx);
		for (const h of host2.rec.handlers.get("session_shutdown") ?? []) await h({}, host2.ctx);
	});

	it("enforces Plan Mode on bash and manage_task and bridges monitor_start into TaskEngine", async () => {
		const host = makeHost();
		registerMonitor(host.pi, defaultConfig(), host.root, { clock: host.clock, spawnMonitor: host.spawnProcess });
		registerTasks(host.pi, { monitorRoot: host.root, clock: host.clock, spawnProcess: host.spawnProcess });
		for (const h of host.rec.handlers.get("session_start") ?? []) await h({}, host.ctx);

		// Bridge monitor_start into TaskEngine
		const monitorStart = host.rec.tools.get("monitor_start");
		await monitorStart?.execute("m1", { argv: ["tail"], name: "app" }, undefined, undefined, host.ctx);
		const listRes = await host.rec.tools
			.get("manage_task")
			?.execute("m2", { action: "list" }, undefined, undefined, host.ctx);
		expect(listRes?.content[0]).toMatchObject({ text: expect.stringContaining("app") });

		// Enable Plan Mode
		host.pi.events.on(PLAN_MODE_STATE_QUERY_EVENT, (raw) => {
			(raw as { reply: (s: unknown) => void }).reply({
				version: 1,
				active: true,
				evaluate: ({ input }: { input: unknown }) =>
					(input as { command: string }).command.includes("rm") ? "blocked rm" : undefined,
			});
		});

		const bash = host.rec.tools.get("bash");
		expect(await bash?.execute("p1", { command: "rm -rf x" }, undefined, undefined, host.ctx)).toMatchObject({
			isError: true,
			content: [{ type: "text", text: "blocked rm" }],
		});
		expect(await bash?.execute("p2", { command: "ls", isDaemon: true }, undefined, undefined, host.ctx)).toMatchObject({
			isError: true,
		});
		expect(
			await host.rec.tools
				.get("manage_task")
				?.execute("p3", { action: "kill", taskId: "m1" }, undefined, undefined, host.ctx),
		).toMatchObject({ isError: true });
		expect(
			await host.rec.tools.get("manage_task")?.execute("p4", { action: "list" }, undefined, undefined, host.ctx),
		).toMatchObject({ isError: false });

		for (const h of host.rec.handlers.get("session_shutdown") ?? []) await h({}, host.ctx);

		// Also cover tasks registered BEFORE monitor
		const host2 = makeHost();
		registerTasks(host2.pi, { monitorRoot: host2.root, clock: host2.clock, spawnProcess: host2.spawnProcess });
		registerMonitor(host2.pi, defaultConfig(), host2.root, { clock: host2.clock, spawnMonitor: host2.spawnProcess });
		for (const h of host2.rec.handlers.get("session_start") ?? []) await h({}, host2.ctx);
		for (const h of host2.rec.handlers.get("session_shutdown") ?? []) await h({}, host2.ctx);
	});

	it("notifies warning when monitorRoot cannot be created (suppressed in child sessions) and supports default runtime", async () => {
		const dir = makeTestTempDir("tasks-badroot-", onTestFinished);
		const filePath = join(dir, "not-a-dir");
		writeFileSync(filePath, "x");
		const host = makeHost(filePath);
		registerTasks(host.pi, { monitorRoot: filePath, clock: host.clock });
		for (const h of host.rec.handlers.get("session_start") ?? []) await h({}, host.ctx);
		expect(host.notify).toHaveBeenCalledWith(expect.stringContaining("cannot create"), "warning");

		// Child session suppresses notification
		const childRec = createRecordingPi({
			overrides: { getSessionName: () => "Explore#12345678", appendEntry: vi.fn() },
		});
		const childNotify = vi.fn();
		registerTasks(childRec.pi, { monitorRoot: filePath });
		const childCtx = {
			...host.ctx,
			ui: { ...host.ctx.ui, notify: childNotify },
		} as unknown as ExtensionToolContext;
		for (const h of childRec.handlers.get("session_start") ?? []) await h({}, childCtx);
		expect(childNotify).not.toHaveBeenCalled();

		// Default runtime options
		const defRec = createRecordingPi({ overrides: { getSessionName: () => undefined, appendEntry: vi.fn() } });
		registerTasks(defRec.pi);
		for (const h of defRec.handlers.get("session_start") ?? []) await h({}, host.ctx);
		for (const h of defRec.handlers.get("session_shutdown") ?? []) await h({}, host.ctx);
	});

	it("routes monitor wakeups through WakeupOutbox to cancel matching schedule timers and coalesce bursts, with standalone fallback", async () => {
		const host = makeHost();
		registerMonitor(host.pi, defaultConfig(), host.root, { clock: host.clock, spawnMonitor: host.spawnProcess });
		registerTasks(host.pi, {
			monitorRoot: host.root,
			clock: host.clock,
			coalesceMs: 100,
			spawnProcess: host.spawnProcess,
		});
		for (const h of host.rec.handlers.get("session_start") ?? []) await h({}, host.ctx);

		const monitorStart = host.rec.tools.get("monitor_start");
		const schedule = host.rec.tools.get("schedule");
		const manage = host.rec.tools.get("manage_task");

		await schedule?.execute(
			"s1",
			{ prompt: "wait any", durationSeconds: 60, timerCondition: "any" },
			undefined,
			undefined,
			host.ctx,
		);
		await schedule?.execute(
			"s2",
			{ prompt: "wait m1", durationSeconds: 60, timerCondition: "m1" },
			undefined,
			undefined,
			host.ctx,
		);
		await schedule?.execute(
			"s3",
			{ prompt: "wait never", durationSeconds: 60, timerCondition: "never" },
			undefined,
			undefined,
			host.ctx,
		);

		await monitorStart?.execute("m1", { argv: ["tail"], name: "mon1", wake: true }, undefined, undefined, host.ctx);
		await monitorStart?.execute("m2", { argv: ["tail"], name: "mon2", wake: true }, undefined, undefined, host.ctx);

		// Emit monitor wakes while in-turn so WakeupOutbox coalesces both into one follow-up
		for (const h of host.rec.handlers.get("turn_start") ?? []) await h({}, host.ctx);
		host.procs[0]?.stdout("alpha\n");
		host.procs[1]?.stdout("beta\n");
		host.clock.advance(2_000);

		expect(host.rec.sentMessages).toHaveLength(0);

		// Timer conditions matching "any" and "m1" were cancelled; "never" remains running
		const listRes = await manage?.execute("l1", { action: "list" }, undefined, undefined, host.ctx);
		const tasks = (listRes?.details as { tasks?: Array<{ id: string; status: string }> } | undefined)?.tasks ?? [];
		expect(tasks.find((t) => t.id === "sched-1")?.status).toBe("stopped");
		expect(tasks.find((t) => t.id === "sched-2")?.status).toBe("stopped");
		expect(tasks.find((t) => t.id === "sched-3")?.status).toBe("running");

		// Turn boundary flushes one coalesced WakeupOutbox message containing both monitors
		for (const h of host.rec.handlers.get("turn_end") ?? []) await h({}, host.ctx);
		expect(host.rec.sentMessages).toHaveLength(1);
		const sent = host.rec.sentMessages[0];
		expect(sent?.message.customType).toBe(WAKEUP_MESSAGE_TYPE);
		expect(sent?.message.content).toContain("sender=m1 kind=monitor");
		expect(sent?.message.content).toContain("sender=m2 kind=monitor");
		expect(sent?.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });

		for (const h of host.rec.handlers.get("session_shutdown") ?? []) await h({}, host.ctx);

		// Standalone monitor (no WakeupOutbox listener) falls back to pi.sendMessage with MESSAGE_TYPE
		const standalone = makeHost();
		registerMonitor(standalone.pi, defaultConfig(), standalone.root, {
			clock: standalone.clock,
			spawnMonitor: standalone.spawnProcess,
		});
		for (const h of standalone.rec.handlers.get("session_start") ?? []) await h({}, standalone.ctx);
		await standalone.rec.tools
			.get("monitor_start")
			?.execute("sm1", { argv: ["tail"], name: "solo", wake: true }, undefined, undefined, standalone.ctx);
		standalone.procs[0]?.stdout("hello\n");
		standalone.clock.advance(2_000);
		expect(standalone.rec.sentMessages).toHaveLength(1);
		expect(standalone.rec.sentMessages[0]?.message.customType).toBe(MESSAGE_TYPE);
		expect(standalone.rec.sentMessages[0]?.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
		for (const h of standalone.rec.handlers.get("session_shutdown") ?? []) await h({}, standalone.ctx);
	});
});

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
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
	UI_OPEN_EVENT,
	type UiOpenPayload,
	WAKEUP_ENQUEUE_EVENT,
} from "../../src/contracts.ts";
import {
	MESSAGE_TYPE,
	MONITOR_CHILD_GATE_EVENT,
	MONITOR_CHILD_GATE_VERSION,
	MONITOR_STOP_ALL_EVENT,
	register as registerMonitor,
} from "../../src/monitor/index.ts";
import type { ExitInfo, MonitorProcess, SpawnOptions } from "../../src/monitor/process.ts";
import { SCHEDULE_STATE_ENTRY_TYPE } from "../../src/tasks/engine.ts";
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
			getSessionFile: () => undefined,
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

	it("reports a rejected wakeup notice through the UI instead of stderr", async () => {
		const host = makeHost();
		registerTasks(host.pi, { monitorRoot: host.root, clock: host.clock, spawnProcess: host.spawnProcess });
		const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			for (const h of host.rec.handlers.get("session_start") ?? []) await h({}, host.ctx);
			host.pi.events.emit(WAKEUP_ENQUEUE_EVENT, { notice: { version: 1 }, handled: vi.fn() });
			expect(write).not.toHaveBeenCalled();
			expect(host.notify).toHaveBeenCalledWith(expect.stringContaining("rejected (malformed)"), "warning");
		} finally {
			write.mockRestore();
		}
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

	it("notifies WakeupOutbox on monitor wakes to cancel matching schedule timers while preserving session-kit:monitor delivery", async () => {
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

		host.procs[0]?.stdout("alpha\n");
		host.procs[1]?.stdout("beta\n");
		host.clock.advance(2_000);

		// Timer conditions matching "any" and "m1" were cancelled; "never" remains running
		const listRes = await manage?.execute("l1", { action: "list" }, undefined, undefined, host.ctx);
		const tasks = (listRes?.details as { tasks?: Array<{ id: string; status: string }> } | undefined)?.tasks ?? [];
		expect(tasks.find((t) => t.id === "sched-1")?.status).toBe("stopped");
		expect(tasks.find((t) => t.id === "sched-2")?.status).toBe("stopped");
		expect(tasks.find((t) => t.id === "sched-3")?.status).toBe("running");

		// Monitor retains its own session-kit:monitor customType and details for watchdog observation
		expect(host.rec.sentMessages).toHaveLength(2);
		expect(host.rec.sentMessages[0]?.message.customType).toBe(MESSAGE_TYPE);
		expect(host.rec.sentMessages[1]?.message.customType).toBe(MESSAGE_TYPE);
		expect(host.rec.sentMessages[0]?.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });

		for (const h of host.rec.handlers.get("session_shutdown") ?? []) await h({}, host.ctx);
	});

	it("handles MONITOR_STOP_ALL_EVENT for TaskEngine and gates child WakeupOutbox delivery on isChildWakeAllowed", async () => {
		const host = makeHost();
		registerTasks(host.pi, {
			monitorRoot: host.root,
			clock: host.clock,
			coalesceMs: 0,
			spawnProcess: host.spawnProcess,
		});

		// Before session_start: MONITOR_STOP_ALL_EVENT is ignored safely
		const ignored: Promise<unknown>[] = [];
		host.pi.events.emit(MONITOR_STOP_ALL_EVENT, {
			sessionId: "sess-1",
			register: (p: Promise<unknown>) => ignored.push(p),
		});
		expect(ignored).toHaveLength(0);

		for (const h of host.rec.handlers.get("session_start") ?? []) await h({}, host.ctx);

		// Invalid / mismatched MONITOR_STOP_ALL_EVENT payloads are ignored
		host.pi.events.emit(MONITOR_STOP_ALL_EVENT, null);
		host.pi.events.emit(MONITOR_STOP_ALL_EVENT, {
			sessionId: "other-session",
			register: (p: Promise<unknown>) => ignored.push(p),
		});
		host.pi.events.emit(MONITOR_STOP_ALL_EVENT, { sessionId: "sess-1", register: "not-a-fn" });
		expect(ignored).toHaveLength(0);

		// Start a background bash command and a schedule, then stop via MONITOR_STOP_ALL_EVENT
		const bash = host.rec.tools.get("bash");
		const sched = host.rec.tools.get("schedule");
		const p = bash?.execute("b1", { command: "sleep 60", waitMsBeforeAsync: 500 }, undefined, undefined, host.ctx);
		await Promise.resolve();
		host.clock.advance(500);
		await p;
		await sched?.execute("s1", { prompt: "ping", durationSeconds: 60 }, undefined, undefined, host.ctx);

		const work: Promise<unknown>[] = [];
		host.pi.events.emit(MONITOR_STOP_ALL_EVENT, {
			sessionId: "sess-1",
			register: (w: Promise<unknown>) => work.push(w),
		});
		expect(work).toHaveLength(1);
		await Promise.all(work);
		const listRes = await host.rec.tools
			.get("manage_task")
			?.execute("l1", { action: "list" }, undefined, undefined, host.ctx);
		const tasks = (listRes?.details as { tasks?: Array<{ status: string }> } | undefined)?.tasks ?? [];
		expect(tasks.every((t) => t.status === "stopped")).toBe(true);
		for (const h of host.rec.handlers.get("session_shutdown") ?? []) await h({}, host.ctx);

		// Child session WakeupOutbox suppresses delivery when child wake gate is closed, delivers when allowed
		const childDir = makeTestTempDir("tasks-child-wake-", onTestFinished);
		const childClock = new FakeClock();
		const childProcs: StubProcess[] = [];
		const childRec = createRecordingPi({
			overrides: { getSessionName: () => "Explore#12345678", appendEntry: vi.fn() },
		});
		registerTasks(childRec.pi, {
			monitorRoot: childDir,
			clock: childClock,
			coalesceMs: 0,
			spawnProcess: async (_argv, opts) => {
				const proc = new StubProcess(8000 + childProcs.length, opts, childClock.now());
				childProcs.push(proc);
				opts.onSpawn?.(proc);
				return proc;
			},
		});
		for (const h of childRec.handlers.get("session_start") ?? []) await h({}, host.ctx);

		// Without gate handler: child background command exit wakeup is suppressed
		const bg1 = childRec.tools
			.get("bash")
			?.execute("cb1", { command: "sleep 5", waitMsBeforeAsync: 500 }, undefined, undefined, host.ctx);
		await Promise.resolve();
		childClock.advance(500);
		await bg1;
		childProcs[0]?.exit(0);
		await new Promise((r) => setTimeout(r, 0));
		expect(childRec.sentMessages).toHaveLength(0);

		// With gate handler allowing wake: child background command exit wakeup is delivered
		childRec.pi.events.on(MONITOR_CHILD_GATE_EVENT, (raw) => {
			const req = raw as { action?: string; reply?: (a: unknown) => void };
			if (req.action === "wake") req.reply?.({ version: MONITOR_CHILD_GATE_VERSION, allowed: true });
		});
		const bg2 = childRec.tools
			.get("bash")
			?.execute("cb2", { command: "sleep 5", waitMsBeforeAsync: 500 }, undefined, undefined, host.ctx);
		await Promise.resolve();
		childClock.advance(500);
		await bg2;
		childProcs[1]?.exit(0);
		await new Promise((r) => setTimeout(r, 0));
		expect(childRec.sentMessages).toHaveLength(1);
		expect(childRec.sentMessages[0]?.message.customType).toBe(WAKEUP_MESSAGE_TYPE);
		for (const h of childRec.handlers.get("session_shutdown") ?? []) await h({}, host.ctx);
	});

	it("streams foreground bash onUpdate progress and handles /tasks command", async () => {
		const host = makeHost();
		let emitEarlyLine = true;
		const spawnWithEarly = async (argv: readonly string[], opts: SpawnOptions): Promise<MonitorProcess> => {
			const proc = (await host.spawnProcess(argv, opts)) as StubProcess;
			if (emitEarlyLine) {
				emitEarlyLine = false;
				proc.stdout("early\n");
			}
			return proc;
		};
		registerTasks(host.pi, {
			monitorRoot: host.root,
			clock: host.clock,
			coalesceMs: 0,
			spawnProcess: spawnWithEarly,
		});

		const tasksCmd = host.rec.commands.get("tasks");
		expect(tasksCmd).toBeDefined();
		const cmdCtx = host.ctx as unknown as ExtensionCommandContext;
		const headlessCmdCtx = { ...host.ctx, hasUI: false } as unknown as ExtensionCommandContext;

		// Before session_start: /tasks notifies unavailable
		await tasksCmd?.handler("", cmdCtx);
		expect(host.notify).toHaveBeenCalledWith(expect.stringContaining("not available"), "warning");
		host.notify.mockClear();

		for (const h of host.rec.handlers.get("session_start") ?? []) await h({}, host.ctx);

		// /tasks with no tasks (unclaimed UI_OPEN_EVENT falls back to notify)
		const openEvents: UiOpenPayload[] = [];
		host.pi.events.on(UI_OPEN_EVENT, (raw) => {
			openEvents.push(raw as UiOpenPayload);
		});
		await tasksCmd?.handler("", cmdCtx);
		expect(openEvents).toHaveLength(1);
		expect(openEvents[0]).toMatchObject({ version: 1, sessionId: "sess-1", target: "tasks" });
		expect(host.notify).toHaveBeenCalledWith("No tasks.", "info");
		host.notify.mockClear();

		// Foreground bash with onUpdate: initial partial update + live tail updates
		const updates: unknown[] = [];
		const onUpdate = vi.fn((partial: unknown) => updates.push(partial));
		const bash = host.rec.tools.get("bash");
		const fgPromise = bash?.execute("u1", { command: "stream" }, undefined, onUpdate, host.ctx);
		await vi.waitFor(() => expect(updates).toHaveLength(1));
		expect(updates[0]).toEqual({
			content: [{ type: "text", text: "early" }],
			details: { taskId: "cmd-1", canBackground: true },
		});
		host.procs[0]?.stdout("one\ntwo\n");
		expect(updates.at(-1)).toEqual({
			content: [{ type: "text", text: "early\none\ntwo" }],
			details: { taskId: "cmd-1", canBackground: true },
		});
		host.procs[0]?.exit(0);
		await fgPromise;

		// Start a quiet background task to test empty initial onUpdate + /tasks list, /tasks <id>, /tasks stop
		const quietUpdates: unknown[] = [];
		const bgPromise = bash?.execute(
			"u2",
			{ command: "quiet", waitMsBeforeAsync: 500 },
			undefined,
			(partial) => quietUpdates.push(partial),
			{
				...host.ctx,
				hasUI: false,
			},
		);
		await vi.waitFor(() => expect(quietUpdates).toHaveLength(1));
		expect(quietUpdates[0]).toEqual({
			content: [{ type: "text", text: "" }],
			details: { taskId: "cmd-2", canBackground: false },
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		host.clock.advance(500);
		await bgPromise;

		// /tasks list (headless -> skips UI_OPEN_EVENT and notifies list)
		await tasksCmd?.handler("", headlessCmdCtx);
		expect(host.notify).toHaveBeenCalledWith(expect.stringContaining("cmd-2"), "info");
		host.notify.mockClear();

		// /tasks cmd-1 (with output) & /tasks cmd-2 (no output) & /tasks missing (error)
		await tasksCmd?.handler("cmd-1", headlessCmdCtx);
		expect(host.notify).toHaveBeenCalledWith(expect.stringContaining("two"), "info");
		host.notify.mockClear();

		await tasksCmd?.handler("cmd-2", headlessCmdCtx);
		expect(host.notify).toHaveBeenCalledWith(expect.stringContaining("(no output)"), "info");
		host.notify.mockClear();

		await tasksCmd?.handler("missing", headlessCmdCtx);
		expect(host.notify).toHaveBeenCalledWith('No task "missing"', "error");
		host.notify.mockClear();

		// /tasks with claimed UI_OPEN_EVENT does not notify
		host.pi.events.on(UI_OPEN_EVENT, (raw) => {
			(raw as UiOpenPayload).handled?.();
		});
		await tasksCmd?.handler("cmd-2", cmdCtx);
		expect(openEvents.at(-1)).toMatchObject({ version: 1, sessionId: "sess-1", target: "task", taskId: "cmd-2" });
		expect(host.notify).not.toHaveBeenCalled();

		// /tasks stop validation, missing id, and valid id
		await tasksCmd?.handler("stop", cmdCtx);
		expect(host.notify).toHaveBeenCalledWith("usage: /tasks stop <id>", "warning");
		host.notify.mockClear();

		await tasksCmd?.handler("stop missing", cmdCtx);
		expect(host.notify).toHaveBeenCalledWith('No task "missing"', "error");
		host.notify.mockClear();

		await tasksCmd?.handler("stop cmd-2", cmdCtx);
		expect(host.notify).toHaveBeenCalledWith("Stopped cmd-2 (stopped).", "info");
		host.notify.mockClear();

		// Child session ignores /tasks
		const childRec = createRecordingPi({
			overrides: { getSessionName: () => "Explore#12345678", appendEntry: vi.fn() },
		});
		registerTasks(childRec.pi, { monitorRoot: host.root, clock: host.clock });
		const childNotify = vi.fn();
		await childRec.commands
			.get("tasks")
			?.handler("", { ...host.ctx, ui: { ...host.ctx.ui, notify: childNotify } } as unknown as ExtensionCommandContext);
		expect(childNotify).not.toHaveBeenCalled();

		for (const h of host.rec.handlers.get("session_shutdown") ?? []) await h({}, host.ctx);
	});

	it("ignores Kitty ctrl+b key releases, does not consume failed backgroundNow, and preserves early onProgress output", async () => {
		const root = makeTestTempDir("tasks-early-ctrlb-", onTestFinished);
		const clock = new FakeClock();
		const procs: StubProcess[] = [];
		const rec = createRecordingPi({ overrides: { getSessionName: () => undefined, appendEntry: vi.fn() } });
		let terminalInput: ((data: string) => { consume?: boolean } | undefined) | undefined;
		const ctx = {
			cwd: "/tmp",
			hasUI: true,
			sessionManager: { getSessionId: () => "sess-early", getSessionFile: () => undefined, getBranch: () => [] },
			ui: {
				notify: vi.fn(),
				onTerminalInput: (fn: (data: string) => { consume?: boolean } | undefined) => {
					terminalInput = fn;
					return () => {
						terminalInput = undefined;
					};
				},
			},
		} as unknown as ExtensionToolContext;
		registerTasks(rec.pi, {
			monitorRoot: root,
			clock,
			spawnProcess: async (_argv, opts) => {
				const proc = new StubProcess(9500 + procs.length, opts, clock.now());
				// Simulate a child ignoring SIGTERM during grace so terminalInput stays attached after abort
				proc.terminate = () => {};
				procs.push(proc);
				opts.onSpawn?.(proc);
				// Emit early output synchronously during spawn before startCommand resolves
				proc.stdout("early-banner\n");
				return proc;
			},
		});
		for (const h of rec.handlers.get("session_start") ?? []) await h({}, ctx);

		const updates: Array<{ content: Array<{ text: string }>; details?: unknown }> = [];
		const ac = new AbortController();
		const bash = rec.tools.get("bash");
		const run = bash?.execute(
			"e1",
			{ command: "server" },
			ac.signal,
			(u) => updates.push(u as { content: Array<{ text: string }>; details?: unknown }),
			ctx,
		);
		await vi.waitFor(() => expect(terminalInput).toBeDefined());
		// Early output was streamed via onProgress and NOT overwritten by an empty update
		expect(updates).toHaveLength(1);
		expect(updates[0]).toMatchObject({
			content: [{ text: "early-banner" }],
			details: { taskId: "cmd-1", canBackground: true },
		});

		// Kitty ctrl+b key-release event must be ignored
		expect(terminalInput).toBeDefined();
		expect(terminalInput?.("\x1b[98;5:3u")).toBeUndefined();

		// Abort puts the command in stopRequested while still in SIGTERM grace -> ctrl+b returns undefined (not consumed)
		ac.abort();
		expect(terminalInput).toBeDefined();
		expect(terminalInput?.("\x02")).toBeUndefined();
		procs[0]?.exit(null, "SIGKILL");
		await run;

		// Pre-aborted signal with no early output skips initial empty onUpdate
		const updates2: unknown[] = [];
		const preAborted = new AbortController();
		preAborted.abort();
		const run2 = bash?.execute("e2", { command: "noop" }, preAborted.signal, (u) => updates2.push(u), ctx);
		await vi.waitFor(() => expect(procs).toHaveLength(2));
		procs[1]?.exit(null, "SIGKILL");
		await run2;
		expect(updates2).toHaveLength(1); // only early-banner from spawn; no extra empty update

		for (const h of rec.handlers.get("session_shutdown") ?? []) await h({}, ctx);
	});

	it("persists schedules via pi.appendEntry and restores them on session_start and session_tree", async () => {
		const root = makeTestTempDir("tasks-restore-", onTestFinished);
		const startMs = Date.UTC(2026, 0, 1, 12, 0, 0);
		const clock = new FakeClock(startMs);
		const branch: unknown[] = [
			{
				type: "custom",
				customType: SCHEDULE_STATE_ENTRY_TYPE,
				data: {
					version: 1,
					schedules: [
						{
							id: "sched-1",
							title: "restored timer",
							kind: "timer",
							prompt: "check deploy",
							fireAtMs: startMs + 5_000,
							iterations: 0,
						},
					],
				},
			},
		];
		const rec = createRecordingPi({
			overrides: { getSessionName: () => undefined },
		});
		registerTasks(rec.pi, { monitorRoot: root, clock, coalesceMs: 0 });

		const ctx = {
			cwd: "/tmp",
			hasUI: false,
			sessionManager: {
				getSessionId: () => "sess-restore",
				getSessionFile: () => undefined,
				getBranch: () => branch,
			},
			ui: { notify: vi.fn(), onTerminalInput: () => () => {} },
		} as unknown as ExtensionToolContext;

		// session_tree before session_start is a safe no-op
		for (const h of rec.handlers.get("session_tree") ?? []) await h({}, ctx);

		// session_start restores persisted schedule from branch
		for (const h of rec.handlers.get("session_start") ?? []) await h({}, ctx);
		const manage = rec.tools.get("manage_task");
		const list1 = await manage?.execute("l1", { action: "list" }, undefined, undefined, ctx);
		expect(list1?.content[0]).toMatchObject({ text: expect.stringContaining("sched-1") });

		// Creating a new schedule persists via pi.appendEntry
		const schedule = rec.tools.get("schedule");
		await schedule?.execute("s2", { prompt: "second timer", durationSeconds: 20 }, undefined, undefined, ctx);
		expect(rec.entries.some((e) => e.customType === SCHEDULE_STATE_ENTRY_TYPE)).toBe(true);

		// session_tree to a branch with no schedules clears active schedules
		branch.length = 0;
		for (const h of rec.handlers.get("session_tree") ?? []) await h({}, ctx);
		const list2 = await manage?.execute("l2", { action: "list" }, undefined, undefined, ctx);
		expect(list2?.content[0]).toMatchObject({ text: "No tasks." });

		for (const h of rec.handlers.get("session_shutdown") ?? []) await h({}, ctx);
	});
});

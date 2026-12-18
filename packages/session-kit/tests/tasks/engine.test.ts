import { FakeClock } from "@nredd/pi-test-lib/clock";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { Clock } from "../../src/clock.ts";
import type { TasksChangedPayload, WakeupNotice } from "../../src/contracts.ts";
import { MonitorManager } from "../../src/monitor/manager.ts";
import type { ExitInfo, MonitorProcess, SpawnOptions } from "../../src/monitor/process.ts";
import {
	MAX_TIMEOUT_MS,
	type PersistedScheduleState,
	readPersistedSchedules,
	SCHEDULE_STATE_ENTRY_TYPE,
	TaskEngine,
} from "../../src/tasks/engine.ts";

class FakeProcess implements MonitorProcess {
	readonly pid: number;
	readonly startedAt: number;
	readonly exited: Promise<ExitInfo>;
	readonly stdinChunks: string[] = [];
	terminated = false;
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
				this.stdinChunks.push(data);
			};
		}
	}

	writeStdin?: (data: string) => void;

	emitStdout(text: string): void {
		void this.opts.onStdout(Buffer.from(text));
	}

	emitStderr(text: string): void {
		void this.opts.onStderr(Buffer.from(text));
	}

	exit(exitCode: number | null, signal: NodeJS.Signals | null = null): void {
		this.finish({ exitCode, signal });
	}

	terminate(): void {
		this.terminated = true;
		this.finish({ exitCode: null, signal: "SIGTERM" });
	}

	killNow(): void {
		this.terminated = true;
		this.finish({ exitCode: null, signal: "SIGKILL" });
	}
}

function setupEngine(startMs = Date.UTC(2026, 0, 1, 12, 0, 0)) {
	const root = makeTestTempDir("task-engine-", onTestFinished);
	const clock = new FakeClock(startMs);
	const wakeups: WakeupNotice[] = [];
	const publishes: TasksChangedPayload[] = [];
	const procs: FakeProcess[] = [];
	let nextPid = 4000;

	const spawnProcess = async (_argv: readonly string[], opts: SpawnOptions): Promise<MonitorProcess> => {
		const proc = new FakeProcess(++nextPid, opts, clock.now());
		procs.push(proc);
		opts.onSpawn?.(proc);
		return proc;
	};

	const engine = new TaskEngine({
		sessionId: "s1",
		root,
		clock,
		spawnProcess,
		onWakeup: (n) => wakeups.push(n),
		onPublish: (p) => publishes.push(p),
	});
	onTestFinished(async () => {
		await engine.dispose();
	});
	return { root, clock, wakeups, publishes, procs, engine, spawnProcess };
}

describe("TaskEngine", () => {
	it("runs foreground commands to completion, handles timeouts and aborts, and rejects invalid wakePattern", async () => {
		const { engine, procs, clock } = setupEngine();

		await expect(engine.startCommand({ command: "echo hi", cwd: "/tmp", wakePattern: "[" })).rejects.toThrow(
			"Invalid wakePattern",
		);

		const h1 = await engine.startCommand({
			command: "echo hi",
			cwd: "/tmp",
			toolSummary: "Say hi",
			wakePattern: "hello",
		});
		procs[0]?.emitStdout("hello\npartial-out");
		procs[0]?.emitStderr("warn\npartial-err");
		procs[0]?.exit(0);
		const r1 = await h1.outcome;
		expect(r1).toMatchObject({
			backgrounded: false,
			exitCode: 0,
			timedOut: false,
			aborted: false,
			output: "hello\nwarn\npartial-out\npartial-err",
		});
		expect(h1.backgroundNow()).toBe(false);

		// Timeout path
		const h2 = await engine.startCommand({ command: "sleep 10", cwd: "/tmp", timeoutSeconds: 5 });
		clock.advance(5_000);
		const r2 = await h2.outcome;
		expect(r2).toMatchObject({ backgrounded: false, timedOut: true });
		expect(engine.getSnapshot(h2.taskId)?.status).toBe("failed");

		// Pre-aborted signal path
		const ac = new AbortController();
		ac.abort();
		const h3 = await engine.startCommand({ command: "sleep 10", cwd: "/tmp" }, ac.signal);
		const r3 = await h3.outcome;
		expect(r3).toMatchObject({ backgrounded: false, aborted: true });
		expect(engine.getSnapshot(h3.taskId)?.status).toBe("stopped");

		// Mid-run abort path
		const ac2 = new AbortController();
		const h4 = await engine.startCommand({ command: "sleep 10", cwd: "/tmp" }, ac2.signal);
		ac2.abort();
		const r4 = await h4.outcome;
		expect(r4).toMatchObject({ backgrounded: false, aborted: true });
	});

	it("promotes commands via waitMsBeforeAsync, fires notificationTimeoutSeconds (unless isDaemon), wakes on exit and wakePattern, and supports pty sendInput", async () => {
		const { engine, procs, clock, wakeups } = setupEngine();

		const h1 = await engine.startCommand({
			command: "run-server",
			cwd: "/tmp",
			waitMsBeforeAsync: 1_000,
			notificationTimeoutSeconds: 10,
			wakePattern: "READY",
			pty: true,
		});
		procs[0]?.emitStdout("booting\n");
		clock.advance(1_000);
		const r1 = await h1.outcome;
		expect(r1).toMatchObject({ backgrounded: true, taskId: "cmd-1", status: "running", outputPreview: "booting" });

		// PTY sendInput
		expect(engine.sendInput("cmd-1", "ping\n")).toEqual({ ok: true });
		expect(procs[0]?.stdinChunks).toEqual(["ping\n"]);
		const controls = engine.getControls("cmd-1");
		expect(controls?.readOutput(10).lines).toEqual(["booting"]);
		controls?.sendInput?.("pong\n");
		expect(procs[0]?.stdinChunks).toEqual(["ping\n", "pong\n"]);

		// Notification timeout without killing
		clock.advance(10_000);
		expect(wakeups.some((w) => w.content.includes("still running after 10s"))).toBe(true);

		// Wake pattern: non-matching line then matching line via real BoundedMatcher worker
		procs[0]?.emitStdout("still booting\n");
		procs[0]?.emitStdout("READY now\n");
		await vi.waitFor(() => {
			expect(wakeups.some((w) => w.content.includes("matched /READY/"))).toBe(true);
		});
		expect(engine.getSnapshot("cmd-1")?.status).toBe("matched");
		// Match again while already matched
		procs[0]?.emitStdout("READY again\n");

		// Exit wakeup for backgrounded command
		procs[0]?.exit(1);
		await vi.waitFor(() => {
			expect(engine.getSnapshot("cmd-1")?.status).toBe("failed");
		});
		expect(wakeups.some((w) => w.content.includes("exited with code 1"))).toBe(true);
		expect(engine.sendInput("cmd-1", "late")).toEqual({ ok: false, error: expect.stringContaining("not running") });

		// Daemon suppresses notificationTimeoutSeconds and non-PTY refuses sendInput
		const h2 = await engine.startCommand({
			command: "daemon",
			cwd: "/tmp",
			waitMsBeforeAsync: 500,
			isDaemon: true,
			notificationTimeoutSeconds: 5,
		});
		clock.advance(500);
		await h2.outcome;
		const beforeCount = wakeups.length;
		clock.advance(10_000);
		expect(wakeups).toHaveLength(beforeCount);
		expect(engine.sendInput(h2.taskId, "x")).toEqual({ ok: false, error: expect.stringContaining("pty: true") });
		expect(engine.sendInput("missing", "x")).toEqual({ ok: false, error: 'No task "missing"' });

		await engine.getControls(h2.taskId)?.stop();
		expect(engine.getSnapshot(h2.taskId)?.status).toBe("stopped");
		// Killing an already stopped command and schedule is idempotent
		expect((await engine.killTask(h2.taskId))?.status).toBe("stopped");

		// Backgrounded command exiting cleanly (0) with no output, and exiting by signal, and abort ignored after background
		const acBg = new AbortController();
		const h3 = await engine.startCommand({ command: "ok-bg", cwd: "/tmp", waitMsBeforeAsync: 500 }, acBg.signal);
		clock.advance(500);
		await h3.outcome;
		acBg.abort(); // ignored because already backgrounded
		procs[2]?.exit(0);
		await vi.waitFor(() => expect(engine.getSnapshot(h3.taskId)?.status).toBe("completed"));
		expect(wakeups.some((w) => w.senderId === h3.taskId && w.priority === "normal")).toBe(true);

		const h4 = await engine.startCommand({ command: "sig-bg", cwd: "/tmp", waitMsBeforeAsync: 500 });
		clock.advance(500);
		await h4.outcome;
		procs[3]?.exit(null, "SIGKILL");
		await vi.waitFor(() => expect(engine.getSnapshot(h4.taskId)?.status).toBe("failed"));
		expect(wakeups.some((w) => w.senderId === h4.taskId && w.content.includes("SIGKILL"))).toBe(true);
		expect(engine.getSnapshot(h4.taskId)?.summary).toContain("SIGKILL");

		const h5 = await engine.startCommand({ command: "null-bg", cwd: "/tmp", waitMsBeforeAsync: 500 });
		clock.advance(500);
		await h5.outcome;
		procs[4]?.exit(null, null);
		await vi.waitFor(() => expect(engine.getSnapshot(h5.taskId)?.status).toBe("failed"));
		expect(wakeups.some((w) => w.senderId === h5.taskId && w.content.includes("code ?"))).toBe(true);
	});

	it("handles one-shot timers, timerCondition early cancellation, cron schedules with maxIterations, and killTask", async () => {
		const { engine, clock, wakeups } = setupEngine(new Date(2026, 0, 1, 12, 0, 0).getTime());

		expect(() => engine.createSchedule({ prompt: "  ", durationSeconds: 5 })).toThrow("non-empty");
		expect(() => engine.createSchedule({ prompt: "x" })).toThrow("exactly one");
		expect(() => engine.createSchedule({ prompt: "x", durationSeconds: 5, cronExpression: "* * * * *" })).toThrow(
			"exactly one",
		);
		expect(() => engine.createSchedule({ prompt: "x", durationSeconds: 0 })).toThrow("positive number");
		expect(() => engine.createSchedule({ prompt: "x", cronExpression: "* * * * *", maxIterations: 0 })).toThrow(
			"positive integer",
		);
		expect(() => engine.createSchedule({ prompt: "x", cronExpression: "0 0 30 2 *" })).toThrow("no upcoming run");

		// One-shot timer that fires
		const t1 = engine.createSchedule({ prompt: "check build", durationSeconds: 10 });
		expect(t1).toMatchObject({ id: "sched-1", kind: "schedule", status: "running" });
		clock.advance(10_000);
		expect(wakeups.at(-1)).toMatchObject({ senderId: "sched-1", kind: "schedule", content: "check build" });
		expect(engine.getSnapshot("sched-1")?.status).toBe("completed");

		// One-shot timers with timerCondition ("any", specific sender, "never")
		const tAny = engine.createSchedule({ prompt: "wait any", durationSeconds: 30, timerCondition: "any" });
		const tSpecific = engine.createSchedule({ prompt: "wait cmd-9", durationSeconds: 30, timerCondition: "cmd-9" });
		const tNever = engine.createSchedule({ prompt: "wait never", durationSeconds: 30, timerCondition: "never" });

		// Self notice does not self-cancel
		expect(
			engine.cancelMatchingTimers({
				version: 1,
				sessionId: "s1",
				senderId: tAny.id,
				kind: "schedule",
				timestamp: clock.now(),
				content: "self",
			}),
		).toEqual([]);

		// Notice from cmd-9 cancels tAny and tSpecific, not tNever
		const cancelled = engine.cancelMatchingTimers({
			version: 1,
			sessionId: "s1",
			senderId: "cmd-9",
			kind: "command",
			timestamp: clock.now(),
			content: "done",
		});
		expect(cancelled).toEqual([tAny.id, tSpecific.id]);
		expect(engine.getSnapshot(tAny.id)?.status).toBe("stopped");
		expect(engine.getSnapshot(tSpecific.id)?.status).toBe("stopped");
		expect(engine.getSnapshot(tNever.id)?.status).toBe("running");

		// Stop via controls (and killing again is idempotent)
		await engine.getControls(tNever.id)?.stop();
		expect(engine.getSnapshot(tNever.id)?.status).toBe("stopped");
		expect((await engine.killTask(tNever.id))?.status).toBe("stopped");
		expect(
			engine
				.getControls(tNever.id)
				?.readOutput()
				.lines.some((l) => l.includes("Stopped")),
		).toBe(true);

		// Cron schedule with maxIterations: 2
		const cron = engine.createSchedule({
			prompt: "poll",
			cronExpression: "* * * * *",
			maxIterations: 2,
			isDaemon: true,
		});
		expect(cron.isDaemon).toBe(true);
		clock.advance(60_000);
		expect(wakeups.filter((w) => w.senderId === cron.id)).toHaveLength(1);
		expect(engine.getSnapshot(cron.id)?.status).toBe("running");
		clock.advance(60_000);
		expect(wakeups.filter((w) => w.senderId === cron.id)).toHaveLength(2);
		expect(engine.getSnapshot(cron.id)?.status).toBe("completed");

		expect(await engine.killTask("unknown-id")).toBeUndefined();
	});

	it("handles early output during spawn and default TaskEngine options", async () => {
		const root = makeTestTempDir("task-early-", onTestFinished);
		const clock = new FakeClock();
		const engine = new TaskEngine({
			sessionId: "s-early",
			root,
			clock,
			spawnProcess: async (_argv, opts) => {
				const proc = new FakeProcess(9999, opts, clock.now());
				opts.onSpawn?.(proc);
				proc.emitStdout("early-line\n");
				return proc;
			},
			onWakeup: () => {},
			onPublish: () => {},
		});
		const h = await engine.startCommand({ command: "early", cwd: "/tmp" });
		await engine.killTask(h.taskId);
		expect(engine.getControls(h.taskId)?.readOutput().lines).toContain("early-line");
		expect(engine.getControls("nope")).toBeUndefined();
		await engine.dispose();

		// Default options construction
		const def = new TaskEngine({ sessionId: "s-def", onWakeup: () => {}, onPublish: () => {} });
		expect(def.listSnapshots()).toEqual([]);
		await def.dispose();
	});

	it("bridges MonitorManager tasks into unified snapshots, controls, and killTask", async () => {
		const { root, clock, engine, spawnProcess, procs } = setupEngine();
		const mgr = new MonitorManager({
			sessionId: "s1",
			root,
			clock,
			spawnMonitor: spawnProcess,
			send: () => {},
		});
		engine.attachMonitorManager(mgr);
		await mgr.start({ argv: ["tail", "-f", "log"], name: "logs" }, "/tmp");
		expect(engine.listSnapshots().some((t) => t.id === "m1" && t.kind === "monitor" && t.title === "logs")).toBe(true);
		expect(engine.getSnapshot("m1")?.status).toBe("running");

		procs[0]?.emitStdout("line 1\n");
		const controls = engine.getControls("m1");
		expect(controls?.readOutput(10).lines).toContain("line 1");
		expect(engine.getControls("missing")).toBeUndefined();

		const killed = await engine.killTask("m1");
		expect(killed?.status).toBe("stopped");
		expect(await engine.killTask("missing-monitor")).toBeUndefined();
		expect(engine.payload().getControls("m1")).toBeDefined();
		await mgr.dispose();

		await engine.dispose();
		engine.publish(); // no-op after dispose
		await engine.dispose(); // idempotent
		await expect(engine.startCommand({ command: "echo no", cwd: "/tmp" })).rejects.toThrow("shutting down");
		expect(() => engine.createSchedule({ prompt: "no", durationSeconds: 1 })).toThrow("shutting down");
	});

	it("chunks >24.85-day timers and crons at MAX_TIMEOUT_MS without firing early", async () => {
		const root = makeTestTempDir("task-chunk-", onTestFinished);
		const startMs = new Date(2026, 0, 1, 0, 0, 0).getTime();
		const baseClock = new FakeClock(startMs);
		const recordedDelays: number[] = [];
		const clock: Clock = {
			now: () => baseClock.now(),
			setTimeout: (fn, ms) => {
				recordedDelays.push(ms);
				return baseClock.setTimeout(fn, ms);
			},
			setInterval: (fn, ms) => baseClock.setInterval(fn, ms),
		};
		const wakeups: WakeupNotice[] = [];
		const engine = new TaskEngine({
			sessionId: "s-chunk",
			root,
			clock,
			onWakeup: (n) => wakeups.push(n),
			onPublish: () => {},
		});
		onTestFinished(async () => {
			await engine.dispose();
		});

		// 30-day one-shot timer (> 24.85 days = 2_147_483_647 ms)
		const thirtyDaysSec = 30 * 86_400;
		const thirtyDaysMs = thirtyDaysSec * 1000;
		const timerSnap = engine.createSchedule({ prompt: "monthly check", durationSeconds: thirtyDaysSec });
		expect(recordedDelays[0]).toBe(MAX_TIMEOUT_MS);

		baseClock.advance(MAX_TIMEOUT_MS);
		expect(wakeups).toHaveLength(0);
		expect(engine.getSnapshot(timerSnap.id)?.status).toBe("running");

		const remainingTimerMs = thirtyDaysMs - MAX_TIMEOUT_MS;
		expect(recordedDelays[1]).toBe(remainingTimerMs);
		baseClock.advance(remainingTimerMs);
		expect(wakeups).toHaveLength(1);
		expect(wakeups[0]).toMatchObject({
			senderId: timerSnap.id,
			timestamp: startMs + thirtyDaysMs,
			content: "monthly check",
		});
		expect(engine.getSnapshot(timerSnap.id)?.status).toBe("completed");

		// Cron scheduled for April 1 00:00 (from Jan 31 00:00 = 60 days away, > 2 * MAX_TIMEOUT_MS)
		recordedDelays.length = 0;
		const targetApril1 = new Date(2026, 3, 1, 0, 0, 0).getTime();
		const cronSnap = engine.createSchedule({
			prompt: "april fools",
			cronExpression: "0 0 1 4 *",
			maxIterations: 1,
		});
		expect(recordedDelays[0]).toBe(MAX_TIMEOUT_MS);

		baseClock.advance(MAX_TIMEOUT_MS);
		expect(wakeups).toHaveLength(1);
		expect(engine.getSnapshot(cronSnap.id)?.status).toBe("running");

		baseClock.advance(MAX_TIMEOUT_MS);
		expect(wakeups).toHaveLength(1);
		expect(engine.getSnapshot(cronSnap.id)?.status).toBe("running");

		baseClock.advance(targetApril1 - baseClock.now());
		expect(wakeups).toHaveLength(2);
		expect(wakeups[1]).toMatchObject({
			senderId: cronSnap.id,
			timestamp: targetApril1,
			content: "april fools",
		});
		expect(engine.getSnapshot(cronSnap.id)?.status).toBe("completed");
		expect(recordedDelays.every((d) => d >= 1 && d <= MAX_TIMEOUT_MS)).toBe(true);
	});

	it("re-arms without double-firing when a cron timer wakes 1ms early", async () => {
		const root = makeTestTempDir("task-early-wake-", onTestFinished);
		const startMs = new Date(2026, 0, 1, 12, 0, 0).getTime();
		const baseClock = new FakeClock(startMs);
		let simulateEarlyOnce = true;
		const clock: Clock = {
			now: () => baseClock.now(),
			setTimeout: (fn, ms) => {
				if (simulateEarlyOnce && ms === 60_000) {
					simulateEarlyOnce = false;
					// Wake 1ms before the scheduled minute boundary.
					return baseClock.setTimeout(fn, ms - 1);
				}
				return baseClock.setTimeout(fn, ms);
			},
			setInterval: (fn, ms) => baseClock.setInterval(fn, ms),
		};
		const wakeups: WakeupNotice[] = [];
		const engine = new TaskEngine({
			sessionId: "s-early-wake",
			root,
			clock,
			onWakeup: (n) => wakeups.push(n),
			onPublish: () => {},
		});
		onTestFinished(async () => {
			await engine.dispose();
		});

		const cronSnap = engine.createSchedule({
			prompt: "every minute",
			cronExpression: "* * * * *",
			maxIterations: 2,
		});

		// Advance to 12:00:59.999 (1ms early wake) -> must re-arm without firing
		baseClock.advance(59_999);
		expect(wakeups).toHaveLength(0);
		expect(engine.getSnapshot(cronSnap.id)?.status).toBe("running");

		// Advance the final 1ms to 12:01:00.000 -> fires once for 12:01
		baseClock.advance(1);
		expect(wakeups).toHaveLength(1);
		expect(wakeups[0]?.timestamp).toBe(startMs + 60_000);

		// Advance 59_999ms to 12:01:59.999 -> must NOT double-fire during 12:01
		baseClock.advance(59_999);
		expect(wakeups).toHaveLength(1);

		// Advance 1ms to 12:02:00.000 -> fires second run and completes
		baseClock.advance(1);
		expect(wakeups).toHaveLength(2);
		expect(wakeups[1]?.timestamp).toBe(startMs + 120_000);
		expect(engine.getSnapshot(cronSnap.id)?.status).toBe("completed");
	});

	it("terminates and cleans up a command if dispose() races with spawnProcess()", async () => {
		const root = makeTestTempDir("task-dispose-race-", onTestFinished);
		const clock = new FakeClock();
		let spawnedProc: FakeProcess | undefined;
		let engine!: TaskEngine;
		engine = new TaskEngine({
			sessionId: "s-race",
			root,
			clock,
			spawnProcess: async (_argv, opts) => {
				const proc = new FakeProcess(7777, opts, clock.now());
				spawnedProc = proc;
				opts.onSpawn?.(proc);
				await engine.dispose();
				return proc;
			},
			onWakeup: () => {},
			onPublish: () => {},
		});

		await expect(engine.startCommand({ command: "sleep 60", cwd: "/tmp" })).rejects.toThrow(
			"Task engine is shutting down",
		);
		expect(spawnedProc).toBeDefined();
		expect(engine.listSnapshots()).toEqual([]);
	});

	it("stopAll stops running commands and schedules while keeping snapshots readable", async () => {
		const { engine, procs, clock } = setupEngine();
		// One running schedule and one already-stopped schedule
		const sRun = engine.createSchedule({ prompt: "still running", durationSeconds: 60 });
		const sStopped = engine.createSchedule({ prompt: "already stopped", durationSeconds: 60 });
		await engine.killTask(sStopped.id);

		// One completed command, one plain running command, and one matched backgrounded command with timers
		const cDone = await engine.startCommand({ command: "echo done", cwd: "/tmp" });
		procs[0]?.exit(0, null);
		await cDone.outcome;

		const cPlain = await engine.startCommand({ command: "sleep 10", cwd: "/tmp", waitMsBeforeAsync: 500 });
		clock.advance(500);
		await cPlain.outcome;

		const cMatched = await engine.startCommand({
			command: "watch",
			cwd: "/tmp",
			waitMsBeforeAsync: 500,
			timeoutSeconds: 60,
			notificationTimeoutSeconds: 30,
			wakePattern: "READY",
		});
		clock.advance(500);
		await cMatched.outcome;
		procs[2]?.emitStdout("READY\n");
		await vi.waitFor(() => {
			expect(engine.getSnapshot(cMatched.taskId)?.status).toBe("matched");
		});

		// First stopAll stops all running/matched work while keeping snapshots readable
		await engine.stopAll();
		expect(engine.getSnapshot(sRun.id)?.status).toBe("stopped");
		expect(engine.getSnapshot(sStopped.id)?.status).toBe("stopped");
		expect(engine.getSnapshot(cDone.taskId)?.status).toBe("completed");
		expect(engine.getSnapshot(cPlain.taskId)?.status).toBe("stopped");
		expect(engine.getSnapshot(cMatched.taskId)?.status).toBe("stopped");

		// Second stopAll with nothing running is a no-op
		await engine.stopAll();
	});

	it("refuses background promotion after timeout or abort during the SIGTERM grace window", async () => {
		const root = makeTestTempDir("task-grace-bg-", onTestFinished);
		const clock = new FakeClock();
		const wakeups: WakeupNotice[] = [];
		const slowProcs: Array<{ proc: MonitorProcess; finish: (info: ExitInfo) => void }> = [];
		const engine = new TaskEngine({
			sessionId: "s-grace",
			root,
			clock,
			spawnProcess: async (_argv, opts) => {
				let finish!: (info: ExitInfo) => void;
				const exited = new Promise<ExitInfo>((resolve) => {
					finish = resolve;
				});
				const proc: MonitorProcess = {
					pid: 6000 + slowProcs.length,
					startedAt: clock.now(),
					exited,
					terminate() {
						// Simulate a process ignoring SIGTERM until SIGKILL resolves `exited`.
					},
					killNow() {
						finish({ exitCode: null, signal: "SIGKILL" });
					},
				};
				slowProcs.push({ proc, finish });
				opts.onSpawn?.(proc);
				return proc;
			},
			onWakeup: (n) => wakeups.push(n),
			onPublish: () => {},
		});
		onTestFinished(async () => {
			await engine.dispose();
		});

		// 1. Timeout fires before waitMsBeforeAsync -> cannot promote during SIGTERM grace window
		const hTimeout = await engine.startCommand({
			command: "ignore-term",
			cwd: "/tmp",
			timeoutSeconds: 1,
			waitMsBeforeAsync: 2_000,
		});
		clock.advance(1_000);
		clock.advance(2_000);
		expect(hTimeout.backgroundNow()).toBe(false);
		slowProcs[0]?.finish({ exitCode: null, signal: "SIGKILL" });
		await expect(hTimeout.outcome).resolves.toMatchObject({ backgrounded: false, timedOut: true });
		expect(wakeups).toHaveLength(0);

		// 2. Abort fires before waitMsBeforeAsync -> cannot promote during SIGTERM grace window
		const ac = new AbortController();
		const hAbort = await engine.startCommand(
			{ command: "ignore-term-abort", cwd: "/tmp", waitMsBeforeAsync: 2_000 },
			ac.signal,
		);
		ac.abort();
		clock.advance(2_000);
		expect(hAbort.backgroundNow()).toBe(false);
		slowProcs[1]?.finish({ exitCode: null, signal: "SIGKILL" });
		await expect(hAbort.outcome).resolves.toMatchObject({ backgrounded: false, aborted: true });
		expect(wakeups).toHaveLength(0);

		// 3. Pre-aborted signal with waitMsBeforeAsync never arms waitTimer or promotes
		const preAborted = new AbortController();
		preAborted.abort();
		const hPre = await engine.startCommand(
			{ command: "pre-aborted", cwd: "/tmp", waitMsBeforeAsync: 500 },
			preAborted.signal,
		);
		clock.advance(1_000);
		expect(hPre.backgroundNow()).toBe(false);
		slowProcs[2]?.finish({ exitCode: null, signal: "SIGKILL" });
		await expect(hPre.outcome).resolves.toMatchObject({ backgrounded: false, aborted: true });
	});

	it("streams last 5 lines via onProgress only while foreground and unsettled", async () => {
		const { engine, procs } = setupEngine();
		const progress: string[] = [];
		const h1 = await engine.startCommand({
			command: "seq 1 6",
			cwd: "/tmp",
			onProgress: (tail) => progress.push(tail),
		});
		procs[0]?.emitStdout("l1\nl2\nl3\nl4\nl5\nl6\n");
		expect(progress.at(-1)).toBe("l2\nl3\nl4\nl5\nl6");
		const countBeforeExit = progress.length;
		procs[0]?.exit(0);
		await h1.outcome;
		// Late output after outcomeSettled does not invoke onProgress
		procs[0]?.emitStdout("late\n");
		expect(progress).toHaveLength(countBeforeExit);

		// Backgrounded command stops invoking onProgress
		const bgProgress: string[] = [];
		const h2 = await engine.startCommand({
			command: "bg-progress",
			cwd: "/tmp",
			onProgress: (tail) => bgProgress.push(tail),
		});
		procs[1]?.emitStdout("before-bg\n");
		expect(bgProgress).toEqual(["before-bg"]);
		expect(h2.backgroundNow()).toBe(true);
		await h2.outcome;
		procs[1]?.emitStdout("after-bg\n");
		expect(bgProgress).toEqual(["before-bg"]);
		procs[1]?.exit(0);
	});

	it("persists active schedules and restores overdue/future timers and cron schedules cleanly", async () => {
		const root = makeTestTempDir("task-persist-", onTestFinished);
		const startMs = Date.UTC(2026, 0, 1, 12, 0, 0);
		const clock = new FakeClock(startMs);
		const wakeups: WakeupNotice[] = [];
		const persistedStates: PersistedScheduleState[] = [];
		const engine = new TaskEngine({
			sessionId: "s-persist",
			root,
			clock,
			onWakeup: (n) => wakeups.push(n),
			onPublish: () => {},
			onPersistSchedules: (state) => persistedStates.push(state),
		});
		onTestFinished(async () => {
			await engine.dispose();
		});

		// Create timer + cron -> persisted
		const t1 = engine.createSchedule({
			prompt: "one-shot",
			durationSeconds: 30,
			timerCondition: "any",
			isDaemon: true,
		});
		const c1 = engine.createSchedule({ prompt: "every-min", cronExpression: "* * * * *", maxIterations: 2 });
		expect(persistedStates.at(-1)?.schedules).toHaveLength(2);

		// Cancel timer via timerCondition -> persisted without t1
		engine.cancelMatchingTimers({
			version: 1,
			sessionId: "s-persist",
			senderId: "cmd-1",
			kind: "command",
			priority: "normal",
			timestamp: clock.now(),
			content: "done",
		});
		expect(persistedStates.at(-1)?.schedules.map((s) => s.id)).toEqual([c1.id]);

		// Cron fires once -> persisted with iterations: 1; kill removes it
		clock.advance(60_000);
		expect(persistedStates.at(-1)?.schedules[0]?.iterations).toBe(1);
		await engine.killTask(c1.id);
		expect(persistedStates.at(-1)?.schedules).toEqual([]);

		// readPersistedSchedules validates entries and picks latest
		expect(readPersistedSchedules([])).toEqual([]);
		expect(readPersistedSchedules([{ type: "custom", customType: SCHEDULE_STATE_ENTRY_TYPE, data: null }])).toEqual([]);
		expect(
			readPersistedSchedules([
				{ type: "custom", customType: SCHEDULE_STATE_ENTRY_TYPE, data: { version: 2, schedules: [] } },
			]),
		).toEqual([]);
		const parsed = readPersistedSchedules([
			{ type: "message", message: { role: "user", content: "hi" } },
			{
				type: "custom",
				customType: SCHEDULE_STATE_ENTRY_TYPE,
				data: {
					version: 1,
					schedules: [
						null,
						{ id: "", title: "bad", kind: "timer", prompt: "x", iterations: 0 },
						{
							id: "sched-5",
							title: "ok",
							kind: "timer",
							prompt: "p",
							fireAtMs: startMs + 5000,
							iterations: 0,
							timerCondition: "any",
							isDaemon: true,
						},
						{
							id: "sched-6",
							title: "c",
							kind: "cron",
							prompt: "cp",
							cronExpression: "* * * * *",
							maxIterations: 2,
							iterations: 1,
						},
					],
				},
			},
		]);
		expect(parsed).toHaveLength(2);
		expect(parsed[0]).toMatchObject({ id: "sched-5", timerCondition: "any", isDaemon: true });
		expect(parsed[1]).toMatchObject({ id: "sched-6", maxIterations: 2, iterations: 1 });

		// restoreSchedules: overdue timer, future timer, overdue cron (1 catch-up + re-arm), overdue cron reaching maxIterations,
		// future cron (with fireAtMs and without fireAtMs), and malformed items skipped
		const now = clock.now();
		wakeups.length = 0;
		persistedStates.length = 0;
		engine.restoreSchedules([
			// Existing active timer gets cleared first; test malformed items skipped
			{ id: "sched-bad-1", title: "no-fire", kind: "timer", prompt: "x", iterations: 0 },
			{ id: "sched-bad-2", title: "no-cron", kind: "cron", prompt: "x", iterations: 0 },
			{ id: "sched-bad-3", title: "bad-cron", kind: "cron", prompt: "x", cronExpression: "bad", iterations: 0 },
			{ id: "sched-bad-4", title: "feb-30", kind: "cron", prompt: "x", cronExpression: "0 0 30 2 *", iterations: 0 },
			// Overdue one-shot timer -> 1 immediate wakeup, completed, not re-armed
			{
				id: "sched-10",
				title: "overdue-t",
				kind: "timer",
				prompt: "overdue timer",
				fireAtMs: now - 5_000,
				iterations: 0,
			},
			// Future one-shot timer -> re-armed for 10s
			{
				id: "sched-11",
				title: "future-t",
				kind: "timer",
				prompt: "future timer",
				fireAtMs: now + 10_000,
				iterations: 0,
			},
			// Overdue cron (missed 3 minutes, maxIterations: 5) -> AT MOST ONE catch-up wakeup, re-armed for next future slot
			{
				id: "sched-12",
				title: "overdue-c",
				kind: "cron",
				prompt: "overdue cron",
				cronExpression: "* * * * *",
				fireAtMs: now - 180_000,
				maxIterations: 5,
				iterations: 1,
			},
			// Overdue cron hitting maxIterations on catch-up -> 1 wakeup, completed
			{
				id: "sched-13",
				title: "overdue-c-max",
				kind: "cron",
				prompt: "final cron",
				cronExpression: "* * * * *",
				fireAtMs: now - 60_000,
				maxIterations: 2,
				iterations: 1,
			},
			// Future cron with explicit fireAtMs
			{
				id: "sched-14",
				title: "future-c",
				kind: "cron",
				prompt: "future cron",
				cronExpression: "* * * * *",
				fireAtMs: now + 60_000,
				iterations: 0,
			},
			// Future cron without fireAtMs (computes nextCronRun)
			{
				id: "sched-15",
				title: "future-c-nofire",
				kind: "cron",
				prompt: "future cron no fire",
				cronExpression: "* * * * *",
				iterations: 0,
			},
		]);

		// Immediate wakeups: overdue timer (sched-10) + 1 catch-up for sched-12 + 1 final catch-up for sched-13
		expect(wakeups.map((w) => w.senderId)).toEqual(["sched-10", "sched-12", "sched-13"]);
		expect(engine.getSnapshot("sched-10")?.status).toBe("completed");
		expect(engine.getSnapshot("sched-11")?.status).toBe("running");
		expect(engine.getSnapshot("sched-12")?.status).toBe("running");
		expect(engine.getSnapshot("sched-13")?.status).toBe("completed");
		expect(engine.getSnapshot("sched-14")?.status).toBe("running");
		expect(engine.getSnapshot("sched-15")?.status).toBe("running");
		// Persisted state was updated after overdue mutations (only running schedules remain)
		expect(persistedStates.at(-1)?.schedules.map((s) => s.id)).toEqual([
			"sched-11",
			"sched-12",
			"sched-14",
			"sched-15",
		]);

		// New schedule after restore gets id > sched-15 (no collision)
		const fresh = engine.createSchedule({ prompt: "after restore", durationSeconds: 5 });
		expect(fresh.id).toBe("sched-16");

		// Future restored timer (sched-11) fires after 10s
		clock.advance(10_000);
		expect(wakeups.some((w) => w.senderId === "sched-11")).toBe(true);
		expect(engine.getSnapshot("sched-11")?.status).toBe("completed");

		// Calling restoreSchedules again clears existing active timers (and when no mutations occur, does not re-persist)
		const persistCountBefore = persistedStates.length;
		engine.restoreSchedules([
			{
				id: "custom-id",
				title: "future-only",
				kind: "timer",
				prompt: "later",
				fireAtMs: clock.now() + 30_000,
				iterations: 0,
			},
		]);
		expect(persistedStates).toHaveLength(persistCountBefore);
		expect(engine.listSnapshots().map((s) => s.id)).toEqual(["custom-id"]);
		expect(t1.id).toBe("sched-1");
	});
});

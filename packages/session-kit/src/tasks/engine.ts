/**
 * Unified per-session Task Engine managing background shell commands (`bash`), schedules
 * (`schedule`), and bridged monitors (`monitor_*`).
 *
 * Reuses `src/monitor/`'s process spawning, pidfile tracking, ring buffer, line splitter, and
 * bounded regex matcher worker. Publishes the unified task state on `pi-harness:tasks:v1:changed`
 * and answers synchronous `pi-harness:tasks:v1:query` requests.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Clock, realClock, type TimerHandle } from "../clock.ts";
import type {
	ExternalTaskControls,
	ExternalTaskSnapshot,
	ExternalTaskStatus,
	TasksChangedPayload,
	WakeupNotice,
} from "../contracts.ts";
import type { MonitorManager } from "../monitor/manager.ts";
import { BoundedMatcher } from "../monitor/matcher.ts";
import {
	rootDir as defaultRootDir,
	removePidfile,
	removeSessionDirIfEmpty,
	writePidfile,
} from "../monitor/pidfiles.ts";
import { type ExitInfo, KILL_GRACE_MS, type MonitorProcess, spawnMonitor } from "../monitor/process.ts";
import { RingBuffer } from "../monitor/ring.ts";
import { createMonitorControls, monitorToTaskSnapshot } from "../monitor/snapshot.ts";
import { LineSplitter } from "../monitor/splitter.ts";
import { type CronSchedule, nextCronRun, parseCron } from "./cron.ts";

/** Session entry customType storing durable active schedule state for reload recovery. */
export const SCHEDULE_STATE_ENTRY_TYPE = "session-kit:schedules:v1";

/** Serialized active schedule stored in {@link SCHEDULE_STATE_ENTRY_TYPE}. */
export interface PersistedSchedule {
	id: string;
	title: string;
	kind: "timer" | "cron";
	prompt: string;
	cronExpression?: string;
	fireAtMs?: number;
	maxIterations?: number;
	iterations: number;
	timerCondition?: string;
	isDaemon?: boolean;
}

/** Payload persisted in {@link SCHEDULE_STATE_ENTRY_TYPE} session entries. */
export interface PersistedScheduleState {
	version: 1;
	schedules: PersistedSchedule[];
}

/** Extract the latest valid persisted schedule snapshot from a session branch. */
export function readPersistedSchedules(branch: readonly unknown[]): PersistedSchedule[] {
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i] as { type?: unknown; customType?: unknown; data?: unknown } | undefined;
		if (entry?.type !== "custom" || entry.customType !== SCHEDULE_STATE_ENTRY_TYPE) continue;
		if (typeof entry.data !== "object" || entry.data === null) return [];
		const data = entry.data as { version?: unknown; schedules?: unknown };
		if (data.version !== 1 || !Array.isArray(data.schedules)) return [];
		const out: PersistedSchedule[] = [];
		for (const raw of data.schedules) {
			if (typeof raw !== "object" || raw === null) continue;
			const item = raw as Record<string, unknown>;
			if (
				typeof item.id !== "string" ||
				!item.id ||
				typeof item.title !== "string" ||
				typeof item.prompt !== "string" ||
				!item.prompt ||
				(item.kind !== "timer" && item.kind !== "cron") ||
				typeof item.iterations !== "number" ||
				!Number.isInteger(item.iterations) ||
				item.iterations < 0
			) {
				continue;
			}
			out.push({
				id: item.id,
				title: item.title,
				kind: item.kind,
				prompt: item.prompt,
				...(typeof item.cronExpression === "string" ? { cronExpression: item.cronExpression } : {}),
				...(typeof item.fireAtMs === "number" && Number.isFinite(item.fireAtMs) ? { fireAtMs: item.fireAtMs } : {}),
				...(typeof item.maxIterations === "number" && Number.isInteger(item.maxIterations) && item.maxIterations >= 1
					? { maxIterations: item.maxIterations }
					: {}),
				iterations: item.iterations,
				...(typeof item.timerCondition === "string" ? { timerCondition: item.timerCondition } : {}),
				...(item.isDaemon === true ? { isDaemon: true } : {}),
			});
		}
		return out;
	}
	return [];
}

/** Options for constructing a {@link TaskEngine}. */
export interface TaskEngineOptions {
	sessionId: string;
	root?: string;
	ownerPid?: number;
	clock?: Clock;
	killGraceMs?: number;
	spawnProcess?: typeof spawnMonitor;
	onWakeup: (notice: WakeupNotice) => void;
	onPublish: (payload: TasksChangedPayload) => void;
	onPersistSchedules?: (state: PersistedScheduleState) => void;
}

/** Parameters accepted by {@link TaskEngine.startCommand}. */
export interface CommandStartParams {
	command: string;
	cwd: string;
	/** See `SpawnOptions.env`. */
	env?: NodeJS.ProcessEnv;
	timeoutSeconds?: number;
	waitMsBeforeAsync?: number;
	isDaemon?: boolean;
	notificationTimeoutSeconds?: number;
	wakePattern?: string;
	pty?: boolean;
	toolSummary?: string;
	onProgress?: (tail: string, taskId: string) => void;
}

/** Result of awaiting a command until completion or background promotion. */
export type CommandRunOutcome =
	| {
			backgrounded: false;
			taskId: string;
			exitCode: number | null;
			signal: NodeJS.Signals | null;
			timedOut: boolean;
			aborted: boolean;
			output: string;
	  }
	| {
			backgrounded: true;
			taskId: string;
			status: "running";
			pid: number;
			outputPreview: string;
	  };

/** Handle for an in-flight command allowing foreground `ctrl+b` backgrounding. */
export interface ActiveCommandHandle {
	readonly taskId: string;
	readonly outcome: Promise<CommandRunOutcome>;
	backgroundNow(): boolean;
}

/** Parameters accepted by {@link TaskEngine.createSchedule}. */
export interface ScheduleParams {
	prompt: string;
	durationSeconds?: number;
	cronExpression?: string;
	timerCondition?: string;
	maxIterations?: number;
	isDaemon?: boolean;
}

interface CommandTask {
	id: string;
	title: string;
	command: string;
	isDaemon: boolean;
	hasPty: boolean;
	startedAt: number;
	endedAt?: number;
	status: ExternalTaskStatus;
	backgrounded: boolean;
	matched: boolean;
	exit: ExitInfo;
	timedOut: boolean;
	aborted: boolean;
	stopRequested: boolean;
	proc: MonitorProcess;
	ring: RingBuffer;
	matcher?: BoundedMatcher;
	waitTimer?: TimerHandle;
	timeoutTimer?: TimerHandle;
	notifyTimer?: TimerHandle;
	done: Promise<void>;
}

interface ScheduleTask {
	id: string;
	title: string;
	prompt: string;
	kind: "timer" | "cron";
	cron?: CronSchedule;
	timerCondition?: string;
	maxIterations?: number;
	iterations: number;
	isDaemon: boolean;
	startedAt: number;
	endedAt?: number;
	nextRunAt?: number;
	status: ExternalTaskStatus;
	timer?: TimerHandle;
	ring: RingBuffer;
}

const PREVIEW_LINES = 20;
const PROGRESS_LINES = 5;

/** Maximum safe 32-bit signed `setTimeout` delay (~24.85 days); larger delays overflow to 1ms in Node/Bun. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

function commandToSnapshot(task: CommandTask): ExternalTaskSnapshot {
	const summary =
		task.status === "running" || task.status === "matched"
			? task.ring.lastText || `pid ${task.proc.pid}`
			: task.exit.signal
				? `${task.status} (${task.exit.signal})`
				: `${task.status} (code ${task.exit.exitCode ?? "?"})`;
	return {
		id: task.id,
		kind: "command",
		title: task.title,
		status: task.status,
		...(task.isDaemon ? { isDaemon: true } : {}),
		...(task.hasPty ? { hasPty: true } : {}),
		startedAt: task.startedAt,
		...(task.endedAt === undefined ? {} : { endedAt: task.endedAt }),
		summary,
		stats: `${task.ring.lastLine} lines`,
	};
}

function scheduleToSnapshot(task: ScheduleTask): ExternalTaskSnapshot {
	const summary =
		task.status === "running"
			? task.kind === "cron"
				? `cron "${task.cron?.source}" (${task.iterations} runs)`
				: task.timerCondition && task.timerCondition !== "never"
					? `timer (cancel on ${task.timerCondition})`
					: "timer armed"
			: (task.ring.lastText as string);
	return {
		id: task.id,
		kind: "schedule",
		title: task.title,
		status: task.status,
		...(task.isDaemon ? { isDaemon: true } : {}),
		startedAt: task.startedAt,
		...(task.endedAt === undefined ? {} : { endedAt: task.endedAt }),
		summary,
		stats: task.kind === "cron" ? `${task.iterations} runs` : task.status,
	};
}

/** Unified per-session engine for background commands, schedules, and bridged monitors. */
export class TaskEngine {
	private readonly clock: Clock;
	private readonly sessionDir: string;
	private readonly ownerPid: number;
	private readonly killGraceMs: number;
	private readonly spawnProcess: typeof spawnMonitor;
	private readonly commands = new Map<string, CommandTask>();
	private readonly schedules = new Map<string, ScheduleTask>();
	private monitorManager: MonitorManager | undefined;
	private cmdCounter = 0;
	private schedCounter = 0;
	private disposed = false;

	constructor(private readonly opts: TaskEngineOptions) {
		this.clock = opts.clock ?? realClock;
		this.ownerPid = opts.ownerPid ?? process.pid;
		this.killGraceMs = opts.killGraceMs ?? KILL_GRACE_MS;
		this.spawnProcess = opts.spawnProcess ?? spawnMonitor;
		this.sessionDir = join(opts.root ?? defaultRootDir(), `tasks.${this.ownerPid}.${randomUUID()}`);
	}

	/** Attach or detach the session's `MonitorManager` so monitors appear in the unified task view. */
	attachMonitorManager(manager: MonitorManager | undefined): void {
		this.monitorManager = manager;
		this.publish();
	}

	/** Start a shell command and return a handle supporting `waitMsBeforeAsync` and `ctrl+b` backgrounding. */
	async startCommand(params: CommandStartParams, signal?: AbortSignal): Promise<ActiveCommandHandle> {
		if (this.disposed) throw new Error("Task engine is shutting down");
		if (params.wakePattern !== undefined) {
			try {
				new RegExp(params.wakePattern);
			} catch (error) {
				throw new Error(`Invalid wakePattern regex: ${(error as Error).message}`, { cause: error });
			}
		}
		const id = `cmd-${++this.cmdCounter}`;
		const title = (params.toolSummary?.trim() || params.command.trim()).slice(0, 80);
		mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });

		const ring = new RingBuffer();
		const out = new LineSplitter();
		const err = new LineSplitter();
		let task: CommandTask | undefined;
		let outcomeSettled = false;
		const earlyLines: string[] = [];

		const ingestLine = (line: string): void => {
			if (!task) {
				earlyLines.push(line);
				return;
			}
			const t = task;
			t.ring.push(line);
			if (!t.backgrounded && !outcomeSettled && params.onProgress) {
				const tail = t.ring
					.read()
					.lines.slice(-PROGRESS_LINES)
					.map((l) => l.text)
					.join("\n");
				params.onProgress(tail, t.id);
			}
			if (t.matcher) {
				t.matcher.test(line, (matched) => {
					if (!matched) return;
					t.matched = true;
					if (t.status === "running") {
						t.status = "matched";
						this.publish();
					}
					if (t.backgrounded) {
						this.opts.onWakeup({
							version: 1,
							sessionId: this.opts.sessionId,
							senderId: t.id,
							kind: "command",
							priority: "high",
							timestamp: this.clock.now(),
							content: `Command "${t.title}" (${t.id}) matched /${params.wakePattern}/:\n${line}`,
						});
					}
				});
			}
		};

		const argv = ["sh", "-c", params.command];
		const proc = await this.spawnProcess(argv, {
			cwd: params.cwd,
			env: params.env,
			pty: params.pty,
			onSpawn: (started) => {
				writePidfile(this.sessionDir, id, {
					ownerPid: this.ownerPid,
					childPid: started.pid,
					pgid: started.pid,
					startedAt: started.startedAt,
					name: title,
					command: params.command,
				});
			},
			onStdout: (chunk) => {
				for (const line of out.push(chunk)) ingestLine(line);
			},
			onStderr: (chunk) => {
				for (const line of err.push(chunk)) ingestLine(line);
			},
		});

		if (this.disposed) {
			proc.terminate(this.killGraceMs);
			await proc.exited;
			removePidfile(this.sessionDir, id);
			removeSessionDirIfEmpty(this.sessionDir);
			throw new Error("Task engine is shutting down");
		}

		const matcher = params.wakePattern ? new BoundedMatcher(params.wakePattern, this.clock) : undefined;
		const isDaemon = params.isDaemon === true;
		task = {
			id,
			title,
			command: params.command,
			isDaemon,
			hasPty: params.pty === true && typeof proc.writeStdin === "function",
			startedAt: this.clock.now(),
			status: "running",
			backgrounded: false,
			matched: false,
			exit: { exitCode: null, signal: null },
			timedOut: false,
			aborted: false,
			stopRequested: false,
			proc,
			ring,
			matcher,
			done: Promise.resolve(),
		};
		const current = task;
		this.commands.set(id, current);
		for (const line of earlyLines) ingestLine(line);

		if (params.timeoutSeconds !== undefined && params.timeoutSeconds > 0) {
			current.timeoutTimer = this.clock.setTimeout(() => {
				current.timedOut = true;
				current.waitTimer?.cancel();
				current.waitTimer = undefined;
				current.proc.terminate(this.killGraceMs);
			}, params.timeoutSeconds * 1000);
		}

		let settleOutcome!: (outcome: CommandRunOutcome) => void;
		const finishOutcome = (outcome: CommandRunOutcome): void => {
			if (outcomeSettled) return;
			outcomeSettled = true;
			current.waitTimer?.cancel();
			current.waitTimer = undefined;
			signal?.removeEventListener("abort", onAbort);
			settleOutcome(outcome);
		};

		const promoteToBackground = (): boolean => {
			if (
				outcomeSettled ||
				this.disposed ||
				current.stopRequested ||
				current.timedOut ||
				(current.status !== "running" && current.status !== "matched")
			) {
				return false;
			}
			current.backgrounded = true;
			this.armNotificationTimeout(current, params.notificationTimeoutSeconds);
			this.publish();
			const preview = current.ring
				.read()
				.lines.slice(-PREVIEW_LINES)
				.map((l) => l.text)
				.join("\n");
			finishOutcome({
				backgrounded: true,
				taskId: current.id,
				status: "running",
				pid: current.proc.pid,
				outputPreview: preview,
			});
			return true;
		};

		const onAbort = (): void => {
			current.aborted = true;
			this.requestCommandStop(current, false);
		};
		if (signal) {
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
		}

		if (params.waitMsBeforeAsync !== undefined && !current.stopRequested && !current.timedOut) {
			current.waitTimer = this.clock.setTimeout(() => {
				promoteToBackground();
			}, params.waitMsBeforeAsync);
		}

		const outcome = new Promise<CommandRunOutcome>((resolve) => {
			settleOutcome = resolve;
		});

		current.done = proc.exited.then(async (exit) => {
			for (const line of out.flush()) ingestLine(line);
			for (const line of err.flush()) ingestLine(line);
			await current.matcher?.drain();
			await current.matcher?.close();
			current.timeoutTimer?.cancel();
			current.notifyTimer?.cancel();
			current.exit = exit;
			current.endedAt = this.clock.now();
			current.status = current.stopRequested
				? "stopped"
				: current.timedOut
					? "failed"
					: exit.exitCode === 0
						? "completed"
						: "failed";
			removePidfile(this.sessionDir, current.id);
			if (!this.disposed) {
				this.publish();
				if (current.backgrounded && !current.stopRequested) {
					const tail = current.ring
						.read()
						.lines.slice(-PREVIEW_LINES)
						.map((l) => l.text)
						.join("\n");
					const statusText = exit.signal ? `terminated by ${exit.signal}` : `exited with code ${exit.exitCode ?? "?"}`;
					this.opts.onWakeup({
						version: 1,
						sessionId: this.opts.sessionId,
						senderId: current.id,
						kind: "command",
						priority: current.status === "failed" ? "high" : "normal",
						timestamp: current.endedAt,
						content: `Background command "${current.title}" (${current.id}) ${statusText}.${tail ? `\n${tail}` : ""}`,
					});
				}
			}
			const fullOutput = current.ring
				.read()
				.lines.map((l) => l.text)
				.join("\n");
			finishOutcome({
				backgrounded: false,
				taskId: current.id,
				exitCode: exit.exitCode,
				signal: exit.signal,
				timedOut: current.timedOut,
				aborted: current.aborted,
				output: fullOutput,
			});
		});

		this.publish();
		return { taskId: id, outcome, backgroundNow: promoteToBackground };
	}

	private armNotificationTimeout(task: CommandTask, seconds: number | undefined): void {
		if (task.isDaemon || seconds === undefined || seconds <= 0) return;
		task.notifyTimer = this.clock.setTimeout(() => {
			this.opts.onWakeup({
				version: 1,
				sessionId: this.opts.sessionId,
				senderId: task.id,
				kind: "command",
				priority: "high",
				timestamp: this.clock.now(),
				content: `Background command "${task.title}" (${task.id}) is still running after ${seconds}s.`,
			});
		}, seconds * 1000);
	}

	/** Create a one-shot timer or recurring 5-field cron schedule task. */
	createSchedule(params: ScheduleParams): ExternalTaskSnapshot {
		if (this.disposed) throw new Error("Task engine is shutting down");
		const prompt = params.prompt.trim();
		if (!prompt) throw new Error("schedule prompt must be non-empty");
		const hasDuration = params.durationSeconds !== undefined;
		const hasCron = params.cronExpression !== undefined;
		if (hasDuration === hasCron) {
			throw new Error("schedule requires exactly one of durationSeconds or cronExpression");
		}
		if (params.maxIterations !== undefined && (!Number.isInteger(params.maxIterations) || params.maxIterations < 1)) {
			throw new Error("maxIterations must be a positive integer");
		}
		if (hasDuration) {
			const seconds = params.durationSeconds as number;
			if (!Number.isFinite(seconds) || seconds <= 0) {
				throw new Error("durationSeconds must be a positive number");
			}
			const id = `sched-${++this.schedCounter}`;
			const title = prompt.slice(0, 60);
			const ring = new RingBuffer();
			const now = this.clock.now();
			const targetMs = now + seconds * 1000;
			const task: ScheduleTask = {
				id,
				title,
				prompt,
				kind: "timer",
				timerCondition: params.timerCondition ?? "never",
				iterations: 0,
				isDaemon: params.isDaemon === true,
				startedAt: now,
				nextRunAt: targetMs,
				status: "running",
				ring,
			};
			ring.push(`Timer armed for ${seconds}s`);
			this.armTimerTask(task, targetMs);
			this.schedules.set(id, task);
			this.publish();
			this.persistSchedules();
			return scheduleToSnapshot(task);
		}

		const cron = parseCron(params.cronExpression as string);
		const now = this.clock.now();
		const firstRun = nextCronRun(cron, now);
		if (firstRun === undefined) {
			throw new Error(`Cron expression "${cron.source}" has no upcoming run within 1 year`);
		}
		const id = `sched-${++this.schedCounter}`;
		const title = prompt.slice(0, 60);
		const ring = new RingBuffer();
		const task: ScheduleTask = {
			id,
			title,
			prompt,
			kind: "cron",
			cron,
			maxIterations: params.maxIterations,
			iterations: 0,
			isDaemon: params.isDaemon === true,
			startedAt: now,
			nextRunAt: firstRun,
			status: "running",
			ring,
		};
		ring.push(`Cron "${cron.source}" armed; next run ${new Date(firstRun).toISOString()}`);
		this.armCronTick(task, firstRun);
		this.schedules.set(id, task);
		this.publish();
		this.persistSchedules();
		return scheduleToSnapshot(task);
	}

	private persistSchedules(): void {
		if (this.disposed || !this.opts.onPersistSchedules) return;
		const schedules: PersistedSchedule[] = [];
		for (const task of this.schedules.values()) {
			if (task.status !== "running") continue;
			schedules.push({
				id: task.id,
				title: task.title,
				kind: task.kind,
				prompt: task.prompt,
				...(task.cron ? { cronExpression: task.cron.source } : {}),
				fireAtMs: task.nextRunAt,
				...(task.maxIterations !== undefined ? { maxIterations: task.maxIterations } : {}),
				iterations: task.iterations,
				...(task.timerCondition !== undefined ? { timerCondition: task.timerCondition } : {}),
				...(task.isDaemon ? { isDaemon: true } : {}),
			});
		}
		this.opts.onPersistSchedules({ version: 1, schedules });
	}

	private armTimerTask(task: ScheduleTask, targetMs: number): void {
		this.armScheduleAt(task, targetMs, (firedAt) => {
			task.iterations += 1;
			task.endedAt = firedAt;
			task.nextRunAt = undefined;
			task.status = "completed";
			task.ring.push(`Fired at ${new Date(firedAt).toISOString()}`);
			this.publish();
			this.persistSchedules();
			this.opts.onWakeup({
				version: 1,
				sessionId: this.opts.sessionId,
				senderId: task.id,
				kind: "schedule",
				priority: "high",
				timestamp: firedAt,
				content: task.prompt,
			});
		});
	}

	private armScheduleAt(task: ScheduleTask, targetMs: number, onFire: (firedAt: number) => void): void {
		const delay = Math.min(MAX_TIMEOUT_MS, Math.max(1, targetMs - this.clock.now()));
		task.nextRunAt = targetMs;
		task.timer = this.clock.setTimeout(() => {
			task.timer = undefined;
			const firedAt = this.clock.now();
			if (firedAt < targetMs) {
				this.armScheduleAt(task, targetMs, onFire);
				return;
			}
			onFire(firedAt);
		}, delay);
	}

	private armCronTick(task: ScheduleTask, targetMs: number): void {
		this.armScheduleAt(task, targetMs, (firedAt) => {
			task.iterations += 1;
			task.ring.push(`Run #${task.iterations} fired at ${new Date(firedAt).toISOString()}`);
			const reachedMax = task.maxIterations !== undefined && task.iterations >= task.maxIterations;
			const nextRun = reachedMax ? undefined : nextCronRun(task.cron as CronSchedule, Math.max(firedAt, targetMs));
			if (nextRun === undefined) {
				task.endedAt = firedAt;
				task.nextRunAt = undefined;
				task.status = "completed";
			} else {
				this.armCronTick(task, nextRun);
			}
			this.publish();
			this.persistSchedules();
			this.opts.onWakeup({
				version: 1,
				sessionId: this.opts.sessionId,
				senderId: task.id,
				kind: "schedule",
				priority: "normal",
				timestamp: firedAt,
				content: task.prompt,
			});
		});
	}

	/**
	 * Restore persisted schedules on session reload or branch navigation.
	 *
	 * Overdue one-shot timers enqueue one immediate wakeup and complete without re-arming.
	 * Future one-shot timers re-arm for their remaining delay. Overdue cron schedules enqueue
	 * at most one catch-up wakeup and, if `maxIterations` has not been reached, arm for the
	 * next strictly future slot after `clock.now()`.
	 */
	restoreSchedules(persisted: readonly PersistedSchedule[]): void {
		for (const existing of this.schedules.values()) {
			existing.timer?.cancel();
			existing.timer = undefined;
		}
		this.schedules.clear();

		const now = this.clock.now();
		let maxId = this.schedCounter;
		let mutated = false;
		const wakeups: WakeupNotice[] = [];

		for (const item of persisted) {
			const match = /^sched-(\d+)$/.exec(item.id);
			if (match) maxId = Math.max(maxId, Number(match[1]));

			if (item.kind === "timer") {
				if (item.fireAtMs === undefined) continue;
				const ring = new RingBuffer();
				const task: ScheduleTask = {
					id: item.id,
					title: item.title,
					prompt: item.prompt,
					kind: "timer",
					timerCondition: item.timerCondition ?? "never",
					iterations: item.iterations,
					isDaemon: item.isDaemon === true,
					startedAt: now,
					nextRunAt: item.fireAtMs,
					status: "running",
					ring,
				};
				if (item.fireAtMs <= now) {
					task.iterations += 1;
					task.endedAt = now;
					task.nextRunAt = undefined;
					task.status = "completed";
					ring.push(`Fired overdue on restore at ${new Date(now).toISOString()}`);
					mutated = true;
					wakeups.push({
						version: 1,
						sessionId: this.opts.sessionId,
						senderId: task.id,
						kind: "schedule",
						priority: "high",
						timestamp: now,
						content: task.prompt,
					});
				} else {
					ring.push(`Restored timer; fires at ${new Date(item.fireAtMs).toISOString()}`);
					this.armTimerTask(task, item.fireAtMs);
				}
				this.schedules.set(task.id, task);
				continue;
			}

			if (!item.cronExpression) continue;
			let cron: CronSchedule;
			try {
				cron = parseCron(item.cronExpression);
			} catch {
				continue;
			}
			const ring = new RingBuffer();
			const task: ScheduleTask = {
				id: item.id,
				title: item.title,
				prompt: item.prompt,
				kind: "cron",
				cron,
				maxIterations: item.maxIterations,
				iterations: item.iterations,
				isDaemon: item.isDaemon === true,
				startedAt: now,
				status: "running",
				ring,
			};
			if (item.fireAtMs !== undefined && item.fireAtMs <= now) {
				task.iterations += 1;
				ring.push(`Catch-up run #${task.iterations} fired on restore at ${new Date(now).toISOString()}`);
				mutated = true;
				const reachedMax = task.maxIterations !== undefined && task.iterations >= task.maxIterations;
				const nextRun = reachedMax ? undefined : nextCronRun(cron, now);
				if (nextRun === undefined) {
					task.endedAt = now;
					task.nextRunAt = undefined;
					task.status = "completed";
				} else {
					this.armCronTick(task, nextRun);
				}
				this.schedules.set(task.id, task);
				wakeups.push({
					version: 1,
					sessionId: this.opts.sessionId,
					senderId: task.id,
					kind: "schedule",
					priority: "normal",
					timestamp: now,
					content: task.prompt,
				});
			} else {
				const nextRun = item.fireAtMs ?? nextCronRun(cron, now);
				if (nextRun === undefined) continue;
				ring.push(`Restored cron "${cron.source}"; next run ${new Date(nextRun).toISOString()}`);
				this.armCronTick(task, nextRun);
				this.schedules.set(task.id, task);
			}
		}

		this.schedCounter = maxId;
		this.publish();
		if (mutated) this.persistSchedules();
		for (const notice of wakeups) this.opts.onWakeup(notice);
	}

	/** Cancel any running one-shot timer whose `timerCondition` matches `notice`. */
	cancelMatchingTimers(notice: WakeupNotice): string[] {
		const cancelled: string[] = [];
		for (const task of this.schedules.values()) {
			if (task.status !== "running" || task.kind !== "timer") continue;
			if (task.id === notice.senderId) continue;
			const cond = task.timerCondition;
			if (!cond || cond === "never") continue;
			if (cond === "any" || cond === notice.senderId) {
				task.timer?.cancel();
				task.timer = undefined;
				task.endedAt = this.clock.now();
				task.status = "stopped";
				task.ring.push(`Cancelled early by notice from ${notice.senderId}`);
				cancelled.push(task.id);
			}
		}
		if (cancelled.length > 0) {
			this.publish();
			this.persistSchedules();
		}
		return cancelled;
	}

	/** Snapshot of every command, schedule, and bridged monitor task in this session. */
	listSnapshots(): ExternalTaskSnapshot[] {
		const out: ExternalTaskSnapshot[] = [];
		for (const task of this.commands.values()) out.push(commandToSnapshot(task));
		for (const task of this.schedules.values()) out.push(scheduleToSnapshot(task));
		if (this.monitorManager) {
			for (const info of this.monitorManager.list()) out.push(monitorToTaskSnapshot(info));
		}
		return out;
	}

	/** Look up a single task snapshot by id (or monitor name). */
	getSnapshot(taskId: string): ExternalTaskSnapshot | undefined {
		const cmd = this.commands.get(taskId);
		if (cmd) return commandToSnapshot(cmd);
		const sched = this.schedules.get(taskId);
		if (sched) return scheduleToSnapshot(sched);
		const mon = this.monitorManager?.info(taskId);
		return mon ? monitorToTaskSnapshot(mon) : undefined;
	}

	/** Return interactive controls for a task, or `undefined` when unknown. */
	getControls(taskId: string): ExternalTaskControls | undefined {
		const cmd = this.commands.get(taskId);
		if (cmd) {
			return {
				readOutput: (maxLines = 50) => {
					const all = cmd.ring.read().lines.map((l) => l.text);
					return { lines: all.slice(-maxLines), status: cmd.status, summary: commandToSnapshot(cmd).summary };
				},
				...(cmd.hasPty
					? {
							sendInput: (data: string) => {
								cmd.proc.writeStdin?.(data);
							},
						}
					: {}),
				stop: async () => {
					await this.killTask(cmd.id);
				},
			};
		}
		const sched = this.schedules.get(taskId);
		if (sched) {
			return {
				readOutput: (maxLines = 50) => {
					const all = sched.ring.read().lines.map((l) => l.text);
					return { lines: all.slice(-maxLines), status: sched.status, summary: scheduleToSnapshot(sched).summary };
				},
				stop: async () => {
					await this.killTask(sched.id);
				},
			};
		}
		return this.monitorManager ? createMonitorControls(this.monitorManager, taskId) : undefined;
	}

	/** Send stdin input to a running PTY command task. */
	sendInput(taskId: string, data: string): { ok: true } | { ok: false; error: string } {
		const cmd = this.commands.get(taskId);
		if (!cmd) return { ok: false, error: `No task "${taskId}"` };
		if (cmd.status !== "running" && cmd.status !== "matched") {
			return { ok: false, error: `Task "${taskId}" is not running (${cmd.status})` };
		}
		if (!cmd.hasPty || !cmd.proc.writeStdin) {
			return { ok: false, error: `Task "${taskId}" was not started with pty: true` };
		}
		cmd.proc.writeStdin(data);
		return { ok: true };
	}

	/** Stop a running command, schedule, or bridged monitor task. */
	async killTask(taskId: string): Promise<ExternalTaskSnapshot | undefined> {
		const cmd = this.commands.get(taskId);
		if (cmd) {
			if (cmd.status === "running" || cmd.status === "matched") {
				this.requestCommandStop(cmd, false);
			}
			await cmd.done;
			return commandToSnapshot(cmd);
		}
		const sched = this.schedules.get(taskId);
		if (sched) {
			if (sched.status === "running") {
				sched.timer?.cancel();
				sched.timer = undefined;
				sched.endedAt = this.clock.now();
				sched.status = "stopped";
				sched.ring.push("Stopped by user");
				this.publish();
				this.persistSchedules();
			}
			return scheduleToSnapshot(sched);
		}
		if (this.monitorManager) {
			const stopped = await this.monitorManager.stop(taskId);
			return stopped ? monitorToTaskSnapshot(stopped) : undefined;
		}
		return undefined;
	}

	/** Build the current `TasksChangedPayload` snapshot for queries and change broadcasts. */
	payload(): TasksChangedPayload {
		return {
			version: 1,
			sessionId: this.opts.sessionId,
			tasks: this.listSnapshots(),
			getControls: (taskId) => this.getControls(taskId),
		};
	}

	/** Broadcast the current task state via `onPublish`. */
	publish(): void {
		if (this.disposed) return;
		this.opts.onPublish(this.payload());
	}

	private requestCommandStop(cmd: CommandTask, closeMatcher: boolean): void {
		cmd.stopRequested = true;
		cmd.waitTimer?.cancel();
		cmd.waitTimer = undefined;
		cmd.timeoutTimer?.cancel();
		cmd.notifyTimer?.cancel();
		cmd.proc.terminate(this.killGraceMs);
		if (closeMatcher) void cmd.matcher?.close();
	}

	private stopRunningCommands(): CommandTask[] {
		const running = [...this.commands.values()].filter((c) => c.status === "running" || c.status === "matched");
		for (const cmd of running) this.requestCommandStop(cmd, true);
		return running;
	}

	/** Stop all running commands and schedules while keeping their snapshots readable (e.g. child settle teardown). */
	async stopAll(): Promise<void> {
		let changed = false;
		for (const sched of this.schedules.values()) {
			if (sched.status !== "running") continue;
			sched.timer?.cancel();
			sched.timer = undefined;
			sched.endedAt = this.clock.now();
			sched.status = "stopped";
			sched.ring.push("Stopped by session teardown");
			changed = true;
		}
		const running = this.stopRunningCommands();
		if (running.length > 0) changed = true;
		await Promise.all(running.map((c) => c.done));
		if (changed) this.publish();
	}

	/** Stop all owned commands and schedules and remove recovery pidfiles. Idempotent. */
	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		for (const sched of this.schedules.values()) {
			sched.timer?.cancel();
			sched.timer = undefined;
		}
		const running = this.stopRunningCommands();
		await Promise.all(running.map((c) => c.done));
		for (const cmd of this.commands.values()) removePidfile(this.sessionDir, cmd.id);
		removeSessionDirIfEmpty(this.sessionDir);
		this.commands.clear();
		this.schedules.clear();
		this.monitorManager = undefined;
	}
}

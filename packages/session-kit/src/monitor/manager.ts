/**
 * Per-session monitor registry. One instance per pi session: it owns every child it spawned, kills
 * them all on `dispose()`, and never looks at another session's state (the pidfile sweep, which does
 * look at other session directories, lives in `pidfiles.ts` and only touches dead owners).
 */

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Clock, realClock, type TimerHandle } from "../clock.ts";
import { type CoalescedBatch, Coalescer } from "./coalescer.ts";
import { BoundedMatcher } from "./matcher.ts";
import { formatMessage, type TaggedLine } from "./messages.ts";
import {
	rootDir as defaultRootDir,
	type PidRecord,
	removePidfile,
	removeSessionDirIfEmpty,
	writePidfile,
} from "./pidfiles.ts";
import { type ExitInfo, KILL_GRACE_MS, type MonitorProcess, spawnMonitor } from "./process.ts";
import { RingBuffer, type RingRead } from "./ring.ts";
import { LineSplitter } from "./splitter.ts";
import type { MonitorInfo, MonitorMessage, MonitorStatus } from "./types.ts";
import { type StartParams, type ValidStart, validateStart } from "./validate.ts";

export const COALESCE_MS = 2_000;
const RETAINED_FINISHED = 10;

export interface ManagerOptions {
	sessionId: string;
	/** Called once per coalesced batch / lifecycle event. Must not throw. */
	send: (message: MonitorMessage) => void;
	/** Called whenever the set or state of monitors changes (widget refresh). */
	onChange?: () => void;
	root?: string;
	ownerPid?: number;
	coalesceMs?: number;
	killGraceMs?: number;
	clock?: Clock;
	spawnMonitor?: typeof spawnMonitor;
}

export class MonitorError extends Error {}

const SHUTTING_DOWN = "this session is shutting down";
const START_STOPPED = "monitor start was stopped";

/** A thrown value's message; custom spawners may reject with anything, even values that throw on conversion. */
function messageOf(error: unknown): string {
	try {
		return error instanceof Error ? String(error.message) : String(error);
	} catch {
		return "unprintable thrown value";
	}
}

/**
 * Read caller-owned input once into plain data. Getters, proxies and iterators run here, before the
 * disposal check, admission and reservation, so no caller code can run between those steps.
 */
export function snapshotParams(params: StartParams): StartParams {
	const { argv, name, match, wake, timeout_s, todo } = params;
	return {
		argv: Array.isArray(argv) ? Array.from(argv) : argv,
		name,
		match,
		wake,
		timeout_s,
		todo: Array.isArray(todo) ? Array.from(todo) : todo,
	};
}

/**
 * A start in flight. Reserves its name before spawn, owns the leader from the synchronous `onSpawn`
 * on (so the exit backstop and disposal see it), and releases once the start registered or cleaned up.
 */
interface PendingStart {
	name: string;
	proc?: MonitorProcess;
	aborted?: boolean;
	done: Promise<void>;
}

interface Monitor {
	id: string;
	name: string;
	argv: string[];
	cwd: string;
	wake: boolean;
	matcher: BoundedMatcher | undefined;
	matchSource: string | undefined;
	timeoutMs: number;
	todos: number[] | undefined;
	startedAt: number;
	endedAt?: number;
	status: MonitorStatus;
	exit: ExitInfo;
	proc: MonitorProcess;
	ring: RingBuffer;
	coalescer: Coalescer<TaggedLine>;
	timeoutTimer: TimerHandle;
	stopReason: "stop" | "timeout" | undefined;
	/** Cursor after the output the model most recently received through a wake or read. */
	notifiedSince: number;
	/** Lines that matched, counted as they are ingested. */
	matches: number;
	/** Resolves after the exit was fully processed (status set, pidfile removed). */
	done: Promise<void>;
}

export class MonitorManager {
	private readonly monitors = new Map<string, Monitor>();
	private readonly sessionDir: string;
	private readonly opts: Required<Pick<ManagerOptions, "coalesceMs" | "killGraceMs" | "ownerPid">> & ManagerOptions;
	/** Starts in flight by id; their names count toward the caps so parallel starts cannot exceed them. */
	private readonly starting = new Map<string, PendingStart>();
	private readonly clock: Clock;
	private counter = 0;
	private disposed = false;
	private disposal: Promise<void> | undefined;
	private readonly exitBackstop = () => {
		for (const pending of this.starting.values()) pending.proc?.killNow();
		for (const m of this.monitors.values()) if (m.status === "running") m.proc.killNow();
	};

	constructor(opts: ManagerOptions) {
		this.clock = opts.clock ?? realClock;
		this.opts = { coalesceMs: COALESCE_MS, killGraceMs: KILL_GRACE_MS, ownerPid: process.pid, ...opts };
		// Recovery authenticates record contents, not directory names. Keep the component independent of session ID length.
		this.sessionDir = join(opts.root ?? defaultRootDir(), `${this.opts.ownerPid}.${randomUUID()}`);
		// SIGKILL cannot be caught (the pidfile sweep covers that), but any other exit path must not leak children.
		process.once("exit", this.exitBackstop);
	}

	list(): MonitorInfo[] {
		return [...this.monitors.values()].map(toInfo);
	}

	running(): MonitorInfo[] {
		return this.list().filter((m) => m.status === "running");
	}

	/** Look up by id, then by name (a running monitor wins over a finished one of the same name). */
	find(idOrName: string): Monitor | undefined {
		const byId = this.monitors.get(idOrName);
		if (byId) return byId;
		const named = [...this.monitors.values()].filter((m) => m.name === idOrName);
		return named.find((m) => m.status === "running") ?? named.at(-1);
	}

	info(idOrName: string): MonitorInfo | undefined {
		const m = this.find(idOrName);
		return m ? toInfo(m) : undefined;
	}

	read(idOrName: string, since?: number): (RingRead & { info: MonitorInfo; lastLine: number }) | undefined {
		const m = this.find(idOrName);
		if (!m) return undefined;
		const lastLine = m.ring.lastLine;
		m.notifiedSince = lastLine;
		return { ...m.ring.read(since), info: toInfo(m), lastLine };
	}

	/** `env` is the whole environment of the process; omitted, it inherits this one's. */
	async start(input: StartParams, cwd: string, env?: NodeJS.ProcessEnv): Promise<MonitorInfo> {
		if (this.disposed) throw new MonitorError(SHUTTING_DOWN);
		const params = snapshotParams(input);
		// From here to the reservation only plain data is read: admission cannot be reentered.
		if (this.disposed) throw new MonitorError(SHUTTING_DOWN);
		const live = this.running();
		const pendingNames = [...this.starting.values()].map((p) => p.name);
		const names = new Set([...live.map((m) => m.name), ...pendingNames]);
		const checked = validateStart(params, names, live.length + this.starting.size);
		if (!checked.ok) throw new MonitorError(checked.error);
		const id = `m${++this.counter}`;
		let release!: () => void;
		const pending: PendingStart = {
			name: checked.value.name,
			done: new Promise<void>((resolve) => {
				release = resolve;
			}),
		};
		this.starting.set(id, pending);
		try {
			const m = await this.spawn(id, pending, checked.value, params.match, cwd, env);
			// Disposal may begin while this continuation is queued. It owns the registered monitor now;
			// never publish a start that shutdown already announced as gone.
			if (this.disposed) throw new MonitorError(SHUTTING_DOWN);
			this.opts.onChange?.();
			// The refresh itself may have started disposal.
			if (this.disposed) throw new MonitorError(SHUTTING_DOWN);
			return toInfo(m);
		} catch (error) {
			// Pidfile writes recreate it, so dropping an empty directory never races a concurrent start.
			removeSessionDirIfEmpty(this.sessionDir);
			throw error;
		} finally {
			this.starting.delete(id);
			release();
		}
	}

	private async spawn(
		id: string,
		pending: PendingStart,
		valid: ValidStart,
		matchSource: string | undefined,
		cwd: string,
		env: NodeJS.ProcessEnv | undefined,
	): Promise<Monitor> {
		const { argv, name, regex, wake, timeoutMs, todos } = valid;
		// Fail before anything runs when the recovery directory cannot exist; leaves only write I/O errors.
		try {
			mkdirSync(this.sessionDir, { recursive: true, mode: 0o700 });
		} catch (error) {
			throw new MonitorError(`cannot record monitor pidfile: ${messageOf(error)}`, { cause: error });
		}
		const ring = new RingBuffer();
		let monitor: Monitor | undefined;
		const early: string[] = [];
		const onLine = (text: string): Promise<void> => {
			if (monitor) return this.ingest(monitor, text);
			early.push(text);
			return Promise.resolve();
		};
		const consume = async (splitter: LineSplitter, chunk: Buffer): Promise<void> => {
			await Promise.all(splitter.push(chunk).map(onLine));
		};
		const out = new LineSplitter();
		const err = new LineSplitter();
		let recordError: unknown;
		let recordFailed = false;
		// Runs in the spawn's own synchronous turn: from here the exit backstop and disposal own the leader.
		const record = (started: MonitorProcess): void => {
			pending.proc = started;
			if (this.disposed || pending.aborted) {
				// Reported after disposal or stopAll snapshotted pending starts: nobody else will kill it now.
				started.killNow();
				return;
			}
			const entry: PidRecord = {
				ownerPid: this.opts.ownerPid,
				childPid: started.pid,
				pgid: started.pid,
				startedAt: started.startedAt,
				name,
				command: argv.join(" "),
			};
			try {
				writePidfile(this.sessionDir, id, entry);
			} catch (error) {
				// Unrecordable: kill now rather than whenever the spawner returns. Cleanup still awaits exit.
				recordError = error;
				recordFailed = true;
				started.killNow();
			}
		};
		let proc: MonitorProcess;
		try {
			proc = await (this.opts.spawnMonitor ?? spawnMonitor)(argv, {
				cwd,
				env,
				onSpawn: record,
				onStdout: (chunk) => consume(out, chunk),
				onStderr: (chunk) => consume(err, chunk),
			});
		} catch (error) {
			if (pending.proc) await this.abandon(id, pending.proc);
			throw new MonitorError(`cannot start ${JSON.stringify(argv[0])}: ${messageOf(error)}`, { cause: error });
		}
		if (pending.proc !== proc) {
			// A spawner that never reported ownership left no recovery record: fail closed.
			if (pending.proc) await this.abandon(id, pending.proc);
			await this.abandon(id, proc);
			throw new MonitorError("monitor spawner did not report the started process");
		}
		const stoppedAfterSpawn = this.stoppedError(pending);
		if (stoppedAfterSpawn) {
			await this.abandon(id, proc);
			throw stoppedAfterSpawn;
		}
		if (recordFailed) {
			await this.abandon(id, proc);
			throw new MonitorError(
				`started pid ${proc.pid} but cannot record monitor pidfile, so killed it: ${messageOf(recordError)}`,
				{ cause: recordError },
			);
		}

		// Setup runs injected code (matcher worker, coalescer, clock) that may throw or reenter disposal.
		// Every exit from here to registration goes through one cleanup that awaits the leader's exit.
		let matcher: BoundedMatcher | undefined;
		let coalescer: Coalescer<TaggedLine> | undefined;
		let timeoutTimer: TimerHandle | undefined;
		try {
			try {
				matcher = regex ? new BoundedMatcher(regex.source, this.clock) : undefined;
			} catch (error) {
				throw new MonitorError(`cannot start match worker: ${messageOf(error)}`, { cause: error });
			}
			coalescer = new Coalescer<TaggedLine>(
				this.opts.coalesceMs,
				(batch) => this.emitBatch(monitor as Monitor, batch),
				{ sizeOf: (line) => Buffer.byteLength(line.text), matched: (line) => line.matched },
				this.clock,
			);
			timeoutTimer = this.clock.setTimeout(() => this.finishRequested(monitor as Monitor, "timeout"), timeoutMs);
			// Register nothing a disposal or stopAll that began during setup has already snapshotted.
			const stoppedDuringSetup = this.stoppedError(pending);
			if (stoppedDuringSetup) throw stoppedDuringSetup;
		} catch (error) {
			timeoutTimer?.cancel();
			coalescer?.cancel();
			await Promise.all([this.abandon(id, proc), matcher?.close()]);
			throw error;
		}
		monitor = {
			id,
			name,
			argv,
			cwd,
			wake,
			matcher,
			matchSource: matchSource || undefined,
			timeoutMs,
			todos,
			startedAt: proc.startedAt,
			status: "running",
			exit: { exitCode: null, signal: null },
			proc,
			ring,
			coalescer,
			timeoutTimer,
			stopReason: undefined,
			notifiedSince: 0,
			matches: 0,
			done: Promise.resolve(),
		};
		const m = monitor;
		m.done = proc.exited.then(async (exit) => {
			out.flush().forEach(onLine);
			err.flush().forEach(onLine);
			await m.matcher?.drain();
			await m.matcher?.close();
			this.onExited(m, exit);
		});
		this.monitors.set(id, m);
		// Registered: count it once toward the caps; the backstop and disposal now reach it as a monitor.
		this.starting.delete(id);
		for (const text of early) this.ingest(m, text);
		this.prune();
		return m;
	}

	private stoppedError(pending: PendingStart): MonitorError | undefined {
		if (this.disposed) return new MonitorError(SHUTTING_DOWN);
		if (pending.aborted) return new MonitorError(START_STOPPED);
		return undefined;
	}

	/** Kill an unregistered leader and keep its recovery record until its exit is processed. */
	private async abandon(id: string, proc: MonitorProcess): Promise<void> {
		proc.killNow();
		await proc.exited;
		removePidfile(this.sessionDir, id);
	}

	/** Stop one monitor (id or name) and wait for it to be gone. Returns undefined when unknown. */
	async stop(idOrName: string): Promise<MonitorInfo | undefined> {
		const m = this.find(idOrName);
		if (!m) return undefined;
		if (m.status === "running") this.finishRequested(m, "stop");
		await m.done;
		return toInfo(m);
	}

	async stopAll(): Promise<MonitorInfo[]> {
		const pending = [...this.starting.values()];
		for (const p of pending) {
			p.aborted = true;
			p.proc?.killNow();
		}
		const running = [...this.monitors.values()].filter((m) => m.status === "running");
		for (const m of running) this.finishRequested(m, "stop");
		await Promise.all([...running.map((m) => m.done), ...pending.map((p) => p.done)]);
		return running.map(toInfo);
	}

	/** Kill everything silently (no messages) and forget it. Idempotent. */
	dispose(): Promise<void> {
		if (this.disposal) return this.disposal;
		this.disposed = true;
		// Publish before cleanup: a termination callback can synchronously reenter dispose().
		let startCleanup!: () => void;
		this.disposal = new Promise<void>((resolve) => {
			startCleanup = () => resolve(this.disposeOwned());
		});
		startCleanup();
		return this.disposal;
	}

	private async disposeOwned(): Promise<void> {
		// A start in flight kills its own leader once it sees `disposed`; this only makes that immediate.
		const pending = [...this.starting.values()];
		for (const p of pending) p.proc?.killNow();
		const running = [...this.monitors.values()].filter((m) => m.status === "running");
		for (const m of running) {
			m.timeoutTimer.cancel();
			m.coalescer.cancel();
			m.proc.terminate(this.opts.killGraceMs);
			// Interrupt a busy regex immediately, rather than making shutdown wait for its deadline.
			void m.matcher?.close();
		}
		await Promise.all([...running.map((m) => m.done), ...pending.map((p) => p.done)]);
		for (const m of this.monitors.values()) removePidfile(this.sessionDir, m.id);
		removeSessionDirIfEmpty(this.sessionDir);
		this.monitors.clear();
		process.off("exit", this.exitBackstop);
	}

	private ingest(m: Monitor, text: string): Promise<void> {
		const line = m.ring.push(text);
		return new Promise((resolve) => {
			const add = (matched: boolean) => {
				if (matched) m.matches++;
				m.coalescer.add({ ...line, matched });
				resolve();
			};
			if (m.matcher) m.matcher.test(text, add);
			else add(false);
		});
	}

	private finishRequested(m: Monitor, reason: "stop" | "timeout"): void {
		if (m.status !== "running" || m.stopReason !== undefined) return;
		m.stopReason = reason;
		m.proc.terminate(this.opts.killGraceMs);
	}

	private onExited(m: Monitor, exit: ExitInfo): void {
		m.timeoutTimer.cancel();
		m.exit = exit;
		m.endedAt = this.clock.now();
		m.status = m.stopReason === "timeout" ? "timeout" : m.stopReason === "stop" ? "stopped" : "exited";
		removePidfile(this.sessionDir, m.id);
		const pending = m.coalescer.take();
		if (this.disposed) return;
		// A requested stop is already known to whoever asked. Passive output stays only in the ring;
		// natural exit and timeout each emit one compact wake.
		if (m.stopReason !== "stop") this.deliver(m, pending, { final: true, wake: true });
		this.opts.onChange?.();
	}

	private emitBatch(m: Monitor, batch: CoalescedBatch<TaggedLine>): void {
		// `Coalescer` never flushes an empty batch; a window can still close while disposing.
		if (this.disposed || m.stopReason === "stop") return;
		const wake = m.wake || batch.droppedMatched || batch.items.some((l) => l.matched);
		if (wake) this.deliver(m, batch, { final: false, wake });
	}

	/** A failed delivery must never leave a monitor un-reaped, so it is swallowed here. */
	private deliver(m: Monitor, batch: CoalescedBatch<TaggedLine>, opts: { final: boolean; wake: boolean }): void {
		try {
			this.opts.send(formatMessage(toInfo(m), batch, { ...opts, since: m.notifiedSince }));
			m.notifiedSince = m.ring.lastLine;
		} catch {
			// the output stays readable through monitor_read
		}
	}

	private prune(): void {
		const finished = [...this.monitors.values()].filter((m) => m.status !== "running");
		for (const m of finished.slice(0, Math.max(0, finished.length - RETAINED_FINISHED))) this.monitors.delete(m.id);
	}
}

function toInfo(m: Monitor): MonitorInfo {
	return {
		id: m.id,
		name: m.name,
		argv: m.argv,
		pid: m.proc.pid,
		status: m.status,
		startedAt: m.startedAt,
		endedAt: m.endedAt,
		exitCode: m.exit.exitCode,
		signal: m.exit.signal,
		lines: m.ring.lastLine,
		matches: m.matches,
		lastLine: m.ring.lastText,
		wake: m.wake,
		match: m.matchSource,
		timeoutMs: m.timeoutMs,
		todos: m.todos,
	};
}

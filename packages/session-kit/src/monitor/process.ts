/**
 * No-shell monitor process: argv spawn, stdin ignored, own process group (`detached`), SIGTERM then
 * SIGKILL after a grace period, then a hard resolve so a grandchild holding the pipes open cannot
 * hang the caller. Same conventions as `pi-dev-tools` (`src/core/process.ts`), re-implemented here
 * because packages do not import each other. macOS and Linux only.
 */

import { type ChildProcess, spawn } from "node:child_process";

export const KILL_GRACE_MS = 2_000;
/** After SIGKILL, how long to wait for the pipes to close before resolving anyway. */
const CLOSE_GRACE_MS = 1_000;
/** After the leader exits, how long to wait for its pipes to drain before moving on. */
const DRAIN_GRACE_MS = 250;

export interface ExitInfo {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
}

export interface MonitorProcess {
	pid: number;
	startedAt: number;
	/** Resolves once the leader exited and its output drained (or the grace ran out). Never rejects. */
	exited: Promise<ExitInfo>;
	/** SIGTERM the group, SIGKILL after `graceMs`. Idempotent. */
	terminate(graceMs?: number): void;
	/** SIGKILL the group right now, synchronously. Safe from a `process.on("exit")` handler. */
	killNow(): void;
	/** Write interactive input to stdin when spawned with `pty: true`. */
	writeStdin?(data: string): void;
}

export interface SpawnOptions {
	cwd: string;
	/** The whole environment of the process. Omitted, it inherits this one's. */
	env?: NodeJS.ProcessEnv;
	/** Open stdin as a writable pipe for interactive input (`manage_task` `send_input`). */
	pty?: boolean;
	/**
	 * Called synchronously with the started process, after the runtime confirmed exec and before
	 * control returns to the event loop. Must not throw; a throw kills the group and rejects. A custom
	 * spawner for `MonitorManager` must call it with the process it returns, or the start is refused
	 * and that process killed.
	 */
	onSpawn?: (proc: MonitorProcess) => void;
	/** Resolves when complete lines have been ingested, including matching. Real pipes need not await it. */
	onStdout: (chunk: Buffer) => void | Promise<void>;
	onStderr: (chunk: Buffer) => void | Promise<void>;
}

/**
 * Signal a whole process group. `detached` makes the child a group leader (pgid == pid), so there is
 * deliberately no fallback to signalling the bare pid: once the leader is reaped that pid may belong
 * to an unrelated process.
 */
export function signalGroup(pgid: number, sig: NodeJS.Signals): void {
	try {
		process.kill(-pgid, sig);
	} catch {
		// group already gone
	}
}

/**
 * Spawn `argv`. Rejects with the spawn error (e.g. ENOENT) when the process never started.
 *
 * Node and Bun return from `spawn()` only after the target exec'd (pid set) or failed to (pid unset,
 * `error` emitted later), so a pid here is the target itself. The process is wrapped and handed to
 * `onSpawn` in that same synchronous turn. That is no pre-exec gate: the target may already run
 * before `onSpawn` records it.
 */
export function spawnMonitor(argv: readonly string[], opts: SpawnOptions): Promise<MonitorProcess> {
	const [cmd, ...args] = argv;
	if (cmd === undefined || cmd.trim() === "") return Promise.reject(new Error("argv[0] must be non-empty"));
	return new Promise((resolve, reject) => {
		const child: ChildProcess = spawn(cmd, args, {
			cwd: opts.cwd,
			env: opts.env,
			stdio: [opts.pty ? "pipe" : "ignore", "pipe", "pipe"],
			detached: true,
		});
		const pid = child.pid;
		if (pid === undefined) {
			child.once("error", reject);
			return;
		}
		child.on("error", () => {
			// post-spawn errors (kill failures) are non-fatal; `exit`/`close` still fire
		});
		const proc = wrap(child, pid, opts);
		try {
			opts.onSpawn?.(proc);
		} catch (error) {
			proc.killNow();
			reject(error);
			return;
		}
		resolve(proc);
	});
}

function wrap(child: ChildProcess, pid: number, opts: SpawnOptions): MonitorProcess {
	const startedAt = Date.now();
	let settled = false;
	let termTimer: NodeJS.Timeout | undefined;
	let hardTimer: NodeJS.Timeout | undefined;
	let drainTimer: NodeJS.Timeout | undefined;
	let exit: ExitInfo | undefined;
	// The native Promise executor assigns this synchronously, before any child handlers register.
	let finish!: (info: ExitInfo) => void;
	const exited = new Promise<ExitInfo>((resolve) => {
		finish = resolve;
	});

	if (opts.pty) {
		child.stdin?.on("error", () => {
			// Ignore async EPIPE when the child closes stdin or exits during DRAIN_GRACE_MS.
		});
	}
	child.stdout?.on("data", opts.onStdout);
	child.stderr?.on("data", opts.onStderr);

	const settle = () => {
		if (settled) return;
		settled = true;
		for (const t of [termTimer, hardTimer, drainTimer]) if (t) clearTimeout(t);
		child.stdin?.destroy();
		child.stdout?.destroy();
		child.stderr?.destroy();
		// The leader is gone; sweep any grandchildren it left in the group.
		signalGroup(pid, "SIGKILL");
		finish(exit ?? { exitCode: child.exitCode, signal: child.signalCode });
	};

	child.once("exit", (exitCode, signal) => {
		exit = { exitCode, signal };
		drainTimer = setTimeout(settle, DRAIN_GRACE_MS);
		drainTimer.unref();
	});
	child.once("close", settle);

	return {
		pid,
		startedAt,
		exited,
		terminate(graceMs = KILL_GRACE_MS) {
			if (settled || termTimer) return;
			signalGroup(pid, "SIGTERM");
			termTimer = setTimeout(() => {
				signalGroup(pid, "SIGKILL");
				hardTimer = setTimeout(settle, CLOSE_GRACE_MS);
				hardTimer.unref();
			}, graceMs);
			termTimer.unref();
		},
		killNow() {
			signalGroup(pid, "SIGKILL");
		},
		...(opts.pty
			? {
					writeStdin(data: string) {
						if (
							!settled &&
							child.stdin &&
							!child.stdin.destroyed &&
							child.stdin.writable &&
							!child.stdin.writableEnded
						) {
							child.stdin.write(data);
						}
					},
				}
			: {}),
	};
}

/**
 * No-shell monitor process: argv spawn, stdin ignored, own process group (`detached`), SIGTERM then
 * SIGKILL after a grace period, then bounded drain after leader exit so a grandchild holding the pipes open cannot
 * hang the caller. Same conventions as `pi-dev-tools` (`src/core/process.ts`), re-implemented here
 * because packages do not import each other. macOS and Linux only.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { closeSync, constants, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";

// Isolated interpreter: no cwd imports or site hooks before authorization. exec preserves PGID/PID.
const LAUNCH = `import os, sys
os.set_blocking(0, True)
if os.read(0, 1) != b"G": os._exit(125)
os.dup2(os.open(os.devnull, os.O_RDONLY), 0)
os.set_inheritable(3, False)
try:
    os.execvp(sys.argv[1], sys.argv[1:])
except OSError as error:
    os.write(3, str(error).encode())
    os._exit(126)
`;

export const KILL_GRACE_MS = 2_000;
/** After the leader exits, how long to wait for its pipes to drain before moving on. */
const DRAIN_GRACE_MS = 250;

export interface ExitInfo {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
}

export interface MonitorProcess {
	pid: number;
	startedAt: number;
	/** Resolves once the leader exited and its output drained (or drain grace expired). Pending while exit is unconfirmed, even after SIGKILL. */
	exited: Promise<ExitInfo>;
	/** SIGTERM the group, SIGKILL after `graceMs`. Idempotent. */
	terminate(graceMs?: number): void;
	/** SIGKILL the group right now, synchronously. Safe from a `process.on("exit")` handler. */
	killNow(): void;
}

export interface SpawnOptions {
	cwd: string;
	/** Record ownership synchronously. Throw to deny exec. */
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

/** Only the read descriptor is inherited. Closing the last writer before grant denies exec. */
function withGrantPipe(run: (read: number, write: number) => void): void {
	const dir = mkdtempSync(join(tmpdir(), "pi-monitor-grant-"));
	const path = join(dir, "grant");
	let read: number | undefined;
	let write: number | undefined;
	try {
		execFileSync("/usr/bin/mkfifo", ["-m", "600", path]);
		read = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
		write = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK);
		rmSync(dir, { recursive: true });
		run(read, write);
	} finally {
		if (write !== undefined) closeSync(write);
		if (read !== undefined) closeSync(read);
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Spawn `argv`. Rejects with the spawn error (e.g. ENOENT) when the process never started. */
export function spawnMonitor(argv: readonly string[], opts: SpawnOptions): Promise<MonitorProcess> {
	const [cmd, ...args] = argv;
	if (cmd === undefined || cmd.trim() === "") return Promise.reject(new Error("argv[0] must be non-empty"));
	return new Promise((resolve, reject) => {
		const launch = (read?: number, write?: number) => {
			const guarded = read !== undefined;
			const child: ChildProcess = spawn(
				guarded ? "/usr/bin/python3" : cmd,
				guarded ? ["-I", "-S", "-c", LAUNCH, cmd, ...args] : args,
				{
					cwd: opts.cwd,
					stdio: guarded ? [read, "pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
					detached: true,
				},
			);
			const pid = child.pid;
			if (pid === undefined) {
				child.once("error", reject);
				return;
			}
			child.on("error", () => {
				// A spawned leader remains owned until exit, even if a signal fails.
			});
			const proc = wrap(child, pid, opts);
			if (!opts.onSpawn) return resolve(proc);
			const status = child.stdio[3] as Readable;
			let failure = "";
			status.on("data", (chunk) => {
				failure += chunk.toString();
			});
			status.once("error", reject);
			status.once("end", () => (failure ? reject(new Error(failure)) : resolve(proc)));
			opts.onSpawn(proc);
			writeSync(write!, "G");
		};
		if (opts.onSpawn) withGrantPipe(launch);
		else launch();
	});
}

function wrap(child: ChildProcess, pid: number, opts: SpawnOptions): MonitorProcess {
	const startedAt = Date.now();
	let settled = false;
	let termTimer: NodeJS.Timeout | undefined;
	let drainTimer: NodeJS.Timeout | undefined;
	let exit: ExitInfo | undefined;
	// The native Promise executor assigns this synchronously, before any child handlers register.
	let finish!: (info: ExitInfo) => void;
	const exited = new Promise<ExitInfo>((resolve) => {
		finish = resolve;
	});

	child.stdout?.on("data", opts.onStdout);
	child.stderr?.on("data", opts.onStderr);

	const settle = () => {
		if (settled || (!exit && child.exitCode === null && child.signalCode === null)) return;
		settled = true;
		for (const t of [termTimer, drainTimer]) if (t) clearTimeout(t);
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
			}, graceMs);
			termTimer.unref();
		},
		killNow() {
			if (!settled) signalGroup(pid, "SIGKILL");
		},
	};
}

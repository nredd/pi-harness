import { execFile as execFileCallback, spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";

const execFile = promisify(execFileCallback);
const OPEN_PATH = "/usr/bin/open";

// The private directory and child handle are the only cleanup authorities.
/** @param {string} command @param {string[]} prefix */
export function createOwnedHelper(command, prefix = []) {
	const { dir: directory, remove } = makeOwnedTempDir("cu-owned-");
	const socketPath = path.join(directory, "bridge.sock");
	/** @type {import('node:child_process').ChildProcess | undefined} */
	let child;
	/** @type {Promise<{error: Error} | {code: number | null, signal: NodeJS.Signals | null}>} */
	let exited;
	return {
		socketPath,
		get pid() {
			return child?.pid;
		},
		async start() {
			if (child) throw new Error("helper already started");
			const started = spawn(command, [...prefix, "serve", "--socket", socketPath], { stdio: "ignore" });
			child = started;
			exited = new Promise((resolve) => {
				started.once("error", (error) => resolve({ error }));
				started.once("exit", (code, signal) => resolve({ code, signal }));
			});
			for (let i = 0; i < 200; i += 1) {
				if (existsSync(socketPath)) return;
				if (child.exitCode !== null || child.signalCode !== null)
					throw new Error("helper exited before binding socket");
				await delay(50);
			}
			throw new Error("helper did not bind socket");
		},
		async stop() {
			if (child) {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
				let result = await Promise.race([exited, delay(2000).then(() => null)]);
				if (!result) {
					child.kill("SIGKILL");
					result = await Promise.race([exited, delay(2000).then(() => null)]);
				}
				if (!result) throw new Error("owned helper did not exit");
				child = undefined;
			}
			rmSync(socketPath, { force: true });
		},
		async dispose() {
			await this.stop();
			remove();
		},
	};
}

/**
 * A helper started through LaunchServices, so macOS attributes TCC requests to the helper bundle and not to the
 * launching terminal. It is not our child: the only cleanup authority is the private socket path in its argv.
 * Refuses the real `open` unless `PI_COMPUTER_USE_LIVE=1`.
 * @param {string} appPath Helper bundle to open.
 * @param {object} [opts] Seams for headless tests.
 * @param {string} [opts.open] Stand-in for `/usr/bin/open`.
 * @param {NodeJS.ProcessEnv} [opts.env] Environment holding the live opt-in.
 * @param {number} [opts.bindMs] Budget for `open` plus the socket appearing.
 * @param {number} [opts.termMs] Grace after SIGTERM, then again after SIGKILL.
 * @param {number} [opts.unseenMs] How long teardown waits for a launch whose process was never seen.
 */
export function createLaunchServicesHelper(
	appPath,
	{ open = OPEN_PATH, env = process.env, bindMs = 20_000, termMs = 2000, unseenMs = 30_000 } = {},
) {
	const { dir: directory, remove } = makeOwnedTempDir("cu-owned-");
	const socketPath = path.join(directory, "bridge.sock");
	// `open` itself carries `--args serve ...`, so it never matches the helper's own command line.
	const pattern = `/Contents/MacOS/bridge serve --socket ${socketPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`;
	let launched = false;
	/** @type {number | undefined} */
	let pid;

	/** @returns {Promise<number[]>} Every process serving our private socket. */
	const serving = async () => {
		try {
			const { stdout } = await execFile("/usr/bin/pgrep", ["-f", pattern], { timeout: 2000 });
			return stdout.split("\n").filter(Boolean).map(Number);
		} catch (error) {
			// Exit 1 is "no match"; anything else proves nothing about absence.
			if (/** @type {{code?: unknown}} */ (error).code === 1) return [];
			throw new Error(`cannot list helper processes for ${socketPath}`, { cause: error });
		}
	};

	return {
		socketPath,
		get pid() {
			return pid;
		},
		async start() {
			if (launched) throw new Error(`helper already started on ${socketPath}`);
			if (open === OPEN_PATH && env.PI_COMPUTER_USE_LIVE !== "1") {
				throw new Error(`refusing to launch a helper from a test without PI_COMPUTER_USE_LIVE=1: ${appPath}`);
			}
			launched = true;
			const deadline = Date.now() + bindMs;
			// The same invocation as the client's `launchDaemon` in `src/platform/macos/helper.ts`.
			await execFile(open, ["-n", "-g", appPath, "--args", "serve", "--socket", socketPath], {
				timeout: bindMs,
				killSignal: "SIGKILL",
			});
			while (Date.now() < deadline) {
				const [found] = await serving();
				if (found === undefined && pid !== undefined)
					throw new Error(`helper exited before binding socket ${socketPath}`);
				pid = found;
				if (found !== undefined && existsSync(socketPath)) return;
				await delay(50);
			}
			throw new Error(`helper did not bind socket ${socketPath}`);
		},
		/**
		 * @throws {Error} When a process serving the socket survives SIGTERM and SIGKILL, or a launch was attempted
		 * and no process ever appeared: LaunchServices may still start it, so nothing proves it is gone.
		 */
		async stop() {
			if (launched) {
				const began = Date.now();
				let seenAt = pid === undefined ? undefined : began;
				for (;;) {
					const alive = await serving();
					const now = Date.now();
					if (alive.length === 0) {
						if (seenAt !== undefined) break;
						if (now - began >= unseenMs) {
							throw new Error(
								`launch outcome unknown: no helper process appeared within ${unseenMs} ms, but one may still start. Check with: pgrep -fl '${pattern}'`,
							);
						}
					} else {
						seenAt ??= now;
						if (now - seenAt >= termMs * 2)
							throw new Error(`helper processes on ${socketPath} did not exit: ${alive.join(", ")}`);
						for (const target of alive) {
							try {
								process.kill(target, now - seenAt < termMs ? "SIGTERM" : "SIGKILL");
							} catch (error) {
								if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ESRCH") throw error;
							}
						}
					}
					await delay(50);
				}
				launched = false;
				pid = undefined;
			}
			rmSync(socketPath, { force: true });
		},
		async dispose() {
			await this.stop();
			remove();
		},
	};
}

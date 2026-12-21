import { spawn } from "node:child_process";
import fs from "node:fs/promises";

/** Default deadline for check-local readiness/completion promises, in milliseconds. */
export const DEFAULT_CHECK_TIMEOUT_MS = 5000;
/** Signal-handler registration must become observable within this startup budget. */
export const SIGNAL_READINESS_TIMEOUT_MS = 10_000;
/** Parent startup budget includes preload startup and child diagnostic headroom. */
export const PARENT_READINESS_TIMEOUT_MS = 15_000;
/** Grace for a timed-out check subprocess to close after TERM. */
export const COMMAND_TERM_WAIT_MS = 5000;
/** Hard cap for subprocess close after KILL. */
export const COMMAND_KILL_WAIT_MS = 5000;
/** 20ms avoids busy-spinning yet samples group exit promptly within the five-second caps. */
const COMMAND_GROUP_POLL_MS = 20;
/** Default per-stream output limit for disposable check commands. */
const COMMAND_MAX_OUTPUT_BYTES = 1024 * 1024;
/** Polling cadence for fixture-local signal-listener observation, in milliseconds. */
export const SIGNAL_READINESS_POLL_MS = 20;

/**
 * Keep cancellation active between commands, including while a child group is shutting down.
 * @param {Pick<NodeJS.Process, "on" | "off">} signals Signal source, usually `process`.
 * @returns {{ signal: AbortSignal; dispose: () => void }} The abort signal and its unsubscribe.
 */
export function watchInterrupts(signals) {
	const controller = new AbortController();
	const interrupt = (/** @type {string} */ signal) => controller.abort(new Error(`interrupted by ${signal}`));
	signals.on("SIGINT", interrupt);
	signals.on("SIGTERM", interrupt);
	return {
		signal: controller.signal,
		dispose() {
			signals.off("SIGINT", interrupt);
			signals.off("SIGTERM", interrupt);
		},
	};
}

/**
 * Create a fixture-owned readiness promise without introducing a startup delay.
 * @returns {{ promise: Promise<unknown>, resolve: (value?: unknown) => void }} The promise and its resolver.
 * @throws {Error} Propagates an unexpected Promise-construction failure.
 */
export function deferred() {
	let resolve = /** @type {(value?: unknown) => void} */ (/** @type {unknown} */ (undefined));
	const promise = new Promise(
		/** @returns {void} Stores the deferred resolver. @throws {never} No errors. */
		(done) => {
			resolve = done;
		},
	);
	// The Promise executor runs synchronously, so `resolve` is assigned before it is returned.
	return { promise, resolve };
}

/**
 * Bound an observable readiness/completion promise and always clear its watchdog.
 * @template T
 * @param {PromiseLike<T>} promise Observable operation, already started by the caller.
 * @param {string} label Context included in the deadline failure message.
 * @param {number} [timeoutMs=DEFAULT_CHECK_TIMEOUT_MS] Maximum wait, in milliseconds.
 * @returns {Promise<T>} The observable operation's result.
 * @throws {Error} If the deadline expires; propagates the operation's rejection unchanged.
 */
export async function within(promise, label, timeoutMs = DEFAULT_CHECK_TIMEOUT_MS) {
	/** @type {NodeJS.Timeout | undefined} */
	let timer;
	try {
		return await Promise.race([
			promise,
			new Promise(
				/** @returns {void} Arms the contextual watchdog. @throws {never} Expiry rejects the promise. */
				(_, reject) => {
					timer = setTimeout(
						/** @returns {void} Rejects the expired operation. @throws {never} No synchronous error. */
						() => reject(new Error(`Timed out waiting for ${label}`)),
						timeoutMs,
					);
				},
			),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Write a test-only Node preload that acknowledges real wrapper signal-handler registration.
 * The observer snapshots listeners before the entry point runs, never replaces them, and publishes
 * its PID only once all cancellation listeners and an exit listener have been added. Its timer is
 * unreferenced so observation cannot keep an otherwise completed wrapper alive.
 * @param {string} observerPath Destination module, loaded with Node's `--import` flag.
 * @param {string} markerPath PID marker to publish after observing handler registration.
 * @returns {Promise<void>} Completion of the observer-module write.
 * @throws {Error} Propagates filesystem errors. The generated preload fails contextually if registration times out.
 */
export async function writeSignalReadinessObserver(observerPath, markerPath) {
	await fs.writeFile(
		observerPath,
		`import fs from "node:fs";
const signals = ["SIGTERM", "SIGINT", "SIGHUP", "exit"];
const baseline = new Map(signals.map(/** @returns {Array<string|number>} Records pre-entry listener counts. @throws {never} No errors for known events. */ signal => [signal, process.listenerCount(signal)]));
const deadline = Date.now() + ${SIGNAL_READINESS_TIMEOUT_MS};
const poll = setInterval(/** @returns {void} Publishes readiness after all handlers register. @throws {Error} On deadline or marker-write failure. */ () => {
  const missing = signals.filter(/** @returns {boolean} Identifies handlers not yet registered. @throws {never} No errors for known events. */ signal => process.listenerCount(signal) <= baseline.get(signal));
  if (missing.length === 0) {
    fs.writeFileSync(${JSON.stringify(markerPath)}, String(process.pid));
    clearInterval(poll);
  } else if (Date.now() >= deadline) {
    clearInterval(poll);
    throw new Error("Timed out observing wrapper signal-handler registration: " + missing.join(", "));
  }
}, ${SIGNAL_READINESS_POLL_MS});
poll.unref();
`,
	);
}

/**
 * Observe group quiescence independently of leader exit and redirected stream closure.
 * @param {number} pgid Owned detached process-group ID.
 * @param {string} label Context for the bounded probe failure.
 * @param {number} timeoutMs Maximum quiescence wait.
 * @returns {Promise<void>} Completion only when the kernel reports ESRCH.
 * @throws {Error} On deadline (including persistent EPERM) or an unexpected probe error.
 */
async function waitForCheckGroup(pgid, label, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			process.kill(-pgid, 0);
		} catch (error) {
			const code = /** @type {NodeJS.ErrnoException} */ (error).code;
			if (code === "ESRCH") return;
			// Darwin may briefly report EPERM while the final member exits. It is NOT
			// proof of quiescence: keep probing to ESRCH, or fail at the same deadline.
			if (code !== "EPERM") throw error;
		}
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}: process group ${pgid} remains`);
		await new Promise(
			/** @returns {NodeJS.Timeout} Schedules the next bounded group probe. @throws {never} No errors. */
			(resolve) => setTimeout(resolve, COMMAND_GROUP_POLL_MS),
		);
	}
}

/**
 * Terminate an owned check subprocess, bounding TERM/KILL stream and group waits separately.
 * @param {import('node:child_process').ChildProcess} child Subprocess owned by this check.
 * @param {PromiseLike<unknown>} closed Promise subscribed before termination can begin.
 * @param {string} label Operation name included in cleanup failures.
 * @param {boolean} [group=false] Signal the owned detached POSIX group, or only probe it if its leader already exited.
 * @returns {Promise<void>} Resolves once streams close and, if requested, the group is empty.
 * @throws {Error} If a completed child's streams or detached group remain observable past their probe-only caps.
 * @throws {AggregateError} If both bounded termination attempts fail.
 */
export async function stopCheckChild(child, closed, label, group = false) {
	// A completed child no longer proves ownership of its numeric PID or, for a
	// detached child, PGID. Never signal either after exit: it may be recycled.
	// A detached group is probe-only; direct children need only stream cleanup.
	if (child.exitCode != null || child.signalCode != null) {
		try {
			await within(closed, `${label} completed child streams`, COMMAND_KILL_WAIT_MS);
			if (group && child.pid !== undefined)
				await waitForCheckGroup(child.pid, `${label} completed group`, COMMAND_KILL_WAIT_MS);
		} finally {
			// Inherited pipes must not outlive the cap even when signalling is unsafe.
			child.stdout?.destroy();
			child.stderr?.destroy();
			child.unref();
		}
		return;
	}
	/** @type {unknown[]} */
	const failures = [];
	for (const [signal, waitMs] of /** @type {const} */ ([
		["SIGTERM", COMMAND_TERM_WAIT_MS],
		["SIGKILL", COMMAND_KILL_WAIT_MS],
	])) {
		try {
			if (child.pid !== undefined) {
				try {
					if (group) process.kill(-child.pid, signal);
					else child.kill(signal);
				} catch (error) {
					if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ESRCH") throw error;
					// A spawn-time deadline may precede setsid; stop the owned leader too.
					if (group && child.exitCode === null && child.signalCode === null) child.kill(signal);
				}
			}
			await within(closed, `${label} to close after ${signal}`, waitMs);
			if (group && child.pid !== undefined) await waitForCheckGroup(child.pid, `${label} after ${signal}`, waitMs);
			return;
		} catch (error) {
			failures.push(error);
		}
	}
	child.stdout?.destroy();
	child.stderr?.destroy();
	child.unref();
	throw new AggregateError(failures, `${label}: subprocess did not close after bounded TERM/KILL cleanup`);
}

/**
 * Execute a no-shell check command with a contextual deadline and capped group cleanup.
 * @param {string} command Executable, never a shell command string.
 * @param {string[]} args Executable arguments.
 * @param {{label: string, timeoutMs: number, cwd?: string, env?: NodeJS.ProcessEnv, maxBuffer?: number, inheritGroup?: boolean, signal?: AbortSignal}} options Explicit operation budget, cancellation and capture options.
 * @returns {Promise<{stdout: string, stderr: string}>} UTF-8 output after successful close.
 * @throws {Error} On spawn/nonzero-exit/deadline failure; includes operation context and child PID.
 */
export async function runCheckCommand(
	command,
	args,
	{ label, timeoutMs, cwd, env, maxBuffer = COMMAND_MAX_OUTPUT_BYTES, inheritGroup = false, signal },
) {
	/** @type {import("node:child_process").ChildProcess | undefined} */
	let child;
	/** @type {(() => void) | undefined} */
	let onAbort;
	let didClose = false;
	let markClosed = /** @type {(value?: unknown) => void} */ (/** @type {unknown} */ (undefined));
	const closed = new Promise(
		/** @returns {void} Stores stream-closure acknowledgment. @throws {never} No errors. */
		(resolve) => {
			markClosed = resolve;
		},
	);
	const group = process.platform !== "win32" && !inheritGroup;
	let stdout = "";
	let stderr = "";
	const sizes = { stdout: 0, stderr: 0 };
	/** @type {Promise<{ stdout: string; stderr: string }>} */
	const result = new Promise(
		/** @returns {void} Spawns and observes the owned command. @throws {Error} Invalid spawn arguments reject this promise. */
		(resolve, reject) => {
			// Reject here so the same bounded cleanup owns the whole group on cancellation.
			// Passing the signal directly to spawn would stop only the group leader.
			onAbort = () => reject(signal?.reason);
			signal?.throwIfAborted();
			signal?.addEventListener("abort", onAbort);
			child = spawn(command, args, {
				cwd,
				env,
				detached: group,
				stdio: ["ignore", "pipe", "pipe"],
			});
			/**
			 * Capture bounded UTF-8 output without allowing a runaway command to exhaust memory.
			 * @param {"stdout"|"stderr"} stream Captured stream.
			 * @param {string} chunk Decoded stream data.
			 * @returns {void} Completion of capture or rejection.
			 * @throws {never} Over-limit output rejects the operation instead of throwing in an event callback.
			 */
			const capture = (stream, chunk) => {
				const bytes = Buffer.byteLength(chunk);
				const available = Math.max(0, maxBuffer - sizes[stream]);
				const kept = bytes <= available ? chunk : Buffer.from(chunk).subarray(0, available).toString("utf8");
				if (stream === "stdout") stdout += kept;
				else stderr += kept;
				sizes[stream] += bytes;
				if (sizes[stream] > maxBuffer) reject(new Error(`${stream} exceeded ${maxBuffer} bytes`));
			};
			child.stdout?.setEncoding("utf8").on(
				"data",
				/** @returns {void} Captures bounded stdout. @throws {never} Overflow rejects the command. */
				(chunk) => capture("stdout", chunk),
			);
			child.stderr?.setEncoding("utf8").on(
				"data",
				/** @returns {void} Captures bounded stderr. @throws {never} Overflow rejects the command. */
				(chunk) => capture("stderr", chunk),
			);
			child.once("error", reject);
			child.once(
				"close",
				/** @returns {void} Settles capture and acknowledges stream closure. @throws {never} Nonzero status rejects the command. */
				(code, closeSignal) => {
					didClose = true;
					markClosed();
					if (code === 0) resolve({ stdout, stderr });
					else reject(new Error(`exited with ${code ?? closeSignal}`));
				},
			);
		},
	);
	try {
		return await within(result, `${label} (${command}) to complete`, timeoutMs);
	} catch (caught) {
		const error = caught instanceof Error ? caught : new Error(String(caught));
		Object.assign(error, { stdout, stderr });
		/** @type {Error | undefined} */
		let cleanupFailure;
		if (child && (!didClose || group)) {
			try {
				await stopCheckChild(child, closed, label, group);
			} catch (failure) {
				cleanupFailure = failure instanceof Error ? failure : new Error(String(failure));
			}
		}
		const failure = Object.assign(
			new Error(
				`${label} (${command}) failed: ${error.message}${cleanupFailure ? `; ${cleanupFailure.message}` : ""}`,
				{ cause: error },
			),
			{ pid: child?.pid, ...(cleanupFailure ? { cleanupFailure } : {}) },
		);
		throw failure;
	} finally {
		if (onAbort) signal?.removeEventListener("abort", onAbort);
	}
}

/**
 * Attempt every cleanup action without hiding an already propagating check failure.
 * @param {string} label Cleanup context.
 * @param {Array<() => Promise<unknown>>} actions Ordered, independently attempted cleanup operations.
 * @param {unknown} [primaryError] Earlier check failure, retained if cleanup also fails.
 * @returns {Promise<void>} Completion when every cleanup action succeeds.
 * @throws {AggregateError} On cleanup failure, retaining the primary error and every cleanup error.
 */
export async function finishCheckCleanup(label, actions, primaryError) {
	/** @type {unknown[]} */
	const failures = [];
	for (const action of actions) {
		try {
			await action();
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length) {
		throw new AggregateError(
			primaryError === undefined ? failures : [primaryError, ...failures],
			`${label}: cleanup failed`,
		);
	}
}

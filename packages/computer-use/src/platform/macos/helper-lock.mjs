/**
 * The per-user lifecycle lock that setup and client launch share, so a helper is never replaced while another process
 * is launching it, or launched from a half-replaced bundle.
 *
 * It is a `flock(2)` lock, taken atomically by `open(2)` with `O_EXLOCK`, so it excludes `lockf(1)` too. The kernel
 * releases it when the holder closes the file or dies: a lock file left behind is never a stale lock, and nothing
 * here or elsewhere removes it.
 *
 * References:
 * - https://keith.github.io/xcode-man-pages/open.2.html
 * - https://keith.github.io/xcode-man-pages/lockf.1.html
 */
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** Darwin's `O_EXLOCK`, which Node has no constant for. Linux ignores the bit; the helper is macOS only. */
const O_EXLOCK = 0x20;
/** Read-only and never creating: an existing file is locked, not changed. */
const LOCK_FLAGS = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK | O_EXLOCK;
const RETRY_MS = 50;
/**
 * Longest an install or a launch waits for another one to release the lock. It must exceed everything a holder does
 * under it: stopping the running helper (bounded by setup's stop loop), replacing and signing the bundle, and the
 * wait for the socket to answer.
 */
const LOCK_WAIT_MS = 30_000;

/** The lifecycle lock could not be taken; nothing ran. */
export class HelperLockRefusedError extends Error {
	/** @param {string} message Why, with the repair. */
	constructor(message) {
		super(message);
		this.name = "HelperLockRefusedError";
	}
}

/** The lock stayed held past the caller's wait. */
export class HelperLockBusyError extends HelperLockRefusedError {
	/** @param {string} message Which lock, and for how long. */
	constructor(message) {
		super(message);
		this.name = "HelperLockBusyError";
	}
}

/**
 * Parameters:
 * @param {{env?: Record<string, string | undefined>, homeDir?: string}} [options] Environment and home directory.
 *
 * Returns:
 * @returns {string} The one lock path for this user, whatever app or socket path is configured.
 */
export function resolveMacosHelperLockPath(options = {}) {
	const env = options.env ?? process.env;
	if (env.PI_COMPUTER_USE_TEST_HOME && env.PI_COMPUTER_USE_LIVE !== "1") {
		return path.join(env.PI_COMPUTER_USE_TEST_HOME, "lifecycle.lock");
	}
	return path.join(options.homeDir ?? os.homedir(), "Library", "Caches", "pi-computer-use", "lifecycle.lock");
}

/**
 * Open and lock `lockPath`, or `undefined` when another holder has it. The file is only ever created, never changed.
 * @param {string} lockPath Lock file.
 * @param {number} owner Uid of the home directory.
 * @param {typeof fs.open} open File seam.
 * @returns {Promise<import("node:fs/promises").FileHandle | undefined>} The held file.
 * @throws {HelperLockRefusedError} When the path is not a regular, singly linked file of `owner` or root.
 * @throws {Error} When the lock file cannot be opened, e.g. it is a symbolic link.
 */
async function tryLock(lockPath, owner, open) {
	let handle;
	try {
		try {
			await (await open(lockPath, "wx", 0o644)).close();
		} catch (error) {
			if (error?.code !== "EEXIST") throw error;
		}
		handle = await open(lockPath, LOCK_FLAGS).catch((error) => {
			// Removed since the create above: try again.
			if (error?.code === "ENOENT") return undefined;
			throw error;
		});
	} catch (error) {
		if (error?.code === "EAGAIN") return undefined;
		throw error;
	}
	if (!handle) return undefined;
	const [held, named] = await Promise.all([
		handle.stat({ bigint: true }),
		fs.lstat(lockPath, { bigint: true }).catch(() => undefined),
	]);
	// A lock on a file that was unlinked or replaced under us excludes nobody.
	if (named?.dev !== held.dev || named.ino !== held.ino) {
		await handle.close();
		return undefined;
	}
	if (held.isFile() && held.nlink === 1n && (held.uid === 0n || held.uid === BigInt(owner))) return handle;
	await handle.close();
	throw new HelperLockRefusedError(
		`'${lockPath}' is not a plain lock file of this user (a regular file with one link). Delete it and retry.`,
	);
}

/**
 * Run `callback` while holding the lifecycle lock.
 *
 * Parameters:
 * @template T
 * @param {string} lockPath From `resolveMacosHelperLockPath`.
 * @param {() => Promise<T>} callback The critical section.
 * @param {{waitMs?: number, signal?: AbortSignal, open?: typeof fs.open}} options Longest wait for the lock
 * (`LOCK_WAIT_MS`), an abort for the wait only (never for the callback), and the file seam.
 *
 * Returns:
 * @returns {Promise<T>} What `callback` returns.
 *
 * Raises:
 * @throws {HelperLockBusyError} When the lock stays held for `waitMs`; `callback` did not run.
 * @throws {HelperLockRefusedError} As root for another user's home, or on an unsafe lock file.
 * @throws {Error} On abort while waiting, an unusable lock file, or whatever `callback` throws.
 */
export async function withMacosHelperLock(lockPath, callback, { waitMs = LOCK_WAIT_MS, signal, open = fs.open }) {
	// `sudo` keeps `HOME`, so root would create files the home's owner cannot use, under paths that user controls.
	// Handing them over cannot be done without races here (no `openat`), so nothing is created at all.
	const owner = (await fs.stat(os.homedir())).uid;
	if (process.getuid?.() === 0 && owner !== 0) {
		throw new HelperLockRefusedError(
			`The pi-computer-use helper is not installed or launched as root for another user's home ('${os.homedir()}'). Run the command as that user, without sudo.`,
		);
	}
	await fs.mkdir(path.dirname(lockPath), { recursive: true });
	const deadline = performance.now() + waitMs;
	let handle;
	for (;;) {
		if (signal?.aborted) throw new Error("Operation aborted.");
		handle = await tryLock(lockPath, owner, open);
		if (handle) break;
		if (performance.now() >= deadline) {
			throw new HelperLockBusyError(
				`Another process is installing or launching the pi-computer-use helper: '${lockPath}' stayed locked for ${waitMs} ms. Retry when it has finished.`,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
	}
	try {
		return await callback();
	} finally {
		await handle.close();
	}
}

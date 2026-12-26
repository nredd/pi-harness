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
const LOCK_FLAGS =
	fsConstants.O_RDWR | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK | O_EXLOCK;
const RETRY_MS = 50;
/** Longest an install or a launch waits for another one to release the lock. */
export const MACOS_HELPER_LOCK_WAIT_MS = 30_000;

/** The lock stayed held past the caller's wait. */
export class HelperLockBusyError extends Error {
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
 * Open and lock `lockPath`, or `undefined` when another holder has it.
 * @param {string} lockPath Lock file.
 * @param {typeof fs.open} open File seam.
 * @returns {Promise<import("node:fs/promises").FileHandle | undefined>} The held file.
 * @throws {Error} When the lock file cannot be opened, e.g. it is a symbolic link.
 */
async function tryLock(lockPath, open) {
	let handle;
	try {
		handle = await open(lockPath, LOCK_FLAGS, 0o600);
	} catch (error) {
		if (error?.code === "EAGAIN") return undefined;
		throw error;
	}
	// A lock on a file that was unlinked or replaced under us excludes nobody.
	const [held, named] = await Promise.all([
		handle.stat({ bigint: true }),
		fs.lstat(lockPath, { bigint: true }).catch(() => undefined),
	]);
	if (named?.dev === held.dev && named.ino === held.ino) return handle;
	await handle.close();
	return undefined;
}

/**
 * Run `callback` while holding the lifecycle lock.
 *
 * Parameters:
 * @template T
 * @param {string} lockPath From `resolveMacosHelperLockPath`.
 * @param {() => Promise<T>} callback The critical section.
 * @param {{waitMs?: number, signal?: AbortSignal, open?: typeof fs.open}} options Longest wait for the lock
 * (`MACOS_HELPER_LOCK_WAIT_MS`), an abort for the wait only (never for the callback), and the file seam.
 *
 * Returns:
 * @returns {Promise<T>} What `callback` returns.
 *
 * Raises:
 * @throws {HelperLockBusyError} When the lock stays held for `waitMs`; `callback` did not run.
 * @throws {Error} On abort while waiting, an unusable lock file, or whatever `callback` throws.
 */
export async function withMacosHelperLock(
	lockPath,
	callback,
	{ waitMs = MACOS_HELPER_LOCK_WAIT_MS, signal, open = fs.open },
) {
	const directory = path.dirname(lockPath);
	const created = await fs.mkdir(directory, { recursive: true });
	const deadline = performance.now() + waitMs;
	let handle;
	for (;;) {
		if (signal?.aborted) throw new Error("Operation aborted.");
		handle = await tryLock(lockPath, open);
		if (handle) break;
		if (performance.now() >= deadline) {
			throw new HelperLockBusyError(
				`Another process is installing or launching the pi-computer-use helper: '${lockPath}' stayed locked for ${waitMs} ms.`,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
	}
	try {
		// `sudo` keeps `HOME`: what root creates there must stay usable by the home's owner.
		if (process.getuid?.() === 0) {
			const owner = await fs.stat(created === undefined ? directory : path.dirname(directory));
			if (created !== undefined) await fs.lchown(directory, owner.uid, owner.gid);
			await handle.chown(owner.uid, owner.gid);
		}
		return await callback();
	} finally {
		await handle.close();
	}
}

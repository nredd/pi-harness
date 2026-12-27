import type { open as openFile } from "node:fs/promises";

/** The lifecycle lock could not be taken; nothing ran. */
export class HelperLockRefusedError extends Error {
	constructor(message: string);
}

/** The lock stayed held past the caller's wait. */
export class HelperLockBusyError extends HelperLockRefusedError {
	constructor(message: string);
}

/** The one lifecycle lock path for this user. */
export function resolveMacosHelperLockPath(options?: { env?: NodeJS.ProcessEnv; homeDir?: string }): string;

/** Run `callback` while holding the lifecycle lock; see `helper-lock.mjs`. */
export function withMacosHelperLock<T>(
	lockPath: string,
	callback: () => Promise<T>,
	options: { waitMs?: number; signal?: AbortSignal; open?: typeof openFile },
): Promise<T>;

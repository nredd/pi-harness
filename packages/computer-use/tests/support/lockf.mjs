// A real `lockf(1)` lock holder for the lifecycle-lock suites (macOS only).
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { onTestFinished } from "vitest";

/**
 * Hold `lockPath` with a real `lockf` process, in its own group so it can be killed together with its command.
 * @param {string} lockPath Lock file; its directory is created.
 * @returns {Promise<{ child: import("node:child_process").ChildProcess; release: () => Promise<void> }>} The holder,
 * already holding. It is also released when the test finishes.
 * @throws {Error} When `lockf` cannot be started.
 */
export async function holdWithLockf(lockPath) {
	await mkdir(path.dirname(lockPath), { recursive: true });
	const child = spawn("/usr/bin/lockf", ["-k", lockPath, "/bin/sh", "-c", "echo held; exec /bin/cat"], {
		detached: true,
		stdio: ["pipe", "pipe", "inherit"],
	});
	onTestFinished(() => {
		child.stdin.end();
	});
	await once(child.stdout, "data");
	return {
		child,
		release: async () => {
			const closed = once(child, "close");
			child.stdin.end();
			await closed;
		},
	};
}

import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";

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

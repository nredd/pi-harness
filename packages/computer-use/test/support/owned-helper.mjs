import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// The private directory and child handle are the only cleanup authorities.
export function createOwnedHelper(command, prefix = []) {
	const directory = mkdtempSync(path.join(os.tmpdir(), "cu-owned-"));
	const socketPath = path.join(directory, "bridge.sock");
	let child;
	let exited;
	return {
		socketPath,
		get pid() {
			return child?.pid;
		},
		async start() {
			if (child) throw new Error("helper already started");
			child = spawn(command, [...prefix, "serve", "--socket", socketPath], { stdio: "ignore" });
			exited = new Promise((resolve) => {
				child.once("error", (error) => resolve({ error }));
				child.once("exit", (code, signal) => resolve({ code, signal }));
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
			rmSync(directory, { recursive: true, force: true });
		},
	};
}

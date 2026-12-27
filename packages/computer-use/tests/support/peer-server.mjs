// Compiles and runs `fixtures/peer-server.c` as a real process with a real code signature. macOS only.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE = fileURLToPath(new URL("../fixtures/peer-server.c", import.meta.url));

/**
 * Build an ad-hoc signed helper bundle at `appPath` around the server.
 * @param {string} appPath Bundle directory to create.
 * @param {number} [variant] Compile-time variant; a different one is a different program.
 * @returns {string} The bundle's executable.
 */
export function buildPeerApp(appPath, variant = 1) {
	const executable = path.join(appPath, "Contents", "MacOS", "bridge");
	mkdirSync(path.dirname(executable), { recursive: true });
	execFileSync("/usr/bin/cc", [`-DVARIANT=${variant}`, "-o", executable, SOURCE]);
	writeFileSync(
		path.join(appPath, "Contents", "Info.plist"),
		`<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.peer${variant}</string><key>CFBundleExecutable</key><string>bridge</string></dict></plist>\n`,
	);
	execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", appPath], { stdio: "ignore" });
	return executable;
}

/**
 * Start the server and wait until it listens.
 * @param {string} executable Built server.
 * @param {string} socketPath Socket to bind.
 * @param {{ result?: Record<string, unknown>; mute?: boolean }} [options] Reply `result`, or never reply.
 * @returns {Promise<{ child: import("node:child_process").ChildProcess; requests: () => string[]; exited: Promise<number | null>; stop: () => Promise<void> }>}
 * `requests` lists the `cmd` of every line received.
 */
export async function startPeerServer(executable, socketPath, { result = {}, mute = false } = {}) {
	const log = `${socketPath}.log`;
	const child = spawn(executable, ["serve", socketPath, log, JSON.stringify(result), ...(mute ? ["--mute"] : [])], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
	await new Promise((resolve, reject) => {
		child.stdout?.once("data", resolve);
		void exited.then((code) => reject(new Error(`peer server exited ${code} before listening`)));
	});
	return {
		child,
		exited,
		requests: () =>
			existsSync(log)
				? readFileSync(log, "utf8")
						.split("\n")
						.filter(Boolean)
						.map((line) => JSON.parse(line).cmd)
				: [],
		stop: async () => {
			child.kill("SIGKILL");
			await exited;
		},
	};
}

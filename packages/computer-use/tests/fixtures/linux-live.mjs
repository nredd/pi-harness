#!/usr/bin/env node
// Launcher for the opt-in live Linux E2E in `test/linux-live.test.mjs`. It owns only the isolated D-Bus
// session: the scenario and every assertion run under Vitest inside it, through the repository launcher.

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { finishCheckCleanup, runCheckCommand, stopCheckChild, watchInterrupts, within } from "./check-async.mjs";

if (process.env.PI_CU_LIVE !== "1") {
	throw new Error("Live Linux E2E is disabled. Set PI_CU_LIVE=1 to run it explicitly.");
}
if (process.platform !== "linux") throw new Error("Live Linux E2E requires Linux.");
process.umask(0o077);

// Budget the complete desktop scenario, including startup, tool calls and inner teardown.
const LIVE_SESSION_TIMEOUT_MS = 5 * 60 * 1000;

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const scratch = makeOwnedTempDir(".linux-live-", { baseDir: packageDir }).dir;
const home = makeOwnedTempDir("pi-cu-live-home-").dir;
const target = path.resolve(packageDir, process.env.CARGO_TARGET_DIR ?? path.join(scratch, "target"));
/** @type {NodeJS.ProcessEnv} */
const env = {
	...process.env,
	HOME: home,
	TMPDIR: home,
	XDG_CONFIG_HOME: path.join(home, ".config"),
	XDG_CACHE_HOME: path.join(home, ".cache"),
	XDG_DATA_HOME: path.join(home, ".local", "share"),
	XDG_RUNTIME_DIR: path.join(home, "runtime"),
	XDG_SESSION_TYPE: "x11",
	XDG_SESSION_ID: "pi-cu-live-fixture",
	CARGO_HOME: process.env.CARGO_HOME ?? path.join(os.homedir(), ".cargo"),
	RUSTUP_HOME: process.env.RUSTUP_HOME ?? path.join(os.homedir(), ".rustup"),
	CARGO_TARGET_DIR: target,
	CARGO_BUILD_JOBS: "2",
	PI_COMPUTER_USE_LINUX_HELPER_PATH: path.join(target, "debug", "linux-bridge"),
};
delete env.AT_SPI_BUS_ADDRESS;
delete env.DBUS_SESSION_BUS_ADDRESS;
delete env.XAUTHORITY;
delete env.WAYLAND_DISPLAY;
const { signal, dispose } = watchInterrupts(process);
/** @type {import("node:child_process").ChildProcess | undefined} */
let child;
/** @type {Promise<unknown> | undefined} */
let closed;
/** @type {(Error & { cleanupFailure?: unknown }) | undefined} */
let failure;
try {
	await fs.mkdir(path.join(home, "runtime"), { mode: 0o700 });
	const build = await runCheckCommand("cargo", ["build", "--locked", "--bin", "linux-bridge"], {
		label: "live Linux helper build",
		signal,
		cwd: path.join(packageDir, "native/linux/bridge-rs"),
		env,
		timeoutMs: 10 * 60 * 1000,
	});
	if (build.stdout) process.stdout.write(build.stdout);
	if (build.stderr) process.stderr.write(build.stderr);

	signal.throwIfAborted();
	const session = spawn(
		"dbus-run-session",
		[
			"--",
			process.execPath,
			path.join(packageDir, "..", "test-lib", "src", "run-vitest.ts"),
			"node",
			"test/linux-live.test.mjs",
			"--coverage.enabled=false",
		],
		{
			cwd: packageDir,
			env: {
				...env,
				PI_COMPUTER_USE_HEADLESS: "1",
				PI_COMPUTER_USE_BROWSER_USE: "0",
				// Only this launcher sets the marker, so the scenario never skips inside the session.
				PI_CU_LINUX_LIVE_SESSION: "1",
			},
			detached: true,
			stdio: "inherit",
		},
	);
	child = session;
	closed = new Promise((resolve) => session.once("close", resolve));
	const exited = new Promise((resolve, reject) => {
		session.once("error", reject);
		session.once("exit", (/** @type {number | null} */ code, /** @type {string | null} */ reason) =>
			reason ? reject(new Error(`Live Linux E2E session exited on ${reason}.`)) : resolve(code ?? 1),
		);
		signal.addEventListener("abort", () => reject(signal.reason), { once: true });
	});
	process.exitCode = await within(exited, "live Linux E2E D-Bus session", LIVE_SESSION_TIMEOUT_MS);
} catch (error) {
	failure = /** @type {Error} */ (error);
	throw error;
} finally {
	try {
		// A failed group cleanup leaves its scratch directories intact for any surviving processes.
		if (!failure?.cleanupFailure) {
			await finishCheckCleanup(
				"live Linux E2E",
				[
					async () => {
						if (child && closed) await stopCheckChild(child, closed, "live Linux E2E D-Bus session", true);
						await fs.rm(scratch, { recursive: true, force: true });
						await fs.rm(home, { recursive: true, force: true });
					},
				],
				failure,
			);
		}
	} finally {
		dispose();
	}
}

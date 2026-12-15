#!/usr/bin/env node
// Launcher for the opt-in live Linux E2E in `test/linux-live.test.mjs`. It owns only the isolated D-Bus
// session: the scenario and every assertion run under Vitest inside it, through the repository launcher.

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { finishCheckCleanup, runCheckCommand, stopCheckChild, within } from "./check-async.mjs";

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
await fs.mkdir(env.XDG_RUNTIME_DIR, { mode: 0o700 });
delete env.AT_SPI_BUS_ADDRESS;
delete env.DBUS_SESSION_BUS_ADDRESS;
delete env.XAUTHORITY;
delete env.WAYLAND_DISPLAY;
try {
	const build = await runCheckCommand("cargo", ["build", "--locked", "--bin", "linux-bridge"], {
		label: "live Linux helper build",
		cwd: path.join(packageDir, "native/linux/bridge-rs"),
		env,
		timeoutMs: 10 * 60 * 1000,
	});
	if (build.stdout) process.stdout.write(build.stdout);
	if (build.stderr) process.stderr.write(build.stderr);
} catch (error) {
	if (!error.cleanupFailure) {
		await finishCheckCleanup(
			"live Linux build",
			[() => fs.rm(scratch, { recursive: true, force: true }), () => fs.rm(home, { recursive: true, force: true })],
			error,
		);
	}
	throw error;
}

const child = spawn(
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
const closed = new Promise(
	/** @returns Subscribes to session stream closure. @throws No intentional errors. */
	(resolve) => child.once("close", resolve),
);
const exited = new Promise(
	/** @returns Registers the session exit outcome. @throws Spawn and signal failures reject the promise. */
	(resolve, reject) => {
		child.once("error", reject);
		child.once(
			"exit",
			/** @returns Settles the session outcome. @throws No errors; signal exits reject the promise. */
			(code, signal) =>
				signal ? reject(new Error(`Live Linux E2E session exited on ${signal}.`)) : resolve(code ?? 1),
		);
	},
);
const interruptionHandlers = new Map();
const interrupted = new Promise((_, reject) => {
	for (const signal of ["SIGINT", "SIGTERM"]) {
		const handler = () => reject(new Error(`Live Linux E2E interrupted by ${signal}.`));
		interruptionHandlers.set(signal, handler);
		process.on(signal, handler);
	}
});
let sessionFailure;
try {
	process.exitCode = await within(
		Promise.race([exited, interrupted]),
		"live Linux E2E D-Bus session",
		LIVE_SESSION_TIMEOUT_MS,
	);
} catch (error) {
	sessionFailure = error;
	throw error;
} finally {
	try {
		await finishCheckCleanup(
			"live Linux E2E session",
			[
				/**
				 * A completed leader permits probes only; a running leader retains cleanup ownership.
				 * @returns {Promise<void>} Bounded observation or owned-group cancellation.
				 * @throws {Error} On quiescence or cancellation failure.
				 */
				async () => {
					await stopCheckChild(child, closed, "live Linux E2E D-Bus session", true);
					await fs.rm(scratch, { recursive: true, force: true });
					await fs.rm(home, { recursive: true, force: true });
				},
			],
			sessionFailure,
		);
	} finally {
		for (const [signal, handler] of interruptionHandlers) process.off(signal, handler);
	}
}

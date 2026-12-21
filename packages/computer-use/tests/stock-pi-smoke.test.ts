import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, test, vi } from "vitest";
import manifest from "../package.json" with { type: "json" };
import { NOT_RUN, PI_VERSION, runStockPiSmoke } from "../scripts/stock-pi-smoke.mjs";
import { runCheckCommand } from "./fixtures/check-async.mjs";

const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
afterEach(() => Object.defineProperty(process, "platform", platform));

interface RecordedCall {
	command: string;
	args: string[];
	options: { label: string; env: NodeJS.ProcessEnv; cwd?: string };
}

/** Build injectable effects that record every command and fail the named step. */
function fakes({
	failing,
	version = PI_VERSION,
	pkg = manifest,
	error,
	env = {},
}: {
	failing?: string;
	version?: string;
	pkg?: unknown;
	error?: Error;
	env?: NodeJS.ProcessEnv;
} = {}) {
	const calls: RecordedCall[] = [];
	const logs: string[] = [];
	const removed: string[] = [];
	return {
		calls,
		logs,
		removed,
		deps: {
			platform: "linux",
			env,
			access: async (file: string) => {
				if (file === failing) throw new Error("missing");
			},
			makePrefix: () => ({
				dir: "/tmp/pi-cu-stock-smoke-test",
				remove: () => {
					removed.push("removed");
				},
			}),
			readFile: async (file: string) => JSON.stringify(file.includes("pi-computer-use") ? pkg : { version }),
			log: (message: string) => {
				logs.push(message);
			},
			run: async (command: string, args: string[], options: RecordedCall["options"]) => {
				calls.push({ command, args, options });
				if (options.label === failing) throw error ?? new Error(`${options.label} failed`);
				return {
					stderr: "",
					stdout: options.label === "pack computer-use" ? "noise\npi-cu-1.0.0.tgz\n" : "session output",
				};
			},
		},
	};
}

test("runs every step in order, builds into the disposable prefix and removes it", async () => {
	const { calls, logs, removed, deps } = fakes({ env: { CARGO_HOME: "/cargo", RUSTUP_HOME: "/rustup" } });
	assert.equal(await runStockPiSmoke(deps), 0);
	assert.deepEqual(
		calls.map((call) => call.options.label),
		[
			"GTK probe",
			"install stock Pi",
			"pack computer-use",
			"install the packed package",
			"build the helper",
			"stock-Pi smoke session",
		],
	);
	assert(calls[1].args.includes(`@earendil-works/pi-coding-agent@${PI_VERSION}`));
	assert((calls[3]?.args.at(-1) ?? "").endsWith("/pi-cu-1.0.0.tgz"));
	const build = calls[4].options.env;
	assert.equal(build.CARGO_HOME, "/cargo");
	assert.equal(build.RUSTUP_HOME, "/rustup");
	assert(build?.XDG_CACHE_HOME?.includes("pi-cu-stock-smoke-test"));
	assert.equal(calls[4].command, process.execPath);
	assert.equal(calls[5].command, "/usr/bin/dbus-run-session");
	assert.equal(calls[5].options.env.PI_COMPUTER_USE_LINUX_HELPER_PATH, build.PI_COMPUTER_USE_LINUX_HELPER_PATH);
	assert.match(logs[0], new RegExp(`Pi ${PI_VERSION}.*${manifest.name}@${manifest.version}`));
	assert.equal(logs.at(-1), "session output");
	assert.equal(removed.length, 1);
});

test("installs the inspected tarball when supplied and rejects stale or unrelated packages", async () => {
	const env = { TARBALL: "/tmp/inspected packages/computer-use.tgz" };
	const { calls, deps } = fakes({ env });
	assert.equal(await runStockPiSmoke(deps), 0);
	assert.equal(
		calls.some((call) => call.options.label === "pack computer-use"),
		false,
	);
	assert.equal(calls.find((call) => call.options.label === "install the packed package")?.args.at(-1), env.TARBALL);
	for (const pkg of [
		{ ...manifest, version: "0.0.0" },
		{ ...manifest, name: "other" },
	]) {
		const mismatch = fakes({ env, pkg });
		assert.equal(await runStockPiSmoke(mismatch.deps), 1);
		assert.match(mismatch.logs[0], /unexpected packed package/);
		assert.equal(
			mismatch.calls.some((call) => call.options.label === "build the helper"),
			false,
		);
		assert.equal(mismatch.removed.length, 1);
	}
});

test("falls back to the user's cargo and rustup homes", async () => {
	const { calls, deps } = fakes();
	assert.equal(await runStockPiSmoke(deps), 0);
	assert.match(calls[4]?.options.env.CARGO_HOME ?? "", /\.cargo$/);
	assert.match(calls[4]?.options.env.RUSTUP_HOME ?? "", /\.rustup$/);
});

test("allocates the disposable prefix under the temp directory and removes it", async () => {
	const { calls, deps } = fakes();
	const { makePrefix: _injected, ...real } = deps;
	assert.equal(await runStockPiSmoke(real), 0);
	const prefix = calls[1].args[calls[1].args.indexOf("--prefix") + 1];
	assert.match(path.basename(prefix), /^pi-cu-stock-smoke-/);
	await assert.rejects(fs.access(prefix), { code: "ENOENT" });
});

test.each(["SIGINT", "SIGTERM"])("%s stops a detached session before removing its prefix", async (signal) => {
	const signals = new EventEmitter();
	const { deps, logs } = fakes();
	const { makePrefix: _injected, ...real } = deps;
	let prefix = "";
	let stopped = false;
	const run = async (command: string, args: string[], options: RecordedCall["options"]) => {
		if (options.label !== "stock-Pi smoke session") return deps.run(command, args, options);
		prefix = options.env.PI_CU_SMOKE_PREFIX ?? "";
		const script = `
			const fs = require("node:fs");
			process.on("SIGTERM", () => { fs.writeFileSync("stopped", "yes"); process.exit(0); });
			fs.writeFileSync("ready", String(process.pid));
			setInterval(() => {}, 1000);
		`;
		const session = runCheckCommand(process.execPath, ["-e", script], { ...options, cwd: prefix, timeoutMs: 5000 });
		try {
			await vi.waitFor(() => fs.access(path.join(prefix, "ready")), { timeout: 3000 });
			signals.emit(signal, signal);
			return await session;
		} finally {
			stopped = (await fs.readFile(path.join(prefix, "stopped"), "utf8")) === "yes";
		}
	};
	assert.equal(await runStockPiSmoke({ ...real, signals, run }), 1);
	assert.match(logs[0], new RegExp(`interrupted by ${signal}`));
	assert(stopped);
	assert.deepEqual(signals.eventNames(), []);
	await assert.rejects(fs.access(prefix), { code: "ENOENT" });
});

test("reports NOT RUN, never a pass, on other platforms", async () => {
	Object.defineProperty(process, "platform", { value: "win32" });
	assert.equal(await runStockPiSmoke(), NOT_RUN);
	const { logs, deps } = fakes();
	assert.equal(await runStockPiSmoke({ ...deps, platform: "darwin" }), NOT_RUN);
	assert.match(logs[0], /^NOT RUN: Linux is required/);
});

test("reports NOT RUN for a missing prerequisite or GTK, before installing anything", async () => {
	for (const failing of ["/usr/bin/Xvfb", "/usr/libexec/at-spi-bus-launcher", "GTK probe"]) {
		const { calls, logs, removed, deps } = fakes({ failing });
		assert.equal(await runStockPiSmoke(deps), NOT_RUN, failing);
		assert.match(logs[0], /^NOT RUN: /);
		assert.equal(calls.filter((call) => call.options.label === "install stock Pi").length, 0);
		assert.equal(removed.length, 0);
	}
});

test("fails and still removes the prefix when a step, the version or the session fails", async () => {
	for (const failing of ["install stock Pi", "pack computer-use", "build the helper", "stock-Pi smoke session"]) {
		const error = Object.assign(new Error(`${failing} exited with 1`), { cause: { stdout: "out ", stderr: "err" } });
		const { logs, removed, deps } = fakes({ failing, error });
		assert.equal(await runStockPiSmoke(deps), 1, failing);
		assert.match(logs[0], /FAILED: .*exited with 1\nout err/);
		assert.equal(removed.length, 1);
	}
	const bare = fakes({ failing: "install stock Pi" });
	assert.equal(await runStockPiSmoke(bare.deps), 1);
	assert.match(bare.logs[0], /FAILED: install stock Pi failed\n$/);
	const mismatch = fakes({ version: "1.9.1" });
	assert.equal(await runStockPiSmoke(mismatch.deps), 1);
	assert.equal(mismatch.logs[0], `stock-Pi smoke FAILED: stock Pi is '1.9.1', expected '${PI_VERSION}'\n`);
	assert.equal(mismatch.removed.length, 1);
});

test("reports command failure with nullish captured output", async () => {
	const error = new Error("command failed", { cause: { stdout: null, stderr: undefined } });
	const { logs, removed, deps } = fakes({ failing: "install stock Pi", error });
	assert.equal(await runStockPiSmoke(deps), 1);
	assert.equal(logs[0], "stock-Pi smoke FAILED: command failed\n");
	assert.equal(removed.length, 1);
});

test("reports a null rejection and removes the prefix", async () => {
	const { deps, logs, removed } = fakes();
	const run = async (command: string, args: string[], options: RecordedCall["options"]) => {
		if (options.label === "install stock Pi") throw null;
		return deps.run(command, args, options);
	};
	assert.equal(await runStockPiSmoke({ ...deps, run }), 1);
	assert.match(logs[0], /FAILED: null/);
	assert.equal(removed.length, 1);
});

test("cleanup failure keeps the prefix and fails even when the session exited with 77", async () => {
	const error = Object.assign(new Error("session exited with 77"), { cleanupFailure: new Error("group still active") });
	const { logs, removed, deps } = fakes({ failing: "stock-Pi smoke session", error });
	assert.equal(await runStockPiSmoke(deps), 1);
	assert.match(logs.join("\n"), /retained/);
	assert.equal(removed.length, 0);
});

test("a session that reports NOT RUN is NOT RUN, not a failure", async () => {
	const error = Object.assign(new Error("session (dbus-run-session) failed: exited with 77"), {
		cause: { stderr: "no GTK" },
	});
	const { logs, removed, deps } = fakes({ failing: "stock-Pi smoke session", error });
	assert.equal(await runStockPiSmoke(deps), NOT_RUN);
	assert.match(logs[0], /^NOT RUN: .*no GTK/);
	assert.equal(removed.length, 1);
	const stdoutOnly = Object.assign(new Error("exited with 77"), { cause: { stdout: "only out" } });
	const other = fakes({ failing: "stock-Pi smoke session", error: stdoutOnly });
	assert.equal(await runStockPiSmoke(other.deps), NOT_RUN);
	assert.match(other.logs[0], /only out/);
});

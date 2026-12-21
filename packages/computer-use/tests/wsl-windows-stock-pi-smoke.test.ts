import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, test } from "vitest";
import manifest from "../package.json" with { type: "json" };
import { NOT_RUN, PI_VERSION, runWslWindowsStockPiSmoke } from "../scripts/wsl-windows-stock-pi-smoke.mjs";

const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
afterEach(() => Object.defineProperty(process, "platform", platform));

interface RecordedCall {
	command: string;
	args: string[];
	options: { label: string; env: NodeJS.ProcessEnv; cwd?: string };
}

/** Build injectable effects for `runWslWindowsStockPiSmoke`. */
function fakes({
	failing,
	env = { PI_CU_WSL_WINDOWS_LIVE: "1", WSL_DISTRO_NAME: "Ubuntu" },
	error,
}: {
	failing?: string;
	env?: NodeJS.ProcessEnv;
	error?: Error;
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
				dir: "/tmp/pi-cu-wsl-win-smoke-test",
				remove: () => {
					removed.push("removed");
				},
			}),
			readFile: async (file: string) =>
				JSON.stringify(file.includes("pi-computer-use") ? manifest : { version: PI_VERSION }),
			log: (message: string) => {
				logs.push(message);
			},
			run: async (command: string, args: string[], options: RecordedCall["options"]) => {
				calls.push({ command, args, options });
				if (options.label === failing) throw error ?? new Error(`${options.label} failed`);
				return {
					stderr: "",
					stdout: options.label === "pack computer-use" ? "pi-cu-1.0.0.tgz\n" : "wsl windows output",
				};
			},
		},
	};
}

test("runs WSL Windows smoke steps and removes the temporary prefix", async () => {
	const { calls, logs, removed, deps } = fakes();
	assert.equal(await runWslWindowsStockPiSmoke(deps), 0);
	assert.deepEqual(
		calls.map((call) => call.options.label),
		[
			"Cargo probe",
			"install stock Pi",
			"pack computer-use",
			"install the packed package",
			"WSL Windows stock-Pi smoke session",
		],
	);
	assert.equal(calls[0].command, "cargo");
	assert.equal(calls[4].command, process.execPath);
	assert.match(calls[4].args[0], /wsl-windows-stock-pi-smoke-session\.mjs$/);
	assert.match(logs[0], new RegExp(`WSL Windows Stock Pi ${PI_VERSION} with ${manifest.name}@${manifest.version}`));
	assert.equal(logs.at(-1), "wsl windows output");
	assert.equal(removed.length, 1);
});

test("returns NOT RUN when approval, CI, WSL env, or Cargo probe fails", async () => {
	for (const [env, expected] of <[NodeJS.ProcessEnv, RegExp][]>[
		[{ WSL_DISTRO_NAME: "Ubuntu" }, /PI_CU_WSL_WINDOWS_LIVE=1 is required/],
		[{ PI_CU_WSL_WINDOWS_LIVE: "1", WSL_DISTRO_NAME: "Ubuntu", CI: "1" }, /CI cannot run/],
		[{ PI_CU_WSL_WINDOWS_LIVE: "1" }, /WSL_DISTRO_NAME or WSL_INTEROP is required/],
	]) {
		const { calls, logs, deps } = fakes({ env });
		assert.equal(await runWslWindowsStockPiSmoke(deps), NOT_RUN);
		assert.match(logs[0], expected);
		assert.equal(calls.length, 0);
	}
	const interopOnly = fakes({ env: { PI_CU_WSL_WINDOWS_LIVE: "1", WSL_INTEROP: "/run/WSL/1_interop" } });
	assert.equal(await runWslWindowsStockPiSmoke(interopOnly.deps), 0);

	const probeFail = fakes({ failing: "Cargo probe" });
	assert.equal(await runWslWindowsStockPiSmoke(probeFail.deps), NOT_RUN);
	assert.match(probeFail.logs[0], /cargo toolchain is unavailable/);
	assert.equal(
		probeFail.calls.some((call) => call.options.label === "install stock Pi"),
		false,
	);
});

test("reports NOT RUN on non-Linux or missing mingw prerequisite and uses default prefix cleanup", async () => {
	Object.defineProperty(process, "platform", { value: "win32" });
	assert.equal(await runWslWindowsStockPiSmoke(), NOT_RUN);
	const missing = fakes({ failing: "/usr/bin/x86_64-w64-mingw32-gcc" });
	assert.equal(await runWslWindowsStockPiSmoke(missing.deps), NOT_RUN);
	assert.match(missing.logs[0], /'\/usr\/bin\/x86_64-w64-mingw32-gcc' is missing/);

	const realPrefix = fakes();
	const { makePrefix: _injected, ...real } = realPrefix.deps;
	assert.equal(await runWslWindowsStockPiSmoke(real), 0);
	const prefix = realPrefix.calls[1].args[realPrefix.calls[1].args.indexOf("--prefix") + 1];
	assert.match(path.basename(prefix), /^pi-cu-wsl-win-smoke-/);
	await assert.rejects(fs.access(prefix), { code: "ENOENT" });
});

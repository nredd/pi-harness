import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, test } from "vitest";
import manifest from "../package.json" with { type: "json" };
import { NOT_RUN, PI_VERSION, runWslgStockPiSmoke } from "../scripts/wslg-stock-pi-smoke.mjs";

const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
afterEach(() => Object.defineProperty(process, "platform", platform));

interface RecordedCall {
	command: string;
	args: string[];
	options: { label: string; env: NodeJS.ProcessEnv; cwd?: string };
}

/** Build injectable effects for `runWslgStockPiSmoke`. */
function fakes({
	failing,
	env = { PI_CU_WSLG_LIVE: "1", DISPLAY: ":0", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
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
				dir: "/tmp/pi-cu-wslg-smoke-test",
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
					stdout: options.label === "pack computer-use" ? "pi-cu-1.0.0.tgz\n" : "wslg session output",
				};
			},
		},
	};
}

test("runs WSLg smoke steps inside the user's live session and removes the prefix", async () => {
	const { calls, logs, removed, deps } = fakes();
	assert.equal(await runWslgStockPiSmoke(deps), 0);
	assert.deepEqual(
		calls.map((call) => call.options.label),
		[
			"GTK probe",
			"WSLg X11 probe",
			"install stock Pi",
			"pack computer-use",
			"install the packed package",
			"build the helper",
			"WSLg stock-Pi smoke session",
		],
	);
	assert.equal(calls[1].command, "/usr/bin/xprop");
	assert.equal(calls[6].command, process.execPath);
	assert.match(calls[6].args[0], /wslg-stock-pi-smoke-session\.mjs$/);
	assert.match(logs[0], new RegExp(`WSLg Stock Pi ${PI_VERSION} with ${manifest.name}@${manifest.version}`));
	assert.equal(logs.at(-1), "wslg session output");
	assert.equal(removed.length, 1);
});

test("returns NOT RUN when approval, display, D-Bus, or WSLg X11 probe is missing", async () => {
	for (const [env, expected] of <[NodeJS.ProcessEnv, RegExp][]>[
		[{ DISPLAY: ":0", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" }, /PI_CU_WSLG_LIVE=1 is required/],
		[{ PI_CU_WSLG_LIVE: "1", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" }, /DISPLAY=':0' is required/],
		[{ PI_CU_WSLG_LIVE: "1", DISPLAY: ":99", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" }, /got ':99'/],
		[{ PI_CU_WSLG_LIVE: "1", DISPLAY: ":0" }, /DBUS_SESSION_BUS_ADDRESS is required/],
	]) {
		const { calls, logs, deps } = fakes({ env });
		assert.equal(await runWslgStockPiSmoke(deps), NOT_RUN);
		assert.match(logs[0], expected);
		assert.equal(calls.length, 0);
	}
	const probeFail = fakes({ failing: "WSLg X11 probe" });
	assert.equal(await runWslgStockPiSmoke(probeFail.deps), NOT_RUN);
	assert.match(probeFail.logs[0], /WSLg X11 display ':0' is unreachable/);
	assert.equal(
		probeFail.calls.some((call) => call.options.label === "install stock Pi"),
		false,
	);
});

test("reports NOT RUN on non-Linux or missing prerequisites and uses default prefix cleanup", async () => {
	Object.defineProperty(process, "platform", { value: "win32" });
	assert.equal(await runWslgStockPiSmoke(), NOT_RUN);
	const missing = fakes({ failing: "/usr/bin/xprop" });
	assert.equal(await runWslgStockPiSmoke(missing.deps), NOT_RUN);
	assert.match(missing.logs[0], /'\/usr\/bin\/xprop' is missing/);

	const realPrefix = fakes();
	const { makePrefix: _injected, ...real } = realPrefix.deps;
	assert.equal(await runWslgStockPiSmoke(real), 0);
	const prefix = realPrefix.calls[2].args[realPrefix.calls[2].args.indexOf("--prefix") + 1];
	assert.match(path.basename(prefix), /^pi-cu-wslg-smoke-/);
	await assert.rejects(fs.access(prefix), { code: "ENOENT" });
});

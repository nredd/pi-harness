// Launcher for the opt-in stock-Pi smoke (`npm run test:stock-pi-smoke`, which imports and awaits `runStockPiSmoke`). It installs exact stock Pi 1.9.0 and
// the packed computer-use package into a disposable prefix, builds the Linux helper there, then runs the scenario
// (`stock-pi-smoke-session.mjs`) inside an isolated D-Bus session. Xvfb only: never WSLg, never Windows.
// Exit 0 = every case passed, 1 = a case or step failed, 77 = NOT RUN (a prerequisite is missing).

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { runCheckCommand } from "../tests/fixtures/check-async.mjs";

/** Exit code that reports an explicit NOT RUN (a prerequisite is missing), never a pass. */
export const NOT_RUN = 77;
/** The exact stock Pi release the smoke installs and verifies. */
export const PI_VERSION = "1.9.0";
const PREREQUISITES = [
	"/usr/bin/Xvfb",
	"/usr/bin/xfwm4",
	"/usr/bin/xprop",
	"/usr/bin/dbus-run-session",
	"/usr/libexec/at-spi-bus-launcher",
	"/usr/bin/python3",
];
const GTK_PROBE = "import ctypes; ctypes.CDLL('libgtk-3.so.0'); ctypes.CDLL('libatk-1.0.so.0')";
const here = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(here, "..");
const SESSION = path.join(PACKAGE_DIR, "tests", "fixtures", "stock-pi-smoke-session.mjs");

/**
 * Run the smoke; every external effect is injectable so failure paths are testable without a desktop.
 * @param {object} [deps] Replaceable effects.
 * @returns {Promise<number>} The process exit code.
 * @throws {Error} Never for a failed step: failures are logged and return 1.
 */
export async function runStockPiSmoke(deps = {}) {
	const {
		platform = process.platform,
		env = process.env,
		run = runCheckCommand,
		access = fs.access,
		makePrefix = () => makeOwnedTempDir("pi-cu-stock-smoke-"),
		readFile = fs.readFile,
		log = console.error,
	} = deps;
	if (platform !== "linux") return notRun(log, "Linux is required");
	for (const executable of PREREQUISITES) {
		try {
			await access(executable, 1);
		} catch {
			return notRun(log, `'${executable}' is missing`);
		}
	}
	try {
		await run("/usr/bin/python3", ["-c", GTK_PROBE], { label: "GTK probe", timeoutMs: 15_000 });
	} catch {
		return notRun(log, "ctypes or the GTK3 runtime is unavailable");
	}
	const { dir: prefix, remove } = makePrefix();
	let code = 0;
	try {
		const home = path.join(prefix, "home");
		const helper = path.join(prefix, "helper", "linux-bridge");
		const npmEnv = { ...env, npm_config_audit: "false", npm_config_fund: "false" };
		const step = (label, command, args, opts = {}) =>
			run(command, args, { label, timeoutMs: 15 * 60_000, env: npmEnv, ...opts });
		await step("install stock Pi", "npm", [
			"install",
			"--prefix",
			prefix,
			"--ignore-scripts",
			"--save-exact",
			`@earendil-works/pi-coding-agent@${PI_VERSION}`,
		]);
		const packed = await step(
			"pack computer-use",
			"npm",
			["pack", "--silent", "--ignore-scripts", "--pack-destination", prefix],
			{ cwd: PACKAGE_DIR },
		);
		const tarball = path.join(prefix, packed.stdout.trim().split("\n").pop());
		await step("install the packed package", "npm", ["install", "--prefix", prefix, "--ignore-scripts", tarball]);
		const installed = path.join(prefix, "node_modules", "@nredd", "pi-computer-use");
		await step(
			"build the helper",
			process.execPath,
			[path.join(installed, "scripts", "setup-helper.mjs"), "--platform", "linux", "--allow-build"],
			{
				env: {
					...npmEnv,
					HOME: home,
					XDG_CACHE_HOME: path.join(prefix, "cache"),
					CARGO_HOME: env.CARGO_HOME ?? path.join(os.homedir(), ".cargo"),
					RUSTUP_HOME: env.RUSTUP_HOME ?? path.join(os.homedir(), ".rustup"),
					PI_COMPUTER_USE_LINUX_HELPER_PATH: helper,
				},
			},
		);
		const pi = JSON.parse(
			await readFile(path.join(prefix, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"), "utf8"),
		);
		if (pi.version !== PI_VERSION) throw new Error(`stock Pi is '${pi.version}', expected '${PI_VERSION}'`);
		const session = await step(
			"stock-Pi smoke session",
			"/usr/bin/dbus-run-session",
			["--", process.execPath, SESSION],
			{
				timeoutMs: 5 * 60_000,
				env: {
					...npmEnv,
					PI_CU_SMOKE_PREFIX: prefix,
					PI_CU_SMOKE_HOME: home,
					PI_COMPUTER_USE_LINUX_HELPER_PATH: helper,
				},
			},
		);
		log(session.stdout);
	} catch (error) {
		// `runCheckCommand` keeps the captured output on the failure's `cause`.
		const { stdout = "", stderr = "" } = error.cause ?? {};
		const text = `${stdout}${stderr}`;
		if (/exited with 77/.test(error.message)) code = notRun(log, `the session reported it (${text.trim()})`);
		else {
			log(`stock-Pi smoke FAILED: ${error.message}\n${text}`);
			code = 1;
		}
	} finally {
		remove();
	}
	return code;
}

/**
 * Report an explicit NOT RUN, never a pass.
 * @param {(message: string) => void} log Output sink.
 * @param {string} reason Missing prerequisite.
 * @returns {number} The NOT RUN exit code.
 * @throws {never} Logging cannot fail.
 */
function notRun(log, reason) {
	log(`NOT RUN: ${reason}`);
	return NOT_RUN;
}

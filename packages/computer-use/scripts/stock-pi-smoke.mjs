// The stock Pi smoke installs the workspace's pinned release and
// the packed computer-use package into a disposable prefix, builds the Linux helper there, then runs the scenario
// (`stock-pi-smoke-session.mjs`) inside an isolated D-Bus session. Xvfb only: never WSLg, never Windows.
// Exit 0 = every case passed, 1 = a case or step failed, 77 = NOT RUN (a prerequisite is missing).

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import workspace from "../../../package.json" with { type: "json" };
import manifest from "../package.json" with { type: "json" };
import { runCheckCommand, watchInterrupts } from "../tests/fixtures/check-async.mjs";

/** Exit code that reports an explicit NOT RUN (a prerequisite is missing), never a pass. */
export const NOT_RUN = 77;
/** The exact stock Pi release the smoke installs and verifies. */
export const PI_VERSION = workspace.overrides["@earendil-works/pi-coding-agent"];
const PREREQUISITES = [
	"/usr/bin/Xvfb",
	"/usr/bin/xfwm4",
	"/usr/bin/xprop",
	"/usr/bin/dbus-run-session",
	"/usr/libexec/at-spi-bus-launcher",
];
const GTK_PROBE = "import ctypes; ctypes.CDLL('libgtk-3.so.0'); ctypes.CDLL('libatk-1.0.so.0')";
const here = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_DIR = path.resolve(here, "..");
const SESSION = path.join(PACKAGE_DIR, "tests", "fixtures", "stock-pi-smoke-session.mjs");

/** @typedef {typeof runCheckCommand} SmokeRun */
/**
 * @typedef {object} SmokeDeps Replaceable effects; every field is optional.
 * @property {string} [platform] Host platform.
 * @property {NodeJS.ProcessEnv} [env] Environment.
 * @property {Pick<NodeJS.Process, "on" | "off">} [signals] Interrupt source.
 * @property {SmokeRun} [run] Command runner.
 * @property {(path: string, mode?: number) => Promise<void>} [access] Executable check.
 * @property {() => { dir: string; remove: () => Promise<void> | void }} [makePrefix] Disposable prefix factory.
 * @property {(path: string, encoding: "utf8") => Promise<string>} [readFile] File reader.
 * @property {(message: string) => void} [log] Logger.
 */
/**
 * @typedef {object} SmokeOptions Smoke target configuration.
 * @property {string} [prefixName] Temp prefix name.
 * @property {string[]} [prerequisites] Required executables.
 * @property {(env: NodeJS.ProcessEnv) => string | undefined} [checkEnv] Environment gate; returns a NOT RUN reason.
 * @property {(context: { env: NodeJS.ProcessEnv; run: SmokeRun }) => Promise<string | undefined>} [extraProbe] Extra probe; returns a NOT RUN reason.
 * @property {string} [sessionCommand] Session executable.
 * @property {string[]} [sessionArgs] Session arguments.
 * @property {string} [sessionLabel] Session step label.
 * @property {string} [bannerPrefix] Banner prefix.
 * @property {number} [sessionTimeoutMs] Hang bound of the session step; five minutes by default.
 * @property {boolean} [gtkProbe] Run the GTK probe.
 * @property {boolean} [buildHelper] Build the Linux helper.
 */

/**
 * Run a packaged stock-Pi smoke flow; every external effect is injectable so failure paths are testable.
 * @param {SmokeDeps} deps Replaceable effects.
 * @param {SmokeOptions} [options] Smoke target configuration.
 * @returns {Promise<number>} The process exit code.
 * @throws {Error} Never for a failed step: failures are logged and return 1.
 */
export async function runPackagedPiSmoke(deps, options = {}) {
	const {
		platform = process.platform,
		env = process.env,
		signals = process,
		run = runCheckCommand,
		access = fs.access,
		makePrefix = () => makeOwnedTempDir(prefixName),
		readFile = fs.readFile,
		log = console.error,
	} = deps;
	const {
		prefixName = "pi-cu-stock-smoke-",
		prerequisites = PREREQUISITES,
		checkEnv,
		extraProbe,
		sessionCommand = "/usr/bin/dbus-run-session",
		sessionArgs = ["--", process.execPath, SESSION],
		sessionLabel = "stock-Pi smoke session",
		bannerPrefix = "Stock Pi",
		sessionTimeoutMs = 5 * 60_000,
		gtkProbe = true,
		buildHelper = true,
	} = options;
	if (platform !== "linux") return notRun(log, "Linux is required");
	const envIssue = checkEnv?.(env);
	if (envIssue) return notRun(log, envIssue);
	for (const executable of prerequisites) {
		try {
			await access(executable, 1);
		} catch {
			return notRun(log, `'${executable}' is missing`);
		}
	}
	if (gtkProbe) {
		try {
			await run("python", ["-c", GTK_PROBE], { label: "GTK probe", timeoutMs: 15_000, inheritGroup: true });
		} catch {
			return notRun(log, "ctypes or the GTK3 runtime is unavailable");
		}
	}
	if (extraProbe) {
		const probeIssue = await extraProbe({ env, run });
		if (probeIssue) return notRun(log, probeIssue);
	}
	const { dir: prefix, remove } = makePrefix();
	const { signal, dispose } = watchInterrupts(signals);
	let keepPrefix = false;
	let code = 0;
	try {
		const home = path.join(prefix, "home");
		const helper = path.join(prefix, "helper", "linux-bridge");
		const npmEnv = { ...env, npm_config_audit: "false", npm_config_fund: "false" };
		const step = (
			/** @type {string} */ label,
			/** @type {string} */ command,
			/** @type {string[]} */ args,
			opts = {},
		) => run(command, args, { label, timeoutMs: 15 * 60_000, env: npmEnv, signal, ...opts });
		await step("install stock Pi", "npm", [
			"install",
			"--prefix",
			prefix,
			"--ignore-scripts",
			"--save-exact",
			`@earendil-works/pi-coding-agent@${PI_VERSION}`,
			`@earendil-works/pi-ai@${PI_VERSION}`,
		]);
		let tarball = env.TARBALL;
		if (tarball === undefined) {
			const packed = await step(
				"pack computer-use",
				"npm",
				["pack", "--silent", "--ignore-scripts", "--pack-destination", prefix],
				{ cwd: PACKAGE_DIR },
			);
			tarball = path.join(prefix, /** @type {string} */ (packed.stdout.trim().split("\n").pop()));
		}
		await step("install the packed package", "npm", ["install", "--prefix", prefix, "--ignore-scripts", tarball]);
		const installed = path.join(prefix, "node_modules", "@nredd", "pi-computer-use");
		const pkg = JSON.parse(await readFile(path.join(installed, "package.json"), "utf8"));
		if (pkg.name !== manifest.name || pkg.version !== manifest.version) {
			throw new Error(`unexpected packed package ${pkg.name}@${pkg.version}`);
		}
		if (buildHelper) {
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
		}
		const pi = JSON.parse(
			await readFile(path.join(prefix, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"), "utf8"),
		);
		if (pi.version !== PI_VERSION) throw new Error(`stock Pi is '${pi.version}', expected '${PI_VERSION}'`);
		const session = await step(sessionLabel, sessionCommand, sessionArgs, {
			timeoutMs: sessionTimeoutMs,
			env: {
				...npmEnv,
				PI_CU_SMOKE_PREFIX: prefix,
				PI_CU_SMOKE_HOME: home,
				PI_COMPUTER_USE_LINUX_HELPER_PATH: helper,
			},
		});
		log(`${bannerPrefix} ${pi.version} with ${pkg.name}@${pkg.version}`);
		log(session.stdout);
	} catch (caught) {
		const error = caught instanceof Error ? caught : new Error(String(caught));
		// `runCheckCommand` keeps the captured output on the failure's `cause`.
		const cause = error.cause;
		const stdout = cause && typeof cause === "object" && "stdout" in cause ? String(cause.stdout ?? "") : "";
		const stderr = cause && typeof cause === "object" && "stderr" in cause ? String(cause.stderr ?? "") : "";
		const text = `${stdout}${stderr}`;
		keepPrefix = "cleanupFailure" in error && Boolean(error.cleanupFailure);
		if (!keepPrefix && /exited with 77/.test(error.message))
			code = notRun(log, `the session reported it (${text.trim()})`);
		else {
			log(`stock-Pi smoke FAILED: ${error.message}\n${text}`);
			if (keepPrefix) log(`Cleanup incomplete, retained ${prefix}`);
			code = 1;
		}
	} finally {
		dispose();
		if (!keepPrefix) remove();
	}
	return code;
}

/**
 * Run the isolated Xvfb smoke; every external effect is injectable so failure paths are testable without a desktop.
 * @param {object} [deps] Replaceable effects.
 * @returns {Promise<number>} The process exit code.
 * @throws {Error} Never for a failed step: failures are logged and return 1.
 */
export async function runStockPiSmoke(deps = {}) {
	return await runPackagedPiSmoke(deps);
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

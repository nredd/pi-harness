// Scenario for the opt-in WSLg stock-Pi smoke. Runs inside the live WSLg graphical D-Bus session
// against `wslg-synthetic-app.py` (never against real owner apps) and exits 0 on pass, 1 on fail,
// or 77 when live WSLg approval/prerequisites are unavailable.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CLEANUP_SCOPE, diagnosticDump, reapOwned } from "./stock-pi-smoke-cleanup.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const prefix = /** @type {string} */ (process.env.PI_CU_SMOKE_PREFIX);
const home = /** @type {string} */ (process.env.PI_CU_SMOKE_HOME);
const helper = /** @type {string} */ (process.env.PI_COMPUTER_USE_LINUX_HELPER_PATH);
const TEXT = "wslg smoke text";
const PHYSICAL_TEXT = "wslg physical";
/** @param {number} ms Delay. @returns {Promise<void>} Settles after `ms`. */
const delay = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
const within = (/** @type {Promise<unknown>} */ promise, /** @type {number} */ ms) => {
	/** @type {NodeJS.Timeout | undefined} */
	let timer;
	const limit = new Promise((resolve) => {
		timer = setTimeout(resolve, ms, "timeout");
	});
	return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
};

if (process.env.PI_CU_WSLG_LIVE !== "1" || process.env.DISPLAY !== ":0" || !process.env.DBUS_SESSION_BUS_ADDRESS) {
	console.error("NOT RUN: PI_CU_WSLG_LIVE=1, DISPLAY=:0 and DBUS_SESSION_BUS_ADDRESS are required");
	process.exit(77);
}

const cases = [];
const pass = (/** @type {string} */ name, detail = "") => {
	cases.push(name);
	console.log(`CASE ${name}: PASS${detail ? ` (${detail})` : ""}`);
};

const runtime = path.join(home, "runtime");
await fs.mkdir(home, { recursive: true, mode: 0o700 });
await fs.mkdir(runtime, { recursive: true, mode: 0o700 });
/** @type {NodeJS.ProcessEnv} */
const env = {
	...process.env,
	HOME: home,
	XDG_CONFIG_HOME: path.join(home, ".config"),
	XDG_CACHE_HOME: path.join(home, ".cache"),
	XDG_DATA_HOME: path.join(home, ".local", "share"),
	XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || runtime,
	XDG_SESSION_TYPE: "x11",
	XDG_SESSION_ID: "pi-cu-wslg-smoke",
	GDK_BACKEND: "x11",
	NO_AT_BRIDGE: "0",
	GTK_MODULES: "gail:atk-bridge",
	PI_COMPUTER_USE_HEADLESS: "1",
	PI_COMPUTER_USE_BROWSER_USE: "0",
	PI_OFFLINE: "1",
	PI_CODING_AGENT_DIR: path.join(home, "agent"),
};
delete env.WAYLAND_DISPLAY;

/**
 * @typedef {{ windowTitle?: string; windowId: number; blocked?: boolean; isFocused?: boolean }} SmokeWindow
 * @typedef {{ delivery?: string; outcome?: string; performed?: { delivery?: string; mechanism?: string } }} SmokeStep
 * @typedef {{ windows?: SmokeWindow[]; capture?: { width: number; height: number }; execution?: { outcome?: string; error?: { code?: string }; steps: SmokeStep[] }; renderedOutline?: string }} SmokeDetails
 * @typedef {{ tool?: string; isError?: boolean; text: string; images: number; details?: SmokeDetails }} SmokeRecord
 */
/** @type {import("node:child_process").ChildProcess[]} */
const owned = [];
const exited = (/** @type {import("node:child_process").ChildProcess} */ child) =>
	new Promise((resolve) => (child.exitCode === null ? child.once("exit", resolve) : resolve(child.exitCode)));
const startFixture = async (extraEnv = {}) => {
	let ready = false;
	const child = spawn("/usr/bin/python3", [path.join(here, "wslg-synthetic-app.py")], {
		env: { ...env, ...extraEnv },
		stdio: ["ignore", "pipe", "pipe"],
	});
	child.stderr?.on("data", (chunk) => process.stderr.write(chunk));
	owned.push(child);
	let out = "";
	await new Promise((/** @type {(value?: unknown) => void} */ resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("Timed out waiting for WSLg fixture window")), 15_000);
		child.once("exit", (code) => {
			clearTimeout(timer);
			if (!ready) reject(new Error(`WSLg fixture exited early with ${code}`));
		});
		child.stdout.on("data", (chunk) => {
			out += String(chunk);
			if (!ready && out.includes("WINDOW_READY")) {
				ready = true;
				clearTimeout(timer);
				resolve();
			}
		});
	});
	await delay(300);
	return child;
};

/** @type {unknown} */
let failure;
/** @type {string | undefined} */
let logPath;
let piOut = "";
try {
	// The WSLg fixture refuses unapproved invocation or wrong displays before touching GTK.
	const unapproved = await promisify(execFile)("/usr/bin/python3", [path.join(here, "wslg-synthetic-app.py")], {
		env: { ...env, PI_CU_WSLG_LIVE: "0", DISPLAY: ":99" },
	}).then(
		() => ({ code: 0, stderr: "" }),
		(/** @type {{ code: number; stderr: string }} */ error) => ({ code: error.code, stderr: error.stderr }),
	);
	assert.equal(unapproved.code, 1, "WSLg fixture must refuse unapproved displays");
	assert.match(unapproved.stderr, /refusing to launch on an unapproved display/);
	pass("fixture refuses unapproved launch", "non-:0 or unapproved launch refused before GTK");

	const ext = path.join(prefix, "ext");
	await fs.mkdir(ext);
	await fs.copyFile(
		path.join(here, "wslg-stock-pi-smoke-extension.mjs"),
		path.join(ext, "wslg-stock-pi-smoke-extension.mjs"),
	);
	logPath = path.join(prefix, "tool-log.jsonl");
	await fs.writeFile(logPath, "");
	const pi = path.join(prefix, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
	const computerUse = path.join(prefix, "node_modules", "@nredd", "pi-computer-use", "src", "index.ts");

	const runPi = async (/** @type {string} */ phase, /** @type {NodeJS.ProcessEnv} */ extraEnv = {}) => {
		piOut = "";
		await fs.writeFile(/** @type {string} */ (logPath), "");
		const run = spawn(
			process.execPath,
			[
				pi,
				"--offline",
				"--no-session",
				"-ne",
				"-ns",
				"-np",
				"-nc",
				"--no-mcp",
				"--agent-dir",
				path.join(home, "agent"),
				"-e",
				path.join(ext, "wslg-stock-pi-smoke-extension.mjs"),
				"-e",
				computerUse,
				"--provider",
				"synthetic",
				"--model",
				"script",
				"--print",
				"Run the synthetic WSLg computer-use script.",
			],
			{
				cwd: prefix,
				stdio: ["ignore", "pipe", "pipe"],
				env: {
					...env,
					...extraEnv,
					PI_CU_WSLG_PHASE: phase,
					PI_CU_SMOKE_LOG: logPath,
					PI_COMPUTER_USE_LINUX_HELPER_PATH: helper,
				},
			},
		);
		owned.push(run);
		run.stdout?.on("data", (chunk) => (piOut += chunk));
		run.stderr.on("data", (chunk) => process.stderr.write(chunk));
		const code = await within(exited(run), 100_000);
		if (code !== 0) {
			run.kill("SIGKILL");
			throw new Error(`stock Pi (${phase}) exited with ${code}: ${piOut}`);
		}
		return /** @type {SmokeRecord[]} */ (
			(await fs.readFile(/** @type {string} */ (logPath), "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line))
		);
	};

	// Phase 1: semantic + visual capture + headless physical-input refusal.
	let fixture = await startFixture();
	const fixtureExit = exited(fixture);
	const semanticRecords = await runPi("semantic");
	const [findRes, visualRes, , headlessClickRes, , axTypeRes, , readRes, axPressRes] = semanticRecords;
	const foundWin = findRes.details?.windows?.find(
		(/** @type {SmokeWindow} */ w) => w.windowTitle === "PI CU WSLG FIXTURE",
	);
	assert(foundWin && foundWin.windowId > 0, "WSLg window must pair with X11 windowId");
	assert.equal(foundWin.blocked, false);
	const visualCapture = visualRes.details?.capture;
	assert(visualRes.images > 0, "visual observation returned no image");
	assert(visualCapture && visualCapture.width > 0 && visualCapture.height > 0);
	assert.match(visualRes.text, /Synthetic entry/);
	assert.match(visualRes.text, /Apply/);
	pass(
		"WSLg discovery and capture",
		`windowId=${foundWin.windowId}, ${visualCapture.width}x${visualCapture.height}; labels Synthetic entry, Apply`,
	);

	assert.equal(headlessClickRes.details?.execution?.outcome, "didnt", "headless coordinate click must fail closed");
	assert.equal(headlessClickRes.details?.execution?.error?.code, "foreground_required");
	pass("headless physical-input guard", "coordinate click refused with foreground_required");

	assert.equal(axTypeRes.details?.execution?.outcome, "worked");
	assert.equal(axTypeRes.details?.execution?.steps?.[0]?.delivery, "ax");
	assert.equal(axPressRes.details?.execution?.outcome, "worked");
	assert.equal(axPressRes.details?.execution?.steps?.[0]?.delivery, "ax");
	assert.match(readRes.text, new RegExp(TEXT));
	const lastSemantic = semanticRecords.at(-1);
	assert.match(lastSemantic?.details?.renderedOutline ?? "", new RegExp(`label "Applied: ${TEXT}"`));
	pass("WSLg semantic ax delivery", `read_text '${TEXT}' and status 'Applied: ${TEXT}'`);

	// Phase 2: blocked_apps refusal via paired WM_CLASS (`PiCuWslgFixture`).
	const blockedRecords = await runPi("blocked", { PI_COMPUTER_USE_BLOCKED_APPS: "PiCuWslgFixture" });
	assert.equal(
		blockedRecords[0].details?.windows?.find((/** @type {SmokeWindow} */ w) => w.windowTitle === "PI CU WSLG FIXTURE")
			?.blocked,
		true,
		"PiCuWslgFixture must be flagged blocked",
	);
	assert.equal(blockedRecords[1].isError, true, "blocked observe_ui must fail closed");
	assert.match(blockedRecords[1].text, /app_blocked/);
	pass("WSLg blocked-app guard", "PiCuWslgFixture refused with app_blocked");

	// Phase 3: unfocused background coordinate click is refused fail-closed (`foreground_required`) without moving focus.
	const sentinel = await startFixture({ PI_CU_WSLG_TITLE: "PI CU WSLG SENTINEL" });
	const unfocusedRecords = await runPi("unfocused", { PI_COMPUTER_USE_HEADLESS: "0" });
	const unfocusedClick = unfocusedRecords[3];
	assert.equal(unfocusedClick.isError, true, "unfocused click must fail closed");
	assert.match(unfocusedClick.text, /Window manager did not activate the owning X11 window; refusing XTEST delivery/);
	assert.equal(
		unfocusedRecords[4].details?.windows?.find(
			(/** @type {SmokeWindow} */ w) => w.windowTitle === "PI CU WSLG SENTINEL",
		)?.isFocused,
		true,
		"sentinel must retain focus after refused background click",
	);
	pass("WSLg focus guard", "unfocused physical click refused (foreground_required) and sentinel kept focus");
	sentinel.kill("SIGTERM");
	await within(exited(sentinel), 5_000);
	fixture.kill("SIGTERM");
	assert.equal(await within(fixtureExit, 10_000), 0, "fixture did not exit cleanly on SIGTERM");

	// Phase 4: interactive physical XTEST delivery on a fresh WSLg fixture window.
	fixture = await startFixture();
	const physicalExit = exited(fixture);
	const physicalRecords = await runPi("physical", { PI_COMPUTER_USE_HEADLESS: "0" });
	const failedPhysical = physicalRecords.find((record) => record.isError);
	assert(!failedPhysical, `physical tool error: ${failedPhysical?.text}`);
	const [typeBatch, applyBatch] = physicalRecords.filter((record) => record.tool === "act_ui");
	assert(typeBatch && applyBatch, "both physical batches must run");
	const physicalSteps = [typeBatch, applyBatch].flatMap((act) => {
		const actSteps = act.details?.execution?.steps;
		assert(Array.isArray(actSteps) && actSteps.length > 0, `act_ui missing execution steps: ${JSON.stringify(act)}`);
		return actSteps;
	});
	assert.equal(physicalSteps.length, 3, "click entry, type, click Apply");
	for (const step of physicalSteps) {
		assert.equal(step.performed?.delivery, "hid", `step was not hid: ${JSON.stringify(step)}`);
		assert.equal(step.performed?.mechanism, "xtest", `step was not xtest: ${JSON.stringify(step)}`);
		assert.notEqual(step.outcome, "didnt");
	}
	assert.match(physicalRecords.find((record) => record.tool === "read_text")?.text ?? "", new RegExp(PHYSICAL_TEXT));
	assert.match(
		physicalRecords.filter((record) => record.tool === "observe_ui").at(-1)?.details?.renderedOutline ?? "",
		new RegExp(`label "Applied: ${PHYSICAL_TEXT}"`),
	);
	pass(
		"WSLg physical XTEST input",
		`hid/xtest typed '${PHYSICAL_TEXT}' and clicked Apply -> 'Applied: ${PHYSICAL_TEXT}'`,
	);
	fixture.kill("SIGTERM");
	assert.equal(await within(physicalExit, 10_000), 0, "physical fixture did not exit cleanly on SIGTERM");
} catch (error) {
	failure = error;
} finally {
	const dump = failure ? await diagnosticDump({ owned, display: ":0", logPath, piOutput: piOut }) : "";
	const { survivors, killed } = await reapOwned(owned, helper);
	if (killed.length) console.error(`cleanup needed SIGKILL for: ${killed.join(", ")}`);
	if (survivors.length) failure ??= new Error(`survivors after cleanup: ${survivors.join(", ")}`);
	else if (!failure) pass("cleanup", CLEANUP_SCOPE);
	if (failure) console.error(dump);
}
if (failure) {
	console.error(`FAILED: ${failure instanceof Error ? failure.stack : String(failure)}`);
	process.exitCode ||= 1;
}

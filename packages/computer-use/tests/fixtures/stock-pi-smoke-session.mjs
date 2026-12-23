// Scenario for the stock-Pi smoke, run inside the launcher's isolated D-Bus session. It owns a private Xvfb, the
// synthetic GTK fixture and the stock Pi run, and exits 0 (all cases passed), 1 (a case failed) or 77 (NOT RUN).
// Input only ever targets the owned Xvfb: the inherited display is recorded and refused, GTK is forced to X11,
// and Wayland/runtime variables are cleared so nothing can reach WSLg.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { assertDisplayServer, displayInUse, guardDisplay } from "./linux-display-guard.mjs";
import { CLEANUP_SCOPE, diagnosticDump, reapOwned } from "./stock-pi-smoke-cleanup.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const prefix = /** @type {string} */ (process.env.PI_CU_SMOKE_PREFIX);
const home = /** @type {string} */ (process.env.PI_CU_SMOKE_HOME);
const helper = /** @type {string} */ (process.env.PI_COMPUTER_USE_LINUX_HELPER_PATH);
const inherited = process.env.DISPLAY;
const TEXT = "smoke text";
/** @param {number} ms Delay. @returns {Promise<void>} Settles after `ms`. */
const delay = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Race a promise against a timer that never outlives it (a pending timer would hold the session open). */
const within = (/** @type {Promise<unknown>} */ promise, /** @type {number} */ ms) => {
	/** @type {NodeJS.Timeout | undefined} */
	let timer;
	const limit = new Promise((resolve) => {
		timer = setTimeout(resolve, ms, "timeout");
	});
	return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
};
/**
 * @typedef {{ delivery?: string; outcome?: string; performed?: { delivery?: string; mechanism?: string } }} SmokeStep
 * @typedef {{ capture?: { width: number; height: number }; execution?: { outcome?: string; steps: SmokeStep[] }; renderedOutline?: string }} SmokeDetails
 * @typedef {{ tool?: string; isError?: boolean; text: string; images: number; guard?: string; guardAfter?: true | string; details?: SmokeDetails }} SmokeRecord
 */
const cases = [];
const pass = (/** @type {string} */ name, detail = "") => {
	cases.push(name);
	console.log(`CASE ${name}: PASS${detail ? ` (${detail})` : ""}`);
};

const runtime = path.join(home, "runtime");
await fs.mkdir(runtime, { recursive: true, mode: 0o700 });
/** @type {NodeJS.ProcessEnv} */
const env = {
	...process.env,
	HOME: home,
	XDG_CONFIG_HOME: path.join(home, ".config"),
	XDG_CACHE_HOME: path.join(home, ".cache"),
	XDG_DATA_HOME: path.join(home, ".local", "share"),
	XDG_RUNTIME_DIR: runtime,
	XDG_SESSION_TYPE: "x11",
	XDG_SESSION_ID: "pi-cu-stock-smoke",
	GDK_BACKEND: "x11",
	NO_AT_BRIDGE: "0",
	GTK_MODULES: "gail:atk-bridge",
	PI_COMPUTER_USE_HEADLESS: "1",
	PI_COMPUTER_USE_BROWSER_USE: "0",
	PI_OFFLINE: "1",
	PI_CODING_AGENT_DIR: path.join(home, "agent"),
};
for (const name of ["WAYLAND_DISPLAY", "XAUTHORITY", "AT_SPI_BUS_ADDRESS", "DISPLAY"]) delete env[name];

/** @type {import("node:child_process").ChildProcess[]} */
const owned = [];
const start = (/** @type {string} */ command, /** @type {string[]} */ args, options = {}) => {
	const child = spawn(command, args, { env, stdio: ["ignore", "ignore", "pipe", "pipe"], ...options });
	child.stderr?.on("data", (chunk) => process.stderr.write(chunk));
	owned.push(child);
	return child;
};
const exited = (/** @type {import("node:child_process").ChildProcess} */ child) =>
	new Promise((resolve) => (child.exitCode === null ? child.once("exit", resolve) : resolve(child.exitCode)));

/** @type {unknown} */
let failure;
/** @type {import("node:child_process").ChildProcess | undefined} */
let xvfb;
/** @type {import("node:child_process").ChildProcess | undefined} */
let fixture;
/** @type {string | undefined} */
let display;
/** @type {string | undefined} */
let logPath;
let piOut = "";
try {
	let selected;
	for (let number = 90; number < 120 && !selected; number += 1) {
		selected = (await displayInUse(number)) ? undefined : `:${number}`;
	}
	assert(selected, "no unused display in :90..:119");
	guardDisplay(selected, selected, inherited);
	const xvfbChild = start("/usr/bin/Xvfb", [
		selected,
		"-displayfd",
		"3",
		"-screen",
		"0",
		"1280x800x24",
		"-nolisten",
		"tcp",
		"-ac",
	]);
	xvfb = xvfbChild;
	/** @type {string} */
	const owned_display = await new Promise((resolve, reject) => {
		xvfbChild.once("exit", () => reject(new Error("Xvfb exited before publishing its display")));
		xvfbChild.stdio[3]?.once("data", (data) => resolve(`:${String(data).trim()}`));
	});
	display = owned_display;
	guardDisplay(owned_display, selected, inherited);
	env.DISPLAY = owned_display;
	await assertDisplayServer(xvfbChild, owned_display, owned_display, inherited);
	pass("private Xvfb", `${owned_display}, inherited ${inherited ?? "none"} refused`);

	start("/usr/libexec/at-spi-bus-launcher", ["--launch-immediately", "--a11y=1"]);
	start("/usr/bin/xfwm4", ["--replace", "--compositor=off"]);
	for (let attempt = 0; ; attempt += 1) {
		const root = await promisify(execFile)("/usr/bin/xprop", ["-root", "_NET_SUPPORTING_WM_CHECK"], { env }).catch(
			() => ({ stdout: "" }),
		);
		if (/window id # 0x[0-9a-f]*[1-9a-f]/i.test(root.stdout)) break;
		assert(attempt < 100, "window manager never became ready");
		await delay(300);
	}
	// The fixture refuses any display other than the one it is told is owned, before touching GTK.
	const foreign = await promisify(execFile)("python", [path.join(here, "synthetic-app.py")], {
		env: { ...env, DISPLAY: "inert-refusal-probe:0", PI_CU_FIXTURE_OWNED_DISPLAY: display },
	}).then(
		() => ({ code: 0, stderr: "" }),
		(/** @type {{ code: number; stderr: string }} */ error) => ({ code: error.code, stderr: error.stderr }),
	);
	assert.equal(foreign.code, 1, "fixture must refuse a display that is not the owned one");
	assert.match(foreign.stderr, /refusing a display that is not the owned display/);
	pass("fixture refuses a foreign display", "a display other than the owned one refused before GTK");
	fixture = start("python", [path.join(here, "synthetic-app.py")], {
		env: { ...env, PI_CU_FIXTURE_OWNED_DISPLAY: display },
	});
	const fixtureExit = exited(fixture);
	fixtureExit.then((code) => {
		if (code === 77) process.exitCode = 77;
	});

	const ext = path.join(prefix, "ext");
	await fs.mkdir(ext);
	for (const file of ["stock-pi-smoke-extension.mjs", "stock-pi-smoke-hooks.mjs", "linux-display-guard.mjs"]) {
		await fs.copyFile(path.join(here, file), path.join(ext, file));
	}
	logPath = path.join(prefix, "tool-log.jsonl");
	await fs.writeFile(logPath, "");
	const pi = path.join(prefix, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
	const computerUse = path.join(prefix, "node_modules", "@nredd", "pi-computer-use", "src", "index.ts");
	/** Run one scripted stock Pi session and return the records the extension logged. */
	const runPi = async (/** @type {string} */ phase, /** @type {NodeJS.ProcessEnv} */ extraEnv) => {
		piOut = "";
		await fs.writeFile(/** @type {string} */ (logPath), "");
		const run = start(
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
				path.join(ext, "stock-pi-smoke-extension.mjs"),
				"-e",
				computerUse,
				"--provider",
				"synthetic",
				"--model",
				"script",
				"--print",
				"Run the synthetic computer-use script.",
			],
			{
				cwd: prefix,
				stdio: ["ignore", "pipe", "pipe"],
				env: {
					...env,
					...extraEnv,
					PI_CU_SMOKE_PHASE: phase,
					PI_CU_SMOKE_LOG: logPath,
					PI_CU_SMOKE_XVFB_PID: String(xvfbChild.pid),
					PI_CU_SMOKE_DISPLAY: display,
					PI_CU_SMOKE_INHERITED: inherited ?? "",
					PI_COMPUTER_USE_LINUX_HELPER_PATH: helper,
				},
			},
		);
		run.stdout?.on("data", (chunk) => (piOut += chunk));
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
	const records = await runPi("semantic", {});
	const results = records.filter((record) => record.tool && !record.guard);
	const named = (/** @type {string} */ tool) => results.filter((record) => record.tool === tool);
	const failed = results.find((record) => record.isError);
	assert(!failed, `tool error: ${failed?.text}`);

	const observed = named("observe_ui");
	assert(observed.length >= 4, "observe_ui did not run four times");
	const [visual, semantic] = observed;
	const last = observed.at(-1);
	const capture = visual.details?.capture;
	assert(visual.images > 0, "visual observation returned no image");
	assert(capture && capture.width > 0 && capture.height > 0, "capture has no dimensions");
	assert.match(semantic.text, /Synthetic entry/);
	assert.match(semantic.text, /Apply/);
	pass("discovery and capture", `${capture.width}x${capture.height}; labels Synthetic entry, Apply`);

	const [typed, clicked] = named("act_ui");
	assert(typed && clicked, "both input batches must run");
	for (const act of [typed, clicked]) assert.equal(act.details?.execution?.outcome, "worked", act.text);
	const semanticSteps = [typed, clicked].flatMap((act) => {
		const actSteps = act.details?.execution?.steps;
		assert(Array.isArray(actSteps) && actSteps.length > 0, `act_ui missing execution steps: ${JSON.stringify(act)}`);
		return actSteps;
	});
	assert.equal(semanticSteps.length, 2, "typeText and press");
	for (const step of semanticSteps) assert.equal(step.delivery, "ax", `step was not semantic: ${JSON.stringify(step)}`);
	assert.match(named("read_text")[0].text, new RegExp(TEXT));
	pass("typing readback", `read_text returned '${TEXT}'`);

	assert.match(last?.details?.renderedOutline ?? "", new RegExp(`label "Applied: ${TEXT}"`));
	pass("click Apply", `status label 'Applied: ${TEXT}'`);

	const guards = records.filter((record) => record.guard === "before" || record.guardAfter === true);
	assert.equal(guards.length, 4, "every act_ui batch needs a guard before and after");
	assert(!records.some((record) => record.guard === "refused" || (record.guardAfter && record.guardAfter !== true)));
	pass("listener guard", "before and after each of 2 input batches");

	console.log(`DELIVERY: semantic (AT-SPI ax) [${semanticSteps.map((step) => step.delivery)}]`);

	fixture.kill("SIGTERM");
	assert.equal(await within(fixtureExit, 10_000), 0, "fixture did not exit cleanly on SIGTERM");
	pass("fixture SIGTERM", "exited 0");

	// Physical phase: a fresh fixture, foreground policy, coordinate clicks and unscoped typing through XTEST on
	// the private Xvfb under its window manager. The existing guards stay on; a refusal is reported, not bypassed.
	const PHYSICAL_TEXT = "physical text";
	fixture = start("python", [path.join(here, "synthetic-app.py")], {
		env: { ...env, PI_CU_FIXTURE_OWNED_DISPLAY: display },
	});
	const physicalRecords = await runPi("physical", { PI_COMPUTER_USE_HEADLESS: "0" });
	const physical = physicalRecords.filter((record) => record.tool && !record.guard);
	const physicalFailed = physical.find((record) => record.isError);
	assert(!physicalFailed, `physical tool error: ${physicalFailed?.text}`);
	const [entryBatch, applyBatch] = physical.filter((record) => record.tool === "act_ui");
	assert(entryBatch && applyBatch, "both physical input batches must run");
	const steps = [entryBatch, applyBatch].flatMap((act) => {
		const actSteps = act.details?.execution?.steps;
		assert(Array.isArray(actSteps) && actSteps.length > 0, `act_ui missing execution steps: ${JSON.stringify(act)}`);
		return actSteps;
	});
	assert.equal(steps.length, 3, "click entry, type, click Apply");
	for (const step of steps) {
		assert.equal(step.performed?.delivery, "hid", `step was not physical: ${JSON.stringify(step.performed)}`);
		assert.equal(step.performed?.mechanism, "xtest", `step was not XTEST: ${JSON.stringify(step.performed)}`);
		assert.notEqual(step.outcome, "didnt", JSON.stringify(step));
	}
	// Independent observation: the entry value through `read_text`, the status label through a fresh observation.
	assert.match(physical.find((record) => record.tool === "read_text")?.text ?? "", new RegExp(PHYSICAL_TEXT));
	const finalLook = physical.filter((record) => record.tool === "observe_ui").at(-1);
	assert.match(finalLook?.details?.renderedOutline ?? "", new RegExp(`label "Applied: ${PHYSICAL_TEXT}"`));
	const physicalGuards = physicalRecords.filter((record) => record.guard === "before" || record.guardAfter === true);
	assert.equal(physicalGuards.length, 4, "every physical batch needs a guard before and after");
	assert(
		!physicalRecords.some((record) => record.guard === "refused" || (record.guardAfter && record.guardAfter !== true)),
	);
	console.log(
		`DELIVERY: physical (hid/xtest) [${steps.map((step) => `${step.performed?.delivery}/${step.performed?.mechanism}`)}]`,
	);
	pass(
		"physical XTEST input",
		`click+type into the entry, click Apply on ${display}; read_text and status label '${`Applied: ${PHYSICAL_TEXT}`}' observed separately; guards held before and after both batches`,
	);
	fixture.kill("SIGTERM");
} catch (error) {
	failure = error;
} finally {
	// Describe the state at failure time, before the reap changes it.
	const dump = failure ? await diagnosticDump({ owned, display, logPath, piOutput: piOut }) : "";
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

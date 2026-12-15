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
import { assertDisplayServer, guardDisplay } from "./linux-display-guard.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const prefix = process.env.PI_CU_SMOKE_PREFIX;
const home = process.env.PI_CU_SMOKE_HOME;
const helper = process.env.PI_COMPUTER_USE_LINUX_HELPER_PATH;
const inherited = process.env.DISPLAY;
const TEXT = "smoke text";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Race a promise against a timer that never outlives it (a pending timer would hold the session open). */
const within = (promise, ms) => {
	let timer;
	const limit = new Promise((resolve) => {
		timer = setTimeout(resolve, ms, "timeout");
	});
	return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
};
const cases = [];
const pass = (name, detail = "") => {
	cases.push(name);
	console.log(`CASE ${name}: PASS${detail ? ` (${detail})` : ""}`);
};

const runtime = path.join(home, "runtime");
await fs.mkdir(runtime, { recursive: true, mode: 0o700 });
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
};
for (const name of ["WAYLAND_DISPLAY", "XAUTHORITY", "AT_SPI_BUS_ADDRESS", "DISPLAY"]) delete env[name];

const owned = [];
const start = (command, args, options = {}) => {
	const child = spawn(command, args, { env, stdio: ["ignore", "ignore", "pipe", "pipe"], ...options });
	child.stderr.on("data", (chunk) => process.stderr.write(chunk));
	owned.push(child);
	return child;
};
const exited = (child) =>
	new Promise((resolve) => (child.exitCode === null ? child.once("exit", resolve) : resolve(child.exitCode)));
const alive = async (pid) =>
	fs.access(`/proc/${pid}`).then(
		() => true,
		() => false,
	);

let failure;
let xvfb;
let fixture;
try {
	let selected;
	for (let number = 90; number < 120 && !selected; number += 1) {
		selected = await fs.access(`/tmp/.X11-unix/X${number}`).then(
			() => undefined,
			() => `:${number}`,
		);
	}
	assert(selected, "no unused display in :90..:119");
	guardDisplay(selected, selected, inherited);
	xvfb = start("/usr/bin/Xvfb", [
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
	const display = await new Promise((resolve, reject) => {
		xvfb.once("exit", () => reject(new Error("Xvfb exited before publishing its display")));
		xvfb.stdio[3].once("data", (data) => resolve(`:${String(data).trim()}`));
	});
	guardDisplay(display, selected, inherited);
	env.DISPLAY = display;
	await assertDisplayServer(xvfb, display, display, inherited);
	pass("private Xvfb", `${display}, inherited ${inherited ?? "none"} refused`);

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
	fixture = start("/usr/bin/python3", [path.join(here, "synthetic-app.py")]);
	const fixtureExit = exited(fixture);
	fixtureExit.then((code) => {
		if (code === 77) process.exitCode = 77;
	});

	const ext = path.join(prefix, "ext");
	await fs.mkdir(ext);
	for (const file of ["stock-pi-smoke-extension.mjs", "linux-display-guard.mjs"]) {
		await fs.copyFile(path.join(here, file), path.join(ext, file));
	}
	const logPath = path.join(prefix, "tool-log.jsonl");
	await fs.writeFile(logPath, "");
	const pi = path.join(prefix, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
	const computerUse = path.join(prefix, "node_modules", "@nredd", "pi-computer-use", "src", "index.ts");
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
				PI_CU_SMOKE_LOG: logPath,
				PI_CU_SMOKE_XVFB_PID: String(xvfb.pid),
				PI_CU_SMOKE_DISPLAY: display,
				PI_CU_SMOKE_INHERITED: inherited ?? "",
				PI_COMPUTER_USE_LINUX_HELPER_PATH: helper,
			},
		},
	);
	let piOut = "";
	run.stdout.on("data", (chunk) => (piOut += chunk));
	const code = await within(exited(run), 240_000);
	if (code !== 0) {
		run.kill("SIGKILL");
		throw new Error(`stock Pi exited with ${code}: ${piOut}`);
	}
	const records = (await fs.readFile(logPath, "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const results = records.filter((record) => record.tool && !record.guard);
	const named = (tool) => results.filter((record) => record.tool === tool);
	const failed = results.find((record) => record.isError);
	assert(!failed, `tool error: ${failed?.text}`);

	const observed = named("observe_ui");
	assert(observed.length >= 4, "observe_ui did not run four times");
	const [visual, semantic] = observed;
	const last = observed.at(-1);
	const capture = visual.details?.capture;
	assert(visual.images > 0, "visual observation returned no image");
	assert(capture?.width > 0 && capture?.height > 0, "capture has no dimensions");
	assert.match(semantic.text, /Synthetic entry/);
	assert.match(semantic.text, /Apply/);
	pass("discovery and capture", `${capture.width}x${capture.height}; labels Synthetic entry, Apply`);

	const [typed, clicked] = named("act_ui");
	assert(typed && clicked, "both input batches must run");
	for (const act of [typed, clicked]) assert.equal(act.details?.execution?.outcome, "worked", act.text);
	assert.match(named("read_text")[0].text, new RegExp(TEXT));
	pass("typing readback", `read_text returned '${TEXT}'`);

	assert.match(last.details?.renderedOutline ?? "", new RegExp(`label "Applied: ${TEXT}"`));
	pass("click Apply", `status label 'Applied: ${TEXT}'`);

	const guards = records.filter((record) => record.guard === "before" || record.guardAfter === true);
	assert.equal(guards.length, 4, "every act_ui batch needs a guard before and after");
	assert(!records.some((record) => record.guard === "refused" || (record.guardAfter && record.guardAfter !== true)));
	pass("listener guard", "before and after each of 2 input batches");

	const deliveries = [typed, clicked].flatMap((act) => act.details.execution.steps.map((step) => step.delivery));
	console.log(
		`DELIVERY: ${deliveries.every((mode) => mode === "ax") ? "semantic (AT-SPI ax)" : "physical"} [${deliveries}]`,
	);

	fixture.kill("SIGTERM");
	assert.equal(await within(fixtureExit, 10_000), 0, "fixture did not exit cleanly on SIGTERM");
	pass("fixture SIGTERM", "exited 0");
} catch (error) {
	failure = error;
} finally {
	for (const child of owned.reverse()) if (child.exitCode === null) child.kill("SIGTERM");
	await Promise.all(owned.map((child) => within(exited(child), 5000)));
	const survivors = [];
	for (const child of owned) if ((await alive(child.pid)) && child.exitCode === null) survivors.push(child.pid);
	for (const entry of await fs.readdir("/proc")) {
		if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
		const cmdline = await fs.readFile(`/proc/${entry}/cmdline`, "utf8").catch(() => "");
		if (helper && cmdline.includes(helper)) survivors.push(Number(entry));
	}
	if (survivors.length) failure ??= new Error(`survivors after cleanup: ${survivors.join(", ")}`);
	else if (!failure) pass("cleanup", "no surviving fixture, Xvfb, AT-SPI or helper processes");
}
if (failure) {
	console.error(`FAILED: ${failure.stack}`);
	process.exitCode ||= 1;
}

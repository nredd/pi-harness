// Opt-in live Linux X11 scenario: discovery, semantic/visual observation, background typing, focus
// preservation, a grounded foreground click and a root-closing launch, all through the real tool executors.
// It runs only inside the D-Bus session `tests/fixtures/linux-live.mjs` starts (`npm run test:linux-live`);
// everywhere else Vitest reports it skipped. Listener checks bracket each input batch, but cannot undo
// input sent if the server dies or is replaced mid-batch; they are not server authentication. The journal
// shares the session process group, so outer cancellation signals it and Xvfb together. If Xvfb exits first,
// a replacement could bind the display until the journal also exits or the group receives SIGKILL.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, onTestFinished, test } from "vitest";
import { LINUX_HELPER_PROTOCOL_VERSION } from "../src/platform/linux/helper.ts";
import { runCheckCommand, stopCheckChild, within } from "../tests/fixtures/check-async.mjs";
import {
	assertDisplayServer,
	createInputGuard,
	displayInUse,
	guardDisplay,
	X11FixtureSafetyError,
	x11ListenerInodes,
} from "../tests/fixtures/linux-display-guard.mjs";

// The launcher's whole-session budget. Its own deadline still bounds startup and teardown around this case.
const LIVE_SCENARIO_TIMEOUT_MS = 5 * 60 * 1000;
const LIVE_EXPECT_TIMEOUT_MS = 5000;
const LIVE_READINESS_TIMEOUT_MS = 15_000;
const LIVE_POLL_INTERVAL_MS = 150;
// Bound desktop service startup separately from application readiness; the CI timeout cause is unconfirmed.
const LIVE_SERVICE_TIMEOUT_MS = 60_000;
const LIVE_PROBE_TIMEOUT_MS = 5000;
// How much of each desktop service's latest output a service timeout prints.
const LIVE_SERVICE_OUTPUT_BYTES = 4096;
/** @type {WeakMap<import('node:child_process').ChildProcess, {output: Buffer, spawnError?: Error}>} */
const serviceLogs = new WeakMap();
const execFileAsync = promisify(execFile);

test("refuses the inherited WSLg display before starting input", () => {
	let inputStarted = false;
	assert.throws(() => {
		guardDisplay(":0", ":0", "/mnt/wslg/.X11-unix/X0");
		inputStarted = true;
	}, /inherited display/);
	assert.equal(inputStarted, false);
	assert.throws(() => guardDisplay(":0", ":0", "localhost:0.0"), /inherited display/);
	assert.throws(() => guardDisplay(":90", ":90", ":090.0"), /inherited display/);
	assert.throws(() => guardDisplay(":0", ":1", ":2"), /owned Xvfb/);
	assert.doesNotThrow(() => guardDisplay(":90", ":90", ":0"));
});

test("refuses dead or foreign Xvfb listeners and latches failed batches", async () => {
	const child = { pid: 123, exitCode: null, signalCode: null };
	const socket = "0000: 00000002 00000000 00010000 0001 01 42 /tmp/.X11-unix/X90";
	const io = {
		readFile: async (file) => (file === "/proc/net/unix" ? socket : "123 (Xvfb) S 1"),
		readdir: async () => ["3"],
		readlink: async () => "socket:[42]",
	};
	await assertDisplayServer(child, ":90", ":90", ":0", io);
	await assert.rejects(assertDisplayServer(child, ":91", ":90", ":0", io), X11FixtureSafetyError);
	await assert.rejects(assertDisplayServer(child, ":91", ":91", ":0", io), X11FixtureSafetyError);
	await assert.rejects(
		assertDisplayServer(child, ":90", ":90", ":0", {
			...io,
			readFile: async () => {
				throw new Error("denied");
			},
		}),
		X11FixtureSafetyError,
	);
	await assert.rejects(assertDisplayServer({ ...child, exitCode: 1 }, ":90", ":90", ":0", io), X11FixtureSafetyError);
	await assert.rejects(
		assertDisplayServer(child, ":90", ":90", ":0", { ...io, readlink: async () => "socket:[43]" }),
		X11FixtureSafetyError,
	);
	await assert.rejects(
		assertDisplayServer(child, ":90", ":90", ":0", {
			...io,
			readFile: async (file) => (file === "/proc/net/unix" ? socket : "123 (Xvfb) Z 1"),
		}),
		X11FixtureSafetyError,
	);
	// A read-only `/tmp/.X11-unix` (WSLg) leaves only the abstract form, which must pass the same checks.
	const abstractIo = {
		...io,
		readFile: async (file) => (file === "/proc/net/unix" ? socket.replace("/tmp", "@/tmp") : "123 (Xvfb) S 1"),
	};
	await assertDisplayServer(child, ":90", ":90", ":0", abstractIo);
	assert.deepEqual(await x11ListenerInodes(":90", abstractIo), ["42"]);
	assert.deepEqual(await x11ListenerInodes(":91", abstractIo), []);
	const missingFile = async () => {
		throw new Error("ENOENT");
	};
	assert.equal(await displayInUse(90, { ...abstractIo, access: missingFile }), true);
	assert.equal(await displayInUse(91, { ...abstractIo, access: missingFile }), false);
	assert.equal(await displayInUse(91, { ...abstractIo, access: async () => undefined }), true);
	// An fd that closes between listing and reading is skipped; losing the listener fd itself still refuses.
	const gone = Object.assign(new Error("gone"), { code: "ENOENT" });
	await assertDisplayServer(child, ":90", ":90", ":0", {
		...io,
		readdir: async () => ["7", "3"],
		readlink: async (file) => {
			if (file.endsWith("/7")) throw gone;
			return "socket:[42]";
		},
	});
	await assert.rejects(
		assertDisplayServer(child, ":90", ":90", ":0", { ...io, readlink: async () => Promise.reject(gone) }),
		X11FixtureSafetyError,
	);
	await assert.rejects(
		assertDisplayServer(child, ":90", ":90", ":0", {
			...io,
			readlink: async () => Promise.reject(Object.assign(new Error("denied"), { code: "EACCES" })),
		}),
		X11FixtureSafetyError,
	);
	// Two listeners where only one is Xvfb's: every listener must be owned.
	const mixed = `${socket}\n0000: 00000002 00000000 00010000 0001 01 77 @/tmp/.X11-unix/X90`;
	await assert.rejects(
		assertDisplayServer(child, ":90", ":90", ":0", {
			...io,
			readFile: async (file) => (file === "/proc/net/unix" ? mixed : "123 (Xvfb) S 1"),
		}),
		X11FixtureSafetyError,
	);
	let checks = 0;
	let inputs = 0;
	const success = createInputGuard(async () => {
		checks++;
	});
	assert.equal(await success(async () => "done"), "done");
	assert.equal(checks, 2);
	checks = 0;
	const guarded = createInputGuard(async () => {
		if (++checks === 2) throw new X11FixtureSafetyError("server lost");
	});
	await assert.rejects(
		guarded(async () => ++inputs),
		/outcome is uncertain/,
	);
	await assert.rejects(
		guarded(async () => ++inputs),
		/input is disabled/,
	);
	assert.equal(inputs, 1);
	const refused = createInputGuard(async () => {
		throw new X11FixtureSafetyError("server lost");
	});
	await assert.rejects(
		refused(async () => ++inputs),
		/server lost/,
	);
	assert.equal(inputs, 1);
});

test("selects exactly one Cargo library test artifact inside the isolated target", () => {
	const artifact = JSON.stringify({
		reason: "compiler-artifact",
		target: { name: "linux_bridge", kind: ["lib"] },
		profile: { test: true },
		executable: "/private/target/debug/journal",
	});
	assert.equal(journalExecutable(artifact, "/private/target"), "/private/target/debug/journal");
	assert.throws(() => journalExecutable(`${artifact}\n${artifact}`, "/private/target"), /exactly one/);
	assert.throws(() => journalExecutable("{}", "/private/target"), /exactly one/);
	assert.throws(() => journalExecutable(artifact, "/another/target"), /inside the target/);
	assert.throws(() => journalExecutable(artifact, "relative"), /must be absolute/);
	assert.throws(() => journalExecutable("invalid", "/private/target"), SyntaxError);
});

test("a service report gives each service's state and the tail of its output", async () => {
	const script = (body) => start(process.execPath, ["-e", body], process.env);
	const exited = script(
		`process.stdout.write("x".repeat(${2 * LIVE_SERVICE_OUTPUT_BYTES}) + "out-end\\n", () => process.exit(3))`,
	);
	const running = script('process.stderr.write("err-line\\n"); setInterval(() => {}, 1000)');
	const killed = script("setInterval(() => {}, 1000)");
	const missing = start("/nonexistent/service", [], process.env);
	onTestFinished(() => stop(running));
	const closed = (child) => new Promise((resolve) => child.once("close", resolve));
	const gone = Promise.all([exited, killed, missing].map(closed));
	killed.kill("SIGKILL");
	await within(gone, "finished services");
	await waitFor(() => serviceLogs.get(running).output.length > 0, "running service output");
	const report = describeServices([exited, running, killed, missing]);
	assert.match(report, /\(pid \d+\): exited with code 3\n\s+x+out-end/);
	assert.match(report, /\(pid \d+\): still running\n\s+err-line/);
	assert.match(report, /\(pid \d+\): killed by SIGKILL\n\s+\(no output\)/);
	assert.match(report, /service \(pid undefined\): failed to start: .*ENOENT/);
	assert(report.length < 2 * LIVE_SERVICE_OUTPUT_BYTES, "output tail was not bounded");
});

test.skipIf(process.platform !== "linux")(
	"interrupting the launcher stops the build before deleting its home",
	async () => {
		const work = makeTestTempDir("pi-cu-build-", onTestFinished);
		const ready = path.join(work, "ready");
		const stopped = path.join(work, "stopped");
		await fs.writeFile(
			path.join(work, "cargo"),
			`#!/usr/bin/env node
const fs = require("node:fs");
process.on("SIGTERM", () => {
	fs.accessSync(process.env.HOME);
	fs.writeFileSync(${JSON.stringify(stopped)}, "stopped");
	process.exit(0);
});
fs.writeFileSync(${JSON.stringify(ready)}, process.env.HOME);
setTimeout(() => process.exit(1), 15000);
`,
			{ mode: 0o700 },
		);
		const launcher = spawn("node", ["tests/fixtures/linux-live.mjs"], {
			env: { ...process.env, PI_CU_LIVE: "1", PATH: `${work}:${process.env.PATH}`, TMPDIR: work },
			stdio: "ignore",
		});
		const closed = new Promise((resolve) => launcher.once("close", resolve));
		try {
			const home = await waitFor(() => fs.readFile(ready, "utf8"), "fake Cargo to start", 5000);
			launcher.kill("SIGTERM");
			assert.equal(await within(closed, "interrupted launcher"), 1);
			await fs.access(stopped);
			await assert.rejects(fs.access(home), { code: "ENOENT" });
		} finally {
			await stopCheckChild(launcher, closed, "build cancellation test");
		}
	},
	20_000,
);

describe.skipIf(process.env.PI_CU_LINUX_LIVE_SESSION !== "1")(
	"live Linux E2E (inside the launcher's D-Bus session)",
	() => {
		test("outer deadline reaps the inherited journal group and Xvfb", async () => {
			const work = makeTestTempDir("pi-cu-session-group-", onTestFinished);
			const xvfbMarker = path.join(work, "xvfb.pid");
			const journalMarker = path.join(work, "journal.pid");
			const session = spawn(
				process.execPath,
				[path.join(process.cwd(), "tests/fixtures/linux-session-group.mjs"), xvfbMarker, journalMarker],
				{
					detached: true,
					stdio: "ignore",
				},
			);
			const closed = new Promise((resolve) => session.once("close", resolve));
			try {
				const xvfbPid = Number(await waitFor(() => fs.readFile(xvfbMarker, "utf8"), "fixture Xvfb PID"));
				const journalPid = Number(await waitFor(() => fs.readFile(journalMarker, "utf8"), "fixture journal PID"));
				assert(xvfbPid > 0 && journalPid > 0);
				await assert.rejects(within(new Promise(() => {}), "outer session deadline", 20), /Timed out/);
				await stopCheckChild(session, closed, "timed-out fixture session", true);
				for (const pid of [xvfbPid, journalPid]) {
					await assert.rejects(fs.access(`/proc/${pid}`), { code: "ENOENT" });
				}
			} finally {
				await stopCheckChild(session, closed, "fixture session cleanup", true);
			}
		}, 30_000);

		test(
			"X11 discovery, semantic/visual observation, background typing, and focus preservation",
			async () => {
				if (process.env.PI_CU_LIVE !== "1") {
					throw new Error("Live Linux E2E is disabled. Set PI_CU_LIVE=1 to run it explicitly.");
				}
				if (process.platform !== "linux") throw new Error("Live Linux E2E requires Linux.");
				assert.equal(process.env.WAYLAND_DISPLAY, undefined, "Wayland display leaked into the X11 fixture");
				assert.equal(process.env.XDG_SESSION_TYPE, "x11", "X11 session type was not isolated");
				console.log("Linux live fixture: XDG_SESSION_TYPE=x11, WAYLAND_DISPLAY absent");

				const required = [
					"/usr/bin/Xvfb",
					"/usr/bin/xfwm4",
					"/usr/bin/xfce4-appfinder",
					"/usr/bin/xfce4-terminal",
					"/usr/libexec/at-spi-bus-launcher",
				];
				for (const executable of required) await fs.access(executable, fsConstants.X_OK);

				const processes = [];
				const inheritedDisplay = process.env.DISPLAY;
				const selectedDisplay = await unusedDisplay();
				guardDisplay(selectedDisplay, selectedDisplay, inheritedDisplay);
				const xvfb = spawn(
					"/usr/bin/Xvfb",
					[selectedDisplay, "-displayfd", "3", "-screen", "0", "1280x800x24", "-nolisten", "tcp", "-ac"],
					{
						stdio: ["ignore", "ignore", "pipe", "pipe"],
					},
				);
				captureOutput(xvfb);
				processes.push(xvfb);
				onTestFinished(() => stop(xvfb));
				const display = await xvfbDisplay(xvfb);
				guardDisplay(display, selectedDisplay, inheritedDisplay);
				const checkedInput = createInputGuard(() =>
					assertDisplayServer(xvfb, process.env.DISPLAY, display, inheritedDisplay),
				);
				const env = {
					...process.env,
					DISPLAY: display,
					NO_AT_BRIDGE: "0",
					GTK_MODULES: process.env.GTK_MODULES ? `${process.env.GTK_MODULES}:gail:atk-bridge` : "gail:atk-bridge",
					PI_COMPUTER_USE_HEADLESS: "1",
					PI_COMPUTER_USE_BROWSER_USE: "0",
				};
				Object.assign(process.env, env);
				const {
					executeAct,
					executeFind,
					executeInspectUi,
					executeObserve,
					executeReadText,
					executeSearchUi,
					shutdownComputerUseSession,
				} = await import("../src/bridge.ts");
				const ctx = {
					cwd: process.cwd(),
					sessionManager: {
						/**
						 * Supply an empty transcript for the live fixture.
						 * @returns {object[]} Empty branch.
						 * @throws {never} The fixture mock cannot fail.
						 */
						getBranch: () => [],
					},
				};
				let calls = 0;
				/**
				 * Invoke a real executor with a unique fixture call ID.
				 * @param {Function} executor Tool executor under test.
				 * @param {object} params Tool request.
				 * @returns {Promise<object>} Tool response.
				 * @throws {Error} Propagates executor failures.
				 */
				const tool = async (executor, params) => {
					const invoke = () => executor(`linux-live-${++calls}`, params, undefined, undefined, ctx);
					return executor === executeAct ? await checkedInput(invoke) : await invoke();
				};

				try {
					await waitFor(async () => (await x11ListenerInodes(display)).length > 0, "Xvfb socket");
					const foreignCandidate = await unusedDisplay();
					const foreign = spawn(
						"/usr/bin/Xvfb",
						[foreignCandidate, "-displayfd", "3", "-screen", "0", "640x480x24", "-nolisten", "tcp", "-ac"],
						{ env, stdio: ["ignore", "ignore", "ignore", "pipe"] },
					);
					processes.push(foreign);
					const foreignDisplay = await xvfbDisplay(foreign);
					assert.equal(foreignDisplay, foreignCandidate);
					let foreignInput = false;
					const refuseForeign = createInputGuard(() =>
						assertDisplayServer(xvfb, foreignDisplay, foreignDisplay, inheritedDisplay),
					);
					await assert.rejects(
						refuseForeign(async () => {
							foreignInput = true;
						}),
						X11FixtureSafetyError,
					);
					assert.equal(foreignInput, false, "foreign display reached input");
					stop(foreign);
					const retainedDebt = await runLiveJournal(env, checkedInput);
					const busLauncher = start("/usr/libexec/at-spi-bus-launcher", ["--launch-immediately", "--a11y=1"], env);
					const windowManager = start("/usr/bin/xfwm4", ["--replace", "--compositor=off"], env);
					processes.push(busLauncher, windowManager);
					// Wait on real service readiness before launching windows, so the root polls below only
					// measure the application, not cold desktop services.
					await waitForDesktopServices(env, [windowManager, busLauncher, xvfb]);

					processes.push(start("/usr/bin/xfce4-appfinder", ["--disable-server"], env));
					const appFinder = await waitForRoot(
						tool,
						executeFind,
						(root) => /application finder/i.test(root.windowTitle) || /appfinder/i.test(root.app),
					);

					const sentinelProcess = start("/usr/bin/xfce4-appfinder", ["--disable-server", "--collapsed"], env);
					processes.push(sentinelProcess);
					const sentinel = await waitForRoot(
						tool,
						executeFind,
						(root) => root.pid === sentinelProcess.pid && root.windowRef !== appFinder.windowRef,
					);
					await waitFor(async () => {
						const roots = await rootsFrom(tool, executeFind);
						return (
							roots.some((root) => root.windowRef === sentinel.windowRef && root.isFocused) &&
							roots.some((root) => root.windowRef === appFinder.windowRef && !root.isFocused)
						);
					}, "sentinel focus");
					await runRestartedHelperRefusal(env, retainedDebt, checkedInput);

					assertRoot(appFinder);
					assertRoot(sentinel);

					const semantic = await tool(executeObserve, {
						root: appFinder.windowRef,
						mode: "semantic",
					});
					let stateId = semantic.details?.capture?.stateId;
					assert(stateId, "semantic observation did not return a stateId");
					assert.equal(semantic.details?.target?.windowTitle, appFinder.windowTitle);
					assert.equal(semantic.details?.helper?.accessibility, true);
					assert.equal(semantic.details?.helper?.protocolVersion, 11);
					assert.equal(semantic.details?.helper?.sessionType, "x11");
					assert.equal(semantic.details?.helper?.backend, "at-spi2+x11");
					assert(
						Number(/\((?:\d+ of )?(\d+) nodes/.exec(semantic.content?.[0]?.text ?? "")?.[1] ?? 0) > 1,
						"semantic observation returned no accessible descendants",
					);

					const visual = await tool(executeObserve, {
						root: appFinder.windowRef,
						mode: "visual",
					});
					stateId = visual.details?.capture?.stateId;
					assert(stateId, "visual observation did not return a stateId");
					assert(
						visual.content.some((item) => item.type === "image"),
						"X11 visual observation returned no image",
					);
					assert(
						(visual.details?.capture?.width ?? 0) > 0 && (visual.details?.capture?.height ?? 0) > 0,
						"X11 visual capture dimensions were empty",
					);
					await assertFocusPreserved(tool, executeFind, appFinder.windowRef, sentinel.windowRef);
					console.log(
						`PASS discovery and background semantic/visual observation (${appFinder.windowRef}, sentinel ${sentinel.windowRef})`,
					);

					const editableSearch = await tool(executeSearchUi, {
						stateId,
						capability: "setValue",
					});
					const editable = editableSearch.details?.matches?.find((match) => match.ref);
					assert(editable?.ref, "Application Finder exposed no editable AT-SPI ref");
					const inspected = await tool(executeInspectUi, {
						stateId,
						ref: editable.ref,
					});
					assert.equal(inspected.details?.target?.canSetValue, true, "editable ref lost canSetValue");

					const beforeText = await tool(executeReadText, {
						stateId,
						ref: editable.ref,
					});
					assert.equal(typeof beforeText.details?.text, "string");
					const token = `Terminal ${Date.now()}`;
					const typed = await tool(executeAct, {
						stateId,
						actions: [{ action: "typeText", ref: editable.ref, text: token }],
						expect: {
							ref: editable.ref,
							value: token,
							timeoutMs: LIVE_EXPECT_TIMEOUT_MS,
						},
					});
					stateId = typed.details?.capture?.stateId;
					assert(stateId, "background typing did not return a successor state");
					assert.equal(typed.details?.execution?.outcome, "worked");
					assertAxOnly(typed.details?.execution);
					const afterText = await tool(executeReadText, {
						stateId,
						ref: editable.ref,
					});
					assert.equal(afterText.details?.text, token);
					await assertFocusPreserved(tool, executeFind, appFinder.windowRef, sentinel.windowRef);
					console.log(`PASS unique-token background type/readback (${stateId}, ax_only/ax, focus preserved)`);

					const exactTerminal = await tool(executeAct, {
						stateId,
						actions: [{ action: "typeText", ref: editable.ref, text: "Terminal" }],
						expect: {
							ref: editable.ref,
							value: "Terminal",
							timeoutMs: LIVE_EXPECT_TIMEOUT_MS,
						},
					});
					stateId = exactTerminal.details?.capture?.stateId;
					assert(stateId, "exact Terminal typing did not return a successor state");
					assertAxOnly(exactTerminal.details?.execution);
					const exactText = await tool(executeReadText, {
						stateId,
						ref: editable.ref,
					});
					assert.equal(exactText.details?.text, "Terminal");
					await assertFocusPreserved(tool, executeFind, appFinder.windowRef, sentinel.windowRef);
					console.log(`PASS exact Terminal background type/readback (${stateId}, ax_only/ax, focus preserved)`);

					const terminalSearch = await tool(executeSearchUi, {
						stateId,
						text: "Terminal",
						capability: "press",
					});
					debug("Terminal result matches", terminalSearch.details?.matches);
					const terminalResult = terminalSearch.details?.matches?.find(
						(match) =>
							match.ref &&
							match.role.toLowerCase() === "table cell" &&
							/^xfce terminal(?:\n|$)/i.test(match.label ?? ""),
					);
					assert(terminalResult?.ref, "Application Finder exposed no actionable Terminal result row");
					const terminalInspection = await tool(executeInspectUi, {
						stateId,
						ref: terminalResult.ref,
					});
					debug("Terminal result inspection", terminalInspection.details?.target);
					assert.equal(terminalInspection.details?.target?.canPress, true, "Terminal result row lost canPress");

					const selected = await tool(executeAct, {
						stateId,
						actions: [{ action: "press", ref: terminalResult.ref }],
					});
					debug("Terminal result execution", selected.details?.execution);
					assertAxOnly(selected.details?.execution);
					stateId = selected.details?.capture?.stateId;
					assert(stateId, "Terminal result activation did not return a successor state");
					await assertFocusPreserved(tool, executeFind, appFinder.windowRef, sentinel.windowRef);
					console.log(
						`PASS activated real Terminal result row ${terminalResult.ref} via ax_only/ax with focus preserved`,
					);
					process.env.PI_COMPUTER_USE_HEADLESS = "0";
					const foregroundLook = await tool(executeObserve, {
						root: appFinder.windowRef,
						mode: "visual",
					});
					stateId = foregroundLook.details?.capture?.stateId;
					assert(stateId, "foreground selection observation did not return a stateId");
					const foregroundSearch = await tool(executeSearchUi, {
						stateId,
						text: "Terminal",
						capability: "press",
					});
					const foregroundResult = foregroundSearch.details?.matches?.find(
						(match) =>
							match.ref &&
							match.role.toLowerCase() === "table cell" &&
							/^xfce terminal(?:\n|$)/i.test(match.label ?? ""),
					);
					assert(foregroundResult?.ref, "Fresh visual state exposed no Xfce Terminal result row");
					const foregroundInspection = await tool(executeInspectUi, {
						stateId,
						ref: foregroundResult.ref,
					});
					const rowRect = foregroundInspection.details?.target?.rect;
					assert(rowRect?.w > 0 && rowRect?.h > 0, "Xfce Terminal row had no grounded click rectangle");
					const foregroundSelected = await tool(executeAct, {
						stateId,
						actions: [
							{
								action: "click",
								x: rowRect.x + rowRect.w / 2,
								y: rowRect.y + rowRect.h / 2,
							},
						],
					});
					debug("foreground row selection", foregroundSelected.details?.execution);
					assertForegroundX11(foregroundSelected.details?.execution);
					stateId = foregroundSelected.details?.capture?.stateId;
					assert(stateId, "foreground row selection did not return a successor state");
					const rootsAfterSelection = await rootsFrom(tool, executeFind);
					assert.equal(
						rootsAfterSelection.find((root) => root.windowRef === appFinder.windowRef)?.isFocused,
						true,
						"foreground row click did not focus Application Finder",
					);
					assert.equal(
						rootsAfterSelection.find((root) => root.windowRef === sentinel.windowRef)?.isFocused,
						false,
						"sentinel retained focus after foreground row click",
					);
					console.log(
						`PASS grounded foreground X11 row selection (${foregroundResult.ref}, hid, outcome ${foregroundSelected.details?.execution?.outcome})`,
					);
					process.env.PI_COMPUTER_USE_HEADLESS = "1";

					const launchSearch = await tool(executeSearchUi, {
						stateId,
						text: "Launch",
						capability: "press",
					});
					debug("Launch matches", launchSearch.details?.matches);
					const launchButton = launchSearch.details?.matches?.find(
						// Toolkit and AT-SPI versions differ on the role name: `push button` or plain `button`.
						(match) => match.ref && /^(?:push )?button$/.test(match.role.toLowerCase()) && match.label === "Launch",
					);
					assert(launchButton?.ref, "Selected Terminal state exposed no exact actionable Launch button");
					const launchInspection = await tool(executeInspectUi, {
						stateId,
						ref: launchButton.ref,
					});
					debug("Launch inspection", launchInspection.details?.target);
					assert.equal(launchInspection.details?.target?.canPress, true, "Launch button lost canPress");

					const rootsBefore = await rootsFrom(tool, executeFind);
					const identities = new Set(rootsBefore.map(rootIdentity));
					const launchStateId = stateId;
					const launched = await tool(executeAct, {
						stateId: launchStateId,
						actions: [{ action: "press", ref: launchButton.ref }],
					});
					debug("Launch execution", launched.details?.execution);
					assertAxOnly(launched.details?.execution);
					assert.equal(
						launched.details?.status,
						"target_closed",
						"root-closing Launch action did not return target_closed",
					);
					assert.equal(launched.details?.baseStateId, launchStateId);
					assert.equal(launched.details?.capture, undefined, "target_closed action fabricated a successor capture");
					assert.equal(launched.details?.lookId, undefined, "target_closed action fabricated a successor outline");
					const closedDelta = (launched.details?.execution?.rootDelta ?? []).find((delta) => delta.change === "closed");
					assert.deepEqual(
						{
							ref: closedDelta?.ref,
							pid: closedDelta?.pid,
							title: closedDelta?.title,
						},
						{
							ref: appFinder.windowRef,
							pid: appFinder.pid,
							title: appFinder.windowTitle,
						},
						"target_closed delta did not identify the exact public source root",
					);
					await assert.rejects(
						tool(executeAct, {
							stateId: launchStateId,
							actions: [{ action: "press", ref: launchButton.ref }],
						}),
						/The current controlled window is no longer available/,
					);
					// Observe the new Terminal root directly rather than guessing how long launch takes.
					debug("roots after launch", await rootsFrom(tool, executeFind));
					const newTerminal = await waitFor(async () => {
						const roots = await rootsFrom(tool, executeFind);
						return roots.find(
							(root) => !identities.has(rootIdentity(root)) && /terminal/i.test(`${root.app} ${root.windowTitle}`),
						);
					}, "Application Finder to launch Terminal");
					assertRoot(newTerminal);
					await waitFor(async () => {
						const roots = await rootsFrom(tool, executeFind);
						return roots.find((root) => rootIdentity(root) === rootIdentity(newTerminal))?.isFocused;
					}, "launched Terminal focus");
					const rootsAfterLaunch = await rootsFrom(tool, executeFind);
					assert.equal(
						rootsAfterLaunch.find((root) => rootIdentity(root) === rootIdentity(newTerminal))?.isFocused,
						true,
						"launched Terminal did not receive application-driven focus",
					);
					assert.equal(
						rootsAfterLaunch.find((root) => root.windowRef === sentinel.windowRef)?.isFocused,
						false,
						"sentinel unexpectedly retained focus after Terminal launch",
					);
					assert.equal(
						rootsAfterLaunch.some((root) => root.windowRef === appFinder.windowRef),
						false,
						"closed Application Finder root remained discoverable after Terminal launch",
					);
					console.log(
						`PASS pressed ${launchButton.ref} via ax_only/ax and observed a new focused Terminal root ${newTerminal.windowRef}`,
					);

					console.log(
						"PASS live Linux X11 discovery, semantic/visual observation, background typing, and focus preservation",
					);
				} finally {
					await shutdownComputerUseSession().catch(() => {});
					for (const child of processes.reverse()) stop(child);
				}
			},
			LIVE_SCENARIO_TIMEOUT_MS,
		);
	},
);

/**
 * Run the production journal and XTEST tests against the fresh server in separate test processes.
 * @param {NodeJS.ProcessEnv} env Isolated desktop environment.
 * @param {Function} checkedInput Guard for physical input batches.
 * @returns {Promise<Buffer>} Retained release-debt record left by `live_x11_journal`.
 * @throws {Error} If compilation, execution or cleanup fails.
 */
async function runLiveJournal(env, checkedInput) {
	const home = makeTestTempDir("pi-cu-live-journal-", onTestFinished);
	const dragHome = makeTestTempDir("pi-cu-live-drag-", onTestFinished);
	try {
		const journalEnv = {
			...env,
			HOME: home,
			CARGO_HOME: process.env.CARGO_HOME ?? path.join(os.homedir(), ".cargo"),
			RUSTUP_HOME: process.env.RUSTUP_HOME ?? path.join(os.homedir(), ".rustup"),
			XDG_SESSION_TYPE: "x11",
			XDG_SESSION_ID: "pi-cu-live-fixture",
			PI_CU_LIVE_JOURNAL: "1",
		};
		const cwd = path.join(process.cwd(), "native/linux/bridge-rs");
		const build = await runCheckCommand("cargo", ["test", "--locked", "--lib", "--no-run", "--message-format=json"], {
			label: "live X11 journal build",
			inheritGroup: true,
			cwd,
			env: journalEnv,
			timeoutMs: 180_000,
		});
		if (build.stderr) process.stderr.write(build.stderr);
		const executable = journalExecutable(build.stdout, env.CARGO_TARGET_DIR);
		assert.equal(journalEnv.DISPLAY, process.env.DISPLAY, "journal DISPLAY differs from the guarded display");
		for (const [testName, testHome] of [
			["x11::tests::live_x11_journal", home],
			["x11::tests::live_x11_drag_and_recovery", dragHome],
		]) {
			const result = await checkedInput(() =>
				runCheckCommand(executable, [testName, "--ignored", "--exact", "--nocapture"], {
					label: `live X11 test ${testName}`,
					inheritGroup: true,
					cwd,
					env: { ...journalEnv, HOME: testHome },
					timeoutMs: 180_000,
				}),
			);
			if (result.stdout) process.stdout.write(result.stdout);
			if (result.stderr) process.stderr.write(result.stderr);
			assert.match(result.stdout, /^running 1 test$/m);
			assert.match(result.stdout, new RegExp(`^test ${testName} \\.\\.\\. ok$`, "m"));
			assert.equal((result.stdout.match(/^test result:/gm) ?? []).length, 1);
			assert.match(result.stdout, /^test result: ok\. 1 passed; 0 failed; 0 ignored; 0 measured; \d+ filtered out;/m);
		}
		return await fs.readFile(path.join(home, ".pi-computer-use-input", "release-debt.json"));
	} finally {
		await fs.rm(home, { recursive: true, force: true });
		await fs.rm(dragHome, { recursive: true, force: true });
	}
}

/**
 * Verify the real `linux-bridge` binary refuses `focusWindow` and exits status 3 while keeping a
 * retained `release-debt.json` intact against the live Xvfb desktop.
 * @param {NodeJS.ProcessEnv} env Isolated desktop environment.
 * @param {Buffer} retainedDebt Bytes written by `live_x11_journal`.
 * @param {Function} checkedInput Guard bracketing physical commands against the owned Xvfb server.
 * @returns {Promise<void>} Completion of the restarted helper refusal check.
 * @throws {Error} If the helper accepts input, exits with the wrong status, or modifies debt.
 */
async function runRestartedHelperRefusal(env, retainedDebt, checkedInput) {
	const helperPath = env.PI_COMPUTER_USE_LINUX_HELPER_PATH;
	assert(helperPath && path.isAbsolute(helperPath), "PI_COMPUTER_USE_LINUX_HELPER_PATH must be absolute");
	const home = makeTestTempDir("pi-cu-restarted-journal-", onTestFinished);
	const journalDir = path.join(home, ".pi-computer-use-input");
	const recordPath = path.join(journalDir, "release-debt.json");
	await fs.mkdir(journalDir, { mode: 0o700 });
	await fs.writeFile(recordPath, retainedDebt, { mode: 0o600 });
	const helper = spawn(helperPath, [], {
		env: { ...env, HOME: home, XDG_SESSION_TYPE: "x11", XDG_SESSION_ID: "pi-cu-live-fixture" },
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stderr = "";
	helper.stderr.setEncoding("utf8");
	helper.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	let buffer = "";
	/** @type {Array<{ resolve: (line: string) => void; reject: (error: Error) => void }>} */
	const waiters = [];
	/** @type {string[]} */
	const queued = [];
	/** @type {Error | undefined} */
	let helperFailure;
	/** @type {Error | undefined} */
	let stdinError;
	/**
	 * Fail every pending reply waiter once the helper errors or exits.
	 * @param {Error} error Terminal helper failure.
	 * @returns {void} All waiters rejected.
	 * @throws {never} Rejection is delivered through stored promises.
	 */
	const failWaiters = (error) => {
		helperFailure ??= error;
		while (waiters.length > 0) waiters.shift()?.reject(helperFailure);
	};
	helper.once("error", (error) => failWaiters(new Error(`restarted helper failed: ${error.message}\n${stderr}`)));
	// Absorb EPIPE on a dying child so `close` supplies the exit status and complete stderr.
	helper.stdin.on("error", (error) => {
		stdinError ??= error;
	});
	const closed = new Promise((resolve) =>
		helper.once("close", (code, signal) => {
			const stdinNote = stdinError ? ` (stdin: ${stdinError.message})` : "";
			failWaiters(new Error(`restarted helper closed early (code ${code}, signal ${signal})${stdinNote}\n${stderr}`));
			resolve({ code, signal });
		}),
	);
	helper.stdout.setEncoding("utf8");
	helper.stdout.on("data", (chunk) => {
		buffer += chunk;
		for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
			const line = buffer.slice(0, index);
			buffer = buffer.slice(index + 1);
			const next = waiters.shift();
			if (next) next.resolve(line);
			else queued.push(line);
		}
	});
	/**
	 * Read the next JSON-lines response from the restarted helper.
	 * @param {string} id Expected response correlation ID.
	 * @returns {Promise<object>} Parsed response envelope.
	 * @throws {Error} On early exit, helper error, timeout, or mismatched ID.
	 */
	const readReply = async (id) => {
		const line =
			queued.shift() ??
			(await (helperFailure
				? Promise.reject(helperFailure)
				: within(
						new Promise((resolve, reject) => waiters.push({ resolve, reject })),
						`restarted helper reply ${id}`,
						LIVE_READINESS_TIMEOUT_MS,
					)));
		const parsed = JSON.parse(line);
		assert.equal(parsed.id, id);
		return parsed;
	};
	/**
	 * Send one framed request to the restarted helper.
	 * @param {string} id Request ID.
	 * @param {string} cmd Command name.
	 * @param {object} args Command arguments.
	 * @returns {void} Request flushed to stdin.
	 * @throws {Error} On closed stdin.
	 */
	const send = (id, cmd, args) => {
		const budgetMs = 15_000;
		const request = {
			protocolVersion: LINUX_HELPER_PROTOCOL_VERSION,
			id,
			cmd,
			args,
			deadlineMs: Date.now() + budgetMs,
			budgetMs,
		};
		helper.stdin.write(`${JSON.stringify(request)}\n`);
	};
	try {
		let listAttempt = 0;
		let root;
		for (const deadline = Date.now() + LIVE_READINESS_TIMEOUT_MS; ; ) {
			if (helperFailure) throw helperFailure;
			const id = `list-${++listAttempt}`;
			send(id, "listRoots", {});
			const listed = await readReply(id);
			assert.equal(listed.ok, true, JSON.stringify(listed));
			root = listed.result?.roots?.find((entry) => Number.isInteger(entry?.windowId));
			if (root) break;
			if (Date.now() >= deadline) {
				throw new Error("Timed out waiting for restarted helper X11-correlated root.");
			}
			await new Promise((resolve) => setTimeout(resolve, LIVE_POLL_INTERVAL_MS));
		}
		const refused = await checkedInput(async () => {
			send("focus", "focusWindow", { rootRef: root.windowRef, policy: "foreground" });
			return await readReply("focus");
		});
		assert.equal(refused.ok, false, JSON.stringify(refused));
		assert.equal(refused.error?.code, "input_unsafe", JSON.stringify(refused));
		assert.match(refused.error?.message ?? "", /Manual recovery required/);
		assert(refused.error?.message?.includes(recordPath), refused.error?.message);
		helper.stdin.end();
		const exited = await within(closed, "restarted helper exit", LIVE_READINESS_TIMEOUT_MS);
		assert.equal(exited.code, 3, stderr);
		assert.match(stderr, /unresolved release journal:/);
		assert.match(stderr, /Manual recovery required/);
		assert.deepEqual(await fs.readFile(recordPath), retainedDebt);
		console.log("PASS restarted linux-bridge refuses focusWindow and exits 3 with retained debt on live Xvfb");
	} finally {
		await stopCheckChild(helper, closed, "restarted helper refusal check");
		await fs.rm(home, { recursive: true, force: true });
	}
}

/**
 * Select the one library test executable Cargo reported in its JSON messages.
 * @param {string} output Cargo JSON lines.
 * @param {string} targetDir Isolated Cargo target directory.
 * @returns {string} Absolute test executable path within the target directory.
 * @throws {Error} If the report is malformed, ambiguous or outside the target directory.
 */
function journalExecutable(output, targetDir) {
	assert(path.isAbsolute(targetDir), "Cargo target directory must be absolute");
	const artifacts = output
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const matches = artifacts.filter(
		(item) =>
			item.reason === "compiler-artifact" &&
			item.target?.name === "linux_bridge" &&
			item.target?.kind?.includes("lib") &&
			item.profile?.test === true &&
			typeof item.executable === "string",
	);
	assert.equal(matches.length, 1, "Cargo must report exactly one library test executable");
	const executable = matches[0].executable;
	const relative = path.relative(targetDir, executable);
	assert(
		path.isAbsolute(executable) &&
			relative !== "" &&
			relative !== ".." &&
			!relative.startsWith(`..${path.sep}`) &&
			!path.isAbsolute(relative),
		"Cargo test executable must be inside the target directory",
	);
	return executable;
}

/**
 * Start an owned live fixture in the outer D-Bus session's cleanup group.
 * @param {string} command Verified executable.
 * @param {string[]} args Executable arguments.
 * @param {NodeJS.ProcessEnv} env Isolated desktop environment.
 * @returns {import('node:child_process').ChildProcess} Spawned fixture.
 * @throws {Error} On invalid spawn arguments; asynchronous errors are recorded for the service report.
 */
function start(command, args, env) {
	const child = spawn(command, args, {
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
	captureOutput(child);
	return child;
}

/**
 * Drain a fixture's piped output, so it never blocks on a full pipe, and keep the tail for a service report.
 * @param {import('node:child_process').ChildProcess} child Owned fixture.
 * @returns {void} Listeners are attached.
 * @throws {never} Spawn errors are recorded, not thrown.
 */
function captureOutput(child) {
	const log = { output: Buffer.alloc(0), spawnError: undefined };
	serviceLogs.set(child, log);
	child.on("error", (error) => {
		log.spawnError = error;
	});
	for (const stream of [child.stdout, child.stderr]) {
		stream?.on("data", (chunk) => {
			log.output = Buffer.concat([log.output, chunk]).subarray(-LIVE_SERVICE_OUTPUT_BYTES);
			if (process.env.PI_CU_LIVE_DEBUG === "1") process.stderr.write(chunk);
		});
	}
}

/**
 * Describe whether each service is running, exited, was signalled or never started, with its latest output.
 * @param {import('node:child_process').ChildProcess[]} services Fixtures passed through `captureOutput`.
 * @returns {string} One entry per service.
 * @throws {TypeError} If a service's output was not captured.
 */
function describeServices(services) {
	return services
		.map((child) => {
			const { output, spawnError } = serviceLogs.get(child);
			let state = "still running";
			if (spawnError) state = `failed to start: ${spawnError.message}`;
			else if (child.signalCode !== null) state = `killed by ${child.signalCode}`;
			else if (child.exitCode !== null) state = `exited with code ${child.exitCode}`;
			const tail = output.toString("utf8").trimEnd() || "(no output)";
			return `${path.basename(child.spawnfile)} (pid ${child.pid}): ${state}\n  ${tail.replaceAll("\n", "\n  ")}`;
		})
		.join("\n");
}

/**
 * Best-effort TERM of a fixture; the outer session enforces group teardown.
 * @param {import('node:child_process').ChildProcess} child Owned leader.
 * @returns {void} Completion of the signal attempt.
 * @throws {never} Already-gone/unavailable groups are ignored during teardown.
 */
function stop(child) {
	if (child.exitCode !== null) return;
	try {
		child.kill("SIGTERM");
	} catch {}
}

/**
 * Select a candidate display; Xvfb must still bind it and publish the same number.
 * @returns {Promise<string>} Candidate display.
 * @throws {Error} If the reserved range is occupied.
 */
async function unusedDisplay() {
	for (let number = 90; number < 120; number += 1) {
		if (!(await displayInUse(number))) return `:${number}`;
	}
	throw new Error("No unused X11 display was available in :90..:119.");
}

/**
 * Read the display allocated by the owned Xvfb process, without consulting inherited DISPLAY.
 * @param {import('node:child_process').ChildProcess} child Owned Xvfb process.
 * @returns {Promise<string>} Server-selected display.
 * @throws {Error} If Xvfb exits, fails, or does not publish a valid display in time.
 */
async function xvfbDisplay(child) {
	return await new Promise((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error("Timed out waiting for owned Xvfb display.")),
			LIVE_READINESS_TIMEOUT_MS,
		);
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("exit", () => {
			clearTimeout(timer);
			reject(new Error("Owned Xvfb exited before publishing its display."));
		});
		child.stdio[3].once("data", (data) => {
			clearTimeout(timer);
			const number = String(data).trim();
			if (!/^\d+$/.test(number)) return reject(new Error("Invalid Xvfb display."));
			resolve(`:${number}`);
		});
	});
}

/**
 * Discover roots through the real find tool.
 * @param {Function} tool Invocation adapter.
 * @param {Function} executeFind Discovery executor.
 * @returns {Promise<object[]>} Current roots, empty when omitted.
 * @throws {Error} Propagates discovery failures.
 */
async function rootsFrom(tool, executeFind) {
	return (await tool(executeFind, {})).details?.windows ?? [];
}

/**
 * Await a discoverable root satisfying the fixture predicate.
 * @param {Function} tool Invocation adapter.
 * @param {Function} executeFind Discovery executor.
 * @param {Function} predicate Root acceptance predicate.
 * @returns {Promise<object>} Matching root.
 * @throws {Error} If readiness expires.
 */
async function waitForRoot(tool, executeFind, predicate) {
	return await waitFor(async () => (await rootsFrom(tool, executeFind)).find(predicate), "accessible root");
}

/**
 * Run a short readiness probe command.
 * @param {string} command Probe executable.
 * @param {string[]} args Probe arguments.
 * @param {NodeJS.ProcessEnv} env Isolated desktop environment.
 * @param {number} deadline Shared service deadline.
 * @returns {Promise<string>} Probe stdout.
 * @throws {Error} If the probe exits non-zero, is missing or times out.
 */
async function probe(command, args, env, deadline) {
	const remaining = deadline - Date.now();
	if (remaining <= 0) throw new Error("Desktop service deadline expired.");
	return (
		await execFileAsync(command, args, { env, timeout: Math.min(remaining, LIVE_PROBE_TIMEOUT_MS), encoding: "utf8" })
	).stdout;
}

/**
 * Block until the window manager, AT-SPI bus and Xfconf service are actually answering.
 * @param {NodeJS.ProcessEnv} env Isolated desktop environment.
 * @param {import('node:child_process').ChildProcess[]} services Started services, reported on failure.
 * @returns {Promise<void>} Readiness of every service.
 * @throws {Error} If a service never becomes ready; the label names it and every service is described.
 */
async function waitForDesktopServices(env, services) {
	try {
		await desktopServicesReady(env);
	} catch (error) {
		throw new Error(`${error.message}\n${describeServices(services)}`, { cause: error });
	}
}

/**
 * Poll the three desktop services under one shared deadline.
 * @param {NodeJS.ProcessEnv} env Isolated desktop environment.
 * @returns {Promise<void>} Readiness of every service.
 * @throws {Error} If a service never becomes ready; the label names it.
 */
async function desktopServicesReady(env) {
	const deadline = Date.now() + LIVE_SERVICE_TIMEOUT_MS;
	const remaining = () => Math.max(0, deadline - Date.now());
	await waitFor(
		async () => {
			const output = await probe("xprop", ["-root", "_NET_SUPPORTING_WM_CHECK"], env, deadline);
			const id = /window id # 0x([0-9a-f]+)/i.exec(output)?.[1];
			return id && Number.parseInt(id, 16) !== 0;
		},
		"window manager (_NET_SUPPORTING_WM_CHECK)",
		remaining(),
	);
	await waitFor(
		async () => {
			const addressReply = await probe(
				"gdbus",
				[
					"call",
					"--session",
					"--dest",
					"org.a11y.Bus",
					"--object-path",
					"/org/a11y/bus",
					"--method",
					"org.a11y.Bus.GetAddress",
				],
				env,
				deadline,
			);
			const address = /^\('([^']+)',\)\s*$/.exec(addressReply)?.[1];
			if (!address) throw new Error("AT-SPI GetAddress returned an invalid address.");
			const reply = await probe(
				"gdbus",
				[
					"call",
					"--address",
					address,
					"--dest",
					"org.freedesktop.DBus",
					"--object-path",
					"/org/freedesktop/DBus",
					"--method",
					"org.freedesktop.DBus.GetId",
				],
				env,
				deadline,
			);
			return /^\('[0-9a-f]+',\)\s*$/i.test(reply);
		},
		"AT-SPI bus round trip",
		remaining(),
	);
	await waitFor(
		async () =>
			/uint32 [12]/.test(
				await probe(
					"gdbus",
					[
						"call",
						"--session",
						"--dest",
						"org.freedesktop.DBus",
						"--object-path",
						"/org/freedesktop/DBus",
						"--method",
						"org.freedesktop.DBus.StartServiceByName",
						"org.xfce.Xfconf",
						"0",
					],
					env,
					deadline,
				),
			),
		"Xfconf service (org.xfce.Xfconf)",
		remaining(),
	);
}

/**
 * Poll actual state, retaining the last probe error for diagnostics.
 * @param {Function} check Asynchronous truthy-readiness predicate.
 * @param {string} label Readiness context.
 * @param {number} [timeoutMs=LIVE_READINESS_TIMEOUT_MS] Maximum wait.
 * @returns {Promise<unknown>} First truthy result.
 * @throws {Error} If readiness never becomes observable.
 */
async function waitFor(check, label, timeoutMs = LIVE_READINESS_TIMEOUT_MS) {
	const deadline = Date.now() + timeoutMs;
	let lastError;
	while (Date.now() < deadline) {
		try {
			const value = await check();
			if (value) return value;
		} catch (error) {
			lastError = error;
		}
		await delay(LIVE_POLL_INTERVAL_MS);
	}
	throw new Error(`Timed out waiting for ${label}.${lastError ? ` Last error: ${lastError.message}` : ""}`);
}

/**
 * Verify the target stayed unfocused and sentinel focused.
 * @param {Function} tool Invocation adapter.
 * @param {Function} executeFind Discovery executor.
 * @param {string} targetRef Background target.
 * @param {string} sentinelRef Foreground sentinel.
 * @returns {Promise<void>} Successful validation.
 * @throws {Error} On discovery or focus assertion failure.
 */
async function assertFocusPreserved(tool, executeFind, targetRef, sentinelRef) {
	const roots = await rootsFrom(tool, executeFind);
	assert.equal(
		roots.find((root) => root.windowRef === targetRef)?.isFocused,
		false,
		"background target unexpectedly gained focus",
	);
	assert.equal(
		roots.find((root) => root.windowRef === sentinelRef)?.isFocused,
		true,
		"sentinel lost focus during background operation",
	);
}

/**
 * Validate public root identity and geometry.
 * @param {object} root Discovered root.
 * @returns {void} Successful validation.
 * @throws {Error} If identity or geometry is incomplete.
 */
function assertRoot(root) {
	assert(root?.windowRef?.startsWith("@r"), "root did not have a public @r ref");
	assert(Number.isFinite(root.pid) && root.pid > 0, "root did not have a PID");
	assert(root.framePoints?.w > 0 && root.framePoints?.h > 0, "root did not have positive geometry");
}

/**
 * Require successful accessibility-only delivery.
 * @param {object} execution Tool execution details.
 * @returns {void} Successful validation.
 * @throws {Error} On delivery, policy or foreground assertion failure.
 */
function assertAxOnly(execution) {
	assert.equal(execution?.outcome, "worked");
	const step = execution?.steps?.[0] ?? execution;
	assert.equal(step?.deliveryPolicy, "ax_only");
	assert.equal(step?.performed?.delivery, "ax");
	assert.notEqual(execution?.escalatedToForeground, true);
}

/**
 * Require guarded foreground X11 delivery.
 * @param {object} execution Tool execution details.
 * @returns {void} Successful validation.
 * @throws {Error} On policy, delivery or grounding failure.
 */
function assertForegroundX11(execution) {
	assert(["unknown", "worked"].includes(execution?.outcome), `unexpected foreground outcome ${execution?.outcome}`);
	const step = execution?.steps?.[0] ?? execution;
	assert.equal(step?.deliveryPolicy, "foreground");
	assert.equal(step?.performed?.delivery, "hid");
	assert.equal(step?.performed?.grounding, "coordinates");
}

/**
 * Build the identity used to distinguish newly launched roots.
 * @param {object} root Discovered root.
 * @returns {string} Process/window identity.
 * @throws {TypeError} If the root is missing.
 */
function rootIdentity(root) {
	return `${root.pid}:${root.windowId ?? root.nativeWindowRef ?? root.windowTitle}`;
}

/**
 * Yield between state probes, never as proof of readiness.
 * @param {number} ms Named polling interval.
 * @returns {Promise<void>} Resolution after the interval.
 * @throws {never} Valid fixture intervals do not reject.
 */
function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
/**
 * Emit optional fixture diagnostics.
 * @param {string} label Diagnostic context.
 * @param {unknown} value JSON-serializable value.
 * @returns {void} Completion of optional logging.
 * @throws {TypeError} If enabled diagnostics are unserializable.
 */
function debug(label, value) {
	if (process.env.PI_CU_LIVE_DEBUG === "1") console.error(`[linux-live] ${label}: ${JSON.stringify(value)}`);
}

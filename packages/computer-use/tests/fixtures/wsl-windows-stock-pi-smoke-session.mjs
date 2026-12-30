// Scenario for opt-in WSL2 -> Windows stock-Pi smoke against `wsl_windows_synthetic_app.exe`
// using `PI_COMPUTER_USE_WSL_HOST=1` and cross-compiled `windows-bridge.exe` over WSL interop.
// Exits 0 on pass, 1 on fail, 77 when Windows interop/desktop prerequisites are unavailable.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { windowsRequestBudgetMs } from "../../src/platform/windows/helper.ts";
import { openBridge, runBridgeOnce, stopOwnScript } from "./wsl-windows-smoke-host.mjs";

const execFileAsync = promisify(execFile);
/** Bound for one stock Pi run; the launcher's session bound is well above it, so this one names a hung case. */
const PI_RUN_TIMEOUT_MS = 5 * 60_000;
const here = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(here, "..", "..");
const bridgeManifest = path.join(packageDir, "native", "windows", "bridge-rs", "Cargo.toml");
const targetReleaseDir = path.join(
	process.env.CARGO_TARGET_DIR ?? path.join(path.dirname(bridgeManifest), "target"),
	"x86_64-pc-windows-gnu",
	"release",
);
const prefix = /** @type {string} */ (process.env.PI_CU_SMOKE_PREFIX);
const home = /** @type {string} */ (process.env.PI_CU_SMOKE_HOME);
/** @param {number} ms Delay. @returns {Promise<void>} Settles after `ms`. */
const delay = (/** @type {number} */ ms) => new Promise((resolve) => setTimeout(resolve, ms));
const within = (/** @type {Promise<unknown>} */ promise, /** @type {number} */ ms) => {
	/** @type {NodeJS.Timeout | undefined} */
	let timer;
	return Promise.race([
		promise,
		new Promise((resolve) => {
			timer = setTimeout(resolve, ms, "timeout");
		}),
	]).finally(() => clearTimeout(timer));
};

if (process.env.PI_CU_WSL_WINDOWS_LIVE !== "1") {
	console.error("NOT RUN: PI_CU_WSL_WINDOWS_LIVE=1 is required");
	process.exit(77);
}

const rustEnv = {
	...process.env,
	PATH: `${path.join(os.homedir(), ".cargo", "bin")}:${path.join(os.homedir(), ".rustup", "toolchains", "stable-x86_64-unknown-linux-gnu", "bin")}:${process.env.PATH ?? ""}`,
};

async function findWindowsTempRoot() {
	const candidates = [
		`/mnt/c/Users/${os.userInfo().username}/AppData/Local/Temp`,
		"/mnt/c/Users/Public",
		"/mnt/c/Windows/Temp",
	];
	for (const candidate of candidates) {
		try {
			await fs.access(candidate, fs.constants.W_OK);
			return candidate;
		} catch {
			// Check next Windows-backed path.
		}
	}
	return undefined;
}

/**
 * @typedef {import("../../src/platform/windows/helper.ts").WindowsSessionDiagnostics} BridgeDiagnostics
 * @typedef {{ windowId?: number; isMinimized?: boolean; rootRef?: string; kind?: string }} BridgeRoot
 * @typedef {{ title?: string; ref?: string; children: OutlineNode[] }} OutlineNode
 * @typedef {{ change?: string; kind?: string; ref?: string }} DeltaItem
 * @typedef {object} DirectReply A helper reply to one of the smoke's direct requests.
 * @property {boolean} [ok]
 * @property {{ code?: string }} [error]
 * @property {{ roots?: BridgeRoot[]; lookId?: string; outline?: OutlineNode; steps?: { error?: { code?: string }; evidence?: unknown }[]; rootDelta?: DeltaItem[] }} [result]
 */

/**
 * @param {string} bridgeExe Staged bridge executable.
 * @returns {Promise<{ interop: string; diagnostics: BridgeDiagnostics } | undefined>} A usable interop socket.
 */
async function resolveWorkingInterop(bridgeExe) {
	const candidates = [
		process.env.WSL_INTEROP,
		"/run/WSL/1_interop",
		...(await fs.readdir("/run/WSL").catch(() => []))
			.filter((name) => name.endsWith("_interop"))
			.map((name) => path.join("/run/WSL", name)),
	].filter((candidate) => candidate !== undefined);
	for (const sock of new Set(candidates)) {
		try {
			const res = await runBridgeOnce(
				bridgeExe,
				{ cmd: "diagnostics", args: {} },
				{ ...process.env, WSL_INTEROP: sock },
			);
			const diag = /** @type {Partial<BridgeDiagnostics> | undefined} */ (res.result);
			if (
				res.ok &&
				diag &&
				typeof diag.session_id === "number" &&
				diag.session_id > 0 &&
				diag.window_station === "WinSta0" &&
				diag.input_desktop === "Default" &&
				Array.isArray(diag.capabilities)
			) {
				return { interop: sock, diagnostics: /** @type {BridgeDiagnostics} */ (diag) };
			}
		} catch {
			// Try next interop socket.
		}
	}
	return undefined;
}

const cases = [];
const pass = (/** @type {string} */ name, detail = "") => {
	cases.push(name);
	console.log(`CASE ${name}: PASS${detail ? ` (${detail})` : ""}`);
};

const winTempRoot = await findWindowsTempRoot();
if (!winTempRoot) {
	console.error("NOT RUN: no writable Windows host temp directory found under /mnt/c");
	process.exit(77);
}

await fs.mkdir(home, { recursive: true, mode: 0o700 });
const winStageDir = await fs.mkdtemp(path.join(winTempRoot, "pi-cu-wsl-win-"));
const bridgeExe = path.join(winStageDir, "windows-bridge.exe");
const fixtureExe = path.join(winStageDir, "wsl_windows_synthetic_app.exe");
// Runs the helper one directory up.
const acceptanceExe = path.join(winStageDir, "examples", "disposable_windows_fixture.exe");
const lockDir = path.join(winStageDir, "shared-input-lease");
/**
 * @typedef {{ windowTitle?: string; windowId: number; blocked?: boolean }} SmokeWindow
 * @typedef {{ delivery?: string; performed?: { delivery?: string } }} SmokeStep
 * @typedef {{ windows?: SmokeWindow[]; capture?: { width: number; height: number }; execution?: { outcome?: string; steps?: SmokeStep[] }; renderedOutline?: string }} SmokeDetails
 * @typedef {{ tool?: string; isError?: boolean; text: string; images: number; details?: SmokeDetails }} SmokeRecord
 */
/** @type {import("node:child_process").ChildProcess[]} */
const owned = [];
/** Windows pids of the fixtures this run started, as each reported its own. */
const ownPids = /** @type {Set<number>} */ (new Set());
/** @type {string | undefined} */
let resolvedInterop;
/** @type {string | undefined} */
let notRunReason;
/** @type {unknown} */
let failure;

try {
	await execFileAsync(
		"cargo",
		[
			"build",
			"--release",
			"--locked",
			"--target",
			"x86_64-pc-windows-gnu",
			"--bin",
			"windows-bridge",
			"--example",
			"wsl_windows_synthetic_app",
			"--example",
			"disposable_windows_fixture",
			"--manifest-path",
			bridgeManifest,
		],
		{ env: rustEnv, maxBuffer: 10 * 1024 * 1024 },
	);
	await fs.copyFile(path.join(targetReleaseDir, "windows-bridge.exe"), bridgeExe);
	await fs.copyFile(path.join(targetReleaseDir, "examples", "wsl_windows_synthetic_app.exe"), fixtureExe);
	await fs.chmod(bridgeExe, 0o700);
	await fs.chmod(fixtureExe, 0o700);
	await fs.mkdir(path.dirname(acceptanceExe));
	await fs.copyFile(path.join(targetReleaseDir, "examples", "disposable_windows_fixture.exe"), acceptanceExe);
	await fs.chmod(acceptanceExe, 0o700);

	const resolved = await resolveWorkingInterop(bridgeExe);
	if (!resolved) {
		notRunReason = "NOT RUN: active Windows Session 1 WinSta0/Default interop unavailable";
	} else {
		const { interop, diagnostics } = resolved;
		resolvedInterop = interop;
		assert.equal(diagnostics.capabilities.includes("effect-time-blocklist-v1"), true);
		assert.equal(diagnostics.capabilities.includes("request-deadline-v1"), true);
		pass(
			"WSL interop diagnostics",
			`session=${diagnostics.session_id} desktop=${diagnostics.window_station}\\${diagnostics.input_desktop} integrity=${diagnostics.integrity_level}`,
		);

		const unapproved = await execFileAsync(fixtureExe, [], {
			env: {
				...rustEnv,
				WSL_INTEROP: interop,
				WSLENV: "PI_CU_WSL_WINDOWS_LIVE:PI_CU_WSL_WINDOWS_TITLE",
				PI_CU_WSL_WINDOWS_LIVE: "0",
			},
		}).then(
			() => ({ code: 0, stderr: "" }),
			(error) => ({ code: error.code, stderr: String(error.stderr ?? "") }),
		);
		assert.equal(unapproved.code, 77, "synthetic Windows fixture must refuse launch without PI_CU_WSL_WINDOWS_LIVE=1");
		assert.match(unapproved.stderr, /PI_CU_WSL_WINDOWS_LIVE=1 is required/);
		pass("fixture refuses unapproved launch", "exited 77 before creating any HWND");

		// The helper's Windows-only acceptance example, which neither Linux nor CI can run.
		const acceptance = await execFileAsync(acceptanceExe, [], {
			env: { ...rustEnv, WSL_INTEROP: interop },
			timeout: 120_000,
		});
		assert.match(acceptance.stdout, /NATIVE_FIXTURE_PASS/);
		pass("disposable fixture example", "native helper acceptance on its own windows");

		const helperSha256 = createHash("sha256")
			.update(await fs.readFile(bridgeExe))
			.digest("hex");
		const installedDir = path.join(prefix, "node_modules", "@nredd", "pi-computer-use");

		const wslEnv = {
			...rustEnv,
			WSL_INTEROP: interop,
			HOME: home,
			PI_OFFLINE: "1",
			PI_CODING_AGENT_DIR: path.join(home, "agent"),
			PI_COMPUTER_USE_HEADLESS: "0",
			PI_COMPUTER_USE_BROWSER_USE: "0",
			PI_COMPUTER_USE_WSL_HOST: "1",
			PI_COMPUTER_USE_WSL_HOST_HELPER: bridgeExe,
			PI_COMPUTER_USE_WSL_HOST_SHA256: helperSha256,
			PI_COMPUTER_USE_WSL_HOST_LOCK: lockDir,
		};

		const launchSyntheticApp = async (/** @type {string | undefined} */ title = undefined) => {
			const child = spawn(fixtureExe, [], {
				cwd: winStageDir,
				env: {
					...wslEnv,
					WSLENV: "PI_CU_WSL_WINDOWS_LIVE:PI_CU_WSL_WINDOWS_TITLE",
					PI_CU_WSL_WINDOWS_LIVE: "1",
					...(title === undefined ? {} : { PI_CU_WSL_WINDOWS_TITLE: title }),
				},
				stdio: ["pipe", "pipe", "pipe"],
			});
			child.stderr?.on("data", (chunk) => process.stderr.write(chunk));
			owned.push(child);
			const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
			/** @returns {Promise<unknown>} The fixture's next JSON line. */
			const nextLine = async () => {
				const next = /** @type {IteratorResult<string> | "timeout"} */ (await within(lines.next(), 15_000));
				if (next === "timeout" || next.done)
					throw new Error(`Synthetic Windows fixture sent no line (exit=${child.exitCode})`);
				return JSON.parse(next.value);
			};
			const ready = /** @type {{ pid: number; hwnd: number }} */ (await nextLine());
			assert(Number.isInteger(ready?.pid) && Number.isInteger(ready?.hwnd), "fixture ready line lacks pid or hwnd");
			ownPids.add(ready.pid);
			await delay(300);
			/** @returns {Promise<{ menu: string[]; entry: string }>} What the fixture itself saw. */
			const state = async () => {
				child.stdin.write("state\n");
				const reply = /** @type {{ menu: string[]; entry: string }} */ (await nextLine());
				assert(Array.isArray(reply?.menu) && typeof reply?.entry === "string", "fixture state line is malformed");
				return reply;
			};
			return { child, state, ...ready };
		};

		const extDir = path.join(prefix, "ext");
		await fs.mkdir(extDir);
		for (const name of ["wsl-windows-stock-pi-smoke-extension.mjs", "wsl-windows-smoke-host.mjs"])
			await fs.copyFile(path.join(here, name), path.join(extDir, name));
		const logPath = path.join(prefix, "tool-log.jsonl");
		const piCli = path.join(prefix, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
		const computerUseEntry = path.join(installedDir, "src", "index.ts");

		const runPi = async (/** @type {string} */ phase, /** @type {NodeJS.ProcessEnv} */ extraEnv = {}) => {
			let piOut = "";
			const targetLog = extraEnv.PI_CU_SMOKE_LOG ?? logPath;
			await fs.writeFile(targetLog, "");
			const child = spawn(
				process.execPath,
				[
					piCli,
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
					path.join(extDir, "wsl-windows-stock-pi-smoke-extension.mjs"),
					"-e",
					computerUseEntry,
					"--provider",
					"synthetic",
					"--model",
					"script",
					"--print",
					"Run the synthetic WSL Windows computer-use script.",
				],
				{
					cwd: prefix,
					stdio: ["ignore", "pipe", "pipe"],
					env: {
						...wslEnv,
						PI_CU_WSL_WIN_PHASE: phase,
						PI_CU_SMOKE_LOG: targetLog,
						PI_CU_SMOKE_OWN_PIDS: JSON.stringify([...ownPids]),
						...extraEnv,
					},
				},
			);
			owned.push(child);
			child.stdout.on("data", (chunk) => {
				piOut += String(chunk);
			});
			child.stderr?.on("data", (chunk) => process.stderr.write(chunk));
			const code = await within(
				new Promise((resolve) => (child.exitCode === null ? child.once("exit", resolve) : resolve(child.exitCode))),
				PI_RUN_TIMEOUT_MS,
			);
			if (code !== 0) {
				child.kill("SIGKILL");
				const ended = code === "timeout" ? `timed out after ${PI_RUN_TIMEOUT_MS / 1000} s` : `exited with ${code}`;
				// The target log holds one line per finished tool call.
				const finished = (await fs.readFile(targetLog, "utf8")).split("\n").filter(Boolean).length;
				throw new Error(`stock Pi (${phase}) ${ended} after ${finished} finished tool calls: ${piOut}`);
			}
			return /** @type {SmokeRecord[]} */ (
				(await fs.readFile(targetLog, "utf8"))
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line))
			);
		};

		const app = await launchSyntheticApp();

		// Keyboard input: root ref, current focus without a ref, and a refusal that posts nothing.
		const keyboardRecords = await runPi("keyboard");
		const keyboardText = () => JSON.stringify(keyboardRecords.map((r) => [r.tool, r.isError, r.text.slice(0, 600)]));
		assert.equal(keyboardRecords.length, 9, `expected 9 keyboard records: ${keyboardText()}`);
		assert.deepEqual(
			keyboardRecords.map((record) => record.isError),
			[false, false, false, false, false, true, false, false, false],
			keyboardText(),
		);
		assert.match(keyboardRecords[3].text, /value="abcdeh"/, keyboardText());
		pass("keyboard on root ref and current focus", "keypress and typeText reached the entry field: abcdeh");
		assert.match(keyboardRecords[5].text, /failed \(target_not_editable\)/, keyboardText());
		// The next change to the entry field holds no refused text.
		await assert.rejects(fs.stat(lockDir), { code: "ENOENT" });
		pass("keyboard refusal keeps the helper", "typeText on a button refused, lease released, next look served");
		assert.match(keyboardRecords[7].text, /value="abcdehfg"/, keyboardText());
		pass("keyboard after click", "ref-less typeText followed the clicked entry field");

		// An open menu-bar drop-down: `keypress` navigates and dismisses it, `typeText` is refused.
		const menuRecords = await runPi("menu");
		const menuState = await app.state();
		const menuText = () =>
			`${JSON.stringify(menuState)} ${JSON.stringify(menuRecords.map((r) => [r.tool, r.isError, r.text.slice(0, 600)]))}`;
		assert.deepEqual(
			menuRecords.map((record) => record.isError),
			[false, false, false, false, true, false, false, false, false, false],
			menuText(),
		);
		assert.match(menuRecords[4].text, /failed \(focus_not_acquired\)/, menuText());
		// `Alt+F` highlighted the first command, `Down` the second, and the two `Escape`s closed the
		// drop-down and left the menu bar without running either command.
		assert.deepEqual(
			menuState.menu,
			["enter", "popup", "select:201", "select:202", "popup-closed", "exit"],
			menuText(),
		);
		assert.equal(menuState.entry, "abcdehfg", menuText());
		pass("keypress on an open menu-bar drop-down", "Down and Escape delivered, menu closed, typeText refused");

		// A context menu opened by a right click is its own `menu` root.
		const contextRecords = await runPi("context");
		const contextState = await app.state();
		const contextText = () =>
			`${JSON.stringify(contextState)} ${JSON.stringify(contextRecords.map((r) => [r.tool, r.isError, r.text.slice(0, 600)]))}`;
		assert.equal(contextRecords.length, 19, `expected 19 context records: ${contextText()}`);
		assert.deepEqual(
			contextRecords.flatMap((record, index) => (record.isError ? [index] : [])),
			[6],
			contextText(),
		);
		assert.match(contextRecords[6].text, /failed \(focus_not_acquired\)/, contextText());
		for (const index of [4, 12]) assert.match(contextRecords[index].text, /"Alpha"[\s\S]*"Beta"/, contextText());
		// `Down`+`Enter` chose Alpha, a ref press chose Beta, and `Escape` chose nothing.
		const opened = ["enter", "popup"];
		const closed = ["popup-closed", "exit"];
		assert.deepEqual(
			contextState.menu.slice(menuState.menu.length),
			[
				...opened,
				"select:301",
				...closed,
				"command:301",
				...opened,
				"select:302",
				...closed,
				"command:302",
				...opened,
				...closed,
			],
			contextText(),
		);
		assert.equal(contextState.entry, "abcdehfg", contextText());
		pass("context menu", "items observed, chosen by keyboard and by ref, dismissed, typeText refused");
		// The right click's result named the menu by the ref the next `observe_ui` read it through.
		const newMenu = /^New root: menu\b[^\n]*\((@r\d+)\)$/m.exec(contextRecords[2].text);
		assert(newMenu, contextText());
		assert.match(contextRecords[4].text, /"Alpha"[\s\S]*"Beta"/, contextText());
		pass("new root ref", `'${newMenu[0]}' accepted by observe_ui`);

		app.child.stdin.write("replaceable\n");
		await delay(500);
		const replacedRecords = await runPi("replaced");
		const replacedText = () => JSON.stringify(replacedRecords.map((r) => [r.tool, r.isError, r.text.slice(0, 600)]));
		assert.deepEqual(
			replacedRecords.map((record) => record.isError),
			[false, false, false, false, false],
			replacedText(),
		);
		const replaced = /** @type {{ cause?: string }} */ (replacedRecords[3].details);
		assert.equal(replaced.cause, "replaced", replacedText());
		const successorRef =
			/It was replaced by window "Pi CU Successor" \((@r\d+)\)\./.exec(replacedRecords[3].text)?.[1] ?? "";
		assert.match(successorRef, /^@r\d+$/, replacedText());
		assert.ok(replacedRecords[3].text.includes(`Call observe_ui on ${successorRef} to continue.`), replacedText());
		assert.match(replacedRecords[4].text, /Pi CU Successor/, replacedText());
		pass(
			"replaced root",
			`cause=${replaced.cause}, successor ${successorRef} accepted by observe_ui: ${replacedRecords[3].text.split("\n")[0]}`,
		);

		// Current focus outside the observed window: ref-less keyboard input is refused.
		const other = await launchSyntheticApp("Pi CU Other Window");
		const outsideRecords = await runPi("outside");
		const outsideText = () => JSON.stringify(outsideRecords.map((r) => [r.tool, r.isError, r.text.slice(0, 600)]));
		assert.deepEqual(
			outsideRecords.map((record) => record.isError),
			[false, false, false, false, true, false, false, true, false, false],
			outsideText(),
		);
		// Both refusals came from the helper, not from a consumed state.
		for (const index of [4, 7])
			assert.match(outsideRecords[index].text, /failed \(focus_not_acquired\)/, outsideText());
		// The entry field still holds exactly what the earlier cases typed: neither `qq` nor `q` arrived.
		assert.match(outsideRecords[9].text, /abcdehfg(?!q)/, outsideText());
		// An owned popup of the window takes a click; another process's popup over it does not.
		const popupClicks = async (/** @type {typeof app} */ owner, /** @type {string} */ command) => {
			owner.child.stdin.write(`${command}\n`);
			await delay(300);
			const records = await runPi("popup");
			const clicks = (await app.state()).menu.filter((event) => event === "popup-click").length;
			const foreignClicks = (await other.state()).menu.filter((event) => event === "popup-click").length;
			owner.child.stdin.write("popup-close\n");
			await delay(300);
			assert.equal(records.length, 3, `expected 3 popup records: ${JSON.stringify(records)}`);
			assert.equal(records[1].isError, false, records[1].text);
			return { act: records[2], clicks, foreignClicks };
		};
		const own = await popupClicks(app, "popup");
		assert.equal(own.act.isError, false, own.act.text);
		assert.equal(own.clicks, 1, own.act.text);
		const foreign = await popupClicks(other, `popup ${app.hwnd}`);
		assert.equal(foreign.act.isError, true, foreign.act.text);
		assert.match(foreign.act.text, /occluded_target/);
		assert.deepEqual([foreign.clicks, foreign.foreignClicks], [1, 0], foreign.act.text);
		pass("owned popup", "own popup clicked, another process's popup over the window refused");
		// Clicks pass through a click-through popup, as through a tooltip: the window beneath takes them.
		const windowClicks = async () => (await app.state()).menu.filter((event) => event === "window-click").length;
		for (const [owner, command, expected] of /** @type {const} */ ([
			[app, "popup-through", 1],
			[other, `popup-through ${app.hwnd}`, 2],
		])) {
			const through = await popupClicks(owner, command);
			assert.equal(through.act.isError, false, through.act.text);
			assert.deepEqual(
				[await windowClicks(), through.clicks, through.foreignClicks],
				[expected, 1, 0],
				through.act.text,
			);
		}
		pass("click-through popup", "the window beneath took the click, under its own and another process's popup");
		other.child.stdin.end("close\n");
		pass(
			"keyboard outside the observed window",
			"ref-less typeText and keypress refused while another window has focus",
		);

		// 1-4: discovery, screenshot, unread label read_text, UIA setText+press, HID coordinate click fallback.
		const mainRecords = await runPi("main");
		const summary = mainRecords.map((r, i) => ({
			i,
			tool: r.tool,
			isError: r.isError,
			text: r.text.slice(0, 180),
		}));
		const failedMain = mainRecords.find((record) => record.isError);
		assert(!failedMain, `main tool error: ${failedMain?.text}\nsummary=${JSON.stringify(summary)}`);
		assert.equal(
			mainRecords.length,
			7,
			`expected 7 main records, got ${mainRecords.length}: ${JSON.stringify(summary)}`,
		);
		const [findRec, visualRec, readRec, setPressRec, afterApplyRec, clickRec, afterClickRec] = mainRecords;
		const foundWin = findRec.details?.windows?.find(
			(/** @type {SmokeWindow} */ w) => w.windowTitle === "Pi WSL Windows Synthetic App",
		);
		assert(foundWin && foundWin.windowId > 0, "Windows synthetic fixture must be discovered");
		assert.equal(foundWin.blocked, false);
		const visualCapture = visualRec.details?.capture;
		assert(visualRec.images > 0, "visual observe_ui must return screenshot");
		assert(visualCapture && visualCapture.width > 0 && visualCapture.height > 0);
		const visualOutline = visualRec.details?.renderedOutline ?? "";
		assert.match(visualOutline, /text\/Static "Synthetic entry"/);
		assert.doesNotMatch(visualOutline, /\[protected\]/);
		assert.match(readRec.text, /Unread message complete synthetic label/);
		pass(
			"discovery, capture, and unread label",
			`hwnd=${foundWin.windowId}, ${visualCapture.width}x${visualCapture.height}`,
		);

		assert.equal(setPressRec.details?.execution?.outcome, "worked");
		assert.equal(setPressRec.details?.execution?.steps?.[0]?.delivery, "ax");
		assert.equal(setPressRec.details?.execution?.steps?.[1]?.delivery, "ax");
		assert.match(afterApplyRec.details?.renderedOutline ?? "", /Applied: wsl windows text/);
		pass("UIA setText and button press", "Applied: wsl windows text");

		const clickStep = clickRec.details?.execution?.steps?.[0];
		assert.equal(
			clickStep?.performed?.delivery,
			"hid",
			`non-invokable click must use hid fallback: ${JSON.stringify(clickStep)}`,
		);
		assert.match(afterClickRec.details?.renderedOutline ?? "", /Clicked: 1/);
		pass("pattern-with-coordinate HID fallback", "non-invokable control delivered via hid -> Clicked: 1");

		// A provider slower than the request deadline, driven over the wire so the client's timeout is the smoke's
		// own: the helper refuses at the `budgetMs` the client derives from it. The delay is past that budget and
		// short of UIA's 500 ms call timeout.
		const clientMs = 1_700;
		const budgetMs = windowsRequestBudgetMs(clientMs);
		const delayMs = 300;
		const bridge = openBridge(bridgeExe, { ...process.env, WSL_INTEROP: interop });
		try {
			const ask = async (
				/** @type {string} */ cmd,
				/** @type {Record<string, unknown>} */ args,
				/** @type {number} */ budget = 8_000,
			) => {
				const started = Date.now();
				const reply = /** @type {DirectReply} */ (
					await bridge.request({ cmd, args: { ...args, blockedApps: ["blocked-fixture.exe"] }, budgetMs: budget })
				);
				return { reply, ms: Date.now() - started };
			};
			const appRoots = async () => (await ask("listRoots", { pid: app.pid })).reply.result?.roots ?? [];
			const rootRef = (await appRoots()).find((root) => root.windowId === app.hwnd)?.rootRef;
			const clickSlow = async () => {
				const { reply } = await ask("look", { rootRef, windowId: app.hwnd });
				assert.equal(reply.ok, true, JSON.stringify(reply.error));
				/** @type {(node: OutlineNode) => string | undefined} */
				const find = (node) =>
					node.title === "Slow provider control" ? node.ref : node.children.map(find).find(Boolean);
				const outline = reply.result?.outline;
				const ref = outline && find(outline);
				assert(ref, "the slow control must be in the outline");
				return {
					lookId: reply.result?.lookId,
					pid: app.pid,
					action: "click",
					policy: "foreground",
					target: { ref },
					params: {},
				};
			};
			const slowClicks = async () => (await app.state()).menu.filter((event) => event === "slow-click").length;

			const act = await clickSlow();
			app.child.stdin.write(`slow ${delayMs}\n`);
			// The fixture answers in order, so the delay holds from here.
			await app.state();
			const refused = await ask("act", act, budgetMs);
			assert.equal(refused.reply.error?.code, "input_deadline_expired", JSON.stringify(refused.reply));
			assert(refused.ms >= delayMs && refused.ms < clientMs, `act replied after ${refused.ms} ms`);
			const batch = await ask("actBatch", { actions: [act] }, budgetMs);
			const step = batch.reply.result?.steps?.[0];
			assert.equal(step?.error?.code, "input_deadline_expired", JSON.stringify(batch.reply));
			assert.equal(step.evidence, undefined, JSON.stringify(step));
			assert(batch.ms < clientMs, `actBatch replied after ${batch.ms} ms`);
			app.child.stdin.write("slow 0\n");
			await app.state();
			// A look already past its deadline is refused, not answered with an empty outline.
			const late = await ask("look", { rootRef, windowId: app.hwnd, includeImage: false }, 0);
			assert.equal(late.reply.error?.code, "input_deadline_expired", JSON.stringify(late.reply));
			// A call that outlasts UIA's 500 ms timeout fails on its own: past the deadline that reads as the
			// deadline refusal, with time left as `internal_error`. Each row is the provider's delay, the helper's
			// budget and the code; the call fails after about 1.7 s at 400 ms and 2.3 s at 1000 ms.
			const timedOut = [];
			for (const [slowMs, slowBudgetMs, code] of /** @type {const} */ ([
				[400, 1_000, "input_deadline_expired"],
				[1_000, 1_500, "input_deadline_expired"],
				[1_000, 4_000, "internal_error"],
			])) {
				const slowAct = await clickSlow();
				app.child.stdin.write(`slow ${slowMs}\n`);
				await app.state();
				const failed = await ask("act", slowAct, slowBudgetMs);
				app.child.stdin.write("slow 0\n");
				await app.state();
				const shown = `${slowMs}/${slowBudgetMs} after ${failed.ms} ms: ${JSON.stringify(failed.reply)}`;
				assert.equal(failed.reply.error?.code, code, shown);
				// The client's timeout is 1.5 s past the budget, so it gets this reply.
				assert(failed.ms < slowBudgetMs + 1_500, shown);
				timedOut.push(`${slowMs}/${slowBudgetMs} ${code} in ${failed.ms} ms`);
			}
			assert.equal(await slowClicks(), 0, "a refused act must deliver nothing");
			// The same helper keeps serving: it looks again and the click lands.
			const served = await ask("act", await clickSlow());
			assert.equal(served.reply.ok, true, JSON.stringify(served.reply.error));
			assert.equal(await slowClicks(), 1, JSON.stringify(served.reply));
			pass(
				"slow provider deadline",
				`act refused in ${refused.ms} ms, actBatch in ${batch.ms} ms, of a ${clientMs} ms client timeout; delay/budget ${timedOut.join(", ")}; nothing delivered`,
			);

			// A right click opens the context menu as a new root, and `Escape` closes it.
			const delta = (/** @type {DirectReply} */ reply, /** @type {string} */ change) =>
				reply.result?.rootDelta?.find((item) => item.change === change && item.kind === "menu");
			const opened = await ask("act", { ...(await clickSlow()), params: { button: "right" } });
			const appeared = delta(opened.reply, "appeared");
			assert(appeared, JSON.stringify(opened.reply));
			const menu = (await appRoots()).find((root) => root.kind === "menu");
			assert.equal(appeared.ref, menu?.rootRef, JSON.stringify(opened.reply));
			// The keys go to the window's current focus, which the open menu takes.
			const { lookId, pid } = await clickSlow();
			const escaped = await ask("act", {
				lookId,
				pid,
				action: "keypress",
				policy: "foreground",
				target: { x: 0, y: 0 },
				params: { keys: ["Escape"], preserveFocus: true },
			});
			assert.equal(delta(escaped.reply, "closed")?.ref, appeared.ref, JSON.stringify(escaped.reply));
			pass("root delta refs", `menu ${appeared.ref} appeared and closed under its listRoots ref`);
		} finally {
			bridge.close();
		}

		// 5: minimize + restore capture freshness via stock Pi observe_ui.
		app.child.stdin.write("minimize\n");
		let minimized = false;
		for (let attempt = 0; attempt < 20; attempt++) {
			const listed = await runBridgeOnce(
				bridgeExe,
				{ cmd: "listRoots", args: { pid: app.pid } },
				{ ...process.env, WSL_INTEROP: interop },
			);
			const roots = Array.isArray(listed?.result?.roots) ? /** @type {BridgeRoot[]} */ (listed.result.roots) : [];
			if (roots.some((root) => root.windowId === app.hwnd && root.isMinimized)) {
				minimized = true;
				break;
			}
			await delay(50);
		}
		assert.equal(minimized, true, "fixture must minimize before restore verification");
		const restoreRecords = await runPi("restore");
		const failedRestore = restoreRecords.find((record) => record.isError);
		assert(!failedRestore, `restore tool error: ${failedRestore?.text}`);
		const restoreObserve = restoreRecords[1];
		const restoreCapture = restoreObserve.details?.capture;
		assert(restoreObserve.images > 0 && restoreCapture && restoreCapture.width > 0);
		pass("minimize restore capture", "minimized window restored and captured");

		// 6: blocked_apps refusal.
		const blockedRecords = await runPi("blocked", { PI_COMPUTER_USE_BLOCKED_APPS: "wsl_windows_synthetic_app.exe" });
		assert.equal(
			blockedRecords[0].details?.windows?.find((/** @type {SmokeWindow} */ w) => w.windowId === app.hwnd)?.blocked,
			true,
		);
		assert.equal(blockedRecords[1].isError, true);
		assert.match(blockedRecords[1].text, /app_blocked/);
		pass("blocked-app guard", "wsl_windows_synthetic_app.exe refused with app_blocked");

		// 7: multi-session shared lease queueing + retained-lease refusal across real Pi processes.
		const logA = path.join(prefix, "tool-log-a.jsonl");
		const logB = path.join(prefix, "tool-log-b.jsonl");
		const [recordsA, recordsB] = await Promise.all([
			runPi("concurrent", { PI_CU_SMOKE_LOG: logA }),
			runPi("concurrent", { PI_CU_SMOKE_LOG: logB }),
		]);
		assert.equal(
			recordsA.some((record) => record.isError),
			false,
			`session A failed: ${JSON.stringify(recordsA)}`,
		);
		assert.equal(
			recordsB.some((record) => record.isError),
			false,
			`session B failed: ${JSON.stringify(recordsB)}`,
		);
		assert.equal(recordsA.length, 3, `expected 3 concurrent records for A, got ${JSON.stringify(recordsA)}`);
		assert.equal(recordsB.length, 3, `expected 3 concurrent records for B, got ${JSON.stringify(recordsB)}`);
		assert.match(recordsA[2].text, /Clicked: 1|Unread message complete synthetic label/);
		assert.match(recordsB[2].text, /Clicked: 1|Unread message complete synthetic label/);
		await assert.rejects(fs.stat(lockDir), { code: "ENOENT" });

		await fs.mkdir(lockDir, { mode: 0o700 });
		const retainedRecords = await runPi("retained-lease");
		assert.equal(retainedRecords[0].isError, true);
		assert.match(retainedRecords[0].text, /aborted|lease retained|timed out/i);
		assert.equal((await fs.stat(lockDir)).isDirectory(), true, "retained lease must never be stolen");
		await fs.rmdir(lockDir);
		pass("multi-session lease queueing", "concurrent Pi sessions serialized and retained lease preserved");

		// 8: clean synthetic fixture shutdown.
		app.child.stdin.write("close\n");
		app.child.stdin.end();
		const closeCode = await within(
			new Promise((resolve) =>
				app.child.exitCode === null ? app.child.once("exit", resolve) : resolve(app.child.exitCode),
			),
			5_000,
		);
		assert.equal(closeCode, 0, `fixture close exit=${closeCode}`);
		pass("cleanup", "fixture exited cleanly and staging dir scheduled for removal");
	}
} catch (error) {
	failure = error;
} finally {
	for (const child of owned) {
		if (child.exitCode === null) child.kill("SIGKILL");
	}
	// Killing a WSL proxy does not prove its Windows process stopped. Stop what runs from this
	// run's own staging directory, and nothing else on the host.
	try {
		const env = { ...process.env, WSL_INTEROP: resolvedInterop ?? process.env.WSL_INTEROP ?? "/run/WSL/1_interop" };
		const windowsStageDir = (await execFileAsync("wslpath", ["-w", winStageDir], { env })).stdout.trim();
		const { stdout } = await execFileAsync(
			"/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
			["-NoProfile", "-NonInteractive", "-Command", stopOwnScript(windowsStageDir)],
			{ env, timeout: 30_000 },
		);
		const stopped = stdout.split(/\r?\n/).filter(Boolean);
		console.log(`stopped own Windows processes: ${stopped.join(", ") || "none left running"}`);
		assert.doesNotMatch(stdout, /left/, "a process this run started is still running");
	} catch (error) {
		console.error(`could not stop own Windows processes: ${error instanceof Error ? error.message : error}`);
		failure ??= error;
	}
	// Windows locks a running image, so a surviving process makes this fail visibly.
	try {
		await fs.rm(winStageDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	} catch (error) {
		console.error(`cleanup failed, retained ${winStageDir}: ${error instanceof Error ? error.message : error}`);
		failure ??= error;
	}
}

if (notRunReason) {
	console.error(notRunReason);
	process.exit(77);
}

if (failure) {
	console.error(`FAILED: ${failure instanceof Error ? failure.stack : String(failure)}`);
	process.exitCode = 1;
}

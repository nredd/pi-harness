// `src/index.ts` registration, `/computer-use` status and lifecycle hooks against a recording ExtensionAPI (nredd/pi-harness#703, Refs #645).
// The host platform is a seam (`process.platform` is redefined per case) so the darwin-only arms run on every OS.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, onTestFinished, test, vi } from "vitest";
import * as bridge from "../src/bridge.ts";
import { defaultBlockedApps } from "../src/config.ts";
import extension, { COMPUTER_USE_TOOLS, DESKTOP_TOOLS, shutdownWarner } from "../src/index.ts";
import { wslProbe } from "../src/platform/linux/wsl.ts";

vi.mock("../src/bridge.ts", async (importOriginal) => ({
	...(await importOriginal()),
	ensureComputerUseSetup: vi.fn(async () => undefined),
	reconstructStateFromBranch: vi.fn(),
	setComputerUseActivity: vi.fn(async () => undefined),
	shutdownComputerUseSession: vi.fn(async () => undefined),
}));

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const setPlatform = (value) => Object.defineProperty(process, "platform", { ...realPlatform, value });

const ENV_KEYS = Object.keys(process.env).filter((key) => key.startsWith("PI_COMPUTER_USE_"));
let savedEnv;
let savedAgentDir;
let root;

/** Tool names in `registerTool` CALL order: the recording map would hide a duplicate registration. */
const registeredNames = (pi) => pi.pi.registerTool.mock.calls.map(([tool]) => tool.name);

/** A context that records `ui.notify`; `cwd` is the temp project directory. */
function fakeCtx(over = {}) {
	const notes = [];
	return {
		cwd: path.join(root, "project"),
		hasUI: true,
		ui: { notify: (message, level) => notes.push({ message, level }) },
		notes,
		...over,
	};
}

const writeProjectConfig = (value) => {
	mkdirSync(path.join(root, "project", ".pi"), { recursive: true });
	writeFileSync(
		path.join(root, "project", ".pi", "computer-use.json"),
		typeof value === "string" ? value : JSON.stringify(value),
	);
};
const writeUserConfig = (value) => {
	mkdirSync(path.join(root, "agent", "extensions"), { recursive: true });
	writeFileSync(path.join(root, "agent", "extensions", "pi-computer-use.json"), JSON.stringify(value));
};

beforeEach(() => {
	savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
	for (const key of ENV_KEYS) delete process.env[key];
	savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	root = makeTestTempDir("cu-ext-", onTestFinished);
	mkdirSync(path.join(root, "project"), { recursive: true });
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	vi.clearAllMocks();
	// `clearAllMocks` keeps implementations: re-apply the defaults so a `mockRejectedValue` cannot leak into the next test.
	for (const name of ["ensureComputerUseSetup", "setComputerUseActivity", "shutdownComputerUseSession"])
		bridge[name].mockReset().mockResolvedValue(undefined);
	bridge.reconstructStateFromBranch.mockReset();
});

afterEach(() => {
	Object.defineProperty(process, "platform", realPlatform);
	for (const key of Object.keys(process.env)) if (key.startsWith("PI_COMPUTER_USE_")) delete process.env[key];
	for (const [key, value] of Object.entries(savedEnv)) if (value !== undefined) process.env[key] = value;
	if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
});

describe("registration", () => {
	test("non-darwin hosts register only the app and browser tools", () => {
		setPlatform("linux");
		const pi = createRecordingPi();
		extension(pi.pi);
		assert.deepEqual(
			registeredNames(pi),
			COMPUTER_USE_TOOLS.map((tool) => tool.name),
		);
		assert.equal(pi.pi.registerTool.mock.calls.length, 11);
		assert.ok([...pi.commands.keys()].includes("computer-use"));
		assert.deepEqual([...pi.handlers.keys()].sort(), [
			"agent_end",
			"session_shutdown",
			"session_start",
			"tool_execution_start",
		]);
	});

	test("darwin additionally registers the desktop tools", () => {
		setPlatform("darwin");
		const pi = createRecordingPi();
		extension(pi.pi);
		assert.deepEqual(registeredNames(pi).slice(-2), ["desktop_screenshot", "desktop_input"]);
		assert.deepEqual(
			DESKTOP_TOOLS.map((tool) => tool.name),
			["desktop_screenshot", "desktop_input"],
		);
		assert.equal(pi.pi.registerTool.mock.calls.length, 13);
		for (const tool of pi.tools.values()) assert.equal(tool.parameters.type, "object", `${tool.name} root schema`);
	});

	test("every registered tool declares explicit readOnlyHint annotations", () => {
		setPlatform("darwin");
		const pi = createRecordingPi();
		extension(pi.pi);
		const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
		const mutating = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
		const browserNav = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
		const screenshot = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
		const expected = {
			find_roots: readOnly,
			observe_ui: readOnly,
			search_ui: readOnly,
			expand_ui: readOnly,
			inspect_ui: readOnly,
			read_text: readOnly,
			wait_for: readOnly,
			act_ui: mutating,
			launch_browser: browserNav,
			navigate_browser: browserNav,
			evaluate_browser: mutating,
			desktop_screenshot: screenshot,
			desktop_input: mutating,
		};
		assert.deepEqual([...pi.tools.keys()].sort(), Object.keys(expected).sort());
		for (const [name, tool] of pi.tools) {
			assert.deepEqual(tool.annotations, expected[name], `${name} annotations`);
		}
	});
});

describe("/computer-use", () => {
	const run = async (ctx = fakeCtx()) => {
		const pi = createRecordingPi();
		extension(pi.pi);
		await pi.commands.get("computer-use").handler("", ctx);
		assert.equal(ctx.notes.length, 1);
		assert.equal(ctx.notes[0].level, "info");
		return ctx.notes[0].message;
	};

	test.each([
		[
			"darwin",
			[`blocked_apps: ${defaultBlockedApps("macos").join(", ")} (system authentication agents are always blocked)`],
		],
		[
			"win32",
			[`blocked_apps: ${defaultBlockedApps("windows").join(", ")} (system authentication agents are always blocked)`],
		],
		[
			"linux",
			[`blocked_apps: ${defaultBlockedApps("linux").join(", ")} (system authentication agents are always blocked)`],
		],
	])("%s: default status reports the host's blocklist enforcement", async (platform, blocklistStatus) => {
		setPlatform(platform);
		const text = await run();
		assert.equal(
			text,
			[
				"pi-computer-use configuration",
				"browser_use: enabled",
				"managed_browser: chrome",
				"headless: disabled",
				"cursor_overlay: enabled",
				"activity_glow: disabled",
				...(platform === "darwin" ? ["helper build: not checked"] : []),
				...blocklistStatus,
				"",
				"Sources:",
				`- ${path.join(root, "agent", "extensions", "pi-computer-use.json")}: not found`,
				`- ${path.join(root, "project", ".pi", "computer-use.json")}: not found`,
				"- env overrides: none",
			].join("\n"),
		);
	});

	test("user file flips every flag, empties the blocklist and the env override is listed", async () => {
		setPlatform("darwin");
		writeUserConfig({
			computer_use: {
				browser_use: "off",
				headless: "on",
				cursor_overlay: 0,
				activity_glow: "enabled",
				managed_browser: "helium",
				blocked_apps: [],
			},
		});
		process.env.PI_COMPUTER_USE_BROWSER_USE = "1";
		const text = await run();
		assert.match(text, /^browser_use: enabled$/m, "env wins over the user file");
		assert.match(text, /^managed_browser: helium$/m);
		assert.match(text, /^headless: enabled$/m);
		assert.match(text, /^cursor_overlay: disabled$/m);
		assert.match(text, /^activity_glow: enabled$/m);
		assert.match(text, /^blocked_apps: \(none\) \(system authentication agents/m);
		assert.match(text, /pi-computer-use\.json: loaded$/m);
		assert.match(text, /^- env overrides: browser_use$/m);
	});

	test("a disabled browser_use is reported", async () => {
		writeUserConfig({ browser_use: false });
		assert.match(await run(), /^browser_use: disabled$/m);
	});

	test("Linux status preserves blocklist padding warning", async () => {
		setPlatform("linux");
		writeUserConfig({ blocked_apps: ["keepassxc "] });
		assert.match(await run(), /^blocked_apps warning: .*preserves whitespace.*remove unintended padding$/m);
	});

	test("Linux status reports wsl_host when configured on WSL", async () => {
		setPlatform("linux");
		const savedProbe = { ...wslProbe };
		const helper = "/mnt/c/Fixture/windows-bridge.exe";
		writeUserConfig({
			wsl_host: {
				enabled: true,
				helper,
				sha256: "a".repeat(64),
				lock: "/mnt/c/Fixture/shared-input-lease",
			},
		});
		Object.assign(wslProbe, {
			env: () => ({ PI_CODING_AGENT_DIR: path.join(root, "agent"), WSL_DISTRO_NAME: "Synthetic" }),
			hasInteropEntry: () => false,
			procVersion: () => "Linux",
		});
		try {
			assert.match(await run(), /^wsl_host: enabled \(\/mnt\/c\/Fixture\/windows-bridge\.exe\)$/m);
			writeUserConfig({
				wsl_host: { enabled: true, helper: "/tmp/bad.exe", sha256: "a".repeat(64), lock: "/mnt/c/l" },
			});
			assert.match(await run(), /^wsl_host: error: invalid WSL host helper path$/m);
		} finally {
			Object.assign(wslProbe, savedProbe);
		}
	});

	test("rejected blocked_apps and an unreadable project file are reported", async () => {
		writeUserConfig({ blocked_apps: "com.example.vault" });
		writeProjectConfig("{ not json");
		const text = await run();
		assert.match(
			text,
			/^blocked_apps error: .*pi-computer-use\.json: blocked_apps must be an array of app id strings; keeping the current list$/m,
		);
		assert.match(text, /computer-use\.json: error: .+$/m);
		assert.match(
			text,
			new RegExp(`^blocked_apps: ${defaultBlockedApps()[0].replaceAll(".", "\\.")}`, "m"),
			"defaults stay in force",
		);
	});
});

describe("session_start", () => {
	test.each([true, false])("warns about Linux padding with UI %s", async (hasUI) => {
		setPlatform("linux");
		writeUserConfig({ blocked_apps: ["keepassxc "] });
		const pi = createRecordingPi();
		extension(pi.pi);
		const ctx = fakeCtx({ hasUI });
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			await pi.handlers.get("session_start")[0]({ reason: "startup" }, ctx);
			if (hasUI) {
				assert.match(ctx.notes[0].message, /blocked_apps warning: .*preserves whitespace/);
				assert.equal(stderr.mock.calls.length, 0);
			} else {
				assert.equal(stderr.mock.calls.length, 1);
				assert.match(stderr.mock.calls[0][0], /^pi-computer-use: blocked_apps warning: .*preserves whitespace.*\n$/);
			}
		} finally {
			stderr.mockRestore();
		}
	});

	test("headless of a UI-less session loads config and restores state without setup", async () => {
		writeProjectConfig({ headless: true });
		const pi = createRecordingPi();
		extension(pi.pi);
		const ctx = fakeCtx({ hasUI: false });
		await pi.handlers.get("session_start")[0]({}, ctx);
		assert.deepEqual(bridge.reconstructStateFromBranch.mock.calls, [[ctx]]);
		assert.equal(bridge.ensureComputerUseSetup.mock.calls.length, 0);
		await pi.commands.get("computer-use").handler("", ctx);
		assert.match(ctx.notes[0].message, /^headless: enabled$/m);
	});

	test("UI sessions run setup and surface its failure as a warning", async () => {
		const pi = createRecordingPi();
		extension(pi.pi);
		const ok = fakeCtx();
		await pi.handlers.get("session_start")[0]({}, ok);
		assert.deepEqual(bridge.ensureComputerUseSetup.mock.calls, [[ok]]);
		assert.deepEqual(ok.notes, []);

		bridge.ensureComputerUseSetup.mockRejectedValueOnce(new Error("helper missing"));
		const failed = fakeCtx();
		await pi.handlers.get("session_start")[0]({}, failed);
		assert.deepEqual(failed.notes, [{ message: "helper missing", level: "warning" }]);

		bridge.ensureComputerUseSetup.mockRejectedValueOnce("plain string");
		const odd = fakeCtx();
		await pi.handlers.get("session_start")[0]({}, odd);
		assert.deepEqual(odd.notes, [{ message: "plain string", level: "warning" }]);
	});
});

describe("activity glow lifecycle", () => {
	const start = async (pi, over = {}) => {
		await pi.handlers.get("session_start")[0]({}, fakeCtx({ hasUI: false, ...over }));
	};
	const glowCalls = () => bridge.setComputerUseActivity.mock.calls.map(([active]) => active);

	test("a computer-use tool on darwin with the glow enabled turns it on once, agent_end turns it off", async () => {
		setPlatform("darwin");
		writeProjectConfig({ activity_glow: true });
		const pi = createRecordingPi();
		extension(pi.pi);
		await start(pi);
		await pi.handlers.get("agent_end")[0]({});
		assert.deepEqual(glowCalls(), [], "agent_end before any glow is a no-op");

		await pi.handlers.get("tool_execution_start")[0]({ toolName: "observe_ui" });
		assert.deepEqual(glowCalls(), [true]);
		await pi.handlers.get("agent_end")[0]({});
		await pi.handlers.get("agent_end")[0]({});
		assert.deepEqual(glowCalls(), [true, false], "the second agent_end is a no-op");
	});

	test.each([
		["off darwin", "linux", { activity_glow: true }, "observe_ui"],
		["headless", "darwin", { activity_glow: true, headless: true }, "observe_ui"],
		["glow disabled", "darwin", {}, "observe_ui"],
		["a foreign tool", "darwin", { activity_glow: true }, "bash"],
		["a desktop tool", "darwin", { activity_glow: true }, "desktop_input"],
	])("%s never starts the glow", async (_name, platform, config, toolName) => {
		setPlatform(platform);
		writeProjectConfig(config);
		const pi = createRecordingPi();
		extension(pi.pi);
		await start(pi);
		await pi.handlers.get("tool_execution_start")[0]({ toolName });
		await pi.handlers.get("agent_end")[0]({});
		assert.deepEqual(glowCalls(), []);
	});

	test("helper failures while toggling the glow are swallowed", async () => {
		setPlatform("darwin");
		writeProjectConfig({ activity_glow: true });
		bridge.setComputerUseActivity.mockRejectedValue(new Error("helper gone"));
		const pi = createRecordingPi();
		extension(pi.pi);
		await start(pi);
		await pi.handlers.get("tool_execution_start")[0]({ toolName: "find_roots" });
		await pi.handlers.get("agent_end")[0]({});
		await pi.handlers.get("agent_end")[0]({});
		assert.deepEqual(glowCalls(), [true, false], "the flag is cleared even though the off call failed");
	});

	test("session_shutdown always clears the glow and releases the session", async () => {
		setPlatform("darwin");
		writeProjectConfig({ activity_glow: true });
		const pi = createRecordingPi();
		extension(pi.pi);
		await start(pi);
		await pi.handlers.get("tool_execution_start")[0]({ toolName: "act_ui" });
		await pi.handlers.get("session_shutdown")[0]({});
		assert.deepEqual(glowCalls(), [true, false]);
		assert.equal(bridge.shutdownComputerUseSession.mock.calls.length, 1);
		await pi.handlers.get("agent_end")[0]({});
		assert.deepEqual(glowCalls(), [true, false], "shutdown reset the active flag");
	});

	test("session_shutdown surfaces a shutdown warning in the UI, and on stderr for /quit", async () => {
		const pi = createRecordingPi();
		extension(pi.pi);
		const notes = [];
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		onTestFinished(() => stderr.mockRestore());
		const ui = { notify: (message, level) => notes.push({ message, level }) };
		await pi.handlers.get("session_shutdown")[0]({ reason: "new" }, { hasUI: true, ui });
		const [warn] = bridge.shutdownComputerUseSession.mock.calls[0];
		warn("keycode 50 may still be held");
		assert.deepEqual(notes, [{ message: "keycode 50 may still be held", level: "warning" }]);
		assert.equal(stderr.mock.calls.length, 0, "a live session reset keeps the UI only");
		// `/quit` stops the TUI before shutdown: the warning also goes to stderr.
		await pi.handlers.get("session_shutdown")[0]({ reason: "quit" }, { hasUI: true, ui });
		bridge.shutdownComputerUseSession.mock.calls[1][0]("keycode 50 may still be held");
		assert.deepEqual(stderr.mock.calls, [["pi-computer-use: keycode 50 may still be held\n"]]);
	});

	test("shutdownWarner writes stderr on quit or without a UI, and always notifies", () => {
		for (const [reason, hasUI, written] of [
			["new", true, []],
			["reload", true, []],
			["quit", true, ["pi-computer-use: held\n"]],
			["resume", false, ["pi-computer-use: held\n"]],
			[undefined, false, ["pi-computer-use: held\n"]],
		]) {
			const out = [];
			const notes = [];
			shutdownWarner(reason, { hasUI, ui: { notify: (message, level) => notes.push([message, level]) } }, (text) =>
				out.push(text),
			)("held");
			assert.deepEqual(out, written, `${reason} hasUI=${hasUI}`);
			assert.deepEqual(notes, [["held", "warning"]]);
		}
	});

	test("session_shutdown still releases the session when the glow call fails", async () => {
		bridge.setComputerUseActivity.mockRejectedValueOnce(new Error("helper gone"));
		const pi = createRecordingPi();
		extension(pi.pi);
		await pi.handlers.get("session_shutdown")[0]({});
		assert.equal(bridge.shutdownComputerUseSession.mock.calls.length, 1);
	});
});

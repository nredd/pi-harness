// Windows and Linux helper clients (`src/platform/{windows,linux}/helper.ts`) over the protocol-faithful fake
// helper (`support/fake-helper.mjs`): framing, protocol mismatch, spawn failure, exit mid-command, timeouts, error codes.
// No real helper, Windows or Linux host: `node:child_process.spawn` is replaced and the executable check uses a temp file.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { assertPlatformArchitecture } from "../src/platform/architecture.ts";
import { LINUX_HELPER_PROTOCOL_VERSION, LINUX_REQUIRED_HELPER_FEATURES } from "../src/platform/linux/helper.ts";
import {
	body,
	createFakeChild,
	createFakeSpawn,
	createHelperEngine,
	defaultDiagnostics,
	effect,
	fail,
	ok,
	raw,
	silent,
	slow,
	split,
	withProtocol,
} from "../tests/support/fake-helper.mjs";

const REQUIRED_INVARIANTS = [
	"state-scoped-observations",
	"bounded-observation-history",
	"multi-root-forest",
	"progressive-disclosure",
	"atomic-physical-input",
	"concurrent-requests",
	"transactional-batching",
];

let tmp;
let helperPath;
let clients;

beforeEach(({ onTestFinished }) => {
	tmp = makeTestTempDir("shc-", onTestFinished);
	helperPath = path.join(tmp, "bridge");
	clients = [];
});

afterEach(() => {
	for (const client of clients) client.dispose();
	vi.useRealTimers();
	vi.doUnmock("node:child_process");
	vi.doUnmock("node:fs/promises");
	vi.unstubAllEnvs();
	vi.resetModules();
});

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");

/** Run the rest of the test as `platform` with `process.hrtime.bigint()` reading `monoNs`, restored when it finishes. */
function onPlatform(platform, onTestFinished, monoNs = 5_000_000_000_000n) {
	Object.defineProperty(process, "platform", { ...realPlatform, value: platform });
	const hrtime = vi.spyOn(process.hrtime, "bigint").mockReturnValue(monoNs);
	onTestFinished(() => {
		Object.defineProperty(process, "platform", realPlatform);
		hrtime.mockRestore();
	});
}

/** Make `helperPath` an executable (or remove its exec bit). */
function install(executable = true) {
	writeFileSync(helperPath, "#!/bin/sh\n");
	chmodSync(helperPath, executable ? 0o755 : 0o644);
}

/**
 * Child like a real one: `exit` fires before `close`, as in Node. `hold` defers the `spawn` event until `hold.release()`. `exit(code)` ends the stdio streams and emits both.
 * Every child is recorded in `children`.
 */
function realisticChild(children, options, hold) {
	const child = createFakeChild(options);
	child.signalCode = null;
	if (hold) {
		// `hold.release()` emits the deferred `spawn` event: a helper whose start is still in flight.
		const emit = child.emit.bind(child);
		hold.release = () => emit("spawn");
		child.emit = (event, ...args) => (event === "spawn" ? true : emit(event, ...args));
	}
	const close = child.exit;
	child.exit = (code = 0) => {
		child.emit("exit", code, null);
		close(code);
	};
	children.push(child);
	return child;
}

function envelope(platform, handlers = {}, extra = {}) {
	return createHelperEngine({
		profile: "envelope",
		protocolVersion: platform === "Linux" ? 11 : 7,
		platform,
		handlers,
		diagnostics: {
			invariants: REQUIRED_INVARIANTS,
			...(platform === "Linux" ? { features: [...LINUX_REQUIRED_HELPER_FEATURES] } : {}),
		},
		...extra,
	});
}

/**
 * Import a fresh `helper.ts` with `spawn` replaced. `setup` is the fake child options (or a function that may install the
 * helper) for the `setup-helper.mjs` run; `helper` is the child for the helper binary itself.
 */
async function load(platform, { setup = { exitCode: 0 }, helper, access }) {
	vi.resetModules();
	const children = [];
	const setups = [];
	const spawn = createFakeSpawn({
		[path.basename(process.execPath)]: (command, args, options) => {
			const made = typeof setup === "function" ? setup(command, args, options) : setup;
			const child = realisticChild(setups, made);
			return child;
		},
		"*": () => (typeof helper === "function" ? helper(children) : realisticChild(children, helper)),
	});
	vi.doMock("node:child_process", async (original) => ({ ...(await original()), spawn }));
	if (access) vi.doMock("node:fs/promises", async (original) => ({ ...(await original()), access }));
	const module = await import(`../src/platform/${platform}/helper.ts`);
	return { module, spawn, children, setups };
}

const track = (client) => {
	clients.push(client);
	return client;
};

describe("Windows helper client", () => {
	async function windows(options) {
		vi.stubEnv("PI_COMPUTER_USE_WINDOWS_HELPER_PATH", helperPath);
		const loaded = await load("windows", options);
		const client = track(new loaded.module.WindowsHelperClient());
		return { ...loaded, client };
	}
	const helperSpawns = (spawn) => spawn.calls.filter((call) => call.command === helperPath);
	const setupSpawns = (spawn) => spawn.calls.filter((call) => call.command === process.execPath);

	test("exports the default helper path and a shared client", async () => {
		vi.resetModules();
		vi.stubEnv("PI_COMPUTER_USE_WINDOWS_HELPER_PATH", "");
		const { WINDOWS_HELPER_PATH, WINDOWS_HELPER_PROTOCOL_VERSION, windowsHelper, WindowsHelperClient } = await import(
			"../src/platform/windows/helper.ts"
		);
		assert.equal(WINDOWS_HELPER_PROTOCOL_VERSION, 7);
		assert.equal(
			WINDOWS_HELPER_PATH,
			path.join(os.homedir(), ".pi", "agent", "helpers", "pi-computer-use", "windows-bridge.exe"),
		);
		assert.ok(windowsHelper instanceof WindowsHelperClient);
		windowsHelper.dispose();
	});

	test("runs setup once when the helper is missing, then reuses the installed helper", async () => {
		const engine = envelope("Windows", { look: ok({ roots: [] }) });
		const { client, spawn } = await windows({
			setup: (_command, _args, _options) => {
				install();
				return { exitCode: 0 };
			},
			helper: { engine },
		});
		assert.deepEqual(await client.command("look", { app: "x" }), { roots: [] });
		assert.deepEqual(await client.command("look"), { roots: [] });
		const [setup] = setupSpawns(spawn);
		assert.equal(setupSpawns(spawn).length, 1);
		assert.deepEqual(setup.args.slice(1), ["--platform", "windows", "--runtime"]);
		assert.equal(setup.options.env.ELECTRON_RUN_AS_NODE, "1");
		assert.equal(setup.options.env.BUN_BE_BUN, "1");
		assert.deepEqual(setup.options.stdio, ["ignore", "pipe", "pipe"]);
		assert.equal(helperSpawns(spawn).length, 1);
		assert.deepEqual(
			engine.requests.map((request) => request.cmd),
			["diagnostics", "look", "look"],
		);
		const { effectiveWindowsBlockedApps } = await import("../src/config.ts");
		assert.deepEqual(engine.requests[1].raw, {
			protocolVersion: 7,
			id: engine.requests[1].id,
			cmd: "look",
			args: { app: "x", blockedApps: effectiveWindowsBlockedApps() },
			budgetMs: 13_500,
		});
	});

	test("re-runs setup when an installed helper was never validated, and when it disappears", async () => {
		install();
		const engine = envelope("Windows", { look: ok({}) });
		const { client, spawn } = await windows({ helper: { engine } });
		await client.ensureInstalled();
		assert.equal(setupSpawns(spawn).length, 1, "executable but unchecked still runs setup once");
		await client.ensureInstalled();
		assert.equal(setupSpawns(spawn).length, 1, "checked and executable: no setup");
		rmSync(helperPath);
		await assert.rejects(client.ensureInstalled(), /Failed to install Windows helper at /);
		assert.equal(setupSpawns(spawn).length, 2, "checked but gone: setup again");
	});

	test("setup that leaves no executable fails with the install path", async () => {
		const { client } = await windows({ helper: {} });
		await assert.rejects(
			client.command("look"),
			new RegExp(`Failed to install Windows helper at ${helperPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.`),
		);
	});

	test("setup failure reports exit code and stderr then stdout", async () => {
		const { client } = await windows({
			setup: { exitCode: 3, stdout: "out line\n", stderr: "err line\n" },
			helper: {},
		});
		await assert.rejects(client.ensureInstalled(), (error) => {
			assert.match(
				error.message,
				/^Command failed \(3\): .*setup-helper\.mjs --platform windows --runtime\nerr line\nout line$/,
			);
			return true;
		});
	});

	test("setup failure with no output has no trailing detail", async () => {
		const { client } = await windows({ setup: { exitCode: 1 }, helper: {} });
		await assert.rejects(client.ensureInstalled(), (error) => /--runtime$/.test(error.message));
	});

	test("setup spawn error rejects with that error", async () => {
		const { client } = await windows({ setup: { spawnError: new Error("spawn ENOENT") }, helper: {} });
		await assert.rejects(client.ensureInstalled(), /spawn ENOENT/);
	});

	test("an already aborted command signal rejects at once: no setup, spawn or request (#735)", async () => {
		const engine = envelope("Windows", { look: ok(1) });
		const { client, spawn } = await windows({ setup: () => (install(), { exitCode: 0 }), helper: { engine } });
		assert.equal(await client.command("look"), 1, "a warm client: installed, validated and running");
		const spawned = spawn.calls.length;
		await assert.rejects(client.command("look", {}, { signal: AbortSignal.abort() }), /Operation aborted\./);
		assert.equal(spawn.calls.length, spawned);
		assert.deepEqual(
			engine.requests.map((request) => request.cmd),
			["diagnostics", "look"],
		);
	});

	test("an already aborted signal does not respawn an exited helper (#735)", async () => {
		const { client, spawn, children } = await windows({
			setup: () => (install(), { exitCode: 0 }),
			helper: { engine: envelope("Windows", { look: ok(1) }) },
		});
		assert.equal(await client.command("look"), 1);
		children[0].exit(0);
		await assert.rejects(client.command("look", {}, { signal: AbortSignal.abort() }), /Operation aborted\./);
		assert.equal(helperSpawns(spawn).length, 1, "no replacement helper was spawned");
	});

	test("a signal aborted while the install check is in flight sends nothing (#735)", async () => {
		const engine = envelope("Windows", { look: ok(1) });
		const { client } = await windows({ setup: () => (install(), { exitCode: 0 }), helper: { engine } });
		assert.equal(await client.command("look"), 1);
		const controller = new AbortController();
		const aborted = client.command("look", {}, { signal: controller.signal });
		controller.abort();
		await assert.rejects(aborted, /Operation aborted\./);
		assert.deepEqual(
			engine.requests.map((request) => request.cmd),
			["diagnostics", "look"],
		);
	});

	test("setup honours an already aborted signal without spawning", async () => {
		const { client, spawn } = await windows({ helper: {} });
		await assert.rejects(client.ensureInstalled(AbortSignal.abort()), /Operation aborted\./);
		assert.equal(spawn.calls.length, 0);
	});

	test("aborting setup kills it with SIGTERM", async () => {
		const controller = new AbortController();
		const { client, setups } = await windows({ setup: { hang: true }, helper: {} });
		const pending = client.ensureInstalled(controller.signal);
		await vi.waitFor(() => assert.equal(setups.length, 1));
		controller.abort();
		await assert.rejects(pending, /Operation aborted\./);
		assert.deepEqual(setups[0].signals, ["SIGTERM"]);
	});

	test("setup that never finishes times out after 60s and is killed", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { client, setups } = await windows({ setup: { hang: true }, helper: {} });
		const pending = client.ensureInstalled();
		await vi.waitFor(() => assert.equal(setups.length, 1));
		const outcome = assert.rejects(
			pending,
			/Command timed out after 60000ms: .*setup-helper\.mjs --platform windows --runtime/,
		);
		await vi.advanceTimersByTimeAsync(59_000);
		assert.deepEqual(setups[0].signals, []);
		await vi.advanceTimersByTimeAsync(1_000);
		await outcome;
		assert.deepEqual(setups[0].signals, ["SIGTERM"]);
	});

	test("frames replies split across chunks, ignores blank lines, garbage and unknown ids", async () => {
		install();
		const engine = envelope("Windows", {
			look: split(ok({ roots: [1, 2, 3] }), 4, 1),
			noise: (request) => ({
				kind: "raw",
				text: `\n   \n{not json\n${JSON.stringify({ protocolVersion: 4, id: "stranger", ok: true, result: {} })}\n${JSON.stringify({ protocolVersion: 7, id: request.id, ok: true, result: "after noise" })}\n`,
			}),
		});
		const { client } = await windows({ helper: { engine } });
		assert.deepEqual(await client.command("look"), { roots: [1, 2, 3] });
		assert.equal(await client.command("noise"), "after noise");
	});

	test("serves concurrent commands and matches replies by id", async () => {
		install();
		const engine = envelope("Windows", { a: slow(40, ok("A")), b: ok("B") });
		const { client, spawn } = await windows({ helper: { engine } });
		assert.deepEqual(await Promise.all([client.command("a"), client.command("b")]), ["A", "B"]);
		assert.equal(helperSpawns(spawn).length, 1);
	});

	test("error replies carry message and code; defaults apply when missing", async () => {
		install();
		const engine = envelope("Windows", {
			denied: fail("not allowed", "permission_denied"),
			nocode: fail("plain"),
			bare: body({ ok: false }),
		});
		const { client } = await windows({ helper: { engine } });
		await assert.rejects(
			client.command("denied"),
			(error) => error.message === "not allowed" && error.code === "permission_denied",
		);
		await assert.rejects(client.command("nocode"), (error) => error.message === "plain" && error.code === undefined);
		await assert.rejects(
			client.command("bare"),
			(error) => error.message === "Windows helper command failed." && error.code === undefined,
		);
		await assert.rejects(
			client.command("missing"),
			(error) => error.code === "unsupported_command" && error.message === "Unknown command 'missing'",
		);
	});

	test("a reply from another protocol version is rejected with the versions named", async () => {
		install();
		const engine = envelope("Windows", {
			old: withProtocol(6),
			unversioned: (request) => raw(`${JSON.stringify({ id: request.id, ok: true, result: {} })}\n`),
		});
		const { client } = await windows({ helper: { engine } });
		// A v6 helper predates outline `isPassword` signaling and redaction.
		await assert.rejects(client.command("old"), {
			code: "reply_lost",
			message: /Windows helper protocol mismatch: expected 7, got 6\. Restart Pi to use the installed helper\./,
		});
		await assert.rejects(client.command("unversioned"), /expected 7, got unknown\./);
	});

	test("a command that gets no reply times out as reply_lost and a late reply is ignored", async () => {
		install();
		const engine = envelope("Windows", { uiaWaitFor: silent() });
		const { client, children } = await windows({ helper: { engine } });
		// The request was written: the helper may have run it, so its effect is unknown (#1190).
		await assert.rejects(client.command("uiaWaitFor", {}, { timeoutMs: 30 }), (error) => {
			assert.equal(error.message, "Helper command 'uiaWaitFor' timed out after 30ms.");
			assert.equal(error.code, "reply_lost");
			return true;
		});
		// The stale reply arrives while a successor is pending: it must not settle the successor.
		const successor = client.command("uiaWaitFor");
		await vi.waitFor(() => assert.equal(engine.requests.length, 2));
		const reply = (id, result) =>
			children[0].stdout.write(`${JSON.stringify({ protocolVersion: 7, id, ok: true, result })}\n`);
		reply(engine.requests[0].id, "stale");
		reply(engine.requests[1].id, "again");
		assert.equal(await successor, "again");
	});

	test("default command timeout is 15s", async () => {
		install();
		const engine = envelope("Windows", { uiaWaitFor: silent() });
		const { client } = await windows({ helper: { engine } });
		await client.ensureInstalled();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const outcome = assert.rejects(client.command("uiaWaitFor"), /timed out after 15000ms\./);
		await vi.waitFor(() => assert.equal(engine.requests.length, 1), { interval: 1 });
		await vi.advanceTimersByTimeAsync(15_000);
		await outcome;
	});

	test("a failed stdin write rejects the command with the write error", async () => {
		install();
		const { client, children } = await windows({ helper: { engine: envelope("Windows") } });
		await client.command("diagnostics");
		children[0].stdin.destroy();
		await assert.rejects(client.command("diagnostics"), (error) => error.code === "ERR_STREAM_DESTROYED");
	});

	test("#725: a child exiting with a command in flight rejects at once as reply_lost caused by helper_disconnected", async () => {
		install();
		const engine = envelope("Windows", { uiaReadText: silent() });
		const { client, children } = await windows({ helper: (list) => realisticChild(list, { engine }) });
		// A long timeout: only the disconnect can settle this before the test's own deadline.
		const pending = client.command("uiaReadText", {}, { timeoutMs: 600_000 });
		await vi.waitFor(() => assert.equal(engine.requests.length, 1));
		children[0].exit(1);
		await assert.rejects(
			pending,
			(error) =>
				error.code === "reply_lost" &&
				error.cause.code === "helper_disconnected" &&
				/exited before replying/.test(error.message),
		);
	});

	test("a dead child's close does not fail a command pending on its successor", async () => {
		install();
		const engine = envelope("Windows", { look: ok(1), hang: silent() });
		const { client, children } = await windows({ helper: (list) => realisticChild(list, { engine }) });
		await client.command("look");
		children[0].kill();
		let settled;
		const pending = client.command("hang", {}, { timeoutMs: 600_000 }).then(
			() => "resolved",
			(error) => error,
		);
		void pending.then((value) => {
			settled = value;
		});
		await vi.waitFor(() => assert.equal(children.length, 2));
		await vi.waitFor(() => assert.equal(engine.requests.at(-1).cmd, "hang"));
		children[0].emit("close", 1, null);
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(settled, undefined, "the dead child's close must not fail the successor's command");
		client.dispose();
		const error = await pending;
		assert.equal(error.code, "reply_lost", "the request was written, so its delivery is unknown");
		assert.match(error.message, /closed because the Pi session ended/);
	});

	test("after the child exits, the next command spawns a fresh helper", async () => {
		install();
		const engine = envelope("Windows", { look: ok("fresh") });
		const { client, children, spawn } = await windows({ helper: (list) => realisticChild(list, { engine }) });
		await client.command("look");
		children[0].exit(0);
		assert.equal(await client.command("look"), "fresh");
		assert.equal(helperSpawns(spawn).length, 2);
	});

	test("a spawn error clears the child so the next command respawns", async () => {
		install();
		const { client, children, spawn } = await windows({
			helper: (list) => realisticChild(list, { engine: envelope("Windows", { look: ok(1) }) }),
		});
		await client.command("look");
		children[0].fail(new Error("boom"));
		assert.equal(await client.command("look"), 1);
		assert.equal(helperSpawns(spawn).length, 2);
	});

	test("a killed child is replaced even before its exit event; stale events are ignored", async () => {
		install();
		const engine = envelope("Windows", { look: ok(1) });
		const { client, children, spawn } = await windows({ helper: (list) => realisticChild(list, { engine }) });
		await client.command("look");
		children[0].kill();
		await client.command("look");
		assert.equal(helperSpawns(spawn).length, 2);
		// Late exit/error of the replaced child must not clear the live one.
		children[0].emit("exit", 0, null);
		children[0].emit("error", new Error("late"));
		await client.command("look");
		assert.equal(helperSpawns(spawn).length, 2);
	});

	test("dispose rejects in-flight commands, destroys the streams and kills the child", async () => {
		install();
		const engine = envelope("Windows", { uiaWaitFor: silent() });
		const { client, children } = await windows({ helper: { engine } });
		const pending = client.command("uiaWaitFor");
		await vi.waitFor(() => assert.equal(engine.requests.length, 1));
		const unref = vi.spyOn(children[0], "unref");
		client.dispose();
		await assert.rejects(pending, /Windows helper closed because the Pi session ended\./);
		assert.deepEqual(children[0].signals, ["SIGTERM"]);
		assert.equal(children[0].stdin.destroyed, true);
		assert.equal(unref.mock.calls.length, 1);
		client.dispose();
		assert.deepEqual(children[0].signals, ["SIGTERM"], "second dispose is a no-op");
	});

	test("dispose with nothing running is a no-op", async () => {
		const { client } = await windows({ helper: {} });
		client.dispose();
	});
});

describe("Linux helper client", () => {
	const SETUP_SCRIPT = "/nonexistent/setup-helper.mjs";

	async function linux(options, clientOptions = { helperPath, setupHelperScript: SETUP_SCRIPT }) {
		const loaded = await load("linux", options);
		const client = track(new loaded.module.LinuxHelperClient(clientOptions));
		return { ...loaded, client };
	}
	const helperSpawns = (spawn) => spawn.calls.filter((call) => call.command === helperPath);
	const setupSpawns = (spawn) => spawn.calls.filter((call) => call.command === process.execPath);
	/** Setup stand-in that installs the helper. */
	const installing = () => {
		install();
		return { exitCode: 0 };
	};
	const linuxEngine = (handlers, extra) => envelope("Linux", handlers, extra);

	test("defaults: helper path, shared client, reset swaps and disposes it", async () => {
		vi.resetModules();
		vi.stubEnv("PI_COMPUTER_USE_LINUX_HELPER_PATH", "");
		const module = await import("../src/platform/linux/helper.ts");
		assert.equal(module.LINUX_HELPER_PROTOCOL_VERSION, 11);
		assert.equal(
			module.LINUX_HELPER_PATH,
			path.join(os.homedir(), ".pi", "agent", "helpers", "pi-computer-use", "linux-bridge"),
		);
		const before = module.linuxHelper;
		assert.ok(before instanceof module.LinuxHelperClient);
		module.resetLinuxHelper();
		assert.notEqual(module.linuxHelper, before);
		await assert.rejects(before.command("look"), /Linux helper closed because the Pi session ended\./);
		module.linuxHelper.dispose();
	});

	test("a reply lost after the request was written is reply_lost: timeout, abort and helper exit", async () => {
		install();
		const engine = linuxEngine({ hang: silent() });
		const { client, children } = await linux({ helper: { engine } });
		const lost = (pattern) => (error) => {
			assert.match(error.message, pattern);
			assert.equal(error.code, "reply_lost");
			return true;
		};
		await assert.rejects(client.command("hang", {}, { timeoutMs: 30 }), lost(/timed out after 30ms\./));
		const controller = new AbortController();
		const aborted = client.command("hang", {}, { signal: controller.signal });
		await vi.waitFor(() => assert.equal(engine.requests.filter((request) => request.cmd === "hang").length, 2));
		controller.abort();
		await assert.rejects(aborted, lost(/^Operation aborted\.$/));
		const orphaned = client.command("hang");
		await vi.waitFor(() => assert.equal(engine.requests.filter((request) => request.cmd === "hang").length, 3));
		children[0].exit(1);
		await assert.rejects(orphaned, lost(/Linux helper exited with code 1\./));
	});

	test("a discarded helper gets SIGTERM, then SIGKILL only if it outlives the grace", async () => {
		install();
		const { client, children, module } = await linux({ helper: { engine: linuxEngine({ look: ok(1) }) } });
		assert.equal(await client.command("look"), 1);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		client.dispose();
		assert.deepEqual(children[0].signals, ["SIGTERM"]);
		await vi.advanceTimersByTimeAsync(module.HELPER_TERMINATE_GRACE_MS - 1);
		assert.deepEqual(children[0].signals, ["SIGTERM"], "the helper may drain and release held input first");
		await vi.advanceTimersByTimeAsync(1);
		assert.deepEqual(children[0].signals, ["SIGTERM", "SIGKILL"]);

		const second = await linux({ helper: { engine: linuxEngine({ look: ok(1) }) } });
		assert.equal(await second.client.command("look"), 1);
		second.client.dispose();
		second.children[0].emit("exit", 0, null);
		await vi.advanceTimersByTimeAsync(second.module.HELPER_TERMINATE_GRACE_MS);
		assert.deepEqual(second.children[0].signals, ["SIGTERM"], "a helper that exited is not SIGKILLed");

		const third = await linux({ helper: { engine: linuxEngine({ look: ok(1) }) } });
		assert.equal(await third.client.command("look"), 1);
		third.children[0].signalCode = "SIGTERM";
		third.client.dispose();
		await vi.advanceTimersByTimeAsync(third.module.HELPER_TERMINATE_GRACE_MS);
		assert.deepEqual(third.children[0].signals, ["SIGTERM"], "a helper the signal ended is not SIGKILLed");
	});

	test("an installed, compatible helper is probed once and serves commands with no setup", async ({
		onTestFinished,
	}) => {
		onPlatform("linux", onTestFinished);
		install();
		const engine = linuxEngine({ look: ok({ roots: [] }) });
		const { client, spawn, module } = await linux({ helper: { engine } });
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(1_700_000_000_000);
		assert.deepEqual(await client.command("look", { app: "x" }), { roots: [] });
		vi.useRealTimers();
		assert.deepEqual(await client.command("look"), { roots: [] });
		assert.equal(setupSpawns(spawn).length, 0);
		assert.equal(helperSpawns(spawn).length, 1, "the validated probe child stays as the live process");
		assert.deepEqual(
			engine.requests.map((request) => request.cmd),
			["diagnostics", "look", "look"],
		);
		// The default 15 s timeout, less the margin, as the budget left, as an absolute wall-clock deadline and, on
		// Linux, on `CLOCK_MONOTONIC` in milliseconds (`process.hrtime` reads 5_000_000 ms here).
		assert.equal(module.LINUX_REQUEST_DEADLINE_MARGIN_MS, 250);
		assert.deepEqual(engine.requests[1].raw, {
			protocolVersion: 11,
			id: engine.requests[1].id,
			cmd: "look",
			args: { app: "x" },
			deadlineMs: 1_700_000_014_750,
			budgetMs: 14_750,
			deadlineMonoMs: 5_014_750,
		});
		assert.deepEqual(helperSpawns(spawn)[0].options.stdio, ["pipe", "pipe", "pipe"]);
	});

	test("only a Linux client sends the monotonic deadline, whole milliseconds rounded down", async ({
		onTestFinished,
	}) => {
		onPlatform("darwin", onTestFinished, 5_000_000_999_999n);
		install();
		const engine = linuxEngine({ look: ok(1) });
		const { client } = await linux({ helper: { engine } });
		await client.command("look", {}, { timeoutMs: 1_250 });
		// Another host's clock is not the helper's: no `deadlineMonoMs`, the helper keeps the earlier of the other two.
		assert.equal("deadlineMonoMs" in engine.requests[1].raw, false);
		Object.defineProperty(process, "platform", { ...realPlatform, value: "linux" });
		await client.command("look", {}, { timeoutMs: 1_250 });
		assert.equal(engine.requests[2].raw.deadlineMonoMs, 5_001_000);
	});

	test("a timeout Node's timer cannot wait is refused before anything is written", async () => {
		install();
		const engine = linuxEngine({ look: ok(1) });
		const { client, module } = await linux({ helper: { engine } });
		assert.equal(module.LINUX_MAX_TIMEOUT_MS, 2 ** 31 - 1);
		// The longest timer Node waits is accepted and sent as that budget.
		assert.equal(await client.command("look", {}, { timeoutMs: 2 ** 31 - 1 }), 1);
		assert.equal(engine.requests.at(-1).raw.budgetMs, 2 ** 31 - 1 - 250);
		const written = engine.requests.length;
		// Node would fire these at once (2 ** 31) or never: refused, nothing written.
		for (const timeoutMs of [2 ** 31, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
			await assert.rejects(
				client.command("look", {}, { timeoutMs }),
				(error) =>
					error instanceof RangeError &&
					error.message === `Helper command 'look' timeout ${timeoutMs}ms is outside 0 to ${2 ** 31 - 1}ms.`,
			);
		}
		assert.equal(engine.requests.length, written);
	});

	test("the request deadline budget is whole milliseconds and never negative", async () => {
		install();
		const engine = linuxEngine({ look: ok(1) });
		const { client } = await linux({ helper: { engine } });
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(1_000);
		for (const timeoutMs of [100, 1_000.7]) await client.command("look", {}, { timeoutMs });
		vi.useRealTimers();
		assert.deepEqual(
			engine.requests.slice(1).map(({ raw }) => [raw.budgetMs, raw.deadlineMs]),
			[
				[0, 1_000],
				[750, 1_750],
			],
		);
	});

	test("a missing helper runs setup (with the helper path in its env) then probes", async () => {
		const engine = linuxEngine({ look: ok(1) });
		const { client, spawn } = await linux({ setup: installing, helper: { engine } });
		assert.equal(await client.command("look"), 1);
		const [setup] = setupSpawns(spawn);
		assert.deepEqual(setup.args, [SETUP_SCRIPT, "--platform", "linux", "--runtime"]);
		assert.equal(setup.options.env.PI_COMPUTER_USE_LINUX_HELPER_PATH, helperPath);
		assert.equal(setup.options.env.ELECTRON_RUN_AS_NODE, "1");
		assert.equal(setup.options.env.BUN_BE_BUN, "1");
		assert.equal(engine.requests[0].cmd, "diagnostics");
	});

	test("concurrent callers share one probe and one helper process", async () => {
		install();
		const engine = linuxEngine({ a: slow(20, ok("A")), b: ok("B") });
		const { client, spawn } = await linux({ helper: { engine } });
		assert.deepEqual(await Promise.all([client.command("a"), client.command("b"), client.ensureInstalled()]), [
			"A",
			"B",
			undefined,
		]);
		assert.equal(helperSpawns(spawn).length, 1);
		assert.equal(engine.requests.filter((request) => request.cmd === "diagnostics").length, 1);
	});

	test("rejects a helper that exits before its diagnostics are validated", async () => {
		install();
		let child;
		const engine = linuxEngine({
			diagnostics: effect(
				() => child.emit("exit", 0, null),
				ok(defaultDiagnostics(11, { invariants: REQUIRED_INVARIANTS, features: [...LINUX_REQUIRED_HELPER_FEATURES] })),
			),
		});
		const { client, setups } = await linux({
			setup: { exitCode: 1 },
			helper: (list) => (child = realisticChild(list, { engine })),
		});
		await assert.rejects(client.ensureInstalled(), /exited during validation/);
		assert.equal(setups.length, 1);
	});

	test("refuses a child that exits before its spawn event", async () => {
		install();
		const hold = {};
		const engine = linuxEngine({ look: ok(1) });
		const { client, children, setups } = await linux({
			setup: { exitCode: 1 },
			helper: (list) => realisticChild(list, { engine }, hold),
		});
		const pending = client.ensureInstalled();
		await vi.waitFor(() => assert.ok(hold.release));
		children[0].emit("exit", 0, null);
		hold.release();
		await assert.rejects(pending, /exited during validation/);
		assert.equal(setups.length, 1);
		assert.deepEqual(engine.requests, []);
	});

	test("dispose between selection and dispatch", async () => {
		install();
		const engine = linuxEngine({ look: ok(1) });
		const { client, children } = await linux({ helper: { engine } });
		await client.ensureInstalled();
		const writes = vi.spyOn(children[0].stdin, "write");
		const select = client.process.bind(client);
		let disposal;
		vi.spyOn(client, "process").mockImplementation(async (...args) => {
			const child = await select(...args);
			disposal = client.dispose();
			return child;
		});
		await assert.rejects(client.command("look"), /session ended/);
		assert.equal(writes.mock.calls.length, 0);
		children[0].emit("exit", 0, null);
		await disposal;
	});

	test("exit between selection and dispatch sends nothing", async () => {
		install();
		const engine = linuxEngine({ look: ok(1) });
		const { client, children } = await linux({ helper: { engine } });
		await client.ensureInstalled();
		const writes = vi.spyOn(children[0].stdin, "write");
		const select = client.process.bind(client);
		vi.spyOn(client, "process").mockImplementation(async (...args) => {
			const child = await select(...args);
			child.emit("exit", 0, null);
			return child;
		});
		await assert.rejects(client.command("look"), /exited before dispatch/);
		assert.equal(writes.mock.calls.length, 0);
	});

	test("dispose before respawn event sends no diagnostics", async () => {
		install();
		const engine = linuxEngine({ look: ok(1) });
		const hold = {};
		const { client, children } = await linux({
			helper: (list) => realisticChild(list, { engine }, list.length ? hold : undefined),
		});
		assert.equal(await client.command("look"), 1);
		children[0].exit(0);
		const pending = client.command("look");
		await vi.waitFor(() => assert.ok(hold.release));
		const writes = vi.spyOn(children[1].stdin, "write");
		const disposal = client.dispose();
		hold.release();
		await assert.rejects(pending, /session ended/);
		assert.equal(writes.mock.calls.length, 0);
		children[1].emit("exit", 0, null);
		await disposal;
	});

	test("concurrent respawn waits for validation", async () => {
		install();
		const first = linuxEngine({ look: ok("first") });
		const second = linuxEngine({ diagnostics: silent(), look: ok("second") });
		let respawning = false;
		let checks = 0;
		let releaseCheck;
		const { client, children } = await linux({
			access: async () => {
				if (respawning && ++checks === 2)
					await new Promise((resolve) => {
						releaseCheck = resolve;
					});
			},
			helper: (list) => realisticChild(list, { engine: list.length ? second : first }),
		});
		assert.equal(await client.command("look"), "first");
		children[0].exit(0);
		respawning = true;
		const a = client.command("look");
		const b = client.command("look");
		const bResult = b.then(
			(value) => ({ value }),
			(error) => ({ error }),
		);
		await vi.waitFor(() => {
			assert.equal(second.requests.length, 1);
			assert.ok(releaseCheck);
		});
		releaseCheck();
		// Drain the released access continuation and its microtasks before checking the probe barrier.
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(
			second.requests.map(({ cmd }) => cmd),
			["diagnostics"],
		);
		const request = second.requests[0];
		children[1].stdout.write(
			`${JSON.stringify({ protocolVersion: 11, id: request.id, ok: true, result: defaultDiagnostics(11, { invariants: REQUIRED_INVARIANTS, features: [...LINUX_REQUIRED_HELPER_FEATURES] }) })}\n`,
		);
		assert.equal(await a, "second");
		assert.deepEqual(await bResult, { value: "second" });
	});

	test("respawn preserves a draining reply", async () => {
		install();
		const first = linuxEngine({ look: silent() });
		const second = linuxEngine({ look: ok("new") });
		const { client, children } = await linux({
			helper: (list) => realisticChild(list, { engine: list.length ? second : first }),
		});
		const old = client.command("look");
		await vi.waitFor(() => assert.equal(first.requests.length, 2));
		children[0].emit("exit", 0, null);
		assert.equal(await client.command("look"), "new");
		const request = first.requests[1];
		children[0].stdout.write(`${JSON.stringify({ protocolVersion: 11, id: request.id, ok: true, result: "old" })}\n`);
		assert.equal(await old, "old");
		children[0].emit("close", 0, null);
	});

	test("shell quoting preserves spaces and apostrophes in the setup path", async () => {
		const { quoteShellArgument } = await import("../src/platform/linux/helper.ts");
		const script = "/tmp/a path's directory/setup-helper.mjs";
		assert.equal(quoteShellArgument(script), "'/tmp/a path'\\''s directory/setup-helper.mjs'");
		if (process.platform === "win32") return;
		const result = execFileSync("/bin/sh", ["-c", `set -- ${quoteShellArgument(script)}; printf '%s\\n%s' "$#" "$1"`], {
			encoding: "utf8",
		});
		assert.equal(result, `1\n${script}`);
	});

	test("respawn validates without waiting for full desktop diagnostics", async () => {
		install();
		const first = linuxEngine({ look: ok("first") });
		const replacement = linuxEngine({
			diagnostics: (request) =>
				request.args.metadataOnly
					? ok(
							defaultDiagnostics(11, {
								invariants: REQUIRED_INVARIANTS,
								features: [...LINUX_REQUIRED_HELPER_FEATURES],
							}),
						)
					: silent(),
			look: ok("second"),
		});
		const { client, children, setups } = await linux({
			helper: (list) => realisticChild(list, { engine: list.length ? replacement : first }),
		});
		assert.equal(await client.command("look"), "first");
		children[0].exit(0);
		assert.equal(await client.command("look", {}, { timeoutMs: 500 }), "second");
		assert.deepEqual(
			replacement.requests.map(({ cmd }) => cmd),
			["diagnostics", "look"],
		);
		assert.deepEqual(setups, []);
	});

	test("respawn does not reinstall on a stalled desktop diagnostic", async () => {
		install();
		const first = linuxEngine({ look: ok("first") });
		const stalled = linuxEngine({ diagnostics: silent(), look: ok("second") });
		const { client, children, setups } = await linux({
			helper: (list) => realisticChild(list, { engine: list.length ? stalled : first }),
		});
		assert.equal(await client.command("look"), "first");
		children[0].exit(0);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const result = assert.rejects(client.command("look"), /validation timed out/);
		await vi.waitFor(() => assert.equal(stalled.requests.length, 1), { interval: 1 });
		await vi.advanceTimersByTimeAsync(5_000);
		assert.equal(setups.length, 0);
		await result;
		assert.deepEqual(
			stalled.requests.map(({ cmd }) => cmd),
			["diagnostics"],
		);
		assert.deepEqual(children[1].signals, ["SIGTERM"]);
	});

	test("revalidates a respawned Linux helper", async () => {
		install();
		const fresh = linuxEngine({ look: ok("fresh") });
		const stale = linuxEngine({
			diagnostics: ok({ protocolVersion: 11, architectureVersion: 1, invariants: REQUIRED_INVARIANTS }),
		});
		const { client, children, setups } = await linux({
			setup: { exitCode: 1 },
			helper: (list) => realisticChild(list, { engine: list.length === 0 ? fresh : stale }),
		});
		assert.equal(await client.command("look"), "fresh");
		children[0].exit(0);
		await assert.rejects(client.command("look"), /lacks required features/);
		assert.deepEqual(
			stale.requests.map(({ cmd }) => cmd),
			["diagnostics"],
		);
		assert.equal(setups.length, 1);
	});

	test.each([
		["release-journal", false],
		["release-journal", true],
		["pixel-wheel-v1", false],
		["pixel-wheel-v1", true],
	])("rejects a helper without %s before physical input, respawn=%s", async (missing, respawn) => {
		install();
		const fresh = linuxEngine({ look: ok("fresh") });
		const stale = linuxEngine({
			diagnostics: ok({
				protocolVersion: 11,
				architectureVersion: 1,
				invariants: REQUIRED_INVARIANTS,
				features: LINUX_REQUIRED_HELPER_FEATURES.filter((feature) => feature !== missing),
			}),
			act: ok({ outcome: "worked" }),
		});
		const { client, children } = await linux({
			setup: { exitCode: 1 },
			helper: (list) => realisticChild(list, { engine: respawn && list.length === 0 ? fresh : stale }),
		});
		if (respawn) {
			await client.command("look");
			children[0].exit(0);
		}
		await assert.rejects(client.command("act", {}), new RegExp(`lacks required features: ${missing}\\.`));
		assert.deepEqual(
			stale.requests.map(({ cmd }) => cmd),
			["diagnostics"],
		);
	});

	test("a checked helper that vanishes is reinstalled; concurrent installs share the setup", async () => {
		const engine = linuxEngine({ look: ok(1) });
		const { client, spawn } = await linux({ setup: installing, helper: (list) => realisticChild(list, { engine }) });
		await client.command("look");
		rmSync(helperPath);
		await Promise.all([client.ensureInstalled(), client.ensureInstalled()]);
		assert.equal(setupSpawns(spawn).length, 2);
		assert.equal(helperSpawns(spawn).length, 2, "the replaced helper is discarded and probed anew");
		assert.equal(await client.command("look"), 1);
	});

	test("a protocol 4 helper from before owed-release recording is rejected, setup replaces it, and the rejection reason is kept on setup failure", async () => {
		install();
		const engine = linuxEngine({ diagnostics: withProtocol(4) });
		const { client, spawn } = await linux({ setup: { exitCode: 2, stderr: "no prebuilt\n" }, helper: { engine } });
		await assert.rejects(client.ensureInstalled(), (error) => {
			assert.match(
				error.message,
				/^Command failed \(2\): .*--platform linux --runtime\nno prebuilt\nInstalled Linux helper .* was rejected: Linux helper protocol mismatch: expected 11, got 4\.$/s,
			);
			assert.doesNotMatch(error.message, /Restart Pi/);
			return true;
		});
		assert.equal(setupSpawns(spawn).length, 1);
	});

	test("a protocol 11 helper without the snapshot-deadline marker is rejected and setup replaces it (#1352)", async () => {
		install();
		// Match the current protocol and architecture to exercise only the feature check.
		const stale = linuxEngine({
			diagnostics: ok({
				protocolVersion: 11,
				architectureVersion: 1,
				invariants: REQUIRED_INVARIANTS,
				features: undefined,
			}),
		});
		const fresh = linuxEngine({ look: ok("fresh") });
		let generation = 0;
		const { client, spawn, children } = await linux({
			setup: () => {
				generation = 1;
				return { exitCode: 0 };
			},
			helper: (list) => realisticChild(list, { engine: generation ? fresh : stale }),
		});
		assert.equal(await client.command("look"), "fresh");
		assert.equal(setupSpawns(spawn).length, 1);
		assert.deepEqual(children[0].signals, ["SIGTERM"], "the helper without the marker is killed, never reused");
	});

	test("a helper still lacking a required feature after setup fails validation with the rebuild command", async () => {
		// A malformed `features` value counts as reporting none.
		const engine = linuxEngine({
			diagnostics: ok({
				protocolVersion: 11,
				architectureVersion: 1,
				invariants: REQUIRED_INVARIANTS,
				features: LINUX_REQUIRED_HELPER_FEATURES.join(","),
			}),
		});
		const { client } = await linux({ setup: installing, helper: { engine } });
		await assert.rejects(client.ensureInstalled(), (error) => {
			assert.ok(error.message.startsWith(`Linux helper installed at ${helperPath} failed validation: `));
			assert.match(
				error.message,
				new RegExp(
					`failed validation: Linux helper lacks required features: ${LINUX_REQUIRED_HELPER_FEATURES.join(", ")}\\. ` +
						"Rebuild it with `PI_COMPUTER_USE_ALLOW_BUILD=1 node '.*setup-helper\\.mjs' --platform linux`\\. " +
						`Setup installs a prebuilt before building from source: if \`[^\`]*prebuilt[\\\\/]linux[\\\\/]${process.arch}[\\\\/]linux-bridge\` exists, ` +
						"remove it or rebuild it with `npm run build:linux`, or setup reinstalls the same stale helper\\. " +
						"Re-run setup or delete it\\.$",
				),
			);
			return true;
		});
	});

	test("protocol-11 checks without feature validation accept a helper that reports `features`", () => {
		// A protocol-11 client that only checks protocol and architecture ignores the new field.
		const diagnostics = defaultDiagnostics(11, {
			invariants: REQUIRED_INVARIANTS,
			features: [...LINUX_REQUIRED_HELPER_FEATURES],
		});
		assert.equal(diagnostics.protocolVersion, LINUX_HELPER_PROTOCOL_VERSION, "`features` needs no protocol bump");
		assert.doesNotThrow(() => assertPlatformArchitecture("Linux", diagnostics));
	});

	test("a rejected helper that setup replaces is re-probed and then used", async () => {
		install();
		const stale = linuxEngine({ diagnostics: ok({ protocolVersion: 11, architectureVersion: 0, invariants: [] }) });
		const fresh = linuxEngine({ look: ok("fresh") });
		let generation = 0;
		const { client, spawn, children } = await linux({
			setup: () => {
				generation = 1;
				return { exitCode: 0 };
			},
			helper: (list) => realisticChild(list, { engine: generation ? fresh : stale }),
		});
		assert.equal(await client.command("look"), "fresh");
		assert.equal(setupSpawns(spawn).length, 1);
		assert.deepEqual(children[0].signals, ["SIGTERM"], "the rejected helper is killed");
	});

	test("an installed helper that fails validation after setup names the path and the reason", async () => {
		const engine = linuxEngine({ diagnostics: ok({ protocolVersion: 11, architectureVersion: 9 }) });
		const { client, children } = await linux({ setup: installing, helper: { engine } });
		await assert.rejects(client.ensureInstalled(), (error) => {
			assert.ok(error.message.startsWith(`Linux helper installed at ${helperPath} failed validation: `));
			assert.ok(
				error.message.endsWith(
					"Linux helper architecture mismatch: expected 1, got 9. Rebuild and restart the helper. Re-run setup or delete it.",
				),
			);
			return true;
		});
		assert.deepEqual(children[0].signals, ["SIGTERM"]);
	});

	test("a probe that reports nothing is a protocol mismatch of unknown", async () => {
		install();
		const engine = linuxEngine({ diagnostics: ok(null) });
		const { client } = await linux({ setup: { exitCode: 1 }, helper: { engine } });
		await assert.rejects(client.ensureInstalled(), (error) =>
			error.message.includes("was rejected: protocol mismatch: expected 11, got unknown."),
		);
	});

	test("setup that leaves no executable fails with the install path", async () => {
		const { client } = await linux({ helper: {} });
		await assert.rejects(client.ensureInstalled(), /Failed to install Linux helper at /);
	});

	test("setup that times out adds the manual setup hint and escalates to SIGKILL after the grace", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { client, setups } = await linux({ setup: { hang: true }, helper: {} });
		const outcome = assert.rejects(
			client.ensureInstalled(),
			/Command timed out after 60000ms: .*\nRun `PI_COMPUTER_USE_ALLOW_BUILD=1 node '.*setup-helper\.mjs' --platform linux` once outside Pi/s,
		);
		await vi.waitFor(() => assert.equal(setups.length, 1), { interval: 1 });
		await vi.advanceTimersByTimeAsync(60_000);
		await outcome;
		assert.deepEqual(setups[0].signals, ["SIGTERM"]);
		await vi.advanceTimersByTimeAsync(2_000);
		assert.deepEqual(setups[0].signals, ["SIGTERM", "SIGKILL"]);
	});

	test("setup that exits after SIGTERM is not SIGKILLed", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const { client, setups } = await linux({ setup: { hang: true }, helper: {} });
		const outcome = assert.rejects(client.ensureInstalled(), /timed out/);
		await vi.waitFor(() => assert.equal(setups.length, 1), { interval: 1 });
		await vi.advanceTimersByTimeAsync(60_000);
		await outcome;
		setups[0].exit(143);
		await vi.advanceTimersByTimeAsync(2_000);
		assert.deepEqual(setups[0].signals, ["SIGTERM"]);
	});

	test("setup failures: exit code with output, without output, spawn error, and a late close reported once", async () => {
		const failing = await linux({ setup: { exitCode: 4, stdout: "built nothing\n" }, helper: {} });
		await assert.rejects(failing.client.ensureInstalled(), (error) =>
			/^Command failed \(4\): .*\nbuilt nothing$/s.test(error.message),
		);
		const noOutput = await linux({ setup: { exitCode: 5 }, helper: {} });
		await assert.rejects(noOutput.client.ensureInstalled(), (error) => /--runtime$/.test(error.message));
		const broken = await linux({ setup: { spawnError: new Error("spawn ENOENT") }, helper: {} });
		await assert.rejects(broken.client.ensureInstalled(), /spawn ENOENT/);
		const twice = await linux({ setup: { hang: true }, helper: {} });
		const pending = twice.client.ensureInstalled();
		await vi.waitFor(() => assert.equal(twice.setups.length, 1));
		twice.setups[0].fail(new Error("first"));
		twice.setups[0].exit(9);
		await assert.rejects(pending, /^Error: first$/);
	});

	test("a non-Error setup failure is stringified", async () => {
		const { client } = await linux({
			setup: () => {
				throw "string failure";
			},
			helper: {},
		});
		await assert.rejects(client.ensureInstalled(), /^Error: string failure$/);
	});

	test("aborting during setup kills it and rejects the caller", async () => {
		const { client, spawn, setups } = await linux({ setup: { hang: true }, helper: {} });
		const controller = new AbortController();
		const waiting = client.ensureInstalled(controller.signal);
		await vi.waitFor(() => assert.equal(setups.length, 1));
		controller.abort();
		await assert.rejects(waiting, /Operation aborted\./);
		assert.equal(spawn.calls.length, 1, "no further spawns");
		await assert.rejects(client.ensureInstalled(AbortSignal.abort()), /Operation aborted\./);
	});

	test("dispose is terminal: later calls fail fast without spawning", async () => {
		install();
		const { client, spawn } = await linux({ helper: { engine: linuxEngine({}) } });
		client.dispose();
		await assert.rejects(client.ensureInstalled(), /Linux helper closed because the Pi session ended\./);
		await assert.rejects(client.command("look"), /Linux helper closed/);
		assert.equal(spawn.calls.length, 0);
	});

	test("dispose during the install probe aborts it without a second helper", async () => {
		install();
		const engine = linuxEngine({ diagnostics: silent() });
		const { client, spawn } = await linux({ helper: { engine } });
		const pending = client.ensureInstalled();
		await vi.waitFor(() => assert.equal(engine.requests.length, 1));
		client.dispose();
		await assert.rejects(pending, /Linux helper closed because the Pi session ended\./);
		assert.equal(helperSpawns(spawn).length, 1);
	});

	test("dispose during setup aborts it and spawns nothing", async () => {
		const { client, spawn, setups } = await linux({ setup: { hang: true }, helper: {} });
		const pending = client.ensureInstalled();
		await vi.waitFor(() => assert.equal(setups.length, 1));
		client.dispose();
		await assert.rejects(pending, /Linux helper closed because the Pi session ended\./);
		assert.deepEqual(setups[0].signals, ["SIGTERM"]);
		assert.equal(helperSpawns(spawn).length, 0);
	});

	test("startProcess after dispose is refused", async () => {
		install();
		const { client } = await linux({ helper: { engine: linuxEngine({}) } });
		await client.ensureInstalled();
		client.dispose();
		await assert.rejects(client.startProcess(), /Linux helper closed because the Pi session ended\./);
	});

	test("frames replies split across chunks, ignores blank lines, garbage and unknown ids", async () => {
		install();
		const engine = linuxEngine({
			look: split(ok({ roots: [1, 2, 3] }), 4, 1),
			noise: (request) =>
				raw(
					`\n   \n{not json\n${JSON.stringify({ protocolVersion: 11, id: "stranger", ok: true, result: {} })}\n${JSON.stringify({ protocolVersion: 11, id: request.id, ok: true, result: "after noise" })}\n`,
				),
		});
		const { client } = await linux({ helper: { engine } });
		assert.deepEqual(await client.command("look"), { roots: [1, 2, 3] });
		assert.equal(await client.command("noise"), "after noise");
	});

	test("error replies carry message and code; defaults apply when missing", async () => {
		install();
		const engine = linuxEngine({ denied: fail("not allowed", "permission_denied"), bare: body({ ok: false }) });
		const { client } = await linux({ helper: { engine } });
		await assert.rejects(
			client.command("denied"),
			(error) => error.message === "not allowed" && error.code === "permission_denied",
		);
		await assert.rejects(
			client.command("bare"),
			(error) => error.message === "Linux helper command failed." && error.code === undefined,
		);
		await assert.rejects(
			client.command("missing"),
			(error) => error.code === "unsupported_command" && error.message === "Unknown command 'missing'",
		);
	});

	test("a reply from another protocol version names both versions and the restart hint", async () => {
		install();
		const engine = linuxEngine({
			old: withProtocol(4),
			unversioned: (request) => raw(`${JSON.stringify({ id: request.id, ok: true, result: {} })}\n`),
		});
		const { client } = await linux({ helper: { engine } });
		await assert.rejects(client.command("old"), {
			code: "reply_lost",
			message: /Linux helper protocol mismatch: expected 11, got 4\. Restart Pi to use the installed helper\./,
		});
		await assert.rejects(client.command("unversioned"), /expected 11, got unknown\./);
	});

	test("a command with no reply times out and a late reply is ignored", async () => {
		install();
		const engine = linuxEngine({ hang: silent() });
		const { client, children } = await linux({ helper: { engine } });
		await assert.rejects(client.command("hang", {}, { timeoutMs: 30 }), /Helper command 'hang' timed out after 30ms\./);
		children[0].stdout.write(
			`${JSON.stringify({ protocolVersion: 11, id: engine.requests.at(-1).id, ok: true, result: {} })}\n`,
		);
		engine.script("hang", ok("again"));
		assert.equal(await client.command("hang"), "again");
	});

	test("default command timeout is 15s", async () => {
		install();
		const engine = linuxEngine({ hang: silent() });
		const { client } = await linux({ helper: { engine } });
		await client.ensureInstalled();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const outcome = assert.rejects(client.command("hang"), /timed out after 15000ms\./);
		await vi.waitFor(() => assert.equal(engine.requests.at(-1).cmd, "hang"), { interval: 1 });
		await vi.advanceTimersByTimeAsync(15_000);
		await outcome;
	});

	test("an already aborted command signal rejects at once: no setup, spawn or request (#735)", async () => {
		install();
		const engine = linuxEngine({ look: ok(1) });
		const { client, spawn } = await linux({ helper: { engine } });
		assert.equal(await client.command("look"), 1, "a warm client: installed, validated and running");
		const spawned = spawn.calls.length;
		await assert.rejects(client.command("look", {}, { signal: AbortSignal.abort() }), /Operation aborted\./);
		assert.equal(spawn.calls.length, spawned);
		assert.equal(
			engine.requests.filter((request) => request.cmd === "look").length,
			1,
			"only the first command reached the helper",
		);
	});

	test("an already aborted signal on a cold client probes, sets up and spawns nothing (#735)", async () => {
		install();
		const { client, spawn } = await linux({ helper: { engine: linuxEngine({ look: ok(1) }) } });
		await assert.rejects(client.command("look", {}, { signal: AbortSignal.abort() }), /Operation aborted\./);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(spawn.calls.length, 0);
	});

	test("a signal aborted while the install check is in flight sends nothing (#735)", async () => {
		install();
		const engine = linuxEngine({ look: ok(1) });
		const { client } = await linux({ helper: { engine } });
		assert.equal(await client.command("look"), 1);
		const controller = new AbortController();
		const aborted = client.command("look", {}, { signal: controller.signal });
		controller.abort();
		await assert.rejects(aborted, /Operation aborted\./);
		assert.equal(
			engine.requests.filter((request) => request.cmd === "look").length,
			1,
			"only the first command reached the helper",
		);
	});

	test("aborting a command rejects it", async () => {
		install();
		const engine = linuxEngine({ hang: silent() });
		const { client } = await linux({ helper: { engine } });
		const controller = new AbortController();
		const pending = client.command("hang", {}, { signal: controller.signal });
		await vi.waitFor(() => assert.equal(engine.requests.at(-1).cmd, "hang"));
		controller.abort();
		await assert.rejects(pending, /Operation aborted\./);
	});

	test("an abort signal is detached once the command settles, on every path", async () => {
		install();
		const { client } = await linux({
			helper: { engine: linuxEngine({ look: ok(1), nope: fail("no", "x"), hang: silent() }) },
		});
		const listeners = (signal) => getEventListeners(signal, "abort").length;
		const controller = new AbortController();
		assert.equal(await client.command("look", {}, { signal: controller.signal }), 1);
		assert.equal(listeners(controller.signal), 0, "after success");
		await assert.rejects(client.command("nope", {}, { signal: controller.signal }), /no/);
		assert.equal(listeners(controller.signal), 0, "after an error reply");
		await assert.rejects(client.command("hang", {}, { signal: controller.signal, timeoutMs: 20 }), /timed out/);
		assert.equal(listeners(controller.signal), 0, "after a timeout");
	});

	test("aborting while waiting for a shared helper start rejects only that caller", async () => {
		install();
		const engine = linuxEngine({ look: ok(1) });
		const hold = {};
		let spawned = 0;
		const { client, children, spawn } = await linux({
			helper: (list) => realisticChild(list, { engine }, spawned++ ? hold : undefined),
		});
		await client.command("look");
		children[0].exit(0);
		const controller = new AbortController();
		const aborted = client.command("look", {}, { signal: controller.signal });
		const other = client.command("look");
		await vi.waitFor(() => assert.equal(helperSpawns(spawn).length, 2), { interval: 1 });
		controller.abort();
		await assert.rejects(aborted, /Operation aborted\./);
		hold.release();
		assert.equal(await other, 1);
		assert.equal(helperSpawns(spawn).length, 2, "both callers shared one start");
	});

	test("a failed stdin write rejects the command with the write error", async () => {
		install();
		const { client, children } = await linux({
			helper: (list) => realisticChild(list, { engine: linuxEngine({ look: ok(1) }) }),
		});
		await client.command("look");
		children[0].stdin.destroy();
		await assert.rejects(client.command("look"), (error) => error.code === "ERR_STREAM_DESTROYED");
	});

	test("a stdin error on the live child rejects in-flight commands and drops it", async () => {
		install();
		const engine = linuxEngine({ hang: silent(), look: ok(1) });
		const { client, children, spawn } = await linux({ helper: (list) => realisticChild(list, { engine }) });
		const pending = client.command("hang");
		await vi.waitFor(() => assert.equal(engine.requests.at(-1).cmd, "hang"));
		children[0].stdin.emit("error", new Error("EPIPE"));
		await assert.rejects(pending, /^Error: EPIPE$/);
		assert.deepEqual(children[0].signals, ["SIGTERM"]);
		assert.equal(await client.command("look"), 1);
		assert.equal(helperSpawns(spawn).length, 2);
	});

	test("a non-Error probe failure is stringified in the rejection", async () => {
		install();
		const engine = linuxEngine({ diagnostics: silent() });
		const { client, children } = await linux({
			setup: { exitCode: 1 },
			helper: (list) => realisticChild(list, { engine }),
		});
		const pending = client.ensureInstalled();
		await vi.waitFor(() => assert.equal(engine.requests.length, 1));
		children[0].stdin.emit("error", "pipe closed");
		await assert.rejects(pending, /was rejected: pipe closed\./);
		// The pending probe's lost reply wraps that value; a spawn failure reaches `reason` unwrapped.
		const spawnFailed = await linux({ setup: { exitCode: 1 }, helper: { spawnError: "spawn refused" } });
		await assert.rejects(spawnFailed.client.ensureInstalled(), /was rejected: spawn refused\./);
	});

	test("dispose while the executable check is in flight stops ensureInstalled (checked helper present)", async () => {
		install();
		const { client } = await linux({ helper: { engine: linuxEngine({}) } });
		await client.ensureInstalled();
		const present = client.ensureInstalled();
		client.dispose();
		await assert.rejects(present, /Linux helper closed because the Pi session ended\./);
	});

	test("dispose while the executable check finds the checked helper gone stops ensureInstalled", async () => {
		install();
		const { client } = await linux({ helper: { engine: linuxEngine({}) } });
		await client.ensureInstalled();
		rmSync(helperPath);
		const gone = client.ensureInstalled();
		client.dispose();
		await assert.rejects(gone, /Linux helper closed because the Pi session ended\./);
	});

	test("a stdin error on a replaced child leaves the live child and its commands alone", async () => {
		install();
		const engine = linuxEngine({ look: ok(1), hang: silent() });
		const { client, children, spawn } = await linux({ helper: (list) => realisticChild(list, { engine }) });
		await client.command("look");
		children[0].kill();
		await client.command("look");
		const pending = client.command("hang", {}, { timeoutMs: 100 });
		await vi.waitFor(() => assert.equal(engine.requests.at(-1).cmd, "hang"));
		children[0].stdin.emit("error", new Error("late"));
		await assert.rejects(pending, /Helper command 'hang' timed out after 100ms\./);
		assert.deepEqual(children[1].signals, [], "the live child was not discarded");
		assert.equal(helperSpawns(spawn).length, 2);
	});

	test("child exit with a command in flight rejects it with the exit code", async () => {
		install();
		const engine = linuxEngine({ hang: silent() });
		const { client, children } = await linux({ helper: (list) => realisticChild(list, { engine }) });
		const pending = client.command("hang");
		await vi.waitFor(() => assert.equal(engine.requests.at(-1).cmd, "hang"));
		children[0].exit(7);
		await assert.rejects(pending, /Linux helper exited with code 7\./);
	});

	test("child killed by a signal reports the signal; unknown code is reported as such", async () => {
		install();
		const engine = linuxEngine({ hang: silent() });
		const { client, children } = await linux({ helper: (list) => realisticChild(list, { engine }) });
		const first = client.command("hang");
		await vi.waitFor(() => assert.equal(engine.requests.at(-1).cmd, "hang"));
		children[0].emit("exit", null, "SIGKILL");
		children[0].emit("close", null, "SIGKILL");
		await assert.rejects(first, /Linux helper exited on SIGKILL\./);
		const second = client.command("hang");
		await vi.waitFor(() => assert.equal(children.length, 2));
		await vi.waitFor(() => assert.equal(engine.requests.at(-1).cmd, "hang"));
		children[1].emit("exit", null, null);
		children[1].emit("close", null, null);
		await assert.rejects(second, /Linux helper exited with code unknown\./);
	});

	test("a runtime child error rejects in-flight commands and the next command respawns", async () => {
		install();
		const engine = linuxEngine({ hang: silent(), look: ok(1) });
		const { client, children, spawn } = await linux({ helper: (list) => realisticChild(list, { engine }) });
		const pending = client.command("hang");
		await vi.waitFor(() => assert.equal(engine.requests.at(-1).cmd, "hang"));
		children[0].fail(new Error("pipe broke"));
		await assert.rejects(pending, /^Error: pipe broke$/);
		assert.equal(await client.command("look"), 1);
		assert.equal(helperSpawns(spawn).length, 2);
	});

	test("stale exit and error events from a replaced child leave the live child and its commands alone", async () => {
		install();
		const engine = linuxEngine({ hang: silent(), look: ok(1) });
		const { client, children, spawn } = await linux({ helper: (list) => realisticChild(list, { engine }) });
		await client.command("look");
		children[0].exit(0);
		await client.command("look");
		const pending = client.command("hang", {}, { timeoutMs: 100 });
		await vi.waitFor(() => assert.equal(engine.requests.at(-1).cmd, "hang"));
		children[0].emit("exit", 1, null);
		children[0].emit("close", 1, null);
		children[0].emit("error", new Error("stale"));
		await assert.rejects(pending, /Helper command 'hang' timed out after 100ms\./);
		assert.equal(helperSpawns(spawn).length, 2);
		assert.equal(await client.command("look"), 1);
		assert.equal(helperSpawns(spawn).length, 2, "the live child was never cleared");
	});

	test("a helper that fails to spawn rejects the command with the spawn error", async () => {
		install();
		const { client } = await linux({ helper: { spawnError: new Error("EACCES") } });
		await assert.rejects(client.command("look"), /EACCES/);
	});

	test("concurrent commands during a respawn share one new child", async () => {
		install();
		const engine = linuxEngine({ look: ok(1) });
		const hold = {};
		let spawned = 0;
		const { client, children, spawn } = await linux({
			helper: (list) => realisticChild(list, { engine }, spawned++ ? hold : undefined),
		});
		await client.command("look");
		children[0].exit(0);
		const both = Promise.all([client.command("look"), client.command("look")]);
		await vi.waitFor(() => assert.equal(helperSpawns(spawn).length, 2), { interval: 1 });
		await vi.waitFor(() => assert.ok(hold.release), { interval: 1 });
		hold.release();
		assert.deepEqual(await both, [1, 1]);
		assert.equal(helperSpawns(spawn).length, 2);
	});
});

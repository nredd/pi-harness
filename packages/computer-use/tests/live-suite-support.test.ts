import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterAll, beforeAll, describe, onTestFinished, test } from "vitest";
import {
	assertLaunchedCheckoutHelper,
	assertLiveGrants,
	assertScreenUnlocked,
	isolatedHelperApp,
	liveLaunchMode,
} from "./fixtures/live-preflight.mjs";
import { createLaunchServicesHelper } from "./fixtures/owned-helper.mjs";
import { buildPasteboardGuard, holdPasteboard, parseRestoreOutcome } from "./fixtures/pasteboard-guard.mjs";

const SWIFT_BUILD_TIMEOUT_MS = 180_000;

function scratch(): string {
	return realpathSync(makeTestTempDir("cu-live-", onTestFinished));
}

function script(file: string, body: string): string {
	writeFileSync(file, `#!${process.execPath}\n${body}`);
	chmodSync(file, 0o755);
	return file;
}

const SERVE = `const socket = process.argv[process.argv.indexOf("--socket") + 1];
require("node:net").createServer((c) => c.end()).listen(socket);`;

/** A bundle running `body`, and an `open` stand-in that starts it detached, outside our process tree. */
function fakeLaunchServices(body: string, openTail = ""): { app: string; open: string } {
	const dir = scratch();
	const app = path.join(dir, "Helper.app");
	mkdirSync(path.join(app, "Contents", "MacOS"), { recursive: true });
	script(path.join(app, "Contents", "MacOS", "bridge"), body);
	const open = script(
		path.join(dir, "open"),
		`const [n, g, app, flag, ...args] = process.argv.slice(2);
if (n !== "-n" || g !== "-g" || flag !== "--args") process.exit(64);
require("node:child_process").spawn(app + "/Contents/MacOS/bridge", args, { detached: true, stdio: "ignore" }).unref();
${openTail}`,
	);
	return { app, open };
}

function assertNoneServing(socketPath: string): void {
	const escaped = socketPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	assert.throws(() => execFileSync("/usr/bin/pgrep", ["-f", `bridge serve --socket ${escaped}`]), { status: 1 });
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

describe("LaunchServices helper", () => {
	test("refuses the real `open` without the live opt-in", async () => {
		const helper = createLaunchServicesHelper("/nonexistent.app", { env: {} });
		onTestFinished(() => helper.dispose());
		await assert.rejects(helper.start(), /without PI_COMPUTER_USE_LIVE=1/);
	});

	test("starts, restarts and leaves no process behind", async () => {
		const { app, open } = fakeLaunchServices(SERVE);
		const helper = createLaunchServicesHelper(app, { open });
		onTestFinished(() => helper.dispose());
		await helper.start();
		const first = helper.pid;
		assert.ok(first && alive(first));
		await assert.rejects(helper.start(), /already started/);
		await helper.stop();
		assert.equal(alive(first), false);
		assert.equal(helper.pid, undefined);
		await helper.start();
		const second = helper.pid;
		assert.ok(second && second !== first);
		await helper.dispose();
		assert.equal(alive(second), false);
	});

	test("kills a helper that ignores SIGTERM", async () => {
		const { app, open } = fakeLaunchServices(`process.on("SIGTERM", () => {});\n${SERVE}`);
		const helper = createLaunchServicesHelper(app, { open, termMs: 300 });
		onTestFinished(() => helper.dispose());
		await helper.start();
		const pid = helper.pid;
		assert.ok(pid);
		await helper.stop();
		assert.equal(alive(pid), false);
	});

	test("reaps a helper that never binds", async () => {
		const { app, open } = fakeLaunchServices("setInterval(() => {}, 1000);");
		const helper = createLaunchServicesHelper(app, { open, bindMs: 2000 });
		onTestFinished(() => helper.dispose());
		await assert.rejects(helper.start(), /did not bind/);
		const pid = helper.pid;
		assert.ok(pid);
		await helper.stop();
		assert.equal(alive(pid), false);
	});

	test("waits for a launch that lands well after `open` gave up", async () => {
		// Like the real `runServer`, the fake recreates the socket directory, so a removed one stops nothing.
		const { app, open } = fakeLaunchServices(
			`const path = require("node:path");
require("node:fs").mkdirSync(path.dirname(process.argv[process.argv.indexOf("--socket") + 1]), { recursive: true });
${SERVE}`,
		);
		script(
			open,
			`const [, , app, , , , socket] = process.argv.slice(2);
require("node:child_process").spawn("/bin/sh", ["-c", 'sleep 1.5; exec "$EXE" serve --socket "$SOCK"'], {
	detached: true, stdio: "ignore", env: { ...process.env, EXE: app + "/Contents/MacOS/bridge", SOCK: socket },
}).unref();
process.exit(1);`,
		);
		const helper = createLaunchServicesHelper(app, { open });
		onTestFinished(() => helper.dispose());
		await assert.rejects(helper.start());
		// `stop`, not `dispose`, so a miss leaves the private directory to inspect.
		await helper.stop();
		await delay(500);
		assertNoneServing(helper.socketPath);
	});

	test("never reports success for a launch it could not observe", async () => {
		const { app, open } = fakeLaunchServices(SERVE);
		script(open, "process.exit(1);");
		const helper = createLaunchServicesHelper(app, { open, unseenMs: 200 });
		await assert.rejects(helper.start());
		await assert.rejects(helper.dispose(), /outcome unknown.*pgrep -fl '.*serve --socket/);
		assert.ok(existsSync(path.dirname(helper.socketPath)), "the directory stays while the outcome is open");
		rmSync(path.dirname(helper.socketPath), { recursive: true });
	});

	test("reaps what a failed `open` still launched", async () => {
		const { app, open } = fakeLaunchServices(SERVE, "process.exit(1);");
		const helper = createLaunchServicesHelper(app, { open });
		await assert.rejects(helper.start());
		await helper.dispose();
		assertNoneServing(helper.socketPath);
	});
});

describe("live preflight", () => {
	const refusing = (code: string) => () => Promise.reject(Object.assign(new Error(code), { code }));

	test("fails on a locked screen before any fixture", async () => {
		await assert.rejects(assertScreenUnlocked(refusing("screen_locked")), /the screen is locked/);
		await assertScreenUnlocked(refusing("invalid_args"));
		await assertScreenUnlocked(async () => ({}));
		await assert.rejects(assertScreenUnlocked(refusing("timeout")), { code: "timeout" });
	});

	test("accepts only the two launch modes", () => {
		assert.equal(liveLaunchMode({}), "direct");
		assert.equal(liveLaunchMode({ PI_COMPUTER_USE_LIVE_LAUNCH: "launchservices" }), "launchservices");
		assert.throws(() => liveLaunchMode({ PI_COMPUTER_USE_LIVE_LAUNCH: "1" }), /must be `direct` or `launchservices`/);
	});

	test("refuses an unset, installed or symlinked-to-installed helper", () => {
		const home = scratch();
		const installed = path.join(home, "Applications", "pi-computer-use.app");
		mkdirSync(installed, { recursive: true });
		const link = path.join(home, "link.app");
		symlinkSync(installed, link);
		const at = (app: string) => () => isolatedHelperApp({ PI_COMPUTER_USE_HELPER_APP_PATH: app }, home);
		assert.throws(() => isolatedHelperApp({}, home), /needs PI_COMPUTER_USE_HELPER_APP_PATH/);
		for (const app of [installed, link, installed.toUpperCase(), "/Applications/pi-computer-use.app"]) {
			assert.throws(at(app), /installed helper/);
		}
		const isolated = path.join(home, "build", "pi-computer-use.app");
		assert.equal(at(isolated)(), isolated);
	});

	test("names every missing grant and the repair for the mode", () => {
		assertLiveGrants({ accessibility: true, screenRecording: true }, "direct");
		assert.throws(
			() => assertLiveGrants({ accessibility: false, screenRecording: true }, "direct"),
			/no Accessibility grant \(diagnostics\.accessibility=false\).*launching terminal.*=launchservices/,
		);
		assert.throws(
			() => assertLiveGrants({}, "launchservices"),
			/no Accessibility and Screen Recording grant.*to pi-computer-use in System Settings/,
		);
	});

	test("accepts only the launched checkout build", () => {
		const appPath = path.join(scratch(), "Helper.app");
		const good = {
			pid: 42,
			parentPid: 1,
			executablePath: path.join(appPath, "Contents", "MacOS", "bridge"),
			buildIdentity: "1.0.0+abc",
		};
		const expected = { appPath, build: "1.0.0+abc", pid: 42 };
		assertLaunchedCheckoutHelper(good, expected);
		for (const [field, value] of Object.entries({
			pid: 43,
			parentPid: 7,
			executablePath: "/x",
			buildIdentity: "old",
		})) {
			assert.throws(
				() => assertLaunchedCheckoutHelper({ ...good, [field]: value }, expected),
				new RegExp(`helper ${field}`),
			);
		}
	});
});

// A private named pasteboard: the real clipboard is never read or written.
describe.runIf(process.platform === "darwin")("pasteboard guard", () => {
	const name = `pi-cu-test-${process.pid}-${Date.now()}`;
	let binary = "";
	let dispose: (() => void) | undefined;
	const run = (...args: string[]) => execFileSync(binary, [name, ...args], { encoding: "utf8" });
	const dump = () => JSON.parse(run("dump", "")) as [string, string | null][][];
	const hold = async () => {
		return holdPasteboard(binary, "probe", { name, env: {} });
	};

	beforeAll(() => {
		binary = buildPasteboardGuard(
			makeTestTempDir("cu-board-", (cleanup) => {
				dispose = cleanup;
			}),
		);
	}, SWIFT_BUILD_TIMEOUT_MS);
	afterAll(() => {
		if (binary) run("release", "");
		dispose?.();
	});

	test("refuses the general pasteboard without the live opt-in", async () => {
		await assert.rejects(holdPasteboard(binary, "probe", { env: {} }), /without PI_COMPUTER_USE_LIVE=1/);
	});

	test("reports a guard that cannot start", async () => {
		await assert.rejects(holdPasteboard("/nonexistent/guard", "probe", { name, env: {} }), { code: "ENOENT" });
		await assert.rejects(holdPasteboard("/usr/bin/false", "probe", { name, env: {} }), /did not start \(exit 1\)/);
	});

	test("restores every item and flavor after the probe", async () => {
		run("seed", "");
		const before = dump();
		assert.equal(before.length, 2);
		assert.ok(before.every((item) => item.length > 1));
		const held = await hold();
		run("text", "probe");
		assert.equal(await held.restore(), "restored");
		assert.deepEqual(dump(), before);
	});

	// `text` changes the count once, as the helper's write does; other text stands in for a probe the guard
	// is not allowed to read.
	test("restores after a confirmed write without reading it back", async () => {
		run("seed", "");
		const before = dump();
		const held = await hold();
		run("text", "not readable as the probe");
		held.wrote();
		assert.equal(await held.restore(), "restored");
		assert.deepEqual(dump(), before);
	});

	test("leaves a copy made after a confirmed write alone", async () => {
		run("seed", "");
		const held = await hold();
		run("text", "probe");
		held.wrote();
		run("text", "newer");
		assert.equal(await held.restore(), "superseded");
	});

	test("reports a copy that the probe write overwrote", async () => {
		run("seed", "");
		const before = dump();
		const held = await hold();
		run("text", "newer");
		run("text", "probe");
		held.wrote();
		assert.equal(await held.restore(), "restored-after-lost-copy");
		assert.deepEqual(dump(), before);
	});

	// On macOS 27.3 the UTF-16 flavor is unreadable to the guard here; after the restore it is derived again.
	test("brings back rich text whose derived flavor cannot be read", async () => {
		run("seed-rich", "");
		const before = dump();
		const types = before.flat().map(([type]) => type);
		assert.ok(types.includes("public.rtf") && types.includes("public.utf16-external-plain-text"));
		const held = await hold();
		run("text", "probe");
		held.wrote();
		assert.equal(await held.restore(), "restored");
		const after = dump().flat();
		assert.deepEqual(
			after.map(([type]) => type),
			types,
		);
		for (const [type, data] of before.flat()) {
			if (data !== null) assert.equal(new Map(after).get(type), data, type);
		}
	});

	test("fails by name, writing nothing, on a flavor it cannot save", async () => {
		run("seed-unsaveable", "");
		const before = dump();
		await assert.rejects(hold(), /left untouched, cannot save 'dev\.nredd\.pi-computer-use\.promise'/);
		assert.deepEqual(dump(), before);
	});

	test("names the flavor that cannot be saved, not one macOS derives again", async () => {
		run("seed-mixed", "");
		const before = dump();
		assert.ok(before.flat().some(([type, data]) => type === "public.utf16-external-plain-text" && data === null));
		await assert.rejects(hold(), /cannot save 'dev\.nredd\.pi-computer-use\.promise'/);
		assert.deepEqual(dump(), before);
		assert.equal(run("check-altered", "").trim(), "dev.nredd.pi-computer-use.twice");
	});

	test("calls a pasteboard it cannot list unreadable, and an empty one empty", () => {
		assert.equal(run("check-listed", "").trim(), "no no no yes yes yes");
	});

	test("accepts only the known restore outcomes", () => {
		assert.equal(parseRestoreOutcome("restored"), "restored");
		assert.equal(parseRestoreOutcome("superseded"), "superseded");
		for (const line of [undefined, "", "toString", "mismatch"]) {
			assert.throws(() => parseRestoreOutcome(line), /unknown restore outcome/);
		}
	});

	test("rejects a restore that reports nothing or something unknown", async () => {
		for (const tail of ["", `console.log("bogus");`]) {
			const fake = script(
				path.join(scratch(), "guard"),
				`console.log("ready");
process.stdin.resume().on("end", () => {${tail}});`,
			);
			const held = await holdPasteboard(fake, "probe", { name, env: {} });
			await assert.rejects(held.restore(), /unknown restore outcome/);
		}
	});

	test("leaves a newer copy and an untouched pasteboard alone", async () => {
		run("seed", "");
		const newer = await hold();
		run("text", "newer");
		assert.equal(await newer.restore(), "superseded");
		const after = dump();
		assert.equal(await (await hold()).restore(), "unchanged");
		assert.deepEqual(dump(), after);
	});
});

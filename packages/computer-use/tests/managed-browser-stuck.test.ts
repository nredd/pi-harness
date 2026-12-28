// A managed browser that survives SIGKILL is reported and its profile is still removed (nredd/pi-harness#712, Refs #645).
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, test, vi } from "vitest";

const spawned = vi.hoisted(() => ({ children: [] as ChildProcess[] }));

vi.mock("node:child_process", async (importOriginal) => {
	const original = await importOriginal<typeof import("node:child_process")>();
	return {
		...original,
		spawn: vi.fn((...args: Parameters<typeof original.spawn>) => {
			const child = original.spawn(...args);
			spawned.children.push(child);
			return child;
		}),
	};
});

const { shutdownComputerUseSession, testing } = await import("../src/bridge.ts");
const FAKE_BROWSER = fileURLToPath(new URL("fixtures/fake-browser.mjs", import.meta.url));

describe.skipIf(process.platform === "win32")("managed browser that outlives SIGKILL", () => {
	let scratch: string;

	beforeEach(({ onTestFinished }) => {
		scratch = makeTestTempDir("pi-cu-stuck-", onTestFinished);
		vi.stubEnv("TMPDIR", scratch);
		vi.stubEnv("FAKE_BROWSER_LOG", path.join(scratch, "launch.json"));
		vi.stubEnv("PI_COMPUTER_USE_CHROME_EXECUTABLE", FAKE_BROWSER);
		vi.stubEnv("PI_COMPUTER_USE_CDP_PORT", "");
	});
	afterEach(() => {
		// A test that failed or timed out may leave its browser running, with `kill` still stubbed.
		for (const child of spawned.children.splice(0)) ChildProcess.prototype.kill.call(child, "SIGKILL");
		vi.useRealTimers();
		vi.unstubAllEnvs();
	});

	test("shutdown gives up after SIGTERM and SIGKILL both go unanswered, and still removes the profile", async () => {
		await testing.performLaunchBrowser({});
		const child = spawned.children.at(-1);
		assert.ok(child, "the launch spawned a browser");
		const realKill = child.kill.bind(child);
		const signals: (NodeJS.Signals | number | undefined)[] = [];
		child.kill = (signal) => {
			signals.push(signal);
			return true;
		};
		const { profile } = JSON.parse(fs.readFileSync(path.join(scratch, "launch.json"), "utf8"));
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let finished = false;
		const shutdown = shutdownComputerUseSession().then(() => {
			finished = true;
		});
		for (let tick = 0; tick < 400 && !finished; tick += 1) {
			await vi.advanceTimersByTimeAsync(100);
			await new Promise((resolve) => setImmediate(resolve));
		}
		vi.useRealTimers();
		try {
			await shutdown;
			assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
			assert.equal(fs.existsSync(profile), false, "the profile is removed even though the browser never exited");
		} finally {
			realKill("SIGKILL");
		}
	});

	test("a browser that already exited is not signalled again at shutdown", async () => {
		await testing.performLaunchBrowser({});
		const child = spawned.children.at(-1);
		assert.ok(child, "the launch spawned a browser");
		const exited = new Promise((resolve) => child.once("exit", resolve));
		child.kill("SIGKILL");
		await exited;
		const kill = vi.spyOn(child, "kill");
		const { profile } = JSON.parse(fs.readFileSync(path.join(scratch, "launch.json"), "utf8"));
		await shutdownComputerUseSession();
		assert.deepEqual(
			kill.mock.calls.map(([signal]) => signal),
			["SIGTERM"],
			"SIGTERM is sent but nothing waits on a browser that is already gone",
		);
		assert.equal(fs.existsSync(profile), false);
	});
});

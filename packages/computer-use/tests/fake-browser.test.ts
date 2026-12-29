import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { onTestFinished, test, vi } from "vitest";

const FAKE_BROWSER = fileURLToPath(new URL("fixtures/fake-browser.mjs", import.meta.url));

/** Start the fake browser, print its pid and exit at once, before the browser has finished starting. */
const PARENT = `
const { spawn } = require("node:child_process");
const [fake, profile] = process.argv.slice(1);
const browser = spawn(process.execPath, [fake, "--remote-debugging-port=0", "--user-data-dir=" + profile], {
	stdio: "ignore",
	env: {
		...process.env,
		FAKE_BROWSER_LOG: profile + "/launch.json",
		FAKE_BROWSER_OWNER_PID: String(process.pid),
		FAKE_BROWSER_ORPHAN_MS: "100",
	},
});
process.stdout.write(String(browser.pid));
process.exit(0);
`;

function running(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

test.skipIf(process.platform === "win32")("the fake browser does not outlive the process that started it", async () => {
	const scratch = makeTestTempDir("pi-cu-orphan-", onTestFinished);
	const args = ["-e", PARENT, FAKE_BROWSER, scratch];
	const pid = Number(execFileSync(process.execPath, args, { encoding: "utf8", timeout: 15_000 }));
	onTestFinished(() => {
		if (running(pid)) process.kill(pid, "SIGKILL");
	});
	await vi.waitFor(() => assert.equal(running(pid), false), { timeout: 10_000, interval: 50 });
	assert.ok(existsSync(path.join(scratch, "launch.json")), "the fake browser died before it started");
});

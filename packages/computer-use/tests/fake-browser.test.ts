import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { onTestFinished, test, vi } from "vitest";

const FAKE_BROWSER = fileURLToPath(new URL("fixtures/fake-browser.mjs", import.meta.url));

/** Start the fake browser, print its pid once it has started, and exit without stopping it. */
const PARENT = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const [fake, profile, log] = process.argv.slice(1);
const browser = spawn(process.execPath, [fake, "--remote-debugging-port=0", "--user-data-dir=" + profile], {
	stdio: "ignore",
	env: { ...process.env, FAKE_BROWSER_LOG: log, FAKE_BROWSER_ORPHAN_MS: "100" },
});
setInterval(() => {
	if (!fs.existsSync(log)) return;
	process.stdout.write(String(browser.pid));
	process.exit(0);
}, 10);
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
	const args = ["-e", PARENT, FAKE_BROWSER, scratch, path.join(scratch, "launch.json")];
	const pid = Number(execFileSync(process.execPath, args, { encoding: "utf8", timeout: 15_000 }));
	onTestFinished(() => {
		if (running(pid)) process.kill(pid, "SIGKILL");
	});
	await vi.waitFor(() => assert.equal(running(pid), false), { timeout: 10_000, interval: 50 });
});

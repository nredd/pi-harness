// `ensureReady` leans on the client's probe of every helper process for the required features (nredd/pi-harness#2101).
import assert from "node:assert/strict";
import { chmod, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, test, vi } from "vitest";
import { REQUIRED_PLATFORM_INVARIANTS } from "../src/platform/architecture.ts";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetModules();
});

/** The real backend and client over a helper that reports `features` and logs each `diagnostics` request. */
async function backendOver(dir: string, features: (required: readonly string[]) => readonly string[]) {
	const executable = path.join(dir, "linux-bridge");
	const log = path.join(dir, "diagnostics.log");
	const setup = path.join(dir, "setup.cjs");
	await writeFile(setup, "");
	vi.stubEnv("PI_COMPUTER_USE_LINUX_HELPER_PATH", executable);
	vi.resetModules();
	const helper = await import("../src/platform/linux/helper.ts");
	const { linuxBackend } = await import("../src/platform/linux/backend.ts");
	const diagnostics = {
		protocolVersion: helper.LINUX_HELPER_PROTOCOL_VERSION,
		architectureVersion: 1,
		invariants: REQUIRED_PLATFORM_INVARIANTS,
		features: features(helper.LINUX_REQUIRED_HELPER_FEATURES),
		accessibility: true,
	};
	await writeFile(
		executable,
		`#!/usr/bin/env node
const fs = require("node:fs");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
	const request = JSON.parse(line);
	fs.appendFileSync(${JSON.stringify(log)}, request.cmd + "\\n");
	process.stdout.write(JSON.stringify({ protocolVersion: request.protocolVersion, id: request.id, ok: true, result: ${JSON.stringify(diagnostics)} }) + "\\n");
});
`,
	);
	await chmod(executable, 0o755);
	// Setup must not reach the real script: it stands for one that leaves the same helper in place.
	Object.assign(helper.linuxHelper, { setupHelperScript: setup });
	return {
		ready: () => linuxBackend.ensureReady({} as never, { lastPermissionCheckAt: 0 }),
		requests: async () => (await readFile(log, "utf8")).trim().split("\n").length,
		dispose: () => helper.resetLinuxHelper(),
	};
}

test("readiness refuses a helper missing a required feature", async ({ onTestFinished }) => {
	const fake = await backendOver(makeTestTempDir("pi-cu-ready-", onTestFinished), (required) => required.slice(1));
	onTestFinished(async () => {
		await fake.dispose();
	});
	await assert.rejects(fake.ready(), /failed validation: Linux helper lacks required features: snapshot-deadline\./);
});

test("readiness asks `diagnostics` once beyond the probe of a new helper process", async ({ onTestFinished }) => {
	const fake = await backendOver(makeTestTempDir("pi-cu-ready-", onTestFinished), (required) => required);
	onTestFinished(async () => {
		await fake.dispose();
	});
	await fake.ready();
	assert.equal(await fake.requests(), 2);
	await fake.ready();
	assert.equal(await fake.requests(), 3);
});

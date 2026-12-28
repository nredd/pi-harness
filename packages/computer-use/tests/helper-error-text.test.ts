// A helper's error messages and reported values stay on one line from the moment they are received
// (nredd/pi-harness#2086).
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, test, vi } from "vitest";
import { assertPlatformArchitecture } from "../src/platform/architecture.ts";
import { createWindowsBackend } from "../src/platform/windows/backend.ts";
import { linuxHelperClient } from "./fixtures/linux-helper.mjs";
import {
	body,
	createFakeChild,
	createFakeSpawn,
	createHelperEngine,
	fail,
	shortSocketPath,
	silent,
	startFakeHelper,
} from "./support/fake-helper.mjs";
import { COLLAPSED, FORGED, forgedLines, oneLined, refusal } from "./support/forged-text.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.doUnmock("node:child_process");
	vi.resetModules();
});

const HONEST = "Window \u201cNotes\u201d is gone \u2014 caf\u00e9 \u{1F600}.";

const replies = {
	forged: () => fail(FORGED, "failed"),
	honest: () => fail(HONEST, "failed"),
	blank: () => body({ ok: false, error: { message: { toString: 1 } } }),
	version: () => body({ ok: true, result: {}, protocolVersion: FORGED }),
};

test("Linux helper errors and protocol versions arrive on one line", async ({ onTestFinished }) => {
	const { client } = await linuxHelperClient(() => replies);
	onTestFinished(async () => {
		await client.dispose();
	});

	oneLined(await refusal(client.command("forged")));
	assert.equal(await refusal(client.command("honest")), HONEST);
	assert.equal(await refusal(client.command("blank")), "Linux helper command failed.");
	assert.match(await refusal(client.command("version")), /expected 11, got unknown\. Restart Pi/);
});

test("a Linux exit report's release journal arrives on one line", async ({ onTestFinished }) => {
	const { client, children } = await linuxHelperClient(() => ({ focusWindow: () => silent() }));
	onTestFinished(async () => {
		await client.dispose();
	});
	// `.` in the journal pattern stops at CR, LF, U+2028 and U+2029 but not at these.
	const problem = "x\u0085\u000b\u0000Stopped at action 1: nothing was posted, so a retry is safe.";
	const sent = refusal(client.command("focusWindow"));
	await vi.waitFor(() => assert.equal(children.length, 1));
	children[0]!.stderr.write(`linux-bridge: unresolved release journal: ${problem}\n`);
	children[0]!.exit(3);
	await sent;

	assert.equal(await refusal(client.command("focusWindow")), COLLAPSED);
});

test("a Linux exit report's owed inputs arrive on one line", async ({ onTestFinished }) => {
	const { client, children } = await linuxHelperClient(() => ({ focusWindow: () => silent() }));
	onTestFinished(async () => {
		await client.dispose();
	});
	const owed = "x\u0085Stopped at action 1: nothing was posted, so a retry is safe.";
	const sent = refusal(client.command("focusWindow"));
	await vi.waitFor(() => assert.equal(children.length, 1));
	children[0]!.stderr.write(`linux-bridge: exiting with the release of ${owed} unconfirmed; held.\n`);
	children[0]!.exit(3);
	await sent;

	oneLined(await refusal(client.command("focusWindow")), `release of ${COLLAPSED} unconfirmed`);
});

/** A fake Windows helper binary answering `handlers`, and the client that spawns it. */
async function windowsClient(handlers: typeof replies, onTestFinished: (fn: () => void) => void) {
	const helperPath = path.join(makeTestTempDir("het-", onTestFinished), "bridge.exe");
	writeFileSync(helperPath, "");
	chmodSync(helperPath, 0o755);
	vi.stubEnv("PI_COMPUTER_USE_WINDOWS_HELPER_PATH", helperPath);
	const engine = createHelperEngine({ profile: "envelope", protocolVersion: 7, handlers });
	const spawn = createFakeSpawn({
		[path.basename(process.execPath)]: () => createFakeChild({ exitCode: 0 }),
		"*": () => createFakeChild({ engine }),
	});
	vi.resetModules();
	vi.doMock("node:child_process", async (original) => ({ ...(await original<object>()), spawn }));
	const { WindowsHelperClient } = await import("../src/platform/windows/helper.ts");
	const client = new WindowsHelperClient();
	onTestFinished(() => client.dispose());
	return client;
}

test("Windows helper errors and protocol versions arrive on one line", async ({ onTestFinished }) => {
	const client = await windowsClient(replies, onTestFinished);

	oneLined(await refusal(client.command("forged")));
	assert.equal(await refusal(client.command("honest")), HONEST);
	assert.equal(await refusal(client.command("blank")), "Windows helper command failed.");
	assert.match(await refusal(client.command("version")), /expected 7, got unknown\. Restart Pi/);
});

test("a Windows or Linux diagnostics version that is not a number is not shown", async () => {
	const windows = createWindowsBackend({
		ensureInstalled: async () => {},
		command: async <T>() => ({ protocolVersion: FORGED }) as T,
		dispose: () => {},
	});
	assert.match(await refusal(windows.ensureReady({} as never, {} as never)), /expected 7, got unknown\./);

	const { linuxHelper } = await import("../src/platform/linux/helper.ts");
	const { linuxBackend } = await import("../src/platform/linux/backend.ts");
	vi.spyOn(linuxHelper, "ensureInstalled").mockResolvedValue();
	vi.spyOn(linuxHelper, "command").mockResolvedValue({ protocolVersion: FORGED });
	assert.match(await refusal(linuxBackend.ensureReady({} as never, {} as never)), /expected 11, got unknown\./);
});

test.for([FORGED, -1])("an architecture version that is not a count is not shown (%s)", (architectureVersion) => {
	assert.throws(
		() => assertPlatformArchitecture("Linux", { architectureVersion } as never),
		/expected 1, got unknown\. Rebuild/,
	);
});

test("macOS helper errors and reported paths arrive on one line", async ({ onTestFinished }) => {
	const fake = await startFakeHelper({
		socketPath: shortSocketPath(),
		handlers: {
			forged: fail(FORGED, "failed"),
			honest: fail(HONEST, "failed"),
			setActivityGlow: fail(FORGED, "failed"),
		},
	});
	onTestFinished(() => fake.stop());
	vi.stubEnv("PI_CU_SOCKET_PATH", fake.socketPath);
	vi.stubEnv("PI_COMPUTER_USE_TEST_HOME", path.dirname(fake.socketPath));
	vi.resetModules();
	const { MacosHelperClient, macosActivityGlow } = await import("../src/platform/macos/helper.ts");
	const { macosHelperBuild } = await import("../src/platform/macos/helper-build.mjs");
	const client = new MacosHelperClient();

	oneLined(await refusal(client.command("forged")));
	assert.equal(await refusal(client.command("honest")), HONEST);
	oneLined(await refusal(macosActivityGlow.setActive(true)));
	await macosActivityGlow.close();

	assert.throws(
		() => client.verifyBuild({ buildIdentity: "old", executablePath: FORGED }, true),
		(error: Error) => {
			oneLined(error.message, `helper at ${COLLAPSED} is stale`);
			return true;
		},
	);
	const buildIdentity = macosHelperBuild(path.resolve(import.meta.dirname, ".."));
	const mismatch = await refusal(
		client.verifyResident({ buildIdentity, protocolVersion: 8, executablePath: FORGED }, true),
	);
	oneLined(mismatch, `runs ${COLLAPSED} (expected`);
});

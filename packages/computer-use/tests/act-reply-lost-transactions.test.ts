// `act_ui` transactions over the real macOS and Windows helper clients and scripted fake helpers (#1379): a reply
// lost after the write stops the transaction as `unknown`, one lost before the write still throws. The bridge
// tests in `bridge-desktop-act.test.mjs` hand-build `reply_lost`; here the client produces it.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, test, vi } from "vitest";
import type { UiAction } from "../src/contract.ts";
import { macosHelperBuild } from "../src/platform/macos/helper-build.mjs";
import type { HelperActResult, PlatformActRequest } from "../src/platform/types.ts";
import { installFakeDesktop } from "./support/fake-desktop.mjs";
import type { HelperHandler } from "./support/fake-helper.mjs";
import {
	createFakeChild,
	createFakeSpawn,
	createHelperEngine,
	drop,
	ok,
	shortSocketPath,
	silent,
	startFakeHelper,
} from "./support/fake-helper.mjs";
import { desktopDetails } from "./support/tool-details.ts";

type Execution = ReturnType<typeof desktopDetails>["execution"];
type ActOptions = { timeoutMs?: number; signal?: AbortSignal };

const matchingBuild = macosHelperBuild(fileURLToPath(new URL("../", import.meta.url)));
const press: UiAction = { action: "press", ref: "@e2" };
const worked = ok({ outcome: "worked", performed: { delivery: "pid" } });
const STOP = "More input may have been delivered.";
const cleanups: (() => unknown)[] = [];
const clients: { dispose?: () => void }[] = [];

afterEach(async () => {
	for (const client of clients.splice(0)) client.dispose?.();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.doUnmock("node:child_process");
	vi.doUnmock("node:os");
	vi.resetModules();
	for (let cleanup = cleanups.pop(); cleanup; cleanup = cleanups.pop()) await cleanup();
});

/** The fake desktop, observed, with `backend.act` forwarded to `send(request, options)` and every call counted. */
async function transaction(
	onTestFinished: Parameters<typeof installFakeDesktop>[0],
	send: (request: PlatformActRequest, options: ActOptions | undefined) => Promise<unknown> | unknown,
) {
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await fake.observe();
	// Imported now: the helper loaders reset the module registry, and the fake's backend is the one the bridge uses.
	const { currentPlatformBackend } = await import("../src/platform/index.ts");
	currentPlatformBackend.act = async (request, options) => {
		fake.actCalls.push(request);
		return (await send(request, options)) as HelperActResult;
	};
	return {
		fake,
		act: (actions: UiAction[], signal?: AbortSignal) => fake.call(fake.bridge.executeAct, { stateId, actions }, signal),
	};
}

/** A `MacosHelperClient` on a scripted fake daemon, as `helper.ts` would see it in production. */
async function macos(tmp: string, handlers: Record<string, HelperHandler>) {
	const appPath = path.join(tmp, "pi-computer-use.app");
	const executable = path.join(appPath, "Contents", "MacOS", "bridge");
	mkdirSync(path.dirname(executable), { recursive: true });
	writeFileSync(executable, "#!/bin/sh\n");
	chmodSync(executable, 0o755);
	const fake = await startFakeHelper({
		socketPath: shortSocketPath(),
		protocolVersion: 8,
		handlers,
		diagnostics: { buildIdentity: matchingBuild },
	});
	cleanups.push(() => fake.stop());
	vi.resetModules();
	vi.stubEnv("PI_COMPUTER_USE_HELPER_APP_PATH", appPath);
	vi.stubEnv("PI_CU_SOCKET_PATH", fake.socketPath);
	vi.doMock("node:os", async (original) => {
		const actual = await original<typeof import("node:os")>();
		const patched = { ...actual, homedir: () => tmp };
		return { ...patched, default: patched };
	});
	const { MacosHelperClient } = await import("../src/platform/macos/helper.ts");
	return { fake, client: new MacosHelperClient() };
}

/** A `WindowsHelperClient` on a scripted fake stdio helper. */
async function windows(handlers: Record<string, HelperHandler>) {
	const engine = createHelperEngine({ profile: "envelope", protocolVersion: 6, handlers, platform: "Windows" });
	const spawn = createFakeSpawn({ "*": () => createFakeChild({ engine }) });
	vi.resetModules();
	vi.doMock("node:child_process", async (original) => ({
		...(await original<typeof import("node:child_process")>()),
		spawn,
	}));
	const { WindowsHelperClient } = await import("../src/platform/windows/helper.ts");
	const client = new WindowsHelperClient();
	clients.push(client);
	vi.spyOn(client, "ensureInstalled").mockResolvedValue(undefined);
	return { engine, client };
}

/** Assert the stop `act_ui` reports for a step whose reply was lost, at 0-based step `at` of a completed prefix. */
function assertUnknownStop(execution: Execution, text: string, at: number, cause?: RegExp) {
	assert.equal(execution.outcome, "unknown");
	assert.equal(execution.stoppedAt, at);
	assert.deepEqual(
		execution.steps?.map(({ outcome }) => outcome),
		[...Array(at).fill("worked"), "unknown"],
		"the completed prefix is kept",
	);
	assert.equal(execution.error?.code, "reply_lost");
	assert.deepEqual(execution.evidence, { deliveryUncertain: true });
	assert.match(text, new RegExp(`^Stopped at action ${at + 1} \\(reply_lost\\)\\. ${STOP}`));
	assert.match(text, /Do not replay the transaction/);
	if (cause) assert.match(execution.error?.message ?? "", cause);
}

/** Validate the error `act_ui` throws when an abort lands after step 2 was written: the unknown stop survives. */
function isAbortStop(error: Error & { code?: string; execution?: Execution }) {
	assert.equal(error.code, "reply_lost");
	assert.match(error.message, /^Stopped at action 2 \(reply_lost\)\./);
	assert.match(error.message, /Do not replay the transaction/);
	assert.equal(error.execution?.outcome, "unknown");
	assert.equal(error.execution?.stoppedAt, 1);
	return true;
}

describe("macOS", () => {
	test("an act whose reply never arrives after the write stops as unknown", async ({ onTestFinished }) => {
		const tmp = makeTestTempDir("arl-", onTestFinished);
		const { fake: helper, client } = await macos(tmp, { act: [worked, silent()] });
		const { fake, act } = await transaction(onTestFinished, (request, options) =>
			// Only the step meant to be lost gets the short deadline; the first needs connect, build probe and round trip.
			client.command("act", { ...request }, { ...options, timeoutMs: fake.actCalls.length === 2 ? 100 : 5_000 }),
		);
		const result = await act([press, press, press]);
		assert.equal(fake.actCalls.length, 2, "nothing after the lost reply is dispatched");
		assert.equal(helper.requests.filter(({ cmd }) => cmd === "act").length, 2);
		assertUnknownStop(desktopDetails(result).execution, fake.text(result), 1, /timed out after 100ms/);
	});

	test("a helper that disconnects after the write stops as unknown", async ({ onTestFinished }) => {
		const tmp = makeTestTempDir("arl-", onTestFinished);
		const { client } = await macos(tmp, { act: [worked, drop()] });
		const { fake, act } = await transaction(onTestFinished, (request, options) =>
			client.command("act", { ...request }, options),
		);
		const result = await act([press, press]);
		assertUnknownStop(desktopDetails(result).execution, fake.text(result), 1, /disconnected before replying/);
	});

	test("an abort after the write stops as unknown and keeps the stop text", async ({ onTestFinished }) => {
		const tmp = makeTestTempDir("arl-", onTestFinished);
		const { fake: helper, client } = await macos(tmp, { act: [worked, silent()] });
		const controller = new AbortController();
		const { fake, act } = await transaction(onTestFinished, async (request, options) => {
			const pending = client.command("act", { ...request }, options);
			if (fake.actCalls.length === 2) {
				await vi.waitFor(() => assert.equal(helper.requests.filter(({ cmd }) => cmd === "act").length, 2));
				controller.abort();
			}
			return await pending;
		});
		await assert.rejects(() => act([press, press], controller.signal), isAbortStop);
	});

	test("a timeout during the build probe, before the act is written, still throws", async ({ onTestFinished }) => {
		const tmp = makeTestTempDir("arl-", onTestFinished);
		const { fake: helper, client } = await macos(tmp, { act: worked });
		await client.command("diagnostics");
		helper.script("diagnostics", silent());
		const { act } = await transaction(onTestFinished, (request, options) =>
			client.daemonCommand("act", { ...request }, 100, options?.signal),
		);
		await assert.rejects(
			() => act([press, press]),
			(error: Error & { code?: string; execution?: unknown }) => {
				assert.equal(error.code, "helper_timeout");
				assert.equal(error.execution, undefined);
				return true;
			},
		);
		assert.ok(!helper.requests.some(({ cmd }) => cmd === "act"), "the act was never written");
	});
});

describe("Windows", () => {
	test("a helper exit after a written act stops the transaction as unknown", async ({ onTestFinished }) => {
		const { client } = await windows({ act: [worked, drop()] });
		const { fake, act } = await transaction(onTestFinished, (request, options) =>
			client.command("act", { ...request }, options),
		);
		const result = await act([press, press, press]);
		assert.equal(fake.actCalls.length, 2, "nothing after the lost reply is dispatched");
		assertUnknownStop(desktopDetails(result).execution, fake.text(result), 1, /exited before replying/);
	});

	test("an abort after a written act keeps the unknown stop", async ({ onTestFinished }) => {
		const { engine, client } = await windows({ act: [worked, silent()] });
		const controller = new AbortController();
		const { fake, act } = await transaction(onTestFinished, async (request, options) => {
			const pending = client.command("act", { ...request }, options);
			if (fake.actCalls.length === 2) {
				await vi.waitFor(() => assert.equal(engine.requests.filter(({ cmd }) => cmd === "act").length, 2));
				controller.abort();
			}
			return await pending;
		});
		await assert.rejects(() => act([press, press], controller.signal), isAbortStop);
	});
});

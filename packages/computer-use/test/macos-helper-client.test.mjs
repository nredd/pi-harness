// Drives `MacosHelperClient` and the activity-glow connection against `support/fake-helper.mjs`: real
// unix socket and NDJSON framing, faked `spawn` (ps, open, setup script). No Swift helper runs.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { chmodSync, mkdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { macosHelperBuild } from "../src/platform/macos/helper-build.mjs";
import { resolveMacosHelperAppPath } from "../src/platform/macos/helper-path.mjs";
import { HelperPeerError } from "../src/platform/macos/helper-peer.mjs";
import {
	createFakeChild,
	createFakeSpawn,
	drop,
	effect,
	fail,
	malformed,
	ok,
	raw,
	shortSocketPath,
	silent,
	slow,
	split,
	startFakeHelper,
} from "../tests/support/fake-helper.mjs";
import { buildPeerApp, startPeerServer } from "../tests/support/peer-server.mjs";

// Cases that wait out the client's own fixed timers (30 x 100 ms probe loop, 400 ms restart pause, 2 s glow
// timeout). Longest alone: ~5.9 s; budget is ~7x that (#312).
const SLOW_MS = 45_000;
const matchingBuild = macosHelperBuild(fileURLToPath(new URL("../", import.meta.url)));

const cleanups = [];
let tmp;
let appPath;
let executable;

beforeEach(({ onTestFinished }) => {
	tmp = makeTestTempDir("mhc-", onTestFinished);
	appPath = path.join(tmp, "fake-helper.app");
	executable = path.join(appPath, "Contents", "MacOS", "bridge");
});

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.doUnmock("node:child_process");
	vi.doUnmock("../src/platform/macos/helper-peer.mjs");
	vi.doUnmock("node:net");
	vi.doUnmock("node:os");
	vi.resetModules();
	while (cleanups.length) await cleanups.pop()();
});

function installExecutable() {
	mkdirSync(path.dirname(executable), { recursive: true });
	writeFileSync(executable, "#!/bin/sh\n");
	chmodSync(executable, 0o755);
}

/**
 * Import a fresh `helper.ts` (its socket path, app path and external-socket flag are module constants).
 * `external: true` sets `PI_CU_SOCKET_PATH`; otherwise the default socket path is in effect and `node:net`
 * redirects every connection to the fake's short path. `spawn` replaces `node:child_process.spawn`.
 * Peer authentication is replaced by `peer` (accepting by default): the fake server runs in this process, not in
 * the helper bundle. `peer: null` keeps the real check, for real server processes.
 */
async function load({ external, fake, spawn, peer = async () => ({ pid: 1 }) }) {
	vi.resetModules();
	if (peer)
		vi.doMock("../src/platform/macos/helper-peer.mjs", async (original) => ({
			...(await original()),
			authenticateHelperPeer: peer,
		}));
	// Keep the guarded app and the explicit app identical even when no spawn mock opts into LIVE.
	vi.stubEnv("PI_COMPUTER_USE_TEST_HOME", tmp);
	vi.stubEnv("PI_COMPUTER_USE_HELPER_APP_PATH", appPath);
	if (external) vi.stubEnv("PI_CU_SOCKET_PATH", fake.socketPath);
	else vi.stubEnv("PI_CU_SOCKET_PATH", undefined);
	if (spawn) {
		// This fixture intercepts every spawn, including `open`; no live app is started.
		vi.stubEnv("PI_COMPUTER_USE_LIVE", "1");
		vi.doMock("node:child_process", async (original) => ({ ...(await original()), spawn }));
	}
	// Always: the default socket path must never be the host's real one, even for an external override.
	vi.doMock("node:os", async (original) => {
		const actual = await original();
		const patched = { ...actual, homedir: () => tmp };
		return { ...patched, default: patched };
	});
	if (!external) {
		vi.doMock("node:net", async (original) => {
			const actual = await original();
			const patched = {
				...actual,
				createConnection: (_target, ...rest) => actual.createConnection(fake.socketPath, ...rest),
			};
			return { ...patched, default: patched };
		});
	}
	const helper = await import("../src/platform/macos/helper.ts");
	assert.equal(helper.HELPER_APP_EXECUTABLE_PATH, executable);
	return helper;
}

async function fakeOn({ protocol = 8, ...options } = {}) {
	const socketPath = shortSocketPath();
	const fake = await startFakeHelper({
		socketPath,
		protocolVersion: protocol,
		...options,
		// Managed effect connections also require the mapped executable identity.
		diagnostics: { buildIdentity: matchingBuild, ...options.diagnostics },
	});
	cleanups.push(async () => {
		await fake.stop();
	});
	return fake;
}

test("headless launch guard fails before invoking LaunchServices", async () => {
	const fake = await fakeOn();
	const spawn = createFakeSpawn({});
	const { MacosHelperClient } = await load({ external: false, fake, spawn });
	vi.stubEnv("PI_COMPUTER_USE_TEST_HOME", tmp);
	vi.stubEnv("PI_COMPUTER_USE_LIVE", undefined);
	await assert.rejects(
		new MacosHelperClient().launchDaemon(),
		/refusing to launch the production helper app from a test without PI_COMPUTER_USE_LIVE=1/,
	);
	assert.equal(spawn.calls.length, 0);
});

test("headless daemon startup propagates the launch refusal", async () => {
	const fake = await fakeOn();
	const spawn = createFakeSpawn({});
	const { MacosHelperClient } = await load({ external: false, fake, spawn });
	vi.stubEnv("PI_COMPUTER_USE_TEST_HOME", tmp);
	vi.stubEnv("PI_COMPUTER_USE_LIVE", undefined);
	const client = new MacosHelperClient();
	vi.spyOn(client, "probeResident").mockResolvedValue(false);
	await assert.rejects(client.ensureDaemon(), /refusing to launch the production helper app from a test/);
	assert.equal(spawn.calls.length, 0);
});

test("headless setup guard refuses installation after an absent resident", async () => {
	const fake = await fakeOn();
	const spawn = createFakeSpawn({});
	const { MacosHelperClient } = await load({ external: false, fake, spawn });
	vi.stubEnv("PI_COMPUTER_USE_TEST_HOME", tmp);
	vi.stubEnv("PI_COMPUTER_USE_LIVE", undefined);
	const client = new MacosHelperClient();
	vi.spyOn(client, "probeResident").mockResolvedValue(false);
	await assert.rejects(client.ensureInstalled(), /Headless tests must not install or launch/);
	assert.equal(spawn.calls.length, 0);
});

describe("daemon commands over the socket", () => {
	test("round trips flat requests with sequential ids and joins split frames", async () => {
		const fake = await fakeOn({ handlers: { look: split(ok({ roots: [1, 2] }), 3) } });
		const { MacosHelperClient } = await load({ external: true, fake });
		const client = new MacosHelperClient();
		assert.deepEqual(await client.command("look", { app: "Finder" }), { roots: [1, 2] });
		const [first, ...rest] = fake.requests.filter((request) => request.cmd === "look");
		assert.deepEqual(first.raw, { id: "req_2", cmd: "look", app: "Finder" });
		assert.equal(rest.length, 0);
		assert.equal(fake.requests[0].cmd, "diagnostics", "command() probes the daemon first");
	});

	test("keyboard stops carry the posted prefix without retry", async () => {
		const fake = await fakeOn({
			handlers: {
				desktopInput: {
					kind: "reply",
					body: { ok: false, error: { code: "app_blocked", evidence: { postedUnits: 1 } } },
				},
			},
		});
		const { MacosHelperClient } = await load({ external: true, fake });
		await assert.rejects(new MacosHelperClient().command("desktopInput", { action: "key" }, { timeoutMs: 30_000 }), {
			code: "app_blocked",
			evidence: { postedUnits: 1 },
		});
		// Sent once, never retried; the deadline's value is `tests/keyboard-deadline-clock.test.ts`'s job.
		assert.equal(fake.requests.filter(({ cmd }) => cmd === "desktopInput").length, 1);
	});

	test("error replies become HelperCommandError with the helper's code and message", async () => {
		const fake = await fakeOn({
			handlers: {
				click: fail("Accessibility permission is required.", "permission_denied"),
				bare: { kind: "reply", body: { ok: false } },
				odd: raw('{"id":"x","ok":"yes"}\n'),
			},
		});
		const { MacosHelperClient, HelperCommandError } = await load({ external: true, fake });
		const client = new MacosHelperClient();
		await assert.rejects(client.command("click"), (error) => {
			assert.ok(error instanceof HelperCommandError);
			assert.equal(error.name, "HelperCommandError");
			assert.equal(error.code, "permission_denied");
			assert.equal(error.message, "Accessibility permission is required.");
			return true;
		});
		await assert.rejects(client.command("bare"), (error) => {
			assert.equal(error.message, "Daemon command 'bare' failed.");
			assert.equal(error.code, undefined);
			return true;
		});
		await assert.rejects(client.command("odd"), /Daemon command 'odd' failed\./, "ok must be exactly true");
		await assert.doesNotReject(client.command("diagnostics"), "the daemon stays usable after command errors");
	});

	test("a malformed or non-object reply after the write is reply_lost, not a plain transport error (#1379)", async () => {
		const fake = await fakeOn({ handlers: { look: malformed(), act: malformed(), nul: raw("null\n") } });
		const { MacosHelperClient, HelperTransportError } = await load({ external: true, fake });
		const client = new MacosHelperClient();
		for (const cmd of ["look", "act", "nul"]) {
			await assert.rejects(client.command(cmd), (error) => {
				assert.ok(error instanceof HelperTransportError, cmd);
				assert.equal(error.code, "reply_lost", `${cmd}: the request was written, so delivery is unknown`);
				assert.equal(error.cause.code, "helper_malformed");
				return true;
			});
			assert.equal(client.daemonAvailable, false);
		}
	});

	test("a malformed diagnostics reply, which the probe retries, stays helper_malformed", async () => {
		const fake = await fakeOn({ handlers: { diagnostics: malformed() } });
		const { MacosHelperClient } = await load({ external: true, fake });
		await assert.rejects(new MacosHelperClient().daemonCommand("diagnostics", {}, 5_000), {
			name: "HelperTransportError",
			code: "helper_malformed",
		});
	});

	test("times out on a silent or slow helper with a transport error", async () => {
		const fake = await fakeOn({ handlers: { hang: silent(), late: slow(400, ok({})) } });
		const { MacosHelperClient, HelperTransportError } = await load({ external: true, fake });
		const client = new MacosHelperClient();
		for (const cmd of ["hang", "late"]) {
			await assert.rejects(client.command(cmd, {}, { timeoutMs: 60 }), (error) => {
				assert.ok(error instanceof HelperTransportError, cmd);
				assert.equal(error.name, "HelperTransportError");
				assert.equal(error.code, "reply_lost", `${cmd}: the request was written, so delivery is unknown (#1379)`);
				assert.equal(error.cause.code, "helper_timeout");
				assert.match(error.message, new RegExp(`Daemon command '${cmd}' timed out after 60ms\\.`));
				return true;
			});
			assert.equal(client.daemonAvailable, false, `${cmd} forces a re-probe`);
		}
	});

	// #725: a helper that drops the socket before replying fails at once with a coded transport error,
	// not at the command timeout. Timing is asserted as "well before the timeout" (no exact bound).
	test("a helper that disconnects mid-command rejects at once as reply_lost caused by helper_disconnected (#725)", async () => {
		const fake = await fakeOn({ handlers: { crash: drop() } });
		const { MacosHelperClient, HelperTransportError } = await load({ external: true, fake });
		const client = new MacosHelperClient();
		const timeoutMs = 30_000;
		const started = Date.now();
		await assert.rejects(client.command("crash", {}, { timeoutMs }), (error) => {
			assert.ok(error instanceof HelperTransportError);
			assert.equal(error.code, "reply_lost");
			assert.equal(error.cause.code, "helper_disconnected");
			assert.match(error.message, /disconnected before replying to 'crash'/);
			assert.doesNotMatch(error.message, /timed out/);
			return true;
		});
		assert.ok(Date.now() - started < timeoutMs / 2, "the disconnect must not wait out the command timeout");
		assert.equal(client.daemonAvailable, false);
	});

	test("a partial reply cut off by a disconnect is a disconnect, and the next command still works", async () => {
		const fake = await fakeOn();
		fake.script(
			"half",
			effect(() => setTimeout(() => fake.disconnectAll(), 20), raw('{"id":"req_2","ok":tr')),
		);
		const { MacosHelperClient } = await load({ external: true, fake });
		const client = new MacosHelperClient();
		await assert.rejects(
			client.command("half", {}, { timeoutMs: 30_000 }),
			(error) => error.code === "reply_lost" && error.cause.code === "helper_disconnected",
		);
		assert.equal(client.daemonAvailable, false);
		assert.equal((await client.command("diagnostics")).protocolVersion, 8);
	});

	test("a reply that is followed at once by a disconnect resolves, not helper_disconnected (#725)", async () => {
		const fake = await fakeOn();
		fake.script(
			"last",
			effect(() => setTimeout(() => fake.disconnectAll(), 0), ok({ done: true })),
		);
		const { MacosHelperClient } = await load({ external: true, fake });
		const client = new MacosHelperClient();
		assert.deepEqual(await client.command("last", {}, { timeoutMs: 30_000 }), { done: true });
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(client.daemonAvailable, true, "the close after a settled reply is ignored");
	});

	test("a disconnect releases the abort listener, so a later abort cannot settle the command again (#725)", async () => {
		const fake = await fakeOn({ handlers: { crash: drop() } });
		const { MacosHelperClient } = await load({ external: true, fake });
		const client = new MacosHelperClient();
		const controller = new AbortController();
		const removed = vi.spyOn(controller.signal, "removeEventListener");
		await assert.rejects(
			client.command("crash", {}, { signal: controller.signal, timeoutMs: 30_000 }),
			(error) => error.code === "reply_lost" && error.cause.code === "helper_disconnected",
		);
		assert.ok(
			removed.mock.calls.some(([type]) => type === "abort"),
			"the abort listener is removed on disconnect",
		);
		controller.abort();
	});

	test("an abort signal cancels an in-flight command", async () => {
		const fake = await fakeOn({ handlers: { hang: silent() } });
		const { MacosHelperClient } = await load({ external: true, fake });
		const client = new MacosHelperClient();
		const controller = new AbortController();
		const pending = client.command("hang", {}, { signal: controller.signal, timeoutMs: 5_000 });
		await vi.waitFor(() => assert.ok(fake.requests.some((request) => request.cmd === "hang")));
		controller.abort();
		await assert.rejects(pending, (error) => {
			assert.match(error.message, /^Operation aborted\.$/);
			assert.equal(error.code, "reply_lost", "the request was written, so delivery is unknown (#1379)");
			return true;
		});
	});

	describe("a socket error after the write (#1379)", () => {
		/** Mock `node:net` so the test can fail the act write or reset the socket; other writes pass through. */
		function mockNet({ failWrite = false } = {}) {
			const sockets = [];
			vi.doMock("node:net", async (original) => {
				const actual = await original();
				const patched = {
					...actual,
					createConnection: (...args) => {
						const socket = actual.createConnection(...args);
						const write = socket.write.bind(socket);
						socket.write = (line, callback) => {
							if (failWrite && String(line).includes('"cmd":"act"')) {
								const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
								setImmediate(() => {
									callback?.(epipe);
									socket.emit("error", epipe);
								});
								return false;
							}
							return write(line, callback);
						};
						sockets.push(socket);
						return socket;
					},
				};
				return { ...patched, default: patched };
			});
			return sockets;
		}

		test("a reset while the reply is pending is reply_lost", async () => {
			const sockets = mockNet();
			const fake = await fakeOn();
			fake.script(
				"act",
				effect(
					() => sockets.at(-1).emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })),
					silent(),
				),
			);
			const { MacosHelperClient } = await load({ external: true, fake });
			await assert.rejects(new MacosHelperClient().command("act", {}, { timeoutMs: 5_000 }), (error) => {
				assert.equal(error.code, "reply_lost");
				assert.match(error.cause.message, /ECONNRESET/);
				return true;
			});
		});

		test("a write that fails outright keeps its own error, never reply_lost", async () => {
			mockNet({ failWrite: true });
			const fake = await fakeOn();
			const { MacosHelperClient } = await load({ external: true, fake });
			await assert.rejects(new MacosHelperClient().command("act", {}, { timeoutMs: 5_000 }), (error) => {
				assert.equal(error.name, "HelperTransportError");
				assert.equal(error.code, undefined);
				assert.match(error.message, /EPIPE/);
				return true;
			});
		});
	});

	describe("before the command is written (#1379)", () => {
		test("a timeout or abort during the build probe stays a plain transport error", async () => {
			const fake = await fakeOn();
			const { MacosHelperClient } = await load({ external: true, fake });
			const client = new MacosHelperClient();
			await client.command("diagnostics");
			fake.script("diagnostics", silent());
			await assert.rejects(client.daemonCommand("act", {}, 60), (error) => {
				assert.equal(error.code, "helper_timeout");
				return true;
			});
			const controller = new AbortController();
			const pending = client.daemonCommand("act", {}, 5_000, controller.signal);
			await vi.waitFor(() => assert.ok(fake.requests.filter((request) => request.cmd === "diagnostics").length >= 3));
			controller.abort();
			await assert.rejects(pending, (error) => error.message === "Operation aborted." && error.code === undefined);
			assert.ok(!fake.requests.some((request) => request.cmd === "act"), "the command was never written");
		});

		test("a build probe that drops the socket is a plain disconnect", async () => {
			const fake = await fakeOn();
			const { MacosHelperClient } = await load({ external: true, fake });
			const client = new MacosHelperClient();
			await client.command("diagnostics");
			fake.script("diagnostics", drop());
			await assert.rejects(client.daemonCommand("act", {}, 5_000), (error) => error.code === "helper_disconnected");
			assert.ok(!fake.requests.some((request) => request.cmd === "act"));
		});

		test("a diagnostics timeout keeps helper_timeout for the resident probe", async () => {
			const fake = await fakeOn({ handlers: { diagnostics: silent() } });
			const { MacosHelperClient } = await load({ external: true, fake });
			await assert.rejects(new MacosHelperClient().daemonCommand("diagnostics", {}, 60), (error) => {
				assert.equal(error.code, "helper_timeout");
				return true;
			});
		});
	});

	test("an already aborted signal rejects at once and no request reaches the helper (#735)", async () => {
		const fake = await fakeOn({ handlers: { look: ok(1) } });
		const { MacosHelperClient } = await load({ external: true, fake });
		const client = new MacosHelperClient();
		await assert.rejects(client.command("look", {}, { signal: AbortSignal.abort() }), /Operation aborted\./);
		await assert.rejects(client.daemonCommand("look", {}, 5_000, AbortSignal.abort()), /Operation aborted\./);
		assert.equal(fake.requests.length, 0);
		assert.equal(await client.command("look"), 1, "the client still works afterwards");
	});

	test("a socket connection error is a transport error, and a non-Error rejection is wrapped", async () => {
		const fake = await fakeOn();
		const { MacosHelperClient, HelperTransportError } = await load({ external: true, fake });
		const client = new MacosHelperClient();
		await fake.stop();
		await assert.rejects(client.daemonCommand("diagnostics", {}, 500), HelperTransportError);
		vi.spyOn(client, "ensureDaemon").mockResolvedValue(true);
		vi.spyOn(client, "daemonCommand").mockRejectedValue("boom");
		await assert.rejects(client.command("x"), (error) => error instanceof Error && error.message === "boom");
	});
});

describe("daemon availability", () => {
	test("ensureDaemon is a no-op once the daemon answered, and retries until a late daemon appears", async () => {
		const fake = await fakeOn();
		const { MacosHelperClient } = await load({ external: true, fake });
		const client = new MacosHelperClient();
		assert.equal(await client.ensureDaemon(), true);
		const probes = fake.requests.length;
		assert.equal(await client.ensureDaemon(), true);
		assert.equal(fake.requests.length, probes);

		await fake.stop();
		const late = new MacosHelperClient();
		setTimeout(() => void fake.start(), 250);
		assert.equal(await late.ensureDaemon(), true);
	});

	test(
		"ensureDaemon gives up after 30 probes, command() reports the unavailable daemon, abort interrupts the wait",
		async () => {
			const fake = await fakeOn();
			await fake.stop();
			const { MacosHelperClient, HelperTransportError, HELPER_APP_PATH } = await load({ external: true, fake });
			const client = new MacosHelperClient();
			await assert.rejects(client.command("look"), (error) => {
				assert.ok(error instanceof HelperTransportError);
				assert.equal(error.message, `pi-computer-use helper app daemon is unavailable at ${HELPER_APP_PATH}.`);
				return true;
			});
			const controller = new AbortController();
			const waiting = client.ensureDaemon(controller.signal);
			setTimeout(() => controller.abort(), 150);
			await assert.rejects(waiting, /aborted/);
			await assert.rejects(client.ensureDaemon(AbortSignal.abort()), /aborted/);
		},
		SLOW_MS,
	);

	test(
		"restart shuts the daemon down, waits and reconnects; failure to come back throws",
		async () => {
			installExecutable();
			const fake = await fakeOn({ diagnostics: { executablePath: executable, executableId: statExecutableId() } });
			const { MacosHelperClient, HELPER_APP_PATH } = await load({ external: false, fake, spawn: createFakeSpawn({}) });
			const client = new MacosHelperClient();
			fake.relaunchAfterExit();
			await client.restart();
			assert.deepEqual(
				fake.requests.map((request) => request.cmd),
				["diagnostics", "diagnostics", "shutdown", "diagnostics"],
			);
			assert.equal(fake.requests[2].raw.id.startsWith("req_"), true);

			// The default shutdown exits the fake; with no relaunch it stays down.
			fake.relaunchAfterExit(false);
			await assert.rejects(client.restart(), (error) => {
				assert.equal(
					error.message,
					`pi-computer-use helper did not come back after restart. Helper app: ${HELPER_APP_PATH}`,
				);
				return true;
			});
		},
		SLOW_MS,
	);

	test(
		"restart ignores a failing shutdown and reconnects to the surviving daemon",
		async () => {
			installExecutable();
			const fake = await fakeOn({
				diagnostics: { executablePath: executable, executableId: statExecutableId() },
				handlers: { shutdown: fail("cannot stop", "internal_error") },
			});
			const { MacosHelperClient } = await load({ external: false, fake });
			await new MacosHelperClient().restart();
			assert.deepEqual(
				fake.requests.map((request) => request.cmd),
				["diagnostics", "diagnostics", "shutdown", "diagnostics"],
			);
		},
		SLOW_MS,
	);

	test("an external socket is never installed or launched", async () => {
		const fake = await fakeOn();
		const spawn = createFakeSpawn({});
		const { MacosHelperClient, HelperTransportError, HELPER_SOCKET_PATH } = await load({ external: true, fake, spawn });
		const client = new MacosHelperClient();
		await client.ensureInstalled();
		await assert.rejects(client.launchDaemon(), (error) => {
			assert.ok(error instanceof HelperTransportError);
			assert.equal(error.message, `External helper socket is unavailable at ${HELPER_SOCKET_PATH}.`);
			return true;
		});
		assert.equal(spawn.calls.length, 0);
	});
});

describe("diagnostics", () => {
	test("normalises the helper's diagnostics and caches them", async () => {
		const fake = await fakeOn({
			diagnostics: {
				protocolVersion: 8.9,
				architectureVersion: "3",
				invariants: ["a", 1, "b"],
				pid: 42.5,
				parentPid: 9,
				parentAppName: "Ghostty",
				parentBundleId: "com.mitchellh.ghostty",
				parentPath: "/Applications/Ghostty.app",
				executablePath: "/x/bridge",
				executableId: "18446744071562067969:1152921500312611962",
				macOS: "15.1",
				arch: "arm64",
				accessibility: true,
				screenRecording: false,
			},
		});
		const { MacosHelperClient } = await load({ external: true, fake });
		const client = new MacosHelperClient();
		assert.equal(client.diagnostics, undefined);
		const diagnostics = await client.diagnosticsCommand();
		assert.deepEqual(diagnostics, {
			protocolVersion: 8,
			architectureVersion: 3,
			invariants: ["a", "b"],
			pid: 42,
			parentPid: 9,
			parentAppName: "Ghostty",
			parentBundleId: "com.mitchellh.ghostty",
			parentPath: "/Applications/Ghostty.app",
			executablePath: "/x/bridge",
			executableId: "18446744071562067969:1152921500312611962",
			os: "15.1",
			arch: "arm64",
			accessibility: true,
			screenRecording: false,
		});
		assert.equal(client.diagnostics, diagnostics);
	});

	test("tolerates a sparse result with zero and false defaults, but an external helper needs its protocol", async () => {
		const fake = await fakeOn({
			handlers: { diagnostics: [{ kind: "reply", body: { ok: true } }, ok({ protocolVersion: 8 })] },
		});
		const { MacosHelperClient } = await load({ external: true, fake });
		const client = new MacosHelperClient();
		await assert.rejects(client.diagnosticsCommand(), { code: "helper_protocol", message: /reports protocol 0;/ });
		const diagnostics = await client.diagnosticsCommand();
		assert.equal(diagnostics.architectureVersion, 0);
		assert.deepEqual(diagnostics.invariants, []);
		assert.equal(diagnostics.parentPid, undefined);
		assert.equal(diagnostics.accessibility, false);
		assert.equal("executableId" in diagnostics, false);
	});

	test.each(["", "01:2", "1:0", "-1:2", "1:2\ninjected", "18446744073709551616:1", "1:18446744073709551616", 42, null])(
		"drops malformed executableId %j from diagnostics",
		async (executableId) => {
			const fake = await fakeOn({ diagnostics: { executableId } });
			const { MacosHelperClient } = await load({ external: true, fake });
			const diagnostics = await new MacosHelperClient().diagnosticsCommand();
			assert.equal(diagnostics.executableId, undefined);
		},
	);
});

test.each([8, 6])("external daemon from another executable with protocol %s is never restarted", async (protocol) => {
	const fake = await fakeOn({ protocol, diagnostics: { executablePath: path.join(tmp, "other", "bridge") } });
	const spawn = createFakeSpawn({});
	const { MacosHelperClient } = await load({ external: true, fake, spawn });
	const client = new MacosHelperClient();
	if (protocol === 8) assert.equal((await client.ensureProtocol()).protocolVersion, 8);
	else await assert.rejects(client.ensureProtocol(), /reports protocol 6; expected 8.*operator/);
	await assert.rejects(client.restart(), /restarted by its operator/);
	assert.deepEqual(
		fake.requests.map(({ cmd }) => cmd),
		protocol === 8 ? ["diagnostics", "diagnostics"] : ["diagnostics"],
	);
	assert.deepEqual(spawn.calls, []);
});

function statExecutableId(filePath = executable) {
	const stats = statSync(filePath, { bigint: true });
	return `${BigInt.asUintN(64, stats.dev)}:${BigInt.asUintN(64, stats.ino)}`;
}

describe("ensureProtocol", () => {
	async function protocolRig({ diagnostics = {}, install = true } = {}) {
		if (install) installExecutable();
		const defaultId = install ? { executableId: statExecutableId() } : {};
		const fake = await fakeOn({ diagnostics: { executablePath: executable, ...defaultId, ...diagnostics } });
		const spawn = createFakeSpawn({});
		const mod = await load({ external: false, fake, spawn });
		return { fake, spawn, ...mod, client: new mod.MacosHelperClient() };
	}

	/**
	 * A matching-build daemon that is not the installed helper is refused with `helper_mismatch`: never shut down,
	 * relaunched or stopped, and the client drops its cached availability so the next command probes again.
	 */
	async function assertRefused(rig, reason) {
		// `reason` is literal text: paths can hold regex metacharacters.
		const { client, fake, spawn, HelperCommandError, HELPER_SOCKET_PATH, RESIDENT_MISMATCH_REPAIR } = rig;
		await client.ensureDaemon();
		await assert.rejects(client.ensureProtocol(), (error) => {
			assert.ok(error instanceof HelperCommandError);
			assert.equal(error.code, "helper_mismatch");
			assert.ok(error.message.includes(reason), error.message);
			assert.equal(
				error.message.startsWith(`pi-computer-use helper at ${HELPER_SOCKET_PATH} has this package's build but `),
				true,
			);
			assert.equal(error.message.endsWith(`; it was not restarted or stopped. ${RESIDENT_MISMATCH_REPAIR}`), true);
			return true;
		});
		assert.equal(client.daemonAvailable, false);
		assert.deepEqual(
			fake.requests.map(({ cmd }) => cmd),
			["diagnostics", "diagnostics"],
			"only read-only probes: no shutdown",
		);
		assert.equal(
			spawn.calls.some(({ command }) => command === "open"),
			false,
			"nothing is relaunched",
		);
	}

	test("accepts a current daemon without restarting or reading its start time", async () => {
		const { client, fake, spawn } = await protocolRig({ diagnostics: { pid: 77 } });
		assert.equal((await client.ensureProtocol()).protocolVersion, 8);
		assert.equal(
			fake.requests.some((request) => request.cmd === "shutdown"),
			false,
		);
		assert.deepEqual(spawn.calls, [], "no `ps`: start time is not compared");
	});

	test("accepts a daemon whose executable is a symlink to the installed one", async () => {
		installExecutable();
		const link = path.join(tmp, "link-bridge");
		symlinkSync(executable, link);
		const { client } = await protocolRig({ diagnostics: { executablePath: link } });
		await assert.doesNotReject(client.ensureProtocol());
	});

	test("refuses a matching-build daemon that reports another protocol", async () => {
		await assertRefused(await protocolRig({ diagnostics: { protocolVersion: 6 } }), " reports protocol 6 (expected 8)");
	});

	test("refuses a daemon that reports no executable path", async () => {
		const rig = await protocolRig({ diagnostics: { executablePath: undefined } });
		await assertRefused(rig, `reports no executable path (expected ${rig.HELPER_APP_EXECUTABLE_PATH})`);
	});

	test("refuses a daemon launched from another executable (unresolvable paths compare resolved)", async () => {
		const elsewhere = path.join(tmp, "elsewhere", "bridge");
		const rig = await protocolRig({ install: false, diagnostics: { executablePath: elsewhere } });
		await assertRefused(rig, `runs ${elsewhere} (expected ${rig.HELPER_APP_EXECUTABLE_PATH})`);
	});

	test("refuses a matching-build daemon whose mapped executable predates a replaced binary, then accepts the new binary regardless of timestamps", async () => {
		const rig = await protocolRig();
		const oldId = statExecutableId();
		// Keep the old inode allocated (as a running process mapping it does) while installing the replacement.
		renameSync(executable, `${executable}.running`);
		installExecutable();
		const newId = statExecutableId();
		assert.notEqual(oldId, newId);
		await assertRefused(rig, `runs executable ${oldId} (expected ${newId} at ${rig.HELPER_APP_EXECUTABLE_PATH})`);
		assert.equal(
			rig.formatExecutableId(-2147483647n, 1152921500312611962n),
			"18446744071562067969:1152921500312611962",
		);

		// Even if the binary carries a future timestamp (clock rollback or restored archive), matching dev:ino passes.
		const future = new Date(Date.now() + 86_400_000);
		utimesSync(executable, future, future);
		rig.fake.diagnostics.executableId = newId;
		assert.equal((await rig.client.ensureProtocol()).executableId, newId);
	});

	test("refuses a daemon whose executableId differs only in device", async () => {
		const rig = await protocolRig();
		const stats = statSync(executable, { bigint: true });
		const expectedId = statExecutableId();
		const wrongDevId = `${BigInt.asUintN(64, stats.dev) + 1n}:${BigInt.asUintN(64, stats.ino)}`;
		rig.fake.diagnostics.executableId = wrongDevId;
		await assertRefused(
			rig,
			`runs executable ${wrongDevId} (expected ${expectedId} at ${rig.HELPER_APP_EXECUTABLE_PATH})`,
		);
	});

	test.each([undefined, "", "01:2", "1:0", "bad\ninjected", "18446744073709551616:1"])(
		"refuses a daemon with missing or invalid executableId %j without echoing untrusted text",
		async (executableId) => {
			appPath = path.join(tmp, "bad", "fake-helper.app");
			executable = path.join(appPath, "Contents", "MacOS", "bridge");
			const rig = await protocolRig({ diagnostics: { executableId } });
			const expectedId = statExecutableId();
			await assertRefused(
				rig,
				`reports no executable identity (expected ${expectedId} at ${rig.HELPER_APP_EXECUTABLE_PATH})`,
			);
			await assert.rejects(rig.client.ensureProtocol(), (error) => {
				assert.ok(error.message.includes(rig.HELPER_APP_EXECUTABLE_PATH));
				// Numeric invalid IDs could also occur in the trusted stat or temporary path.
				if (executableId === "bad\ninjected") assert.equal(error.message.includes(executableId), false);
				return true;
			});
		},
	);

	test.each([
		["removed", () => rmSync(executable), (exe) => `cannot inspect installed executable ${exe} (ENOENT)`],
		[
			"a directory",
			() => {
				rmSync(executable);
				mkdirSync(executable);
			},
			(exe) => `installed executable ${exe} is not a regular file`,
		],
	])("refuses a resident when the installed executable is %s", async (_label, mutate, expected) => {
		const rig = await protocolRig();
		mutate();
		await assertRefused(rig, expected(rig.HELPER_APP_EXECUTABLE_PATH));
	});
});

describe("install, launch and runProcess", () => {
	test("skips setup when the helper is already installed", async () => {
		installExecutable();
		const fake = await fakeOn();
		const spawn = createFakeSpawn({});
		const { MacosHelperClient } = await load({ external: false, fake, spawn });
		await new MacosHelperClient().ensureInstalled();
		assert.equal(spawn.calls.length, 0);
	});

	test("runs the setup script in runtime mode when missing, then verifies the install", async () => {
		const fake = await fakeOn();
		await fake.stop();
		const spawn = createFakeSpawn({
			[path.basename(process.execPath)]: () => {
				installExecutable();
				return { exitCode: 0 };
			},
		});
		const { MacosHelperClient } = await load({ external: false, fake, spawn });
		await new MacosHelperClient().ensureInstalled();
		const [call] = spawn.calls;
		assert.equal(call.command, process.execPath);
		assert.deepEqual(call.args.slice(1), ["--runtime"]);
		assert.match(call.args[0], /scripts[\\/]setup-helper\.mjs$/);
		assert.equal(call.options.env.ELECTRON_RUN_AS_NODE, "1");
		assert.equal(call.options.env.BUN_BE_BUN, "1");
	});

	test("fails when setup succeeds but installs nothing, or exits non-zero", async () => {
		const fake = await fakeOn();
		await fake.stop();
		let route = { exitCode: 0 };
		const spawn = createFakeSpawn({ [path.basename(process.execPath)]: () => route });
		const { MacosHelperClient, HELPER_APP_PATH } = await load({ external: false, fake, spawn });
		const client = new MacosHelperClient();
		await assert.rejects(
			client.ensureInstalled(),
			new Error(`Failed to install pi-computer-use helper app at ${HELPER_APP_PATH}.`),
		);
		route = { exitCode: 2, stderr: "swiftc missing\n", stdout: "partial\n" };
		await assert.rejects(
			client.ensureInstalled(),
			/Command failed \(2\): .*setup-helper\.mjs --runtime\nswiftc missing\npartial$/,
		);
	});

	test("launchDaemon opens the app bundle on the daemon socket and ensureDaemon then connects", async () => {
		installExecutable();
		const fake = await fakeOn();
		await fake.stop();
		const spawn = createFakeSpawn({
			open: () => {
				void fake.start();
				return { exitCode: 0 };
			},
		});
		const { MacosHelperClient, HELPER_APP_PATH, HELPER_SOCKET_PATH } = await load({ external: false, fake, spawn });
		assert.equal(await new MacosHelperClient().ensureDaemon(), true);
		const open = spawn.calls.find((call) => call.command === "open");
		assert.deepEqual(open.args, ["-n", "-g", HELPER_APP_PATH, "--args", "serve", "--socket", HELPER_SOCKET_PATH]);
	});

	test(
		"a failing launch is tolerated and the unavailable daemon is reported",
		async () => {
			const fake = await fakeOn();
			await fake.stop();
			const spawn = createFakeSpawn({ open: { spawnError: new Error("open: not found") } });
			const { MacosHelperClient } = await load({ external: false, fake, spawn });
			assert.equal(await new MacosHelperClient().ensureDaemon(), false);
			assert.equal(spawn.calls.filter((call) => call.command === "open").length, 1);
		},
		SLOW_MS,
	);

	// #1235: `open -n` starts a new instance on every call, so concurrent callers must share one launch.
	describe("concurrent ensureDaemon callers", () => {
		/**
		 * A stopped fake; `open` runs each route in turn. Past the routes, the first `open` brings the fake up after
		 * `delayMs` and later ones are only counted: one startup per rig, settled before the fake stops.
		 */
		async function launchRig(routes = [], delayMs = 150) {
			const fake = await fakeOn();
			await fake.stop();
			let timer;
			let startup;
			const spawn = createFakeSpawn({
				open: () => {
					const route = routes.shift();
					if (route) return route;
					timer ??= setTimeout(() => {
						startup = fake.start();
						// Surfaced by the cleanup's await; handled here so a failure is not unhandled meanwhile.
						startup.catch(() => undefined);
					}, delayMs);
					return { exitCode: 0 };
				},
			});
			cleanups.push(async () => {
				clearTimeout(timer);
				await startup;
			});
			const { MacosHelperClient } = await load({ external: false, fake, spawn });
			const opens = () => spawn.calls.filter(({ command }) => command === "open").length;
			return { client: new MacosHelperClient(), opens, spawn };
		}

		test("share one launch while the helper cold-starts", async () => {
			const { client, opens } = await launchRig();
			assert.deepEqual(await Promise.all([client.ensureDaemon(), client.ensureDaemon(), client.ensureDaemon()]), [
				true,
				true,
				true,
			]);
			assert.equal(opens(), 1);
		});

		test(
			"a later caller after a failed start launches afresh",
			async () => {
				// The first `open` exits without bringing the helper up, so the probe loop gives up.
				const { client, opens } = await launchRig([{ exitCode: 0 }]);
				assert.equal(await client.ensureDaemon(), false);
				assert.equal(opens(), 1);
				assert.equal(await client.ensureDaemon(), true, "the failed start is not joined");
				assert.equal(opens(), 2);
			},
			SLOW_MS,
		);

		test(
			"poll sleeps remove abort listeners",
			async () => {
				const child = createFakeChild({ hang: true });
				const { client, opens } = await launchRig([child]);
				const originalProbe = client.probeResident.bind(client);
				const counts = [];
				const timers = new Set();
				let exited = false;
				vi.spyOn(client, "probeResident").mockImplementation(async (signal) => {
					if (exited) counts.push(["probe", getEventListeners(signal, "abort").length]);
					const result = await originalProbe(signal);
					if (exited && !result) {
						const timer = setTimeout(() => {
							timers.delete(timer);
							counts.push(["sleep", getEventListeners(signal, "abort").length]);
						}, 0);
						timers.add(timer);
					}
					return result;
				});
				const controller = new AbortController();
				const pending = client.ensureDaemon(controller.signal);
				const rejected = assert.rejects(pending, /Operation aborted\./);
				let sharedStart;
				try {
					await vi.waitFor(() => assert.equal(opens(), 1), { timeout: 15_000 });
					sharedStart = client.pendingStart;
					exited = true;
					child.exit(0);
					await vi.waitFor(() => assert.ok(counts.filter(([phase]) => phase === "sleep").length >= 3), {
						timeout: 15_000,
					});
					assert.ok(counts.filter(([phase]) => phase === "probe").length >= 3);
					assert.ok(
						counts.every(([phase, count]) => count === (phase === "sleep" ? 1 : 0)),
						JSON.stringify(counts),
					);
				} finally {
					for (const timer of timers) clearTimeout(timer);
					controller.abort();
					await rejected;
					if (sharedStart) {
						await sharedStart.promise.catch(() => undefined);
						assert.equal(getEventListeners(sharedStart.controller.signal, "abort").length, 0);
					}
				}
			},
			SLOW_MS,
		);

		test("a handoff can bind after the last waiter aborts and another launch starts", async () => {
			const fake = await fakeOn();
			await fake.stop();
			const hung = createFakeChild({ hang: true });
			let launches = 0;
			const spawn = createFakeSpawn({ open: () => (++launches === 1 ? hung : { exitCode: 0 }) });
			const { MacosHelperClient } = await load({ external: false, fake, spawn });
			const client = new MacosHelperClient();
			const controller = new AbortController();
			const abandoned = client.ensureDaemon(controller.signal);
			await vi.waitFor(() => assert.equal(spawn.calls.length, 1));
			controller.abort();
			await assert.rejects(abandoned, /Operation aborted\./);
			const fresh = client.ensureDaemon();
			await vi.waitFor(() => assert.equal(spawn.calls.length, 2));
			await fake.start();
			assert.deepEqual(hung.signals, ["SIGTERM"]);
			assert.equal(await fresh, true);
		});

		test("a propagation-stopping listener cannot keep an abandoned start alive", async () => {
			const hung = createFakeChild({ hang: true });
			const { client, opens } = await launchRig([hung]);
			const controller = new AbortController();
			controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
			const abandoned = client.ensureDaemon(controller.signal);
			await vi.waitFor(() => assert.equal(opens(), 1));
			controller.abort();
			assert.deepEqual(hung.signals, ["SIGTERM"]);
			const fresh = client.ensureDaemon();
			await assert.rejects(abandoned, /Operation aborted\./);
			assert.equal(await fresh, true);
			assert.equal(opens(), 2);
		});

		test("a synthetic abort event does not abandon a live waiter", async () => {
			const { client } = await launchRig();
			let finishProbe;
			const probe = vi.spyOn(client, "probeResident").mockImplementation(
				() =>
					new Promise((resolve) => {
						finishProbe = resolve;
					}),
			);
			const controller = new AbortController();
			controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
			const first = client.ensureDaemon(controller.signal);
			controller.signal.dispatchEvent(new Event("abort"));
			assert.equal(controller.signal.aborted, false);
			const second = client.ensureDaemon();
			assert.equal(probe.mock.calls.length, 1);
			finishProbe(true);
			assert.deepEqual(await Promise.all([first, second]), [true, true]);
		});

		test("a reentrant abort listener cannot join an abandoned start", async () => {
			const { client } = await launchRig();
			let probes = 0;
			vi.spyOn(client, "probeResident").mockImplementation((signal) => {
				probes += 1;
				if (probes > 1) return Promise.resolve(true);
				return new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(new Error("Operation aborted.")), { once: true });
				});
			});
			const controller = new AbortController();
			let fresh;
			controller.signal.addEventListener("abort", (event) => {
				event.stopImmediatePropagation();
				fresh = client.ensureDaemon();
			});
			const abandoned = client.ensureDaemon(controller.signal);
			controller.abort();
			await assert.rejects(abandoned, /Operation aborted\./);
			assert.equal(await fresh, true);
			assert.equal(probes, 2);
		});

		test("one caller's abort ends only its own wait", async () => {
			const { client, opens } = await launchRig([], 300);
			const controller = new AbortController();
			const aborted = client.ensureDaemon(controller.signal);
			const other = client.ensureDaemon();
			await vi.waitFor(() => assert.equal(opens(), 1));
			controller.abort();
			await assert.rejects(aborted, /Operation aborted\./);
			assert.equal(await other, true);
			assert.equal(opens(), 1);
		});

		test("a start every caller abandoned is aborted, and later callers share a fresh one", async () => {
			const hung = createFakeChild({ hang: true });
			const { client, opens } = await launchRig([hung], 300);
			const controller = new AbortController();
			const abandoned = client.ensureDaemon(controller.signal);
			await vi.waitFor(() => assert.equal(opens(), 1));
			controller.abort();
			await assert.rejects(abandoned, /Operation aborted\./);
			assert.deepEqual(hung.signals, ["SIGTERM"], "the abandoned launch is killed");
			// Created while the abandoned start is still settling: it must neither join nor be cleared by that start.
			const later = client.ensureDaemon();
			await vi.waitFor(() => assert.equal(opens(), 2));
			const joined = client.ensureDaemon();
			assert.deepEqual(await Promise.all([later, joined]), [true, true], "neither inherits the abort");
			assert.equal(opens(), 2);
		});

		test("a caller arriving in the same turn as the last abort starts afresh", async () => {
			const hung = createFakeChild({ hang: true });
			const { client, opens } = await launchRig([hung]);
			const controllers = [new AbortController(), new AbortController()];
			const waits = controllers.map((controller) => client.ensureDaemon(controller.signal));
			await vi.waitFor(() => assert.equal(opens(), 1));
			// No await between the aborts and the newcomer: the start must already count as abandoned.
			for (const controller of controllers) controller.abort();
			const fresh = client.ensureDaemon();
			assert.deepEqual(hung.signals, ["SIGTERM"], "the abandoned launch is killed");
			for (const wait of waits) await assert.rejects(wait, /Operation aborted\./);
			assert.equal(await fresh, true);
			assert.equal(opens(), 2);
		});
	});

	describe("runProcess", () => {
		async function runner(routes) {
			const spawn = createFakeSpawn({ tool: routes });
			const { runProcess } = await load({ external: true, fake: await fakeOn(), spawn });
			return { runProcess, spawn };
		}

		test("resolves on exit 0 and forwards env", async () => {
			const { runProcess, spawn } = await runner({ exitCode: 0, stdout: "fine" });
			await runProcess("tool", ["a"], 1_000, undefined, { X: "1" });
			assert.deepEqual(spawn.calls[0].options.env, { X: "1" });
		});

		test("rejects with trimmed output on a non-zero exit, and without output when silent", async () => {
			const noisy = await runner({ exitCode: 3, stderr: " bad \n", stdout: " out \n" });
			await assert.rejects(
				noisy.runProcess("tool", ["a", "b"], 1_000),
				new Error("Command failed (3): tool a b\nbad\nout"),
			);
			const quiet = await runner({ exitCode: 1 });
			await assert.rejects(quiet.runProcess("tool", [], 1_000), new Error("Command failed (1): tool"));
		});

		test("kills and rejects on timeout", async () => {
			let child;
			const { runProcess } = await runner(() => (child = createFakeChild({ hang: true })));
			await assert.rejects(runProcess("tool", ["x"], 20), new Error("Command timed out after 20ms: tool x"));
			assert.deepEqual(child.signals, ["SIGTERM"]);
		});

		test("kills and rejects on abort, and refuses an already aborted signal", async () => {
			let child;
			const { runProcess, spawn } = await runner(() => (child = createFakeChild({ hang: true })));
			const controller = new AbortController();
			const running = runProcess("tool", [], 5_000, controller.signal);
			controller.abort();
			await assert.rejects(running, /Operation aborted\./);
			assert.deepEqual(child.signals, ["SIGTERM"]);
			await assert.rejects(runProcess("tool", [], 5_000, AbortSignal.abort()), /Operation aborted\./);
			assert.equal(spawn.calls.length, 1);
		});

		test("rejects with the spawn error", async () => {
			const { runProcess } = await runner({ spawnError: new Error("spawn tool ENOENT") });
			await assert.rejects(runProcess("tool", [], 1_000), /spawn tool ENOENT/);
		});
	});
});

describe("peer authentication", () => {
	/**
	 * A matching helper whose every self-report is correct, reached through the managed socket or through an
	 * override the default pathname links to, with a scripted kernel peer check.
	 */
	async function peerRig({ route = "managed", peer }) {
		installExecutable();
		const fake = await fakeOn({
			diagnostics: { executablePath: executable, executableId: statExecutableId(), pid: process.pid },
			handlers: { look: ok({}), setActivityGlow: ok({}) },
		});
		const external = route !== "managed";
		if (route === "alias") {
			const managed = path.join(tmp, "Library", "Caches", "pi-computer-use", "bridge.sock");
			mkdirSync(path.dirname(managed), { recursive: true });
			symlinkSync(fake.socketPath, managed);
		}
		const spawn = createFakeSpawn({});
		const mod = await load({ external, fake, spawn, peer });
		cleanups.push(() => mod.macosActivityGlow.close());
		const client = new mod.MacosHelperClient();
		const sent = () => fake.requests.map(({ cmd }) => cmd).filter((cmd) => cmd !== "diagnostics");
		return { fake, spawn, client, sent, ...mod };
	}

	const refusal = (reason) => async () => {
		throw new HelperPeerError(reason, `injected ${reason}`);
	};

	/** Every refusal is `helper_mismatch`, names the reason, and nothing but read-only probes reached the helper. */
	async function assertUnauthenticated(promise, reason, rig) {
		await assert.rejects(promise, (error) => {
			assert.equal(error.code, "helper_mismatch");
			assert.ok(
				error.message.includes(
					`failed peer authentication (peer identity is ${reason}: injected ${reason}); the command was not sent and the helper was not stopped. ${rig.RESIDENT_MISMATCH_REPAIR} If setup reports it current and the refusal persists, remove ${appPath} and run setup again.`,
				),
				error.message,
			);
			return true;
		});
		assert.deepEqual(rig.sent(), []);
		assert.equal(rig.client.daemonAvailable, false);
		assert.deepEqual(rig.spawn.calls, [], "nothing is launched or signalled");
	}

	describe.each(["missing", "mismatched", "unverifiable"])("a %s peer", (reason) => {
		test.each(["managed", "alias"])("on the %s socket gets no effect command", async (route) => {
			const rig = await peerRig({ route, peer: refusal(reason) });
			await assertUnauthenticated(rig.client.command("look"), reason, rig);
		});

		test.each(["managed", "alias"])("on the %s socket fails ensureProtocol", async (route) => {
			const rig = await peerRig({ route, peer: refusal(reason) });
			await assertUnauthenticated(rig.client.ensureProtocol(), reason, rig);
		});

		test("is never sent shutdown by the operator restart", async () => {
			const rig = await peerRig({ peer: refusal(reason) });
			await assertUnauthenticated(rig.client.restart(), reason, rig);
		});

		test("gets no activity glow", async () => {
			const rig = await peerRig({ peer: refusal(reason) });
			await assert.rejects(rig.macosActivityGlow.setActive(true), { code: "helper_mismatch" });
			assert.deepEqual(rig.sent(), []);
		});
	});

	test("authenticates the peer of each connection that carries a command, against the installed bundle", async () => {
		const seen = [];
		const rig = await peerRig({
			peer: async (socket, bundle) => {
				seen.push([socket.readyState, bundle]);
				assert.deepEqual(rig.sent().length, seen.length - 1, "checked before this connection's command is written");
				if (seen.length > 1) throw new HelperPeerError("mismatched", "replaced helper");
				return { pid: 1 };
			},
		});
		await rig.client.command("look");
		await assert.rejects(rig.client.command("look"), { code: "helper_mismatch" });
		assert.deepEqual(seen, [
			["open", appPath],
			["open", appPath],
		]);
		assert.deepEqual(rig.sent(), ["look"]);
	});

	test("an external override is its operator's business: no peer check", async () => {
		const peer = vi.fn(refusal("mismatched"));
		const rig = await peerRig({ route: "external", peer });
		await rig.client.command("look");
		await rig.client.ensureProtocol();
		await rig.macosActivityGlow.setActive(true);
		assert.deepEqual(rig.sent(), ["look", "setActivityGlow"]);
		assert.equal(peer.mock.calls.length, 0);
	});

	test("a peer check that outlives the command deadline never lets the command through", async () => {
		let release;
		const rig = await peerRig({
			peer: () =>
				new Promise((resolve) => {
					release = resolve;
				}),
		});
		await assert.rejects(rig.client.command("look", {}, { timeoutMs: 200 }), { code: "helper_timeout" });
		release({ pid: 1 });
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepEqual(rig.sent(), []);
	});

	test(
		"a peer check that never ends fails the operator restart instead of reporting one",
		async () => {
			const rig = await peerRig({ peer: () => new Promise(() => {}) });
			await assert.rejects(rig.client.restart(), { code: "helper_timeout" });
			assert.deepEqual(rig.sent(), []);
			assert.deepEqual(rig.spawn.calls, []);
		},
		SLOW_MS,
	);

	test(
		"a slow peer check still lets the operator restart send shutdown",
		async () => {
			const rig = await peerRig({
				peer: () => new Promise((resolve) => setTimeout(() => resolve({ pid: 1 }), 2_500)),
			});
			rig.fake.relaunchAfterExit({ delayMs: 0 });
			await rig.client.restart();
			assert.deepEqual(rig.sent(), ["shutdown"]);
		},
		SLOW_MS,
	);

	test("a helper that drops the connection during the peer check gets nothing", async () => {
		const rig = await peerRig({
			peer: async () => {
				rig.fake.disconnectAll();
				await new Promise((resolve) => setTimeout(resolve, 50));
				return { pid: 1 };
			},
		});
		await assert.rejects(rig.client.command("look"), { code: "helper_disconnected" });
		assert.deepEqual(rig.sent(), []);
	});
});

// Real server processes, kernel peer identity and code signatures, through the client. No real helper runs.
describe.skipIf(process.platform !== "darwin")("peer authentication of real processes", () => {
	/**
	 * A server whose every self-report is that of the installed helper, reached through an override the default
	 * socket pathname links to. `variant` 2 is another program.
	 */
	async function realRig(variant) {
		buildPeerApp(appPath);
		const program = variant === 1 ? executable : buildPeerApp(path.join(tmp, "other.app"), variant);
		const result = {
			protocolVersion: 8,
			buildIdentity: matchingBuild,
			executablePath: executable,
			executableId: statExecutableId(),
		};
		const socketPath = shortSocketPath();
		const server = await startPeerServer(program, socketPath, { result });
		cleanups.push(() => server.stop());
		const managed = path.join(tmp, "Library", "Caches", "pi-computer-use", "bridge.sock");
		mkdirSync(path.dirname(managed), { recursive: true });
		symlinkSync(socketPath, managed);
		const mod = await load({ external: true, fake: { socketPath }, peer: null });
		cleanups.push(() => mod.macosActivityGlow.close());
		return { server, client: new mod.MacosHelperClient(), ...mod };
	}

	test(
		"an impostor at an alias of the managed socket gets only read-only probes",
		async () => {
			const { server, client, macosActivityGlow } = await realRig(2);
			const mismatch = { code: "helper_mismatch", message: /peer identity is mismatched: pid \d+ runs code/ };
			await assert.rejects(client.command("look"), mismatch);
			await assert.rejects(client.ensureProtocol(), mismatch);
			await assert.rejects(macosActivityGlow.setActive(true), mismatch);
			assert.deepEqual([...new Set(server.requests())], ["diagnostics"]);
			assert.equal(server.child.exitCode, null);
		},
		SLOW_MS,
	);

	test(
		"the installed program at an alias of the managed socket is served",
		async () => {
			const { server, client } = await realRig(1);
			await client.command("look");
			assert.equal(server.requests().at(-1), "look");
		},
		SLOW_MS,
	);
});

describe("activity glow connection", () => {
	async function glowRig(options = {}) {
		const fake = await fakeOn(options);
		const mod = await load({ external: true, fake });
		cleanups.push(() => mod.macosActivityGlow.close());
		return { fake, ...mod };
	}

	test("serialises setActive calls over one persistent connection", async () => {
		const { fake, macosActivityGlow } = await glowRig({ handlers: { setActivityGlow: ok({}) } });
		await Promise.all([
			macosActivityGlow.setActive(true),
			macosActivityGlow.setActive(false),
			macosActivityGlow.setActive(true),
		]);
		const glow = fake.requests.filter((request) => request.cmd === "setActivityGlow");
		assert.deepEqual(
			glow.map((request) => request.args.active),
			[true, false, true],
		);
		// `activity_1` is the connection's own diagnostics check.
		assert.deepEqual(
			glow.map((request) => request.id),
			["activity_2", "activity_3", "activity_4"],
		);
		// one probe connection from ensureDaemon, one persistent glow connection
		assert.equal(fake.connections, 2);
	});

	test("joins a reply split across frames", async () => {
		const { macosActivityGlow } = await glowRig({ handlers: { setActivityGlow: split(ok({}), 4) } });
		await assert.doesNotReject(macosActivityGlow.setActive(true));
	});

	test("an error reply or a mismatched id rejects with HelperCommandError", async () => {
		const { macosActivityGlow, HelperCommandError } = await glowRig({
			handlers: {
				setActivityGlow: [
					fail("no overlay", "overlay_unavailable"),
					raw('{"id":"other","ok":true}\n'),
					{ kind: "reply", body: { ok: false } },
				],
			},
		});
		await assert.rejects(macosActivityGlow.setActive(true), (error) => {
			assert.ok(error instanceof HelperCommandError);
			assert.equal(error.code, "overlay_unavailable");
			assert.equal(error.message, "no overlay");
			return true;
		});
		await assert.rejects(macosActivityGlow.setActive(true), new HelperCommandError("Activity glow command failed."));
		await assert.rejects(
			macosActivityGlow.setActive(true),
			(error) => error.message === "Activity glow command failed." && error.code === undefined,
		);
	});

	test("a malformed reply is a transport error", async () => {
		const { macosActivityGlow } = await glowRig({ handlers: { setActivityGlow: malformed() } });
		await assert.rejects(macosActivityGlow.setActive(true), { code: "helper_malformed" });
	});

	test(
		"times out on a silent helper and reconnects afterwards",
		async () => {
			const { fake, macosActivityGlow, HelperTransportError } = await glowRig({
				handlers: { setActivityGlow: [silent(), ok({})] },
			});
			await assert.rejects(
				macosActivityGlow.setActive(true),
				new HelperTransportError("Activity glow command timed out."),
			);
			await macosActivityGlow.setActive(true);
			assert.equal(fake.connections, 3, "the timed-out socket was destroyed and replaced");
		},
		SLOW_MS,
	);

	test("a disconnect mid-request rejects, then the next call reconnects", async () => {
		const { fake, macosActivityGlow, HelperTransportError } = await glowRig({
			handlers: { setActivityGlow: [drop(), ok({})] },
		});
		await assert.rejects(
			macosActivityGlow.setActive(true),
			new HelperTransportError("Activity glow connection closed."),
		);
		await macosActivityGlow.setActive(true);
		assert.equal(fake.connections, 3);
	});

	test("a connect failure is a transport error and an unavailable daemon is reported", async () => {
		const { fake, macosActivityGlow, macosHelper, HelperTransportError, HELPER_APP_PATH } = await glowRig();
		await macosHelper.ensureDaemon();
		await fake.stop();
		await assert.rejects(macosActivityGlow.setActive(true), HelperTransportError);
		vi.spyOn(macosHelper, "ensureDaemon").mockResolvedValue(false);
		await assert.rejects(
			macosActivityGlow.setActive(true),
			new HelperTransportError(`pi-computer-use helper app daemon is unavailable at ${HELPER_APP_PATH}.`),
		);
	});

	test("a socket error after connect destroys the socket, and concurrent connects share one attempt", async () => {
		const { fake, macosActivityGlow } = await glowRig({ handlers: { setActivityGlow: ok({}) } });
		await macosActivityGlow.setActive(true);
		const socket = macosActivityGlow.socket;
		socket.emit("error", new Error("EPIPE"));
		assert.equal(socket.destroyed, true);
		await vi.waitFor(() => assert.equal(macosActivityGlow.socket, undefined));
		const before = fake.connections;
		const [a, b] = await Promise.all([macosActivityGlow.ensureConnection(), macosActivityGlow.ensureConnection()]);
		assert.equal(a, b);
		assert.equal(fake.connections, before + 1);
	});

	test("close() ends a writable socket, destroys a non-writable one, and is idempotent", async () => {
		const { macosActivityGlow } = await glowRig({ handlers: { setActivityGlow: ok({}) } });
		await macosActivityGlow.close();
		await macosActivityGlow.setActive(true);
		const writable = macosActivityGlow.socket;
		assert.equal(writable.writable, true);
		const end = vi.spyOn(writable, "end");
		await macosActivityGlow.close();
		assert.equal(end.mock.calls.length, 1);
		assert.equal(macosActivityGlow.socket, undefined);

		await macosActivityGlow.setActive(true);
		const ended = macosActivityGlow.socket;
		ended.end();
		assert.equal(ended.writable, false);
		const destroy = vi.spyOn(ended, "destroy");
		await macosActivityGlow.close();
		assert.equal(destroy.mock.calls.length, 1);
	});
});

describe("helper app path resolution", () => {
	test("an omitted system path is /Applications/pi-computer-use.app", () => {
		const probed = [];
		const resolved = resolveMacosHelperAppPath({
			env: {},
			homeDir: "/home/u",
			fileExists: (candidate) => {
				probed.push(candidate);
				return false;
			},
		});
		assert.deepEqual(probed, [path.join("/Applications", "pi-computer-use.app")]);
		assert.equal(resolved, path.join("/home/u", "Applications", "pi-computer-use.app"));
	});

	test("an injected writability probe decides the system install", () => {
		const system = "/x/pi-computer-use.app";
		const base = { env: {}, homeDir: "/home/u", systemHelperAppPath: system, fileExists: () => true };
		assert.equal(resolveMacosHelperAppPath({ ...base, directoryIsWritable: (dir) => dir === "/x" }), system);
		assert.equal(
			resolveMacosHelperAppPath({ ...base, directoryIsWritable: () => false }),
			path.join("/home/u", "Applications", "pi-computer-use.app"),
		);
	});

	test("an omitted existence probe checks the real filesystem", () => {
		const home = path.join(tmp, "home");
		const missing = path.join(tmp, "missing", "pi-computer-use.app");
		const present = path.join(tmp, "present", "pi-computer-use.app");
		mkdirSync(present, { recursive: true });
		const base = { env: {}, homeDir: home, directoryIsWritable: () => true };
		assert.equal(
			resolveMacosHelperAppPath({ ...base, systemHelperAppPath: missing }),
			path.join(home, "Applications", "pi-computer-use.app"),
		);
		assert.equal(resolveMacosHelperAppPath({ ...base, systemHelperAppPath: present }), present);
	});

	test("an omitted home directory is os.homedir()", () => {
		assert.equal(
			resolveMacosHelperAppPath({ env: {}, systemHelperAppPath: "/x/pi-computer-use.app", fileExists: () => false }),
			path.join(os.homedir(), "Applications", "pi-computer-use.app"),
		);
	});

	test("an omitted env is process.env, and a blank override is ignored", () => {
		vi.stubEnv("PI_COMPUTER_USE_LIVE", "1");
		vi.stubEnv("PI_COMPUTER_USE_HELPER_APP_PATH", "rel/custom.app");
		assert.equal(resolveMacosHelperAppPath(), path.resolve("rel/custom.app"));
		vi.stubEnv("PI_COMPUTER_USE_HELPER_APP_PATH", "  ");
		assert.equal(
			resolveMacosHelperAppPath({
				homeDir: "/home/u",
				systemHelperAppPath: "/x/pi-computer-use.app",
				fileExists: () => false,
			}),
			path.join("/home/u", "Applications", "pi-computer-use.app"),
		);
	});

	test("uses the real filesystem for the system install when no probes are injected", () => {
		const homeDir = path.join(tmp, "home");
		const writableDir = path.join(tmp, "Applications");
		mkdirSync(writableDir);
		const system = path.join(writableDir, "pi-computer-use.app");
		assert.equal(
			resolveMacosHelperAppPath({ env: {}, homeDir, systemHelperAppPath: system, fileExists: () => true }),
			system,
		);
		const missingParent = path.join(tmp, "nope", "pi-computer-use.app");
		assert.equal(
			resolveMacosHelperAppPath({ env: {}, homeDir, systemHelperAppPath: missingParent, fileExists: () => true }),
			path.join(homeDir, "Applications", "pi-computer-use.app"),
		);
	});
});

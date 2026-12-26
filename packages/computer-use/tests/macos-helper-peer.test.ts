import assert from "node:assert/strict";
import { linkSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { beforeAll, describe, onTestFinished, test } from "vitest";
import {
	authenticateHelperPeer,
	HelperPeerError,
	PEER_TIMEOUT_MS,
	shutdownAuthenticatedHelper,
} from "../src/platform/macos/helper-peer.mjs";
import { createFakeSpawn, ok, shortSocketPath, silent, startFakeHelper } from "./support/fake-helper.mjs";
import { buildPeerApp, startPeerServer } from "./support/peer-server.mjs";

const HASH = "0123456789abcdef0123456789abcdef01234567";
const APP = "/Applications/example.app";
type Deps = NonNullable<Parameters<typeof authenticateHelperPeer>[2]>;
/** The `spawn` double, typed as the seam it stands in for. */
const seam = (spawn: ReturnType<typeof createFakeSpawn>) => spawn as unknown as NonNullable<Deps["spawn"]>;

/** A connected socket as far as the authenticator looks: its descriptor. */
const connected = (fd: unknown = 7) => ({ _handle: { fd } }) as unknown as net.Socket;

/** `perl` prints `identity`; `codesign` exits with `checks`, one per architecture tried. */
function tools(identity: { stdout?: string; stderr?: string; exitCode?: number }, checks: number[] = [0]) {
	let tried = 0;
	return createFakeSpawn({
		perl: { exitCode: 0, stdout: `42 ${HASH} 1\n`, ...identity },
		codesign: () => ({ exitCode: checks[Math.min(tried++, checks.length - 1)], stderr: "codesign says" }),
	});
}

async function refused(promise: Promise<unknown>, reason: HelperPeerError["reason"], detail: RegExp) {
	await assert.rejects(promise, (error: unknown) => {
		assert.ok(error instanceof HelperPeerError);
		assert.equal(error.name, "HelperPeerError");
		assert.equal(error.reason, reason);
		assert.match(error.message, detail);
		return true;
	});
}

describe("authenticateHelperPeer with scripted system tools", () => {
	test("hands the socket descriptor to Perl with an empty environment and checks its code hash", async () => {
		const spawn = tools({});
		assert.deepEqual(await authenticateHelperPeer(connected(9), APP, { spawn: seam(spawn) }), { pid: 42 });
		const [read, check] = spawn.calls;
		assert.equal(read.command, "/usr/bin/perl");
		assert.deepEqual(read.options, { env: {}, stdio: ["ignore", "pipe", "pipe", 9] });
		assert.equal(check.command, "/usr/bin/codesign");
		assert.deepEqual(check.args, ["--verify", "--arch", "arm64", "-R", `=cdhash H"${HASH}"`, APP]);
		assert.deepEqual(check.options, { env: {}, stdio: ["ignore", "pipe", "pipe"] });
	});

	test("accepts the hash of a later architecture slice", async () => {
		const spawn = tools({}, [3, 0]);
		await authenticateHelperPeer(connected(), APP, { spawn: seam(spawn) });
		assert.equal(spawn.calls[2].args[2], "x86_64");
	});

	test.each([undefined, -1, 1.5, "3"])("a socket whose descriptor is %s is missing, and nothing runs", async (fd) => {
		const spawn = tools({});
		const socket = { _handle: { fd } } as unknown as net.Socket;
		await refused(authenticateHelperPeer(socket, APP, { spawn: seam(spawn) }), "missing", /no open descriptor/);
		await refused(
			authenticateHelperPeer({} as net.Socket, APP, { spawn: seam(spawn) }),
			"missing",
			/no open descriptor/,
		);
		assert.equal(spawn.calls.length, 0);
	});

	test.each([
		["no peer", { exitCode: 3, stderr: "LOCAL_PEERTOKEN: not connected\n" }, "missing", /not connected/],
		["a failed read", { exitCode: 2, stderr: "cdhash: denied\n" }, "unverifiable", /cdhash: denied/],
		["a silent failure", { exitCode: 2 }, "unverifiable", /perl exited 2/],
		["no output", { stdout: "" }, "unverifiable", /unreadable identity ""/],
		["a truncated hash", { stdout: "42 0123 1\n" }, "unverifiable", /unreadable identity/],
		["a second line", { stdout: `42 ${HASH} 1\n43 ${HASH} 1\n` }, "unverifiable", /unreadable identity/],
		["pid zero", { stdout: `0 ${HASH} 1\n` }, "unverifiable", /unreadable identity/],
		["an invalid signature", { stdout: `42 ${HASH} 0\n` }, "mismatched", /pid 42 has an invalid code signature/],
	] as const)("%s is refused before codesign", async (_name, identity, reason, detail) => {
		const spawn = tools(identity);
		await refused(authenticateHelperPeer(connected(), APP, { spawn: seam(spawn) }), reason, detail);
		assert.equal(spawn.calls.length, 1);
	});

	test("another program's hash is mismatched", async () => {
		const spawn = tools({}, [3, 1, 1]);
		await refused(
			authenticateHelperPeer(connected(), APP, { spawn: seam(spawn) }),
			"mismatched",
			new RegExp(`runs code ${HASH}`),
		);
		assert.equal(spawn.calls.length, 4);
	});

	test("an installed bundle codesign cannot check is unverifiable", async () => {
		const spawn = tools({}, [1]);
		await refused(
			authenticateHelperPeer(connected(), APP, { spawn: seam(spawn) }),
			"unverifiable",
			/cannot check .*codesign says/,
		);
	});

	test.each([
		["cannot start", { spawnError: new Error("spawn EPERM") }, /did not start: spawn EPERM/],
		["stalls", { hang: true }, /did not finish in 20ms/],
	])("a reader that %s is unverifiable", async (_name, route, detail) => {
		const spawn = createFakeSpawn({ perl: route });
		await refused(
			authenticateHelperPeer(connected(), APP, { spawn: seam(spawn), timeoutMs: 20 }),
			"unverifiable",
			detail,
		);
	});

	test("a spawn that throws is unverifiable", async () => {
		const spawn = createFakeSpawn({});
		await refused(
			authenticateHelperPeer(connected(), APP, { spawn: seam(spawn) }),
			"unverifiable",
			/did not start: .*unrouted/,
		);
	});

	test("a stalled reader is killed", async () => {
		const signals: string[][] = [];
		const spawn = createFakeSpawn({ perl: { hang: true } });
		const tracked = (...args: Parameters<typeof spawn>) => {
			const child = spawn(...args);
			signals.push(child.signals);
			return child;
		};
		const deps = { spawn: tracked as unknown as Deps["spawn"], timeoutMs: 20 };
		await refused(authenticateHelperPeer(connected(), APP, deps), "unverifiable", /did not finish/);
		assert.deepEqual(signals, [["SIGKILL"]]);
		assert.equal(PEER_TIMEOUT_MS, 4_000);
	});
});

/** A fake helper on a real socket, with the identity of its peer scripted. */
async function exchange(handlers: Record<string, unknown>, identity = {}, checks = [0]) {
	const socketPath = shortSocketPath();
	const fake = await startFakeHelper({ socketPath, handlers: handlers as never });
	onTestFinished(() => fake.stop());
	const spawn = tools(identity, checks);
	return { fake, socketPath, deps: { spawn: seam(spawn), timeoutMs: 200 } };
}

describe("shutdownAuthenticatedHelper over a real socket", () => {
	test("sends exactly one shutdown to an authenticated peer", async () => {
		const { fake, socketPath, deps } = await exchange({ shutdown: ok({}) });
		await shutdownAuthenticatedHelper(socketPath, APP, deps);
		assert.deepEqual(
			fake.requests.map(({ cmd }) => cmd),
			["shutdown"],
		);
	});

	test.each([
		["missing", { exitCode: 3 }, [0]],
		["mismatched", {}, [3]],
		["unverifiable", { exitCode: 2 }, [0]],
	] as const)("sends nothing to a %s peer", async (reason, identity, checks) => {
		const { fake, socketPath, deps } = await exchange({ shutdown: ok({}) }, identity, [...checks]);
		await refused(shutdownAuthenticatedHelper(socketPath, APP, deps), reason, /peer identity is/);
		assert.equal(fake.requests.length, 0);
	});

	test.each(["absent.sock", "refusing.sock"])("nothing listening at %s is a missing peer", async (name) => {
		const socketPath = path.join(makeTestTempDir("peer-", onTestFinished), name);
		if (name === "refusing.sock") {
			// A bound path whose listener is gone.
			const server = net.createServer();
			await new Promise<void>((resolve) => server.listen(`${socketPath}.live`, () => resolve()));
			linkSync(`${socketPath}.live`, socketPath);
			await new Promise((resolve) => server.close(resolve));
		}
		await refused(shutdownAuthenticatedHelper(socketPath, APP), "missing", /ENOENT|ECONNREFUSED/);
	});

	test("any other connect error is a retryable disconnect, not a missing peer", async () => {
		const connect = () => {
			const socket = new net.Socket();
			queueMicrotask(() => socket.destroy(Object.assign(new Error("connect EACCES"), { code: "EACCES" })));
			return socket;
		};
		await assert.rejects(shutdownAuthenticatedHelper("/unused", APP, { connect }), { retryable: true });
	});

	test("a connect that never settles is bounded", async () => {
		const connect = () => new net.Socket();
		await assert.rejects(shutdownAuthenticatedHelper("/unused", APP, { connect, timeoutMs: 20 }), /did not answer/);
	});

	test.each([
		["is never answered", silent(), /did not answer in 200ms/],
		["is refused", { kind: "reply", body: { ok: false } }, /did not acknowledge shutdown/],
		["gets another request's reply", { kind: "raw", text: '{"id":"x","ok":true}\n' }, /did not acknowledge/],
		["gets a malformed reply", { kind: "raw", text: "nope\n" }, /did not acknowledge shutdown: "nope"/],
	])("a shutdown that %s fails, and is not retryable", async (_name, reply, detail) => {
		const { socketPath, deps } = await exchange({ shutdown: reply });
		await assert.rejects(shutdownAuthenticatedHelper(socketPath, APP, deps), (error: Error) => {
			assert.match(error.message, detail);
			assert.equal((error as Error & { retryable?: boolean }).retryable, undefined);
			return true;
		});
	});

	test("a split acknowledgement is joined", async () => {
		const reply = { kind: "split", action: ok({}), parts: 3, gapMs: 5 };
		const { socketPath, deps } = await exchange({ shutdown: reply });
		await shutdownAuthenticatedHelper(socketPath, APP, deps);
	});

	test("a helper that drops the connection instead of acknowledging is retryable", async () => {
		const { socketPath, deps } = await exchange({ shutdown: { kind: "drop" } });
		await assert.rejects(shutdownAuthenticatedHelper(socketPath, APP, deps), { retryable: true });
	});

	test("a helper that drops the connection during the check is sent nothing", async () => {
		const { fake, socketPath, deps } = await exchange({ shutdown: ok({}) });
		const spawn = createFakeSpawn({
			perl: { exitCode: 0, stdout: `42 ${HASH} 1\n` },
			codesign: () => {
				fake.disconnectAll();
				return { hang: true };
			},
		});
		const slow = (...args: Parameters<typeof spawn>) => {
			const child = spawn(...args);
			if (args[0] === "/usr/bin/codesign") setTimeout(() => child.exit(0), 50);
			return child;
		};
		await assert.rejects(
			shutdownAuthenticatedHelper(socketPath, APP, { ...deps, spawn: slow as unknown as Deps["spawn"] }),
			{
				retryable: true,
			},
		);
		assert.equal(fake.requests.length, 0);
	});
});

/** Real processes, kernel peer identity and code signatures; nothing here touches the desktop or the real helper. */
describe.skipIf(process.platform !== "darwin")("real peer processes", () => {
	let app: string;
	let helper: string;
	let impostor: string;
	const dirs: string[] = [];

	beforeAll(() => {
		const root = makeTestTempDir("peer-app-", (cleanup) => dirs.push(cleanup as never));
		app = path.join(root, "helper.app");
		helper = buildPeerApp(app);
		impostor = buildPeerApp(path.join(root, "impostor.app"), 2);
		return () => rmSync(root, { recursive: true, force: true });
	}, 60_000);

	async function serve(executable: string, options = {}) {
		const socketPath = shortSocketPath();
		const server = await startPeerServer(executable, socketPath, options);
		onTestFinished(() => server.stop());
		return { server, socketPath };
	}

	async function connect(socketPath: string) {
		const socket = net.createConnection(socketPath);
		onTestFinished(() => {
			socket.destroy();
		});
		await new Promise((resolve) => socket.once("connect", resolve));
		return socket;
	}

	test("the kernel's pid and code hash identify the installed program, whatever it says about itself", async () => {
		const { server, socketPath } = await serve(helper, { result: { pid: 1 } });
		const socket = await connect(socketPath);
		assert.deepEqual(await authenticateHelperPeer(socket, app), { pid: server.child.pid });
		// The socket still works after its descriptor was lent out.
		const reply = new Promise((resolve) => socket.once("data", resolve));
		socket.write('{"id":"a","cmd":"diagnostics"}\n');
		assert.match(String(await reply), /"id":"a"/);
	});

	test("another program is mismatched and receives nothing, even when it claims to be the helper", async () => {
		const { server, socketPath } = await serve(impostor, { result: { pid: 1, executablePath: helper } });
		await refused(
			authenticateHelperPeer(await connect(socketPath), app),
			"mismatched",
			new RegExp(`pid ${server.child.pid} runs code`),
		);
		await refused(shutdownAuthenticatedHelper(socketPath, app), "mismatched", /runs code/);
		assert.deepEqual(server.requests(), []);
		assert.equal(server.child.exitCode, null);
	});

	test("an installed bundle that cannot be checked is unverifiable", async () => {
		const { server, socketPath } = await serve(helper);
		const absent = path.join(path.dirname(app), "absent.app");
		await refused(shutdownAuthenticatedHelper(socketPath, absent), "unverifiable", /cannot check/);
		assert.deepEqual(server.requests(), []);
	});

	test("a peer that exited after connecting, or a destroyed socket, is missing", async () => {
		const { server, socketPath } = await serve(helper);
		const socket = await connect(socketPath);
		await server.stop();
		await refused(authenticateHelperPeer(socket, app), "missing", /peer identity is missing/);
		socket.destroy();
		await refused(authenticateHelperPeer(socket, app), "missing", /no open descriptor/);
	});

	test("the authenticated helper acknowledges shutdown and exits on its own, unsignalled", async () => {
		const { server, socketPath } = await serve(helper);
		await shutdownAuthenticatedHelper(socketPath, app);
		assert.equal(await server.exited, 0);
		assert.equal(server.child.signalCode, null);
		assert.deepEqual(server.requests(), ["shutdown"]);
	});

	test("an unresponsive helper is left running", async () => {
		const { server, socketPath } = await serve(helper, { mute: true });
		await assert.rejects(shutdownAuthenticatedHelper(socketPath, app, { timeoutMs: 1_000 }), /did not answer/);
		assert.equal(server.child.exitCode, null);
		assert.equal(server.child.signalCode, null);
	});
});

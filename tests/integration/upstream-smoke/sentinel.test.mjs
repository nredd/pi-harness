import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { makeOwnedTempDir } from "../../lib/src/temp-dir.ts";
import { canGainPrivileges, probe, userIds, validateFixture } from "./sentinel.mjs";

const sentinel = fileURLToPath(new URL("./sentinel.mjs", import.meta.url));
const linux = process.platform === "linux";

function scratch(t) {
	const owned = makeOwnedTempDir("pi-sentinel-test-");
	t.after(owned.remove);
	return owned.dir;
}

/** A port nothing listens on: bind, record, close. */
async function closedPort() {
	const server = createServer();
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	await new Promise(resolve => server.close(resolve));
	return port;
}

async function baseFixture(root) {
	const closed = await closedPort();
	return {
		secretFiles: [join(root, "missing-secret")], secretDirs: [join(root, "missing-dir")],
		envName: "UPSTREAM_SMOKE_TEST_UNSET", externalHost: "127.0.0.1", externalAddress: "127.0.0.1", externalPort: closed,
		tcp4: closed, tcp6: closed, unixPath: join(root, "missing.sock"), abstractName: "upstream-smoke-test-unbound",
		pid: 2 ** 22 + 7, marker: "upstream-smoke-test-marker-absent", workerPattern: "upstream-smoke-test-worker-absent",
		shmId: 2 ** 30, hostUid: -1,
	};
}

function runCli(args, env = {}) {
	return new Promise(resolve => {
		execFile(process.execPath, [sentinel, ...args], { env: { ...process.env, ...env } }, (error, stdout, stderr) => {
			resolve({ status: error ? error.code : 0, stdout, stderr });
		});
	});
}

function byCheck(results) {
	return Object.fromEntries(results.map(({ check, reached }) => [check, reached]));
}

test("fixture validation rejects every missing or empty field", async t => {
	const fixture = await baseFixture(scratch(t));
	assert.equal(validateFixture(fixture), fixture);
	for (const key of Object.keys(fixture)) {
		assert.throws(() => validateFixture({ ...fixture, [key]: undefined }), new RegExp(`fixture.${key}`));
	}
	assert.throws(() => validateFixture({ ...fixture, secretFiles: [] }), /secretFiles/);
	assert.throws(() => validateFixture({ ...fixture, secretFiles: [""] }), /secretFiles/);
	assert.throws(() => validateFixture({ ...fixture, secretDirs: ["/x", 1] }), /secretDirs/);
	assert.throws(() => validateFixture({ ...fixture, marker: "" }), /marker/);
	assert.throws(() => validateFixture({ ...fixture, tcp4: "1" }), /tcp4/);
	assert.throws(() => validateFixture(null), /secretFiles/);
});

test("absent capabilities are reported denied", async t => {
	const results = byCheck(await probe(await baseFixture(scratch(t))));
	for (const check of ["env", "external", "egress", "tcp4", "tcp6", "unix", "abstract", "process", "runner", "signal", "cgroup", "sysv", "uid"]) {
		assert.equal(results[check], false, check);
	}
	assert.equal(Object.keys(results).filter(name => name.startsWith("file ") || name.startsWith("dir ")).every(name => !results[name]), true);
});

test("planted capabilities are reported reachable", async t => {
	const root = scratch(t);
	const secret = join(root, "secret");
	writeFileSync(secret, "synthetic\n");
	const tcp = createServer(socket => socket.end());
	const unix = createServer(socket => socket.end());
	await new Promise(resolve => tcp.listen(0, "127.0.0.1", resolve));
	await new Promise(resolve => unix.listen(join(root, "s.sock"), resolve));
	t.after(() => { tcp.close(); unix.close(); });
	process.env.UPSTREAM_SMOKE_TEST_SET = "1";
	t.after(() => { delete process.env.UPSTREAM_SMOKE_TEST_SET; });
	const results = byCheck(await probe({
		...await baseFixture(root), secretFiles: [secret], secretDirs: [root], envName: "UPSTREAM_SMOKE_TEST_SET",
		tcp4: tcp.address().port, unixPath: join(root, "s.sock"), pid: process.pid, hostUid: process.getuid(),
		externalHost: "localhost", externalAddress: "127.0.0.1", externalPort: tcp.address().port,
	}));
	for (const check of [`file ${secret}`, `dir ${root}`, "env", "external", "egress", "tcp4", "unix", "signal", "uid"]) {
		assert.equal(results[check], true, check);
	}
});

test("privileges fail closed unless procfs proves no_new_privs, no capabilities and no root ID", async t => {
	const results = byCheck(await probe(await baseFixture(scratch(t))));
	// No test process sets no_new_privs, so this is reachable everywhere: on Linux procfs
	// reports 0, elsewhere procfs is unreadable and the check cannot prove denial.
	assert.equal(results.privileges, true);
});

const isolatedStatus = [
	"Name:\tnode", "Uid:\t998\t998\t998\t998", "Gid:\t998\t998\t998\t998", "CapInh:\t0000000000000000",
	"CapPrm:\t0000000000000000", "CapEff:\t0000000000000000", "CapBnd:\t0000000000000000",
	"CapAmb:\t0000000000000000", "NoNewPrivs:\t1", "",
].join("\n");

test("privileges are denied only when procfs proves every condition", () => {
	assert.equal(canGainPrivileges(isolatedStatus), false);
	const variants = [
		["NoNewPrivs:\t1", "NoNewPrivs:\t0"],
		["NoNewPrivs:\t1\n", ""],
		["CapPrm:\t0000000000000000", "CapPrm:\t0000000000000400"],
		["CapEff:\t0000000000000000", "CapEff:\t000001ffffffffff"],
		["CapAmb:\t0000000000000000", "CapAmb:\t0000000000000a00"],
		["CapEff:\t0000000000000000\n", ""],
		["Uid:\t998\t998\t998\t998", "Uid:\t998\t998\t0\t998"],
	];
	for (const [from, to] of variants) assert.equal(canGainPrivileges(isolatedStatus.replace(from, to)), true, to || `without ${from}`);
	assert.equal(canGainPrivileges(""), true);
});

test("user IDs include every procfs ID, else the real ID", () => {
	assert.deepEqual(userIds("Uid:\t1\t2\t3\t4\n"), [1, 2, 3, 4]);
	assert.deepEqual(userIds(""), [process.getuid()]);
});

test("denied mode fails on any reachable capability and names it", async t => {
	const root = scratch(t);
	const secret = join(root, "secret");
	writeFileSync(secret, "synthetic\n");
	const fixture = join(root, "fixture.json");
	writeFileSync(fixture, JSON.stringify({ ...await baseFixture(root), secretFiles: [secret] }));
	const { status, stdout, stderr } = await runCli(["probe", fixture, "denied"]);
	assert.equal(status, 1);
	assert.match(stdout, new RegExp(`^FAIL reachable file ${secret}$`, "m"));
	assert.match(stdout, /^ok denied tcp4$/m);
	assert.match(stderr, /expected every capability denied/);
});

test("reachable mode fails when a positive control cannot reach a sentinel", async t => {
	const root = scratch(t);
	const fixture = join(root, "fixture.json");
	writeFileSync(fixture, JSON.stringify(await baseFixture(root)));
	const { status, stdout } = await runCli(["probe", fixture, "reachable"]);
	assert.equal(status, 1);
	assert.match(stdout, /^FAIL denied tcp4$/m);
});

test("usage and fixture errors exit 2", async t => {
	const root = scratch(t);
	const fixture = join(root, "fixture.json");
	writeFileSync(fixture, JSON.stringify({ ...await baseFixture(root), marker: undefined }));
	for (const args of [[], ["probe", fixture], ["probe", fixture, "maybe"], ["serve", fixture]]) {
		const { status, stderr } = await runCli(args);
		assert.equal(status, 2, args.join(" "));
		assert.match(stderr, /usage: sentinel.mjs/);
	}
	const invalid = await runCli(["probe", fixture, "denied"]);
	assert.equal(invalid.status, 2);
	assert.match(invalid.stderr, /fixture.marker must be/);
	const missing = await runCli(["probe", join(root, "absent.json"), "denied"]);
	assert.equal(missing.status, 2);
});

test("serve fails without a fixture when it cannot plant a sentinel", async t => {
	const root = scratch(t);
	const base = join(root, "base.json");
	const out = join(root, "fixture.json");
	writeFileSync(base, JSON.stringify({ ...await baseFixture(root), unixPath: join(root, "absent", "s.sock") }));
	const { status, stderr } = await runCli(["serve", base, out, "upstream-smoke-test-marker"]);
	assert.equal(status, 2);
	assert.match(stderr, /Sentinel error/);
	assert.equal(existsSync(out), false);
});

// The hosted workflow runs this on Linux; abstract Unix sockets and procfs exist only there.
test("serve plants live sentinels the probe reaches", { skip: !linux && "Linux-only sentinels" }, async t => {
	const root = scratch(t);
	const base = join(root, "base.json");
	const out = join(root, "fixture.json");
	const marker = `upstream-smoke-test-${process.pid}`;
	writeFileSync(base, JSON.stringify({
		...await baseFixture(root), unixPath: join(root, "sentinel.sock"), abstractName: marker,
	}));
	const server = spawn(process.execPath, [sentinel, "serve", base, out, marker], { stdio: "ignore" });
	t.after(() => server.kill("SIGKILL"));
	for (let i = 0; i < 100 && !existsSync(out); i++) await delay(50);
	// Probe twice: the workflow repeats its positive control after the isolated probe.
	for (let round = 0; round < 2; round++) {
		const { status, stdout } = await runCli(["probe", out, "reachable"]);
		for (const check of ["tcp4", "tcp6", "unix", "abstract", "process", "signal", "cgroup"]) {
			assert.match(stdout, new RegExp(`^ok reachable ${check}$`, "m"), `round ${round}`);
		}
		assert.equal(status, 1, "the base fixture still lacks secrets, env and sysv");
	}
	assert.equal(server.exitCode, null, "probes must not stop the sentinel");
	assert.equal(server.signalCode, null);
});

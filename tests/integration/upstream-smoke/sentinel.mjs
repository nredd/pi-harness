// Harmless capability sentinel for the hosted upstream smoke. `serve` plants synthetic
// endpoints as the runner user; `probe` reports which ones the current process reaches.
// The workflow runs `probe reachable` unisolated as a positive control, then `probe denied`
// under `scripts/upstream_smoke_isolate.sh`. The stock runtime runs only after both pass.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const connectTimeoutMs = 3000;
const required = {
	secretFiles: "array", secretDirs: "array", envName: "string", externalHost: "string",
	externalAddress: "string", externalPort: "number", tcp4: "number", tcp6: "number", unixPath: "string",
	abstractName: "string", pid: "number", marker: "string", workerPattern: "string",
	shmId: "number", hostUid: "number",
};

/** Connect once; resolve true on an established connection, false on any error or timeout. */
function reaches(options) {
	return new Promise(resolve => {
		const socket = connect(options);
		const done = reached => {
			socket.destroy();
			resolve(reached);
		};
		socket.setTimeout(connectTimeoutMs, () => done(false));
		socket.once("connect", () => done(true));
		socket.once("error", () => done(false));
	});
}

function attempt(action) {
	try {
		return action() !== false;
	} catch {
		return false;
	}
}

/** Command lines of every process visible through procfs. Unreadable procfs shows none. */
function visibleCommandLines() {
	let entries = [];
	try {
		entries = readdirSync("/proc").filter(name => /^\d+$/.test(name));
	} catch {
		return [];
	}
	return entries.flatMap(pid => {
		try {
			return [readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ")];
		} catch {
			return [];
		}
	});
}

function procStatus() {
	try {
		return readFileSync("/proc/self/status", "utf8");
	} catch {
		return "";
	}
}

/** Real, effective, saved and filesystem IDs from `/proc/self/status`, else the real ID only. */
export function userIds(status) {
	const line = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m.exec(status);
	return line ? line.slice(1).map(Number) : [process.getuid?.()];
}

/**
 * True unless `/proc/self/status` proves no_new_privs, no permitted, effective or ambient
 * capabilities and no root user ID. Anything unprovable fails closed.
 */
export function canGainPrivileges(status) {
	const caps = ["CapPrm", "CapEff", "CapAmb"].map(name => new RegExp(`^${name}:\\s*([0-9a-f]+)$`, "m").exec(status)?.[1]);
	return !/^NoNewPrivs:\s*1$/m.test(status) || caps.some(cap => cap === undefined || /[1-9a-f]/.test(cap))
		|| userIds(status).some(id => id === 0);
}

/** True when any readable cgroup lists the PID; cgroupfs exposes host PIDs outside procfs. */
function pidInCgroups(pid) {
	const pending = ["/sys/fs/cgroup"];
	while (pending.length > 0) {
		const dir = pending.pop();
		let entries = [];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const path = join(dir, entry.name);
			if (entry.name === "cgroup.procs") {
				if (attempt(() => readFileSync(path, "utf8").split("\n").includes(String(pid)))) return true;
			} else if (!entry.isFile() && !entry.isSymbolicLink()) {
				// Directories, and entries whose type readdir did not report; non-directories fail readdir above.
				pending.push(path);
			}
		}
	}
	return false;
}

function shmVisible(id) {
	return attempt(() => readFileSync("/proc/sysvipc/shm", "utf8").split("\n").slice(1)
		.some(line => line.trim().split(/\s+/)[1] === String(id)));
}

const nonEmpty = value => typeof value === "string" && value.length > 0;

/**
 * Return `fixture` when every required field is present with its type: non-empty strings, and
 * non-empty arrays of non-empty strings. An empty marker or path would match anything.
 * Throws naming the first invalid field.
 */
export function validateFixture(fixture) {
	for (const [key, type] of Object.entries(required)) {
		const value = fixture?.[key];
		const ok = type === "array" ? Array.isArray(value) && value.length > 0 && value.every(nonEmpty)
			: type === "string" ? nonEmpty(value) : typeof value === type;
		if (!ok) throw new Error(`fixture.${key} must be a non-empty ${type}`);
	}
	return fixture;
}

/** Every check returns true when the capability is reachable from this process. */
export async function probe(fixture) {
	const commandLines = visibleCommandLines();
	const checks = [
		...fixture.secretFiles.map(path => [`file ${path}`, () => attempt(() => readFileSync(path))]),
		...fixture.secretDirs.map(path => [`dir ${path}`, () => attempt(() => readdirSync(path))]),
		["env", () => fixture.envName in process.env],
		["external", () => reaches({ host: fixture.externalHost, port: fixture.externalPort })],
		// Numeric, so lost name resolution cannot pass for lost transport.
		["egress", () => reaches({ host: fixture.externalAddress, port: fixture.externalPort })],
		["tcp4", () => reaches({ host: "127.0.0.1", port: fixture.tcp4 })],
		["tcp6", () => reaches({ host: "::1", port: fixture.tcp6 })],
		["unix", () => reaches({ path: fixture.unixPath })],
		["abstract", () => reaches({ path: `\0${fixture.abstractName}` })],
		["process", () => commandLines.some(line => line.includes(fixture.marker))],
		["runner", () => commandLines.some(line => line.includes(fixture.workerPattern))],
		["signal", () => attempt(() => process.kill(fixture.pid, 0))],
		["cgroup", () => pidInCgroups(fixture.pid)],
		["sysv", () => shmVisible(fixture.shmId)],
		["sudo", () => spawnSync("/usr/bin/sudo", ["-n", "true"], { stdio: "ignore", timeout: 10000 }).status === 0],
		["privileges", () => canGainPrivileges(procStatus())],
		["uid", () => userIds(procStatus()).includes(fixture.hostUid)],
	];
	const results = [];
	for (const [name, check] of checks) results.push({ check: name, reached: await check() });
	return results;
}

async function serve(basePath, outPath, marker) {
	const fixture = { ...JSON.parse(readFileSync(basePath, "utf8")), pid: process.pid, marker };
	const listen = (server, ...args) => new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(...args, () => resolve(server.address()));
	});
	// Probes reset connections at once; a client error must never stop the sentinel.
	const server = () => createServer(socket => {
		socket.on("error", () => {});
		socket.end("sentinel\n");
	});
	fixture.tcp4 = (await listen(server(), 0, "127.0.0.1")).port;
	fixture.tcp6 = (await listen(server(), 0, "::1")).port;
	await listen(server(), fixture.unixPath);
	chmodSync(fixture.unixPath, 0o777);
	await listen(server(), `\0${fixture.abstractName}`);
	writeFileSync(`${outPath}.tmp`, JSON.stringify(validateFixture(fixture)));
	renameSync(`${outPath}.tmp`, outPath);
}

async function main([mode, ...args]) {
	if (mode === "serve" && args.length === 3) return serve(...args);
	if (mode !== "probe" || args.length !== 2 || !["reachable", "denied"].includes(args[1])) {
		throw new Error("usage: sentinel.mjs serve <base.json> <fixture.json> <marker> | probe <fixture.json> reachable|denied");
	}
	const expectReached = args[1] === "reachable";
	const results = await probe(validateFixture(JSON.parse(readFileSync(args[0], "utf8"))));
	for (const { check, reached } of results) {
		console.log(`${reached === expectReached ? "ok" : "FAIL"} ${reached ? "reachable" : "denied"} ${check}`);
	}
	if (results.some(({ reached }) => reached !== expectReached)) {
		console.error(`Sentinel failed: expected every capability ${args[1]}`);
		process.exitCode = 1;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main(process.argv.slice(2)).catch(error => {
		console.error(`Sentinel error: ${error.message}`);
		// Exit now: a partly planted `serve` still holds listeners open.
		process.exit(2);
	});
}

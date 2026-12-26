/**
 * Who is on the other end of a helper socket, according to the kernel.
 *
 * Node has no peer-credential API, so the connected socket's descriptor is handed to the system Perl, which reads
 * the peer's audit token (`LOCAL_PEERTOKEN`) and asks the kernel for that process's running code directory hash
 * (`csops_audittoken`, which fails if the pid was reused or exec'd since the token). `codesign` then checks that
 * hash against the installed helper bundle. Nothing the peer says about itself is read.
 *
 * Limit: the kernel's peer is the process that last used the other end, so a same-user process holding that end can
 * make the genuine helper the last user. The hash identifies the signed code, not the integrity of its memory.
 *
 * References:
 * - https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/un.h
 * - https://github.com/apple-oss-distributions/xnu/blob/main/osfmk/kern/cs_blobs.h
 * - `man codesign`, `man csreq`
 */
import { spawn as nodeSpawn } from "node:child_process";
import net from "node:net";

const PERL_PATH = "/usr/bin/perl";
const CODESIGN_PATH = "/usr/bin/codesign";
/** Deadline of one kernel identity read, one `codesign` check and one helper exchange. */
export const PEER_TIMEOUT_MS = 4_000;
/** Perl's exit status when there is no peer: not connected, or its process is gone. */
const NO_PEER_EXIT = 3;
/** `codesign --verify`'s exit status when the code is sound but does not satisfy the requirement. */
const REQUIREMENT_FAILED_EXIT = 3;
/** Slices of a helper bundle that can be running. */
const ARCHITECTURES = ["arm64", "x86_64", "arm64e"];
const NOT_LISTENING_CODES = new Set(/** @type {(string | undefined)[]} */ (["ENOENT", "ECONNREFUSED"]));

// Descriptor 3 is the socket. `getsockopt(SOL_LOCAL, LOCAL_PEERTOKEN)` gives the 8-word audit token (word 5 is
// the pid); syscall 170 is `csops_audittoken`, operation 5 the 20-byte cdhash, 0 the flags (bit 0 `CS_VALID`).
const PERL_PEER_PROGRAM = `
use strict;
sub fail { my ($what) = @_; my $errno = $! + 0; print STDERR "$what: $!\\n"; exit($errno == 3 || $errno == 57 ? ${NO_PEER_EXIT} : 2) }
open(my $socket, "+<&=3") or fail("open");
my $token = getsockopt($socket, 0, 6);
defined($token) && length($token) == 32 or fail("LOCAL_PEERTOKEN");
my $pid = (unpack("L8", $token))[5];
my $hash = "\\0" x 20;
my $flags = "\\0" x 4;
syscall(170, $pid + 0, 5, $hash, 20, $token) == 0 or fail("cdhash");
syscall(170, $pid + 0, 0, $flags, 4, $token) == 0 or fail("flags");
print "$pid ", unpack("H40", $hash), " ", unpack("L", $flags) & 1, "\\n";
`;
const PEER_LINE_PATTERN = /^([1-9]\d*) ([0-9a-f]{40}) ([01])\n$/;

/**
 * A peer that was not authenticated. `reason` is `missing` (no peer to identify), `mismatched` (identified, and
 * not the installed helper) or `unverifiable` (the identity or the installed helper could not be read).
 */
export class HelperPeerError extends Error {
	/**
	 * @param {"missing" | "mismatched" | "unverifiable"} reason Why.
	 * @param {string} detail What was observed.
	 */
	constructor(reason, detail) {
		super(`peer identity is ${reason}: ${detail}`);
		this.name = "HelperPeerError";
		this.reason = reason;
	}
}

/**
 * @typedef {object} PeerDeps
 * @property {typeof nodeSpawn} [spawn] Child-process seam.
 * @property {(path: string) => import("node:net").Socket} [connect] Socket seam of `shutdownAuthenticatedHelper`.
 * @property {number} [timeoutMs] Deadline of each step.
 */

/**
 * Run a system tool with an empty environment, killed at the deadline.
 * @param {string} command Absolute path.
 * @param {string[]} args Arguments.
 * @param {number | undefined} descriptor Inherited as the child's descriptor 3.
 * @param {PeerDeps} deps Seams.
 * @returns {Promise<{code: number | null, stdout: string, stderr: string}>} `code` is null unless it exited.
 * @throws {never} A spawn failure or a timeout is reported in `stderr`.
 */
function runTool(command, args, descriptor, { spawn = nodeSpawn, timeoutMs = PEER_TIMEOUT_MS }) {
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let child;
		let timer;
		const finish = (code, failure) => {
			clearTimeout(timer);
			resolve({ code, stdout, stderr: failure ?? stderr.trim() });
		};
		try {
			const stdio = descriptor === undefined ? ["ignore", "pipe", "pipe"] : ["ignore", "pipe", "pipe", descriptor];
			// An empty environment: `PERL5OPT` and friends must not reach the identity reader.
			child = spawn(command, args, { env: {}, stdio });
		} catch (error) {
			finish(null, `${command} did not start: ${String(error)}`);
			return;
		}
		timer = setTimeout(() => {
			child.kill("SIGKILL");
			finish(null, `${command} did not finish in ${timeoutMs}ms`);
		}, timeoutMs);
		child.stdout.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on("error", (error) => finish(null, `${command} did not start: ${error.message}`));
		child.on("close", (code) => finish(code));
	});
}

/**
 * Authenticate the process on the other end of a connected Unix socket as the installed helper. Call it on the
 * connection that carries the command, before writing the command.
 * @param {import("node:net").Socket} socket Connected socket.
 * @param {string} appPath Installed helper bundle whose signed code the peer must be running.
 * @param {PeerDeps} [deps] Seams.
 * @returns {Promise<{pid: number}>} The peer's kernel-reported pid.
 * @throws {HelperPeerError} On a missing, mismatched or unverifiable identity.
 */
export async function authenticateHelperPeer(socket, appPath, deps = {}) {
	// Read and passed to `spawn` in one synchronous turn, so a destroyed socket cannot hand over a reused number.
	const descriptor = /** @type {{_handle?: {fd?: unknown}}} */ (/** @type {unknown} */ (socket))._handle?.fd;
	if (typeof descriptor !== "number" || !Number.isInteger(descriptor) || descriptor < 0) {
		throw new HelperPeerError("missing", "the socket has no open descriptor");
	}
	const read = await runTool(PERL_PATH, ["-e", PERL_PEER_PROGRAM], descriptor, deps);
	if (read.code === NO_PEER_EXIT) throw new HelperPeerError("missing", read.stderr);
	if (read.code !== 0) throw new HelperPeerError("unverifiable", read.stderr || `perl exited ${read.code}`);
	const match = PEER_LINE_PATTERN.exec(read.stdout);
	if (!match) throw new HelperPeerError("unverifiable", `unreadable identity ${JSON.stringify(read.stdout)}`);
	const [, pid, cdhash, valid] = match;
	if (valid !== "1") throw new HelperPeerError("mismatched", `pid ${pid} has an invalid code signature`);
	const failures = [];
	for (const arch of ARCHITECTURES) {
		const check = await runTool(
			CODESIGN_PATH,
			["--verify", "--arch", arch, "-R", `=cdhash H"${cdhash}"`, appPath],
			undefined,
			deps,
		);
		if (check.code === 0) return { pid: Number(pid) };
		failures.push(check);
	}
	if (failures.some((check) => check.code === REQUIREMENT_FAILED_EXIT)) {
		throw new HelperPeerError("mismatched", `pid ${pid} runs code ${cdhash}, not the code of ${appPath}`);
	}
	throw new HelperPeerError("unverifiable", `cannot check ${appPath}: ${failures[0].stderr}`);
}

/**
 * Ask the helper behind `socketPath` to exit, on a connection whose peer was authenticated first. No signal is
 * sent, so no pid can be reused between the check and the stop.
 * @param {string} socketPath Helper socket.
 * @param {string} appPath Installed helper bundle.
 * @param {PeerDeps} [deps] Seams.
 * @returns {Promise<void>} Resolves once the helper acknowledged `shutdown`.
 * @throws {HelperPeerError} When nothing listens, or the peer is not authenticated; nothing was sent.
 * @throws {Error} When the authenticated helper does not acknowledge. `retryable` marks a dropped connection.
 */
export async function shutdownAuthenticatedHelper(socketPath, appPath, deps = {}) {
	const { connect = net.createConnection, timeoutMs = PEER_TIMEOUT_MS } = deps;
	const socket = connect(socketPath);
	let reply = "";
	/** Settles the current step; `step` assigns it before any listener can run. @type {(error?: Error) => void} */
	let settle;
	const closed = () =>
		Object.assign(new Error("the helper disconnected before acknowledging shutdown"), { retryable: true });
	/**
	 * @param {(done: (error?: Error) => void) => void} start Arms one step.
	 * @returns {Promise<void>} The step, bounded by the deadline.
	 */
	const step = (start) =>
		new Promise((resolve, reject) => {
			const timer = setTimeout(() => settle(new Error(`the helper did not answer in ${timeoutMs}ms`)), timeoutMs);
			settle = (error) => {
				clearTimeout(timer);
				if (error) reject(error);
				else resolve();
			};
			start(settle);
		});
	try {
		await step((done) => {
			socket.once("connect", () => done());
			socket.on("error", (/** @type {NodeJS.ErrnoException} */ error) =>
				settle(NOT_LISTENING_CODES.has(error.code) ? new HelperPeerError("missing", error.message) : closed()),
			);
		});
		socket.on("close", () => settle(closed()));
		socket.setEncoding("utf8");
		await authenticateHelperPeer(socket, appPath, deps);
		if (socket.destroyed) throw closed();
		await step((done) => {
			socket.on("data", (chunk) => {
				reply += String(chunk);
				if (reply.includes("\n")) done();
			});
			socket.write(`${JSON.stringify({ id: "setup_shutdown", cmd: "shutdown" })}\n`);
		});
		const line = reply.slice(0, reply.indexOf("\n"));
		let parsed;
		try {
			parsed = JSON.parse(line);
		} catch {
			parsed = undefined;
		}
		if (parsed?.id !== "setup_shutdown" || parsed.ok !== true) {
			throw new Error(`the helper did not acknowledge shutdown: ${JSON.stringify(line.slice(0, 200))}`);
		}
	} finally {
		socket.destroy();
	}
}

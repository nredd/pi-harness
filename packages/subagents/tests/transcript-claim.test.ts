/** Exclusive writer claims on child transcripts (#1247), in-process and across real processes. */
import { type ChildProcessWithoutNullStreams, execFileSync, spawn, spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	linkSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	statfsSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
	claimHost,
	claimIdleUsage,
	claimTranscript,
	heldClaimRefusal,
	isCanonicalUnsignedDecimal,
	isNetworkFilesystemOf,
	openClaimed,
	ownsTranscript,
	parseProcStatStartTime,
	pidDomainOf,
	procReuseIdentityOf,
	procStartTimeOf,
	recordSessionWatermark,
	suspendSessionWatermark,
	TAKEOVER_SUFFIX,
	type TranscriptClaim,
	transcriptWatermark,
	verifySessionWatermark,
	WRITER_CLAIM_SUFFIX,
	writerClaimHolder,
} from "../src/transcript-claim.ts";
import {
	EXITED_PID,
	holderBody,
	stubExited,
	stubVerifiedDomain,
	VERIFIED_DOMAIN,
	writeHolder,
} from "./fixtures/writer-claim.ts";

vi.mock("node:child_process", async () => {
	const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
	return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

const CHILD = new URL("./fixtures/transcript-claim-child.ts", import.meta.url).pathname;
/** A pid `stubExited` answers `EPERM` for: alive, not ours to signal. */
const FOREIGN_PID = EXITED_PID + 1;

/** A pid this host just saw exit. Only the real two-process tests use one; the rest stub `kill`. */
function exitedPid(): number {
	const pid = spawnSync(process.execPath, ["-e", ""]).pid;
	if (pid === undefined) throw new Error("no pid");
	return pid;
}

function transcript(): { dir: string; file: string; claimPath: string } {
	// Canonical, as claims are: a temp root behind a symlink (macOS `/var`) would not compare equal.
	const dir = realpathSync(makeTestTempDir("transcript-claim-", onTestFinished));
	const file = join(dir, "child.jsonl");
	writeFileSync(file, '{"type":"session"}\n');
	return { dir, file, claimPath: `${file}${WRITER_CLAIM_SUFFIX}` };
}

describe("pidDomainOf", () => {
	it("names the PID namespace and boot on Linux and no domain elsewhere", () => {
		const fail = () => {
			throw new Error("not read");
		};
		const ns = (path: string) => `${path === "/proc/self/ns/pid" ? "pid:[4026531836]" : "?"}`;
		const boot = (path: string) => Buffer.from(path === "/proc/sys/kernel/random/boot_id" ? "b00t\n" : "?");
		// A platform name is not a PID domain: two Macs with one host name would share it.
		expect(pidDomainOf("darwin", ns, boot)).toBeUndefined();
		expect(pidDomainOf("win32", ns, boot)).toBeUndefined();
		expect(pidDomainOf("linux", ns, boot)).toBe("pid:[4026531836] boot b00t");
		// Unreadable (a locked-down /proc) or not what Linux reports: unknown, so never taken over automatically.
		expect(pidDomainOf("linux", fail, boot)).toBeUndefined();
		expect(pidDomainOf("linux", ns, fail)).toBeUndefined();
		expect(pidDomainOf("linux", ns, () => " \n")).toBeUndefined();
		expect(pidDomainOf("linux", () => "", boot)).toBeUndefined();
		const platform = claimHost.platform;
		onTestFinished(() => {
			claimHost.platform = platform;
		});
		claimHost.platform = "linux";
		expect(claimHost.pidDomain()).toBe(pidDomainOf("linux", readlinkSync, readFileSync));
		claimHost.platform = "win32";
		expect(claimHost.pidDomain()).toBeUndefined();
	});
});

describe("Linux PID-reuse and filesystem probes", () => {
	const statLine = (pid: number, comm: string, start: string) => {
		// Fields 3..21 (19 fields), then field 22 (starttime), then field 23 (vsize).
		const middle = Array.from({ length: 19 }, (_, i) => (i === 0 ? "S" : "0")).join(" ");
		return `${pid} (${comm}) ${middle} ${start} 1024\n`;
	};

	it("accepts only canonical unsigned decimal values", () => {
		for (const valid of ["0", "1", "42", "18446744073709551615"]) {
			expect(isCanonicalUnsignedDecimal(valid)).toBe(true);
		}
		for (const invalid of ["", "-1", "01", "00", "1.5", "1e5", " 1", "1 ", "+1", "abc"]) {
			expect(isCanonicalUnsignedDecimal(invalid)).toBe(false);
		}
	});

	it("validates pid (comm) prefix and field 22 start time from /proc/<pid>/stat", () => {
		expect(parseProcStatStartTime(statLine(123, "node", "98765"), 123)).toBe("98765");
		// Spaces and nested parentheses inside comm must not shift field indices.
		expect(parseProcStatStartTime(statLine(123, "pi (worker) 1", "0"), 123)).toBe("0");
		expect(parseProcStatStartTime(statLine(124, "node", "98765"), 123)).toBeUndefined();
		expect(parseProcStatStartTime(statLine(123, "node", "98765"), 0)).toBeUndefined();
		expect(parseProcStatStartTime(statLine(123, "node", "98765"), 1.5)).toBeUndefined();
		expect(parseProcStatStartTime("123 (no-close-paren S 0", 123)).toBeUndefined();
		expect(parseProcStatStartTime("123 (comm)X S 0", 123)).toBeUndefined();
		expect(parseProcStatStartTime("123 (comm) S 0 0", 123)).toBeUndefined();
		expect(parseProcStatStartTime(statLine(123, "node", "01"), 123)).toBeUndefined();
		expect(parseProcStatStartTime(statLine(123, "node", "-5"), 123)).toBeUndefined();
	});

	it("verifies pid namespace, time namespace, and /proc namespace binding", () => {
		const links =
			(overrides: Record<string, string> = {}) =>
			(path: string) => {
				const map: Record<string, string> = {
					"/proc/self/ns/pid": "pid:[4026531836]",
					"/proc/self/ns/time": "time:[4026531834]",
					"/proc/self": "500",
					"/proc/500/ns/pid": "pid:[4026531836]",
					...overrides,
				};
				if (!(path in map)) throw new Error(`missing ${path}`);
				return map[path]!;
			};
		const texts =
			(overrides: Record<string, string> = {}) =>
			(path: string) => {
				const map: Record<string, string> = {
					"/proc/self/stat": statLine(500, "node", "11111"),
					"/proc/600/stat": statLine(600, "other", "22222"),
					...overrides,
				};
				if (!(path in map)) throw new Error(`missing ${path}`);
				return map[path]!;
			};
		expect(procReuseIdentityOf("darwin", 500, links(), texts())).toBeUndefined();
		expect(procReuseIdentityOf("linux", 500, links(), texts())).toEqual({
			timeNs: "time:[4026531834]",
			startTime: "11111",
		});
		expect(procStartTimeOf("linux", 500, 600, links(), texts())).toEqual({
			timeNs: "time:[4026531834]",
			startTime: "22222",
		});
		// Bad pidNs, bad timeNs, /proc mounted from another PID namespace, or unreadable stat all refuse.
		expect(procReuseIdentityOf("linux", 500, links({ "/proc/self/ns/pid": "bad" }), texts())).toBeUndefined();
		expect(procReuseIdentityOf("linux", 500, links({ "/proc/self/ns/time": "bad" }), texts())).toBeUndefined();
		expect(procReuseIdentityOf("linux", 500, links({ "/proc/self": "999" }), texts())).toBeUndefined();
		expect(procReuseIdentityOf("linux", 500, links({ "/proc/500/ns/pid": "pid:[999]" }), texts())).toBeUndefined();
		expect(procReuseIdentityOf("linux", 500, links(), texts({ "/proc/self/stat": "bad" }))).toBeUndefined();
		expect(
			procReuseIdentityOf(
				"linux",
				500,
				() => {
					throw new Error("EACCES");
				},
				texts(),
			),
		).toBeUndefined();
		expect(claimHost.reuseIdentity()).toEqual(
			procReuseIdentityOf(process.platform, process.pid, readlinkSync, readFileSync),
		);
		expect(claimHost.processStartTime(process.pid)).toEqual(
			procStartTimeOf(process.platform, process.pid, process.pid, readlinkSync, readFileSync),
		);
		if (process.platform === "linux") {
			const identity = claimHost.reuseIdentity();
			expect(identity).toBeDefined();
			expect(claimHost.processStartTime(process.pid)?.startTime).toBe(identity?.startTime);
		}
	});

	it("detects Linux network filesystems and fails closed when statfs throws", () => {
		expect(isNetworkFilesystemOf("darwin", "/", () => ({ type: 0x6969 }))).toBe(false);
		expect(isNetworkFilesystemOf("linux", "/", () => ({ type: 0xef53 }))).toBe(false);
		expect(isNetworkFilesystemOf("linux", "/", () => ({ type: 0x6969 }))).toBe(true);
		expect(isNetworkFilesystemOf("linux", "/", () => ({ type: 0xff534d42 }))).toBe(true);
		expect(isNetworkFilesystemOf("linux", "/", () => ({ type: 0x65735546 }))).toBe(true);
		expect(
			isNetworkFilesystemOf("linux", "/", () => {
				throw new Error("EACCES");
			}),
		).toBe(true);
		expect(claimHost.isNetworkFilesystem(".")).toBe(isNetworkFilesystemOf(process.platform, ".", statfsSync));
	});
});

describe("claimTranscript", () => {
	it("records the reuse identity in the claim only when this host can verify one", () => {
		// Pinned both ways: the real probe is Linux-only, so each host would cover one side alone.
		const reuse = vi.spyOn(claimHost, "reuseIdentity");
		onTestFinished(() => reuse.mockRestore());
		const { file, claimPath } = transcript();
		reuse.mockReturnValue(undefined);
		const bare = claimTranscript(file);
		expect(JSON.parse(readFileSync(claimPath, "utf8"))).not.toHaveProperty("timeNs");
		expect(JSON.parse(readFileSync(claimPath, "utf8"))).not.toHaveProperty("startTime");
		bare.release();
		reuse.mockReturnValue({ timeNs: "time:[4026531834]", startTime: "500" });
		const verified = claimTranscript(file);
		expect(JSON.parse(readFileSync(claimPath, "utf8"))).toMatchObject({
			timeNs: "time:[4026531834]",
			startTime: "500",
		});
		verified.release();
	});

	it("holds the transcript for one writer at a time, in this process too", () => {
		const { file, claimPath } = transcript();
		const claim = claimTranscript(file);
		expect(claim.file).toBe(file);
		const written = JSON.parse(readFileSync(claimPath, "utf8"));
		expect(written).toMatchObject({ pid: process.pid, host: hostname() });
		expect(written.domain).toBe(claimHost.pidDomain());
		expect(() => claimTranscript(file)).toThrow(
			`child session is in use (writer claim held by pid ${process.pid} (this process); remove ${claimPath} once it has exited): ${file}`,
		);
		claim.release();
		expect(existsSync(claimPath)).toBe(false);
		claimTranscript(file).release();
	});

	it("covers every spelling of one transcript with one claim", () => {
		const { dir, file } = transcript();
		const alias = join(dir, "alias");
		symlinkSync(dir, alias, "dir");
		const claim = claimTranscript(join(alias, "child.jsonl"));
		expect(claim.file).toBe(file);
		expect(() => claimTranscript(file)).toThrow("child session is in use");
		claim.release();
	});

	it("refuses a transcript with a second hard link, which would get a claim of its own", () => {
		const { dir, file, claimPath } = transcript();
		const other = join(dir, "other.jsonl");
		linkSync(file, other);
		for (const name of [file, other]) {
			expect(() => claimTranscript(name)).toThrow(
				`cannot establish writer ownership of child session with 2 hard links: ${name}`,
			);
		}
		expect(existsSync(claimPath)).toBe(false);
	});

	it("claims a transcript that is not on disk yet, never one a dangling link names", () => {
		const { dir } = transcript();
		const fresh = join(dir, "fresh.jsonl");
		const claim = claimTranscript(fresh);
		expect(claim.file).toBe(fresh);
		expect(existsSync(`${fresh}${WRITER_CLAIM_SUFFIX}`)).toBe(true);
		claim.release();
		// Publishing leaves nothing but the transcript behind: no staging file.
		expect(readdirSync(dir)).toEqual(["child.jsonl"]);
		const dangling = join(dir, "dangling.jsonl");
		symlinkSync(join(dir, "nowhere.jsonl"), dangling);
		expect(() => claimTranscript(dangling)).toThrow(`cannot establish writer ownership of child session: ${dangling}`);
	});

	it("never releases a claim it no longer holds", () => {
		const { file, claimPath } = transcript();
		const claim = claimTranscript(file);
		writeHolder(claimPath, process.ppid);
		claim.release();
		expect(existsSync(claimPath)).toBe(true);
	});

	it("refuses a live holder, another host and an unreadable claim", () => {
		stubExited(FOREIGN_PID);
		const { file, claimPath } = transcript();
		writeHolder(claimPath, process.ppid);
		expect(() => claimTranscript(file)).toThrow(
			`child session is in use (writer claim held by pid ${process.ppid}; remove ${claimPath} once it has exited): ${file}`,
		);
		// Not ours to signal (EPERM): alive.
		writeHolder(claimPath, FOREIGN_PID);
		expect(() => claimTranscript(file)).toThrow(
			`child session is in use (writer claim held by pid ${FOREIGN_PID}; remove ${claimPath} once it has exited): ${file}`,
		);
		writeHolder(claimPath, EXITED_PID, { host: `not-${hostname()}` });
		expect(() => claimTranscript(file)).toThrow(/on host not-.*; remove .*child\.jsonl\.writer once it has exited/);
		for (const raw of [
			"",
			"{",
			"null",
			'{"pid":0,"host":"h"}',
			'{"pid":1.5,"host":"h"}',
			'{"pid":4294967297,"host":"h"}',
			'{"pid":7}',
		]) {
			writeFileSync(claimPath, raw);
			expect(() => claimTranscript(file)).toThrow(
				`child session is in use (unreadable writer claim; remove ${claimPath}`,
			);
		}
		expect(readFileSync(claimPath, "utf8")).toBe('{"pid":7}');
	});

	it("never takes over a gone pid from another or an unverified PID namespace", () => {
		stubExited();
		stubVerifiedDomain();
		const { file, claimPath } = transcript();
		const another = (pid: number) =>
			`child session is in use (writer claim held by pid ${pid} in another PID namespace or boot; remove ${claimPath} once it has exited): ${file}`;
		const unverified = `child session is in use (writer claim held by pid ${EXITED_PID} in an unverified PID namespace or boot (automatic takeover refused); remove ${claimPath} once it has exited): ${file}`;
		// Another container sharing this host name and session directory: its pid is invisible here.
		writeHolder(claimPath, EXITED_PID, { domain: "pid:[4026532999] boot other" });
		expect(() => claimTranscript(file)).toThrow(another(EXITED_PID));
		// The same namespace number on another boot (another host): not this one, even for a live-looking pid.
		writeHolder(claimPath, process.ppid, { domain: "pid:[4026531836] boot another-host" });
		expect(() => claimTranscript(file)).toThrow(another(process.ppid));
		// A claim that names no domain (Windows or unreadable identity).
		writeHolder(claimPath, EXITED_PID, { domain: undefined });
		expect(() => claimTranscript(file)).toThrow(unverified);
		// This process cannot verify its own: "gone here" proves nothing.
		const domain = vi.spyOn(claimHost, "pidDomain").mockReturnValue(undefined);
		for (const holder of [VERIFIED_DOMAIN, undefined]) {
			writeHolder(claimPath, EXITED_PID, { domain: holder });
			expect(() => claimTranscript(file)).toThrow(unverified);
			expect(writerClaimHolder(file)).toContain("in an unverified PID namespace");
		}
		// A live holder still reads as one.
		writeHolder(claimPath, process.ppid, { domain: undefined });
		expect(() => claimTranscript(file)).toThrow(`writer claim held by pid ${process.ppid}; remove ${claimPath}`);
		domain.mockReturnValue(VERIFIED_DOMAIN);
		// Same verified namespace and boot: taken over.
		writeHolder(claimPath, EXITED_PID);
		claimTranscript(file).release();
	});

	it("takes over a gone pid only where this host verifies its PID domain", () => {
		stubExited();
		const { file, claimPath } = transcript();
		// The real domain; only liveness is stubbed.
		writeHolder(claimPath, EXITED_PID);
		if (claimHost.pidDomain() === undefined) {
			expect(() => claimTranscript(file)).toThrow("in an unverified PID namespace");
			expect(JSON.parse(readFileSync(claimPath, "utf8")).pid).toBe(EXITED_PID);
		} else {
			claimTranscript(file).release();
		}
	});

	it("reads a link, a FIFO, a directory or an oversized file as an unreadable claim", () => {
		const { dir, file, claimPath } = transcript();
		const unreadable = `child session is in use (unreadable writer claim; remove ${claimPath}`;
		const real = join(dir, "real-claim");
		writeFileSync(real, holderBody(EXITED_PID));
		symlinkSync(real, claimPath);
		expect(() => claimTranscript(file)).toThrow(unreadable);
		renameSync(claimPath, join(dir, "moved-link"));
		writeFileSync(claimPath, `${holderBody(process.ppid)}${" ".repeat(4096)}`);
		expect(() => claimTranscript(file)).toThrow(unreadable);
		renameSync(claimPath, join(dir, "big"));
		mkdirSync(claimPath);
		expect(() => claimTranscript(file)).toThrow(unreadable);
	});

	// No mkfifo on Windows.
	it.skipIf(process.platform === "win32")("never blocks on a FIFO planted as the claim", () => {
		const { file, claimPath } = transcript();
		execFileSync("mkfifo", [claimPath]);
		expect(() => claimTranscript(file)).toThrow(
			`child session is in use (unreadable writer claim; remove ${claimPath}`,
		);
		expect(writerClaimHolder(file)).toContain("unreadable writer claim");
	});

	it("takes over a claim whose holder on this host and PID namespace has exited", () => {
		stubExited();
		stubVerifiedDomain();
		const { file, claimPath } = transcript();
		writeHolder(claimPath, EXITED_PID);
		expect(writerClaimHolder(file)).toBeUndefined();
		const claim = claimTranscript(file);
		expect(JSON.parse(readFileSync(claimPath, "utf8")).pid).toBe(process.pid);
		expect(existsSync(`${claimPath}${TAKEOVER_SUFFIX}`)).toBe(false);
		claim.release();
	});

	it("refuses while a takeover lock exists, in progress or left by a crash", () => {
		stubExited();
		const { file, claimPath } = transcript();
		const lockPath = `${claimPath}${TAKEOVER_SUFFIX}`;
		const refusal = `child session is in use (unreadable writer claim; remove ${lockPath} once no pi process writes it): ${file}`;
		writeHolder(claimPath, EXITED_PID);
		writeFileSync(lockPath, "{}");
		expect(() => claimTranscript(file)).toThrow(refusal);
		expect(existsSync(claimPath)).toBe(true);
		// A crash between dropping the stale claim and publishing its own: only the lock is left.
		renameSync(claimPath, join(file, "..", "kept"));
		expect(() => claimTranscript(file)).toThrow(refusal);
		expect(existsSync(claimPath)).toBe(false);
		expect(existsSync(lockPath)).toBe(true);
	});

	it("refuses a path it cannot resolve and passes other I/O errors through", () => {
		expect(() => claimTranscript("relative.jsonl")).toThrow(
			"cannot establish writer ownership of child session: relative.jsonl",
		);
		expect(heldClaimRefusal("relative.jsonl")).toBe(
			"child session is in use (cannot establish writer ownership): relative.jsonl",
		);
		const { dir, file } = transcript();
		// The parent "directory" is a regular file: ENOTDIR, not a refusal.
		expect(() => claimTranscript(join(file, "child.jsonl"))).toThrow(expect.objectContaining({ code: "ENOTDIR" }));
		expect(() => heldClaimRefusal(join(file, "child.jsonl"))).toThrow(expect.objectContaining({ code: "ENOTDIR" }));
		// A link loop is not a transcript that does not exist yet.
		const loop = join(dir, "loop.jsonl");
		symlinkSync(loop, loop);
		expect(() => claimTranscript(loop)).toThrow(expect.objectContaining({ code: "ELOOP" }));
		// Nor is a missing directory: its error, not a guess at a path.
		expect(() => claimTranscript(join(dir, "missing", "child.jsonl"))).toThrow(
			expect.objectContaining({ code: "ENOENT" }),
		);
	});

	it("reports a held claim without taking it", () => {
		const { file, claimPath } = transcript();
		expect(heldClaimRefusal(file)).toBeUndefined();
		writeHolder(claimPath, process.ppid);
		expect(heldClaimRefusal(file)).toBe(
			`child session is in use (writer claim held by pid ${process.ppid}; remove ${claimPath} once it has exited): ${file}`,
		);
		expect(readFileSync(claimPath, "utf8")).toContain(`"pid":${process.ppid}`);
	});

	it("takes over a reused live PID only with verified matching domain, timeNs, and different startTime", () => {
		stubVerifiedDomain();
		const TIME_NS = "time:[4026531834]";
		const reuseSpy = vi.spyOn(claimHost, "reuseIdentity").mockReturnValue({ timeNs: TIME_NS, startTime: "500" });
		const startSpy = vi.spyOn(claimHost, "processStartTime").mockReturnValue({ timeNs: TIME_NS, startTime: "999" });
		onTestFinished(() => {
			reuseSpy.mockRestore();
			startSpy.mockRestore();
		});
		const { file, claimPath } = transcript();
		// Same pid, same startTime -> still alive, refused.
		writeHolder(claimPath, process.ppid, { timeNs: TIME_NS, startTime: "999" });
		expect(() => claimTranscript(file)).toThrow(`writer claim held by pid ${process.ppid}`);
		// Same pid, different timeNs -> refused.
		writeHolder(claimPath, process.ppid, { timeNs: "time:[1]", startTime: "100" });
		expect(() => claimTranscript(file)).toThrow(`writer claim held by pid ${process.ppid}`);
		// Same pid, missing startTime -> refused.
		writeHolder(claimPath, process.ppid, { timeNs: TIME_NS });
		expect(() => claimTranscript(file)).toThrow(`writer claim held by pid ${process.ppid}`);
		// Malformed startTime, timeNs, or domain -> unreadable claim refusal.
		for (const bad of [
			{ startTime: "01" },
			{ startTime: "-5" },
			{ startTime: 123 },
			{ timeNs: "bad" },
			{ domain: 42 },
		]) {
			writeHolder(claimPath, process.ppid, bad);
			expect(() => claimTranscript(file)).toThrow(`unreadable writer claim; remove ${claimPath}`);
		}
		// Equal or unverifiable own identity must still refuse, naming the held path.
		for (const path of [claimPath, `${claimPath}${TAKEOVER_SUFFIX}`]) {
			for (const identity of [
				{ timeNs: TIME_NS, startTime: "100" },
				{ timeNs: "time:[1]", startTime: "500" },
				undefined,
			]) {
				reuseSpy.mockReturnValue(identity);
				writeHolder(path, process.pid, { timeNs: TIME_NS, startTime: "100" });
				expect(() => claimTranscript(file)).toThrow(
					`writer claim held by pid ${process.pid} (this process); remove ${path}`,
				);
			}
			unlinkSync(path);
		}
		reuseSpy.mockReturnValue({ timeNs: TIME_NS, startTime: "500" });
		// A recycled own pid is stale for both a claim and a takeover lock.
		for (const path of [claimPath, `${claimPath}${TAKEOVER_SUFFIX}`]) {
			writeHolder(path, process.pid, { timeNs: TIME_NS, startTime: "100" });
			claimTranscript(file).release();
		}
		// Same domain and timeNs, different startTime -> pid reused, taken over!
		writeHolder(claimPath, process.ppid, { timeNs: TIME_NS, startTime: "100" });
		expect(writerClaimHolder(file)).toBeUndefined();
		const claim = claimTranscript(file);
		expect(JSON.parse(readFileSync(claimPath, "utf8"))).toMatchObject({
			pid: process.pid,
			timeNs: TIME_NS,
			startTime: "500",
		});
		claim.release();
	});

	it("refuses automatic takeover on a network filesystem for both ESRCH and PID reuse", () => {
		stubExited();
		stubVerifiedDomain();
		const TIME_NS = "time:[4026531834]";
		const startSpy = vi.spyOn(claimHost, "processStartTime").mockReturnValue({ timeNs: TIME_NS, startTime: "999" });
		const netSpy = vi.spyOn(claimHost, "isNetworkFilesystem").mockReturnValue(true);
		onTestFinished(() => {
			startSpy.mockRestore();
			netSpy.mockRestore();
		});
		const { file, claimPath } = transcript();
		writeHolder(claimPath, EXITED_PID);
		expect(writerClaimHolder(file)).toContain("on a network filesystem (automatic takeover refused)");
		expect(() => claimTranscript(file)).toThrow(
			`writer claim held by exited pid ${EXITED_PID} on a network filesystem (automatic takeover refused); remove ${claimPath}`,
		);
		writeHolder(claimPath, process.ppid, { timeNs: TIME_NS, startTime: "100" });
		expect(() => claimTranscript(file)).toThrow(
			`writer claim held by exited pid ${process.ppid} on a network filesystem (automatic takeover refused); remove ${claimPath}`,
		);
	});

	it("retires a verifiably stale takeover lock left by a crashed process", () => {
		stubExited();
		stubVerifiedDomain();
		const { dir, file, claimPath } = transcript();
		const lockPath = `${claimPath}${TAKEOVER_SUFFIX}`;
		// Crash left both stale claim and stale takeover lock.
		writeHolder(claimPath, EXITED_PID);
		writeHolder(lockPath, EXITED_PID);
		const claim = claimTranscript(file);
		expect(JSON.parse(readFileSync(claimPath, "utf8")).pid).toBe(process.pid);
		expect(existsSync(lockPath)).toBe(false);
		claim.release();
		expect(readdirSync(dir)).toEqual(["child.jsonl"]);
		// Crash left only a stale takeover lock (no claim file).
		writeHolder(lockPath, EXITED_PID);
		const second = claimTranscript(file);
		expect(JSON.parse(readFileSync(claimPath, "utf8")).pid).toBe(process.pid);
		expect(existsSync(lockPath)).toBe(false);
		second.release();
	});
});

describe("session watermarks", () => {
	it("detects foreign appends, replacements, and deletions since last settle", () => {
		const { dir, file } = transcript();
		const session = {};
		// Unrecorded session passes.
		expect(() => verifySessionWatermark(session, file)).not.toThrow();
		recordSessionWatermark(session, file);
		expect(() => verifySessionWatermark(session, file)).not.toThrow();
		// Foreign append changes size.
		appendFileSync(file, '{"type":"message"}\n');
		expect(() => verifySessionWatermark(session, file)).toThrow(
			`child session was modified by another process since it last settled (stale in-memory session; evict or restart to reopen): ${file}`,
		);
		// Re-record at new size, then replace with same-size different inode.
		recordSessionWatermark(session, file);
		const content = readFileSync(file, "utf8");
		const replacement = join(dir, "replacement.jsonl");
		writeFileSync(replacement, content);
		renameSync(replacement, file);
		expect(() => verifySessionWatermark(session, file)).toThrow("modified by another process since it last settled");
		// Missing file watermark.
		const missing = join(dir, "not-flushed.jsonl");
		expect(transcriptWatermark(missing)).toEqual({ file: missing, identity: "missing", size: -1 });
		const freshSession = {};
		recordSessionWatermark(freshSession, missing);
		expect(() => verifySessionWatermark(freshSession, missing)).not.toThrow();
		writeFileSync(missing, "{}\n");
		expect(() => verifySessionWatermark(freshSession, missing)).toThrow("modified by another process");
		unlinkSync(missing);
		// Non-ENOENT stat error passes through.
		expect(() => transcriptWatermark(join(file, "nested"))).toThrow(expect.objectContaining({ code: "ENOTDIR" }));
	});
});

describe("a settled session's own appends (#2011)", () => {
	/** A settled session over a real transcript, and Pi's way of appending to it. */
	function settled() {
		const { dir, file, claimPath } = transcript();
		const entries: object[] = [{ type: "message", id: "a" }];
		const session = { sessionManager: { getEntries: () => [...entries], getSessionFile: () => file } };
		recordSessionWatermark(session, file);
		const append = (entry: object) => {
			entries.push(entry);
			appendFileSync(file, `${JSON.stringify(entry)}\n`);
		};
		return { dir, file, claimPath, session, append };
	}
	const own = { type: "usage", id: "b", kind: "cache_warm" };
	const changed = "modified by another process";

	it("accepts what the session appended and nothing else", () => {
		const { file, session, append } = settled();
		append(own);
		append({ type: "custom", id: "c" });
		expect(() => verifySessionWatermark(session, file)).not.toThrow();
		// The same kind of entry written by someone else is refused by its bytes, not its type.
		appendFileSync(file, `${JSON.stringify({ ...own, id: "d" })}\n`);
		expect(() => verifySessionWatermark(session, file)).toThrow(changed);
	});

	it.each(["before", "after"])("refuses a foreign write %s an own append", (when) => {
		const { file, session, append } = settled();
		if (when === "before") appendFileSync(file, "foreign\n");
		append(own);
		if (when === "after") appendFileSync(file, "foreign\n");
		expect(() => verifySessionWatermark(session, file)).toThrow(changed);
	});

	it("refuses foreign bytes of the same length as its own entry", () => {
		const { file, session, append } = settled();
		const before = readFileSync(file);
		append(own);
		writeFileSync(file, Buffer.concat([before, Buffer.alloc(JSON.stringify(own).length + 1, "x")]));
		expect(() => verifySessionWatermark(session, file)).toThrow(changed);
	});

	it("refuses a replaced or deleted file, own appends included", () => {
		const { file, session, append } = settled();
		append(own);
		const copy = `${file}.copy`;
		writeFileSync(copy, readFileSync(file));
		renameSync(copy, file);
		expect(() => verifySessionWatermark(session, file)).toThrow(changed);
		unlinkSync(file);
		expect(() => verifySessionWatermark(session, file)).toThrow(changed);
	});

	it("lets an idle session append only to a transcript it still owns", () => {
		const { file, claimPath, session, append } = settled();
		append(own);
		expect(ownsTranscript(session)).toBe(true);
		expect(existsSync(claimPath)).toBe(false);
		writeHolder(claimPath, process.ppid);
		expect(ownsTranscript(session)).toBe(false);
		unlinkSync(claimPath);
		appendFileSync(file, "foreign\n");
		expect(ownsTranscript(session)).toBe(false);
		expect(existsSync(claimPath)).toBe(false);
		// Nothing on disk to own.
		expect(ownsTranscript({})).toBe(true);
	});

	it("appends an idle usage entry under the claim or not at all", () => {
		const { file, claimPath } = transcript();
		const entries: object[] = [];
		let path: string | undefined = file;
		const claimed: boolean[] = [];
		const session = {
			sessionManager: {
				getEntries: () => [...entries],
				getSessionFile: () => path,
				appendUsage: (kind: string) => {
					claimed.push(existsSync(claimPath));
					const entry = { type: "usage", kind };
					entries.push(entry);
					appendFileSync(file, `${JSON.stringify(entry)}\n`);
					return entry;
				},
			},
		};
		claimIdleUsage(session);
		const append = () => session.sessionManager.appendUsage("cache_warm");

		// Before the first settle, and while a resume runs, the run holds the claim itself.
		writeHolder(claimPath, process.pid);
		append();
		unlinkSync(claimPath);
		recordSessionWatermark(session, file);
		suspendSessionWatermark(session);
		writeHolder(claimPath, process.pid);
		append();
		expect(ownsTranscript(session)).toBe(true);
		unlinkSync(claimPath);
		recordSessionWatermark(session, file);
		claimed.length = 0;

		expect(append()).toEqual({ type: "usage", kind: "cache_warm" });
		expect(claimed).toEqual([true]);
		expect(existsSync(claimPath)).toBe(false);
		// A session without a file has no claim to take.
		path = undefined;
		append();
		path = file;
		expect(claimed).toEqual([true, false]);

		writeHolder(claimPath, process.ppid);
		expect(append).toThrow("writer claim held");
		unlinkSync(claimPath);
		appendFileSync(file, "foreign\n");
		expect(append).toThrow(changed);
		expect(claimed).toHaveLength(2);
		expect(existsSync(claimPath)).toBe(false);
		// Nothing to guard without a usage writer.
		expect(() => claimIdleUsage({})).not.toThrow();
		expect(() => suspendSessionWatermark({})).not.toThrow();
	});
});

describe("macOS writer recovery", () => {
	const boot = "9e9d59c2-1616-47b1-a84d-71f75b183c59";
	const local = "/dev/disk1 on /Volumes/My Disk (apfs, local, journaled)\n";
	const df = "Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk1 100 40 60 40% /Volumes/My Disk\n";
	const execOptions = {
		encoding: "utf8",
		env: { LC_ALL: "C", TZ: "UTC" },
		killSignal: "SIGKILL",
		timeout: 500,
		stdio: ["ignore", "pipe", "pipe"],
	};

	function fixture() {
		stubExited();
		const paths = transcript();
		const probes: Record<string, string | undefined> = {
			"/usr/sbin/sysctl": `${boot.toUpperCase()}\n`,
			"/bin/df": df,
			"/sbin/mount": local,
		};
		const platform = claimHost.platform;
		claimHost.platform = "darwin";
		const probe = vi.mocked(execFileSync).mockImplementation((file) => {
			const out = probes[file];
			if (out === undefined) throw new Error(`${file} timed out`);
			return out;
		});
		onTestFinished(() => {
			claimHost.platform = platform;
			probe.mockReset();
		});
		return { ...paths, probe, probes };
	}

	it("recovers a dead writer and takeover lock on the same boot and a verified local mount", () => {
		const { file, claimPath, probe } = fixture();
		const lock = `${claimPath}${TAKEOVER_SUFFIX}`;
		for (const path of [claimPath, lock]) writeHolder(path, EXITED_PID);
		const claim = claimTranscript(file);
		expect(JSON.parse(readFileSync(claimPath, "utf8"))).toMatchObject({
			pid: process.pid,
			domain: `darwin boot ${boot}`,
		});
		expect(probe).toHaveBeenCalledWith("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], execOptions);
		expect(probe).toHaveBeenCalledWith("/bin/df", ["-P", "-l", join(claimPath, "..")], execOptions);
		expect(probe).toHaveBeenCalledWith("/sbin/mount", [], execOptions);
		expect(existsSync(lock)).toBe(false);
		claim.release();
	});

	it.each(["linux", "darwin"] as const)("refuses a malformed darwinStartTime from an exited pid on %s", (platform) => {
		const { file, claimPath } = fixture();
		claimHost.platform = platform;
		if (platform === "linux") {
			// Everything else about the claim would permit a Linux takeover.
			const spies = [
				vi.spyOn(claimHost, "pidDomain").mockReturnValue(VERIFIED_DOMAIN),
				vi.spyOn(claimHost, "isNetworkFilesystem").mockReturnValue(false),
			];
			onTestFinished(() => {
				for (const spy of spies) spy.mockRestore();
			});
		}
		for (const darwinStartTime of [
			42,
			"",
			"garbage",
			"Tue Dec 22 10:00:00 2026\n",
			"Mon Dec 22 10:00:00 2026",
			"Mon Feb 30 10:00:00 2026",
		]) {
			writeHolder(claimPath, EXITED_PID, { darwinStartTime });
			expect(() => claimTranscript(file), String(darwinStartTime)).toThrow(
				`unreadable writer claim; remove ${claimPath}`,
			);
		}
	});

	it("still recovers a claim an earlier release wrote with a valid darwinStartTime", () => {
		const { file, claimPath } = fixture();
		writeHolder(claimPath, EXITED_PID, { darwinStartTime: "Tue Dec 22 10:00:00 2026" });
		const claim = claimTranscript(file);
		expect(JSON.parse(readFileSync(claimPath, "utf8"))).not.toHaveProperty("darwinStartTime");
		claim.release();
	});

	it("never takes over a live PID, even one that may have been recycled", () => {
		const { file, claimPath, probe } = fixture();
		writeHolder(claimPath, process.pid);
		const body = readFileSync(claimPath, "utf8");
		expect(() => claimTranscript(file)).toThrow(`pid ${process.pid} (this process); remove ${claimPath}`);
		expect(readFileSync(claimPath, "utf8")).toBe(body);
		expect(probe.mock.calls.every(([command]) => command === "/usr/sbin/sysctl")).toBe(true);
	});

	it("refuses another boot and a claim without verified identity", () => {
		const { file, claimPath } = fixture();
		writeHolder(claimPath, EXITED_PID, { domain: "darwin boot c0254518-327c-40f6-b066-a3606cb2932b" });
		expect(() => claimTranscript(file)).toThrow("another PID namespace or boot");
		writeHolder(claimPath, EXITED_PID, { domain: undefined });
		expect(() => claimTranscript(file)).toThrow("unverified PID namespace or boot");
	});

	it("refuses takeover if the actual mount does not have a unique local entry", () => {
		const { file, claimPath, probes } = fixture();
		writeHolder(claimPath, EXITED_PID);
		for (const table of [
			local.replace("apfs, local", "local, nonlocal"),
			local.replace("My Disk", "Other Disk"),
			local + local,
			local.replace("journaled", ""),
			local.replace("journaled", " journaled"),
			local.replace("journaled", "journaled,broken"),
			local.replace(")", ""),
		]) {
			probes["/sbin/mount"] = table;
			expect(() => claimTranscript(file)).toThrow("non-local or unverified filesystem");
		}
	});

	it.each(["/usr/sbin/sysctl", "/bin/df", "/sbin/mount"])("refuses when %s fails or is unverifiable", (cmd) => {
		const { file, claimPath, probes } = fixture();
		writeHolder(claimPath, EXITED_PID, { domain: `darwin boot ${boot}` });
		const body = readFileSync(claimPath, "utf8");
		for (const out of [undefined, "", "malformed\n"]) {
			probes[cmd] = out;
			expect(() => claimTranscript(file)).toThrow(`remove ${claimPath} once it has exited`);
			expect(readFileSync(claimPath, "utf8")).toBe(body);
		}
	});
});

describe("openClaimed", () => {
	it("checks and opens under the claim and leaves it to the caller", () => {
		const { file, claimPath } = transcript();
		const claims: TranscriptClaim[] = [];
		const order: string[] = [];
		const opened = openClaimed(
			file,
			claims,
			() => {
				order.push(`open ${existsSync(claimPath)}`);
				return "session";
			},
			() => {
				order.push(`verify ${existsSync(claimPath)}`);
				return undefined;
			},
		);
		expect(opened).toBe("session");
		expect(order).toEqual(["verify true", "open true"]);
		expect(claims.map((claim) => claim.file)).toEqual([file]);
		claims[0]?.release();
	});

	it("refuses before opening when the recheck refuses, still handing back the claim", () => {
		const { file } = transcript();
		const claims: TranscriptClaim[] = [];
		let opened = false;
		expect(() =>
			openClaimed(
				file,
				claims,
				() => {
					opened = true;
				},
				() => "may still be running",
			),
		).toThrow("may still be running");
		expect(opened).toBe(false);
		expect(claims).toHaveLength(1);
		claims[0]?.release();
	});

	it("refuses a transcript replaced or redirected while it was opened", () => {
		const { dir, file } = transcript();
		const replacement = join(dir, "replacement.jsonl");
		writeFileSync(replacement, '{"type":"session"}\n');
		const claims: TranscriptClaim[] = [];
		expect(() => openClaimed(file, claims, () => renameSync(replacement, file))).toThrow(
			`child session changed while it was being reopened: ${file}`,
		);
		for (const claim of claims.splice(0)) claim.release();

		const real = join(dir, "real");
		const other = join(dir, "other");
		mkdirSync(real);
		mkdirSync(other);
		writeFileSync(join(real, "child.jsonl"), "{}\n");
		writeFileSync(join(other, "child.jsonl"), "{}\n");
		const link = join(dir, "link");
		symlinkSync(real, link, "dir");
		const linked = join(link, "child.jsonl");
		expect(() =>
			openClaimed(linked, claims, () => {
				renameSync(link, join(dir, "old-link"));
				symlinkSync(other, link, "dir");
			}),
		).toThrow(`child session changed while it was being reopened: ${linked}`);
		for (const claim of claims.splice(0)) claim.release();
	});

	it("opens the canonical path the claim covers, whatever spelling it was given", () => {
		const { dir, file } = transcript();
		const alias = join(dir, "alias");
		symlinkSync(dir, alias, "dir");
		const claims: TranscriptClaim[] = [];
		expect(openClaimed(join(alias, "child.jsonl"), claims, (canonical) => canonical)).toBe(file);
		for (const claim of claims) claim.release();
	});

	it("passes a missing transcript through to the open", () => {
		const { dir } = transcript();
		const claims: TranscriptClaim[] = [];
		expect(openClaimed(join(dir, "gone.jsonl"), claims, () => "fresh")).toBe("fresh");
		for (const claim of claims) claim.release();
	});
});

/** A real process running the dispatch check, then (on `go`) the claim; see the fixture. */
class Recoverer {
	readonly child: ChildProcessWithoutNullStreams;
	private readonly lines: string[] = [];
	private waiting: (() => void) | undefined;

	constructor(file: string, domain?: string) {
		this.child = spawn(process.execPath, domain === undefined ? [CHILD, file] : [CHILD, file, domain]);
		createInterface({ input: this.child.stdout }).on("line", (line) => {
			this.lines.push(line);
			this.waiting?.();
		});
		onTestFinished(() => {
			this.child.kill("SIGKILL");
		});
	}

	/** The next line the child writes. */
	async next(): Promise<string> {
		while (this.lines.length === 0) {
			await new Promise<void>((resolve) => {
				this.waiting = resolve;
			});
		}
		return this.lines.shift() as string;
	}

	go(): void {
		this.child.stdin.write("go\n");
	}

	async exit(): Promise<void> {
		if (this.child.exitCode !== null || this.child.signalCode !== null) return;
		await new Promise((resolve) => this.child.once("exit", resolve));
	}
}

describe("two recovering processes", { timeout: 30_000 }, () => {
	/** Both pass the dispatch check first, then both claim; exactly one may write. */
	async function race(file: string): Promise<{ winner: Recoverer; refusals: string[] }> {
		const recoverers = [new Recoverer(file, VERIFIED_DOMAIN), new Recoverer(file, VERIFIED_DOMAIN)];
		for (const recoverer of recoverers) expect(await recoverer.next()).toBe("ready free");
		for (const recoverer of recoverers) recoverer.go();
		const outcomes = await Promise.all(recoverers.map((recoverer) => recoverer.next()));
		const winners = recoverers.filter((_, i) => outcomes[i] === "claimed");
		expect(winners, outcomes.join("\n")).toHaveLength(1);
		const refusals = outcomes.filter((outcome) => outcome !== "claimed");
		const winner = winners[0] as Recoverer;
		// Plain contention, whichever of the lock or the claim the loser met: the winner is named.
		for (const refusal of refusals) {
			expect(refusal).toMatch(
				new RegExp(
					`^refused child session is in use \\(writer claim held by pid ${winner.child.pid}; remove .*\\.writer(?:\\.takeover)? once it has exited\\): `,
				),
			);
		}
		return { winner, refusals };
	}

	it("lets one of two processes write a transcript both judged free", async () => {
		stubVerifiedDomain();
		const { file, claimPath } = transcript();
		const { winner } = await race(file);
		expect(heldClaimRefusal(file)).toBe(
			`child session is in use (writer claim held by pid ${winner.child.pid}; remove ${claimPath} once it has exited): ${file}`,
		);
		winner.child.stdin.end();
		expect(await winner.next()).toBe("released");
		await winner.exit();
		expect(existsSync(claimPath)).toBe(false);
	});

	it.skipIf(process.platform !== "darwin")("recovers a real crashed macOS writer on a local mount", async () => {
		const { file, claimPath } = transcript();
		const child = new Recoverer(file);
		expect(await child.next()).toBe("ready free");
		child.go();
		expect(await child.next()).toBe("claimed");
		expect(heldClaimRefusal(file)).toContain(`writer claim held by pid ${child.child.pid};`);
		child.child.kill("SIGKILL");
		await child.exit();
		expect(child.child.signalCode).toBe("SIGKILL");
		expect(existsSync(claimPath)).toBe(true);
		claimTranscript(file).release();
		expect(existsSync(claimPath)).toBe(false);
	});

	it("lets one of two processes take over a crashed writer's claim", async () => {
		const { file, claimPath } = transcript();
		// Each process stands in for a Linux one with this verified PID domain.
		stubVerifiedDomain();
		writeFileSync(claimPath, holderBody(exitedPid()));
		const { winner } = await race(file);
		expect(JSON.parse(readFileSync(claimPath, "utf8")).pid).toBe(winner.child.pid);
		// The winner crashes too: the claim it leaves is taken over once it is gone.
		winner.child.kill("SIGKILL");
		await winner.exit();
		const claim = claimTranscript(file);
		expect(JSON.parse(readFileSync(claimPath, "utf8")).pid).toBe(process.pid);
		claim.release();
	});
});

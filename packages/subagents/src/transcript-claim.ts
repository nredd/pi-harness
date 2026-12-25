/**
 * Exclusive writer ownership of a child transcript across pi processes (#1247, #1424).
 *
 * A claim is a small file beside the transcript, published atomically with an
 * exclusive `link` (or, on a volume without hard links, an exclusive create),
 * that names the writing process (pid, host, PID domain, Linux start time and
 * time namespace, and a per-claim token). Both fresh publication and stale
 * takeover serialize under `<transcript>.writer.takeover`, so a split rename
 * cannot expose a vacant claim path to a concurrent publisher.
 *
 * Every run that writes a persisted child transcript holds a claim for the
 * whole run and removes it when the run settles, recording a size/identity
 * watermark on the in-memory session so a later in-process resume detects
 * foreign writes. The file may have grown since only by exactly what that
 * session appended itself (a prompt cache refresh, say). A claim or takeover lock left by a crash is taken over or
 * retired only on a local Linux or macOS filesystem when its holder is
 * verifiably gone: same host, same verified PID domain, and either
 * `kill(pid, 0)` reports `ESRCH` or, on Linux only, the start time proves PID
 * reuse. Anything else refuses the run: in doubt, nobody writes.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readlinkSync,
	readSync,
	realpathSync,
	renameSync,
	statfsSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { validChildPath } from "./saved-child-session.ts";

/** Appended to the canonical transcript path to name its writer claim. */
export const WRITER_CLAIM_SUFFIX = ".writer";
/** Appended to the claim path to serialize publication and stale takeover. */
export const TAKEOVER_SUFFIX = ".takeover";
/** Appended to the takeover lock path (with a body hash) while retiring a verifiably stale lock. */
export const RETIRE_SUFFIX = ".retire";
/** A claim is a few dozen bytes; anything larger is not one this code wrote. */
const CLAIM_MAX_BYTES = 4096;
const DARWIN_DOMAIN_PREFIX = "darwin boot ";
const DARWIN_BOOT_UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const DARWIN_LSTART =
	/^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( [1-9]|[12][0-9]|3[01]) (\d{2}:\d{2}:\d{2}) (\d{4})$/;
/** `link` errors that mean the volume has no hard links (exFAT, some network shares), not a race. */
const NO_HARD_LINKS = new Set(["EPERM", "ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EXDEV"]);
/**
 * Linux `statfs` magic numbers for network, distributed, or FUSE filesystems
 * where atomic rename replacement and coherent claim reads cannot be assumed.
 */
const LINUX_NETWORK_FS_MAGIC = new Set([
	0x6969, // NFS_SUPER_MAGIC
	0x517b, // SMB_SUPER_MAGIC
	0xff534d42, // CIFS_MAGIC_NUMBER
	0xfe534d42, // SMB2_MAGIC_NUMBER
	0x65735546, // FUSE_SUPER_MAGIC
	0x01021997, // V9FS_MAGIC
	0x00c36400, // CEPH_SUPER_MAGIC
	0x5346414f, // AFS_SUPER_MAGIC
	0x0bd00bd0, // LL_SUPER_MAGIC (Lustre)
	0x786f4256, // VBOXSF_SUPER_MAGIC
	0x73757245, // CODA_SUPER_MAGIC
	0x564c, // NCP_SUPER_MAGIC
	0x01161970, // GFS2_MAGIC
	0x7461636f, // OCFS2_SUPER_MAGIC
	0x6e667364, // NFSD
]);

/** A held claim; `release` removes it only while it is still this claim. */
export interface TranscriptClaim {
	/** The canonical transcript path the claim covers, and the one to write. */
	readonly file: string;
	release(): void;
}

/** Linux process start-time identity used to detect PID reuse without weakening the ESRCH path. */
export interface ProcReuseIdentity {
	readonly timeNs: string;
	readonly startTime: string;
}

/** Size and inode identity of a transcript when an in-memory session last settled. */
export interface TranscriptWatermark {
	readonly file: string;
	readonly identity: string;
	readonly size: number;
}

/** The part of an in-memory session a watermark reads: the entries its manager holds, in file order. */
interface WatermarkedSession {
	readonly sessionManager?: {
		getEntries?(): readonly unknown[];
		getSessionFile?(): string | undefined;
		appendUsage?(...args: never[]): unknown;
	};
}

interface ClaimHolder {
	pid: number;
	host: string;
	domain: string | undefined;
	timeNs: string | undefined;
	startTime: string | undefined;
}

/** Whether `value` is a canonical unsigned base-10 integer (no sign, whitespace, or leading zeros). */
export function isCanonicalUnsignedDecimal(value: string): boolean {
	return /^(?:0|[1-9]\d*)$/.test(value);
}

/**
 * Parse field 22 (`starttime`) from Linux `/proc/<pid>/stat` text.
 * Validates the exact `<pid> (<comm>) ` prefix before counting fields (using
 * the last `)` so parentheses or spaces in `comm` cannot shift indices) and
 * accepts only a canonical unsigned decimal start time.
 */
export function parseProcStatStartTime(raw: string, expectedPid: number): string | undefined {
	if (!Number.isSafeInteger(expectedPid) || expectedPid <= 0) return undefined;
	const prefix = `${expectedPid} (`;
	if (!raw.startsWith(prefix)) return undefined;
	const closeParen = raw.lastIndexOf(")");
	if (closeParen < prefix.length || raw[closeParen + 1] !== " ") return undefined;
	const fields = raw
		.slice(closeParen + 2)
		.trimEnd()
		.split(" ");
	// Field 3 (`state`) is index 0; field 22 (`starttime`) is index 19.
	const start = fields[19];
	return start !== undefined && isCanonicalUnsignedDecimal(start) ? start : undefined;
}

/**
 * Verify that Linux `/proc` resolves PIDs in the caller's own PID namespace and
 * read `timeNs` (`/proc/self/ns/time`) plus `starttime` from `statPath`.
 */
function readVerifiedProcStart(
	platform: NodeJS.Platform,
	selfPid: number,
	targetPid: number,
	statPath: string,
	readLink: (path: string) => string,
	readText: (path: string) => { toString(): string },
): ProcReuseIdentity | undefined {
	if (platform !== "linux") return undefined;
	try {
		const pidNs = readLink("/proc/self/ns/pid");
		const timeNs = readLink("/proc/self/ns/time");
		if (!/^pid:\[\d+\]$/.test(pidNs) || !/^time:\[\d+\]$/.test(timeNs)) return undefined;
		// Verify the `/proc` mount resolves PIDs in the caller's PID namespace.
		if (readLink("/proc/self") !== String(selfPid)) return undefined;
		if (readLink(`/proc/${selfPid}/ns/pid`) !== pidNs) return undefined;
		const startTime = parseProcStatStartTime(readText(statPath).toString(), targetPid);
		if (startTime === undefined) return undefined;
		return { timeNs, startTime };
	} catch {
		return undefined;
	}
}

/** Read this process's verified Linux start-time identity from `/proc/self/stat`. */
export function procReuseIdentityOf(
	platform: NodeJS.Platform,
	pid: number,
	readLink: (path: string) => string,
	readText: (path: string) => { toString(): string },
): ProcReuseIdentity | undefined {
	return readVerifiedProcStart(platform, pid, pid, "/proc/self/stat", readLink, readText);
}

/** Read `targetPid`'s verified Linux start-time identity from `/proc/<targetPid>/stat`. */
export function procStartTimeOf(
	platform: NodeJS.Platform,
	selfPid: number,
	targetPid: number,
	readLink: (path: string) => string,
	readText: (path: string) => { toString(): string },
): ProcReuseIdentity | undefined {
	return readVerifiedProcStart(platform, selfPid, targetPid, `/proc/${targetPid}/stat`, readLink, readText);
}

/** Whether `path` lies on a Linux network/FUSE filesystem where automatic takeover is refused. */
export function isNetworkFilesystemOf(
	platform: NodeJS.Platform,
	path: string,
	statFs: (path: string) => { type: number },
): boolean {
	if (platform !== "linux") return false;
	try {
		return LINUX_NETWORK_FS_MAGIC.has(statFs(path).type);
	} catch {
		return true;
	}
}

/**
 * What a pid is relative to, verified: on Linux the PID namespace plus the
 * boot id (two containers sharing a host name and a session directory see
 * different pids; two hosts can share a namespace number, never a boot id).
 * Undefined outside Linux or when either component cannot be read. macOS
 * instead identifies its PID domain with the boot-session UUID.
 */
export function pidDomainOf(
	platform: NodeJS.Platform,
	readLink: (path: string) => string,
	readText: (path: string) => { toString(): string },
): string | undefined {
	if (platform !== "linux") return undefined;
	try {
		const namespace = readLink("/proc/self/ns/pid");
		const boot = readText("/proc/sys/kernel/random/boot_id").toString().trim();
		return /^pid:\[\d+\]$/.test(namespace) && boot !== "" ? `${namespace} boot ${boot}` : undefined;
	} catch {
		return undefined;
	}
}

/** Run a bounded, shell-free macOS probe and read only its stdout. */
function runDarwinProbe(file: string, args: string[]): string {
	return execFileSync(file, args, {
		encoding: "utf8",
		env: { LC_ALL: "C", TZ: "UTC" },
		killSignal: "SIGKILL",
		timeout: 500,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

/** Return stdout only for a successful macOS probe. */
function probeDarwin(file: string, args: string[]): string | undefined {
	try {
		return claimHost.runDarwinProbe(file, args);
	} catch {
		return undefined;
	}
}

/** Validate the C-locale `ps lstart` form and its calendar fields, including the weekday. */
function validDarwinStartTime(value: string): boolean {
	const parts = DARWIN_LSTART.exec(value);
	if (parts?.[0] !== value) return false;
	const [, weekday, month, day, clock, year] = parts;
	const utc = `${weekday}, ${String(day).replace(" ", "0")} ${month} ${year} ${clock} GMT`;
	return new Date(utc).toUTCString() === utc;
}

/** Confirm the actual directory's mount is local, including through APFS firmlinks and aliases. */
function darwinLocalFilesystem(path: string): boolean {
	// Prefix matching alone can miss a remote mount reached through a case alias or firmlink.
	const df = probeDarwin("/bin/df", ["-P", "-l", path]);
	const mount = /^Filesystem[^\n]+Mounted on\n(.+?) +\d+ +\d+ +-?\d+ +\d+% +(\/[^\n]*)\n?$/.exec(df ?? "");
	if (!mount) return false;
	const prefix = `${mount[1]} on ${mount[2]} (`;
	const table = probeDarwin("/sbin/mount", []);
	if (table === undefined) return false;
	const [entry, ...duplicates] = table.split("\n").filter((line) => line.startsWith(prefix));
	if (entry === undefined || duplicates.length > 0) return false;
	const options = /^([^()]+)\)$/.exec(entry.slice(prefix.length))?.[1]?.split(", ");
	return (
		options?.every((option) => option.length > 0 && option.trim() === option && !option.includes(",")) === true &&
		options.includes("local", 1)
	);
}

/** This process's host/PID-domain probes; injectable for platform and failure tests. */
export const claimHost = {
	platform: process.platform,
	runDarwinProbe,
	pidDomain(): string | undefined {
		if (claimHost.platform !== "darwin") return pidDomainOf(claimHost.platform, readlinkSync, readFileSync);
		const uuid = probeDarwin("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"])?.trim();
		return uuid !== undefined && DARWIN_BOOT_UUID.test(uuid)
			? `${DARWIN_DOMAIN_PREFIX}${uuid.toLowerCase()}`
			: undefined;
	},
	reuseIdentity: (): ProcReuseIdentity | undefined =>
		procReuseIdentityOf(claimHost.platform, process.pid, readlinkSync, readFileSync),
	processStartTime: (pid: number): ProcReuseIdentity | undefined =>
		procStartTimeOf(claimHost.platform, process.pid, pid, readlinkSync, readFileSync),
	isNetworkFilesystem: (path: string): boolean => isNetworkFilesystemOf(claimHost.platform, path, statfsSync),
};

function errorCode(error: unknown): unknown {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

function removeQuietly(path: string): void {
	try {
		unlinkSync(path);
	} catch {
		/* left in place */
	}
}

/** `dev:ino` of a stat result. */
function fileId(stats: { dev: number; ino: number }): string {
	return `${stats.dev}:${stats.ino}`;
}

/** Publish only after the staging file is fully written and closed. */
function withStagedClaim<T>(path: string, body: string, publish: (staging: string) => T): T {
	const staging = `${path}.${randomUUID()}.tmp`;
	const fd = openSync(staging, "wx");
	try {
		try {
			writeFileSync(fd, body);
		} finally {
			closeSync(fd);
		}
		return publish(staging);
	} finally {
		removeQuietly(staging);
	}
}

/**
 * Publish only at a vacant path; false if it is occupied. Without hard links,
 * create exclusively in place instead: a partial claim reads as unreadable,
 * and a failed write removes it while it is still the file this call created.
 */
function createExclusive(path: string, body: string): boolean {
	return withStagedClaim(path, body, (staging) => {
		try {
			linkSync(staging, path);
			return true;
		} catch (error) {
			if (errorCode(error) === "EEXIST") return false;
			if (NO_HARD_LINKS.has(errorCode(error) as string)) return createInPlace(path, body);
			throw error;
		}
	});
}

/** `createExclusive` without a link: an exclusive create of `path` itself. */
function createInPlace(path: string, body: string): boolean {
	let fd: number;
	try {
		fd = openSync(path, "wx");
	} catch (error) {
		if (errorCode(error) === "EEXIST") return false;
		throw error;
	}
	const created = fileId(fstatSync(fd));
	try {
		writeFileSync(fd, body);
	} catch (error) {
		try {
			if (fileId(lstatSync(path)) === created) unlinkSync(path);
		} catch {
			/* left in place: unreadable, so it refuses */
		}
		throw error;
	} finally {
		closeSync(fd);
	}
	return true;
}

/**
 * The claim's raw text, undefined when it no longer exists, or "" (unreadable)
 * for a link, a non-regular file or one over `CLAIM_MAX_BYTES`. Only a path
 * `lstat` shows as a regular file is opened, without blocking or following
 * links where the platform can (absent flags, e.g. on Windows, read as 0),
 * and the descriptor must be that same file (`dev:ino`), so a FIFO or a
 * planted or swapped-in link cannot stall or redirect the read even without
 * `O_NOFOLLOW`. Other errors pass through.
 */
function readClaim(path: string): string | undefined {
	let before: string;
	let fd: number;
	try {
		const stats = lstatSync(path);
		if (!stats.isFile()) return "";
		before = fileId(stats);
		fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		if (errorCode(error) === "ELOOP") return "";
		throw error;
	}
	try {
		const stats = fstatSync(fd);
		if (!stats.isFile() || fileId(stats) !== before) return "";
		const buffer = Buffer.alloc(CLAIM_MAX_BYTES + 1);
		const length = readSync(fd, buffer, 0, buffer.length, 0);
		return length > CLAIM_MAX_BYTES ? "" : buffer.toString("utf8", 0, length);
	} finally {
		closeSync(fd);
	}
}

/** Whether anything (a file, a link, a directory) is at `path`. Errors other than missing pass through. */
function present(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return false;
		throw error;
	}
}

function parseHolder(raw: string): ClaimHolder | undefined {
	try {
		const value = JSON.parse(raw) as Record<string, unknown> | null;
		if (!value || typeof value !== "object") return undefined;
		if (typeof value.pid !== "number" || !Number.isInteger(value.pid) || value.pid <= 0 || value.pid > 0x7fffffff) {
			return undefined;
		}
		if (typeof value.host !== "string") return undefined;
		if (value.domain !== undefined && typeof value.domain !== "string") return undefined;
		if (value.timeNs !== undefined && (typeof value.timeNs !== "string" || !/^time:\[\d+\]$/.test(value.timeNs))) {
			return undefined;
		}
		if (
			value.startTime !== undefined &&
			(typeof value.startTime !== "string" || !isCanonicalUnsignedDecimal(value.startTime))
		) {
			return undefined;
		}
		// No longer written or used as identity, but a malformed value still marks a damaged claim.
		if (
			value.darwinStartTime !== undefined &&
			(typeof value.darwinStartTime !== "string" || !validDarwinStartTime(value.darwinStartTime))
		) {
			return undefined;
		}
		return {
			pid: value.pid,
			host: value.host,
			domain: value.domain,
			timeNs: value.timeNs,
			startTime: value.startTime,
		};
	} catch {
		// Malformed: reported as unreadable below.
	}
	return undefined;
}

/** Only `ESRCH` proves the process gone; any other answer (`EPERM` included) counts as alive. */
function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return errorCode(error) !== "ESRCH";
	}
}

/** Whether a live PID in the same verified Linux domain and time namespace is provably a reused PID. */
function isReusedPid(holder: ClaimHolder, domain: string | undefined): boolean {
	if (domain === undefined || holder.domain !== domain) return false;
	if (holder.timeNs === undefined || holder.startTime === undefined) return false;
	const current = holder.pid === process.pid ? claimHost.reuseIdentity() : claimHost.processStartTime(holder.pid);
	return current !== undefined && current.timeNs === holder.timeNs && current.startTime !== holder.startTime;
}

/** Why `raw` still holds the transcript, or undefined when its holder is verifiably gone. */
function holderReason(
	raw: string,
	claimPath: string,
	domain: string | undefined = claimHost.pidDomain(),
): string | undefined {
	const holder = parseHolder(raw);
	if (holder === undefined) return `unreadable writer claim; remove ${claimPath} once no pi process writes it`;
	if (holder.host !== hostname()) {
		return `writer claim held by pid ${holder.pid} on host ${holder.host}; remove ${claimPath} once it has exited`;
	}
	// A pid from another PID namespace or boot says nothing about this one's.
	if (domain !== undefined && holder.domain !== undefined && holder.domain !== domain) {
		return `writer claim held by pid ${holder.pid} in another PID namespace or boot; remove ${claimPath} once it has exited`;
	}
	if (processAlive(holder.pid) && !isReusedPid(holder, domain)) {
		return `writer claim held by pid ${holder.pid}${holder.pid === process.pid ? " (this process)" : ""}; remove ${claimPath} once it has exited`;
	}
	// Gone here, but without a verified domain on both sides "here" may not be where it ran.
	if (domain === undefined || holder.domain !== domain) {
		return `writer claim held by pid ${holder.pid} in an unverified PID namespace or boot (automatic takeover refused); remove ${claimPath} once it has exited`;
	}
	const dir = dirname(claimPath);
	if (domain.startsWith(DARWIN_DOMAIN_PREFIX)) {
		if (!darwinLocalFilesystem(dir)) {
			return `writer claim held by exited pid ${holder.pid} on a non-local or unverified filesystem (automatic takeover refused); remove ${claimPath} once it has exited`;
		}
	} else if (claimHost.isNetworkFilesystem(dir)) {
		return `writer claim held by exited pid ${holder.pid} on a network filesystem (automatic takeover refused); remove ${claimPath} once it has exited`;
	}
	return undefined;
}

function inUse(reason: string, file: string): string {
	return `child session is in use (${reason}): ${file}`;
}

function takeoverRefusal(lockPath: string, file: string): Error {
	return new Error(
		`another process is taking over this child session's stale writer claim, or one crashed doing so; remove ${lockPath} if none is: ${file}`,
	);
}

/** Remove the claim or lock at `path` only while it is still `body`. */
function releaseOwn(path: string, body: string): void {
	try {
		if (readClaim(path) === body) unlinkSync(path);
	} catch {
		/* left in place */
	}
}

/** Deterministic tag tying a retire lock to one exact stale takeover-lock body. */
function retireTag(raw: string): string {
	return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

/**
 * Acquire the claim serialization lock (`<transcript>.writer.takeover`).
 * Both fresh publication and stale takeover hold this lock, so a split rename
 * on a network mount cannot expose a vacant claim path to a concurrent writer.
 * A lock whose holder is verifiably gone on a local filesystem is retired
 * safely under a per-lock-body retire lock and replaced atomically, so two
 * rescuers cannot race and a newly acquired live lock is never overwritten.
 */
function acquireLock(lockPath: string, body: string, file: string, domain: string | undefined): void {
	if (createExclusive(lockPath, body)) return;
	const held = readClaim(lockPath);
	if (held === undefined) {
		if (createExclusive(lockPath, body)) return;
		throw takeoverRefusal(lockPath, file);
	}
	// A live holder is plain contention: name it as `claimTranscript` names any holder.
	const reason = holderReason(held, lockPath, domain);
	if (reason !== undefined) throw new Error(inUse(reason, file));
	const retirePath = `${lockPath}${RETIRE_SUFFIX}.${retireTag(held)}`;
	if (!createExclusive(retirePath, body)) throw takeoverRefusal(lockPath, file);
	try {
		if (readClaim(lockPath) !== held) throw takeoverRefusal(lockPath, file);
		withStagedClaim(lockPath, body, (staging) => renameSync(staging, lockPath));
	} finally {
		releaseOwn(retirePath, body);
	}
}

/**
 * The canonical spelling of `file` a claim covers, or undefined for a path no
 * claim can cover (relative, `..`, or a dangling link). Falls back to the
 * canonical directory only when the transcript itself does not exist yet;
 * every other error (`EACCES`, `ELOOP`, `ENOTDIR`) passes through unchanged.
 */
function canonicalTranscript(file: string): string | undefined {
	if (!validChildPath(file)) return undefined;
	try {
		return realpathSync(file);
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
	}
	// Missing, or a link to nothing: a dangling link's target is not ours to name.
	if (present(file)) return undefined;
	return join(realpathSync(dirname(file)), basename(file));
}

/**
 * Take exclusive writer ownership of the transcript at `file`, or throw a
 * refusal. The claim covers the canonical spelling, so two symlinked spellings
 * share one claim; a transcript with a second hard link is refused, since its
 * other name would get a claim of its own. I/O errors other than "already
 * exists" or "missing" are rethrown unchanged.
 */
export function claimTranscript(file: string): TranscriptClaim {
	const canonical = canonicalTranscript(file);
	if (canonical === undefined) {
		throw new Error(`cannot establish writer ownership of child session: ${file}`);
	}
	const links = linkCount(canonical);
	if (links > 1) {
		throw new Error(`cannot establish writer ownership of child session with ${links} hard links: ${file}`);
	}
	const claimPath = `${canonical}${WRITER_CLAIM_SUFFIX}`;
	const lockPath = `${claimPath}${TAKEOVER_SUFFIX}`;
	const domain = claimHost.pidDomain();
	const reuse = claimHost.reuseIdentity();
	const body = JSON.stringify({
		pid: process.pid,
		host: hostname(),
		domain,
		...(reuse !== undefined ? { timeNs: reuse.timeNs, startTime: reuse.startTime } : {}),
		token: randomUUID(),
	});
	acquireLock(lockPath, body, file, domain);
	try {
		if (!createExclusive(claimPath, body)) {
			const held = readClaim(claimPath);
			// Released between the two calls: one more exclusive create decides it.
			if (held === undefined) {
				if (!createExclusive(claimPath, body)) {
					throw new Error(`child session was claimed by another process; retry: ${file}`);
				}
			} else {
				const reason = holderReason(held, claimPath, domain);
				if (reason !== undefined) throw new Error(inUse(reason, file));
				// Keep the path occupied while holding `lockPath`: neither a concurrent
				// fresh publisher nor another taker can enter until `lockPath` releases.
				withStagedClaim(claimPath, body, (staging) => renameSync(staging, claimPath));
			}
		}
	} finally {
		// Remove only our own lock; a lock that cannot be removed keeps refusing safely.
		releaseOwn(lockPath, body);
	}
	return {
		file: canonical,
		release() {
			// Best effort: a claim left behind names this pid, so it refuses until
			// this process exits and is then taken over if provably stale or removed.
			releaseOwn(claimPath, body);
		},
	};
}

/**
 * Why a writer claim holds the transcript at `canonicalFile` now, without
 * taking it, or undefined when it has none or only a verifiably stale one. An
 * early answer for a caller about to dispatch or report; `claimTranscript`
 * still decides. The path is used as given: pass the canonical spelling.
 */
export function writerClaimHolder(canonicalFile: string): string | undefined {
	const claimPath = `${canonicalFile}${WRITER_CLAIM_SUFFIX}`;
	const held = readClaim(claimPath);
	return held === undefined ? undefined : holderReason(held, claimPath);
}

/** `writerClaimHolder` for any spelling of `file`, as the refusal `claimTranscript` would throw. */
export function heldClaimRefusal(file: string): string | undefined {
	const canonical = canonicalTranscript(file);
	const reason = canonical === undefined ? "cannot establish writer ownership" : writerClaimHolder(canonical);
	return reason === undefined ? undefined : inUse(reason, file);
}

/** `dev:ino` of `file`, or "missing"; other stat errors pass through. */
function identity(file: string): string {
	try {
		const stats = statSync(file);
		return `${stats.dev}:${stats.ino}`;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return "missing";
		throw error;
	}
}

/** Hard links to `file`, 0 when it does not exist yet; other stat errors pass through. */
function linkCount(file: string): number {
	try {
		return statSync(file).nlink;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return 0;
		throw error;
	}
}

const sessionWatermarks = new WeakMap<
	object,
	TranscriptWatermark & { readonly entries: number; readonly running?: boolean }
>();

/** Snapshot `file`'s canonical identity (`dev:ino`) and byte size, or `"missing"` / `-1` before first flush. */
export function transcriptWatermark(file: string): TranscriptWatermark {
	try {
		const stats = statSync(file);
		return { file, identity: fileId(stats), size: stats.size };
	} catch (error) {
		if (errorCode(error) === "ENOENT") return { file, identity: "missing", size: -1 };
		throw error;
	}
}

/** Record the settled transcript watermark for an in-memory session while its writer claim is held. */
export function recordSessionWatermark(session: WatermarkedSession, canonicalFile: string): TranscriptWatermark {
	const watermark = transcriptWatermark(canonicalFile);
	const entries = session.sessionManager?.getEntries?.().length ?? 0;
	sessionWatermarks.set(session, { ...watermark, entries });
	return watermark;
}

/**
 * Mark a settled session as running again: its run holds the writer claim until the
 * next `recordSessionWatermark`, so its own appends need no other check. The
 * watermark stays for a later resume to verify against.
 */
export function suspendSessionWatermark(session: WatermarkedSession): void {
	const watermark = sessionWatermarks.get(session);
	if (watermark) sessionWatermarks.set(session, { ...watermark, running: true });
}

/** Whether `file` holds exactly `bytes` from offset `start` to its end (`size`). */
function endsWith(file: string, size: number, start: number, bytes: Buffer): boolean {
	if (size !== start + bytes.length) return false;
	if (bytes.length === 0) return true;
	const fd = openSync(file, "r");
	try {
		// Zero-filled, so a short read cannot compare equal to JSON.
		const found = Buffer.alloc(bytes.length);
		readSync(fd, found, 0, found.length, start);
		return found.equals(bytes);
	} finally {
		closeSync(fd);
	}
}

/**
 * Verify an in-memory session's transcript was not modified, replaced, or deleted
 * by another process since this process last settled it. Must be called under the claim.
 *
 * An idle session still appends to its own file without a claim (#2011), so what
 * follows the watermark must be, byte for byte, the entries its manager gained
 * since, as Pi writes them. Anything else refuses, whatever it looks like.
 */
export function verifySessionWatermark(session: WatermarkedSession, canonicalFile: string): void {
	const expected = sessionWatermarks.get(session);
	if (expected === undefined) return;
	const current = transcriptWatermark(canonicalFile);
	const own = session.sessionManager?.getEntries?.().slice(expected.entries) ?? [];
	const appended = Buffer.from(own.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
	// Before the first flush there is no file, and the identity alone decides.
	if (
		current.file !== expected.file ||
		current.identity !== expected.identity ||
		(expected.size >= 0 && !endsWith(canonicalFile, current.size, expected.size, appended))
	) {
		throw new Error(
			`child session was modified by another process since it last settled (stale in-memory session; evict or restart to reopen): ${canonicalFile}`,
		);
	}
}

/**
 * Claim `file`, hold a validated read descriptor on `claim.file` (pinning its
 * inode against reuse while open runs), run `verify` under the claim, then
 * `open` the canonical path the claim covers. Refuses when the transcript is not
 * the same file before the check and after the open. The claim is pushed onto
 * `claims` before anything can throw, so the caller releases it on every path.
 *
 * `SessionManager.open` still takes a path rather than a descriptor, so a swap
 * and swap back of the exact same inode inside the open cannot be ruled out
 * without a core descriptor-open API; holding the descriptor prevents inode
 * reuse across the open window.
 */
export function openClaimed<T>(
	file: string,
	claims: TranscriptClaim[],
	open: (canonical: string) => T,
	verify?: () => string | undefined,
): T {
	const claim = claimTranscript(file);
	claims.push(claim);
	let heldFd: number | undefined;
	let before: string;
	try {
		const stats = lstatSync(claim.file);
		if (!stats.isFile()) {
			before = fileId(stats);
		} else {
			heldFd = openSync(claim.file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
			const fdStats = fstatSync(heldFd);
			if (!fdStats.isFile() || fileId(fdStats) !== fileId(stats)) {
				throw new Error(`child session changed while it was being reopened: ${file}`);
			}
			before = fileId(fdStats);
		}
	} catch (error) {
		if (heldFd !== undefined) closeSync(heldFd);
		if (errorCode(error) === "ENOENT") {
			before = "missing";
			heldFd = undefined;
		} else {
			throw error;
		}
	}
	try {
		const refusal = verify?.();
		if (refusal !== undefined) throw new Error(refusal);
		const opened = open(claim.file);
		if (canonicalTranscript(file) !== claim.file || identity(claim.file) !== before) {
			throw new Error(`child session changed while it was being reopened: ${file}`);
		}
		return opened;
	} finally {
		if (heldFd !== undefined) closeSync(heldFd);
	}
}

/**
 * Claim a freshly created persisted session's transcript (not on disk until
 * its first flush) and return the manager that writes the claimed path. When
 * the session directory was reached through a link, `recreate` builds a new
 * manager in the canonical directory instead, so a link retargeted mid-run
 * cannot move the writes away from the claim. Claims go onto `claims`.
 */
export function claimCreated<T extends { getSessionFile?(): string | undefined }>(
	manager: T,
	claims: TranscriptClaim[],
	recreate: (canonicalDir: string) => T,
): T {
	const file = manager.getSessionFile?.();
	if (!file) return manager;
	// Stock Pi creates an explicit session directory only at the first flush, but the
	// claim canonicalizes the directory (and writes its marker there) before then.
	mkdirSync(dirname(file), { recursive: true });
	const claim = claimTranscript(file);
	claims.push(claim);
	if (claim.file === file) return manager;
	claim.release();
	// Nothing is on disk yet, so dropping the first manager loses nothing.
	return claimCreated(recreate(dirname(claim.file)), claims, () => {
		throw new Error(`child session directory changed while the session was created: ${claim.file}`);
	});
}

/**
 * Run `act` under the writer claim, after verifying that no one else changed the
 * transcript since `session` last settled. A session that has not settled, or runs
 * again, holds the claim itself, and one without a file has none to take.
 */
function whileOwned<T>(session: WatermarkedSession, act: () => T): T {
	const watermark = sessionWatermarks.get(session);
	const file = watermark && !watermark.running ? session.sessionManager?.getSessionFile?.() : undefined;
	if (!file) return act();
	const claim = claimTranscript(file);
	try {
		verifySessionWatermark(session, claim.file);
		return act();
	} finally {
		claim.release();
	}
}

/**
 * Whether an idle session may still append to its own transcript: no other writer
 * holds its claim and none has changed it since it last settled (#2011).
 */
export function ownsTranscript(session: WatermarkedSession): boolean {
	try {
		return whileOwned(session, () => true);
	} catch {
		return false;
	}
}

/**
 * Make each usage entry an idle session appends (a cache refresh) take the writer
 * claim for the write (#2011). A refresh is decided a whole request before it is
 * appended. Throwing drops the entry: Pi treats a refresh as best-effort.
 */
export function claimIdleUsage(session: WatermarkedSession): void {
	const manager = session.sessionManager;
	const append = manager?.appendUsage?.bind(manager);
	if (!manager || !append) return;
	manager.appendUsage = (...args) => whileOwned(session, () => append(...args));
}

import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** Prefix of every line `sync` reports on stderr; the scheduler classifies only lines carrying it. */
export const SYNC_ERROR_PREFIX = "pi-usage-sync: ";

/** Fixed scheduler protocol: no owner record, path or arbitrary stderr in the error. */
export const LOCKED_ERROR_MESSAGE = "Sync locked; inspect owner before manual recovery [sync-locked]";

/** A canonical UUID: kernel boot ids and machine ids. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const NONCE_RE = /^[0-9a-f]{16}$/;
const OWNER_KEYS = new Set(["pid", "startedAt", "nonce", "boot"]);
const LEFTOVER_RE = /^(?:reclaim\.)?(?:new|rel|stale)-(\d+)-/;

export interface OwnerRecord {
	pid: number;
	startedAt: string;
	nonce?: string;
	boot?: string;
}

export interface HeldLock {
	path: string;
	pid: number;
	startedAt: string;
	nonce: string;
}

export interface SyncLockOps {
	lstat: (path: string) => Promise<Stats>;
	mkdir: (path: string, options?: { recursive?: boolean }) => Promise<string | undefined>;
	readdir: (path: string) => Promise<string[]>;
	readFile: (path: string, encoding: "utf8") => Promise<string>;
	rename: (oldPath: string, newPath: string) => Promise<void>;
	rm: (path: string, options?: { recursive?: boolean; force?: boolean }) => Promise<void>;
	writeFile: (path: string, data: string) => Promise<void>;
	kill: (pid: number, signal: number) => void;
	bootId: () => Promise<string>;
	now: () => string;
	randomHex: (bytes: number) => string;
	stderr: (text: string) => void;
	pid: number;
}

interface OwnerSnapshot {
	dirDev: number;
	dirIno: number;
	fileDev: number;
	fileIno: number;
	raw: string;
}

export function hasErrnoCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

/** Kernel boot id (Linux only, "" elsewhere): a PID recorded under another boot cannot be that owner. */
export async function readBootId(
	read: (path: string, encoding: "utf8") => Promise<string> = readFile,
): Promise<string> {
	try {
		const raw = (await read("/proc/sys/kernel/random/boot_id", "utf8")).trim();
		return UUID_RE.test(raw) ? raw : "";
	} catch {
		return "";
	}
}

export function defaultSyncLockOps(overrides: Partial<SyncLockOps>): SyncLockOps {
	return {
		lstat: (path) => lstat(path),
		mkdir: (path, options) => mkdir(path, options),
		readdir: (path) => readdir(path),
		readFile: (path, encoding) => readFile(path, encoding),
		rename: (oldPath, newPath) => rename(oldPath, newPath),
		rm: (path, options) => rm(path, options),
		writeFile: (path, data) => writeFile(path, data),
		kill: (pid, signal) => {
			process.kill(pid, signal);
		},
		bootId: () => readBootId(),
		now: () => new Date().toISOString(),
		randomHex: (bytes) => randomBytes(bytes).toString("hex"),
		stderr: (text) => {
			process.stderr.write(text);
		},
		pid: process.pid,
		...overrides,
	};
}

/** Validate a lock `owner.json` record fail-closed: invalid PID, timestamp, boot ID or nonce is rejected. */
export function parseOwnerRecord(value: unknown, requireNonce = false): OwnerRecord | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	if (Object.keys(raw).some((key) => !OWNER_KEYS.has(key))) return undefined;
	const { pid, startedAt, nonce, boot } = raw;
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return undefined;
	if (typeof startedAt !== "string" || !ISO_UTC_RE.test(startedAt) || Number.isNaN(Date.parse(startedAt))) {
		return undefined;
	}
	if (requireNonce || nonce !== undefined) {
		if (typeof nonce !== "string" || !NONCE_RE.test(nonce)) return undefined;
	}
	if (boot !== undefined) {
		if (typeof boot !== "string" || !UUID_RE.test(boot)) return undefined;
	}
	return {
		pid,
		startedAt,
		...(nonce !== undefined ? { nonce } : {}),
		...(boot !== undefined ? { boot } : {}),
	};
}

/**
 * Why `value` provably no longer holds its lock, or "" when it may still (any doubt is "alive").
 * Only a gone PID (ESRCH) or a valid boot ID from another boot counts; EPERM and malformed records fail closed.
 */
export function staleReason(
	value: unknown,
	boot: string,
	kill: (pid: number, signal: number) => void = (pid, signal) => {
		process.kill(pid, signal);
	},
	requireNonce = false,
): string {
	const owner = parseOwnerRecord(value, requireNonce);
	if (!owner) return "";
	if (owner.boot && boot && owner.boot !== boot) return "owner started before this boot";
	try {
		kill(owner.pid, 0);
	} catch (error) {
		if (hasErrnoCode(error, "ESRCH")) return `owner pid ${owner.pid} is gone`;
	}
	return "";
}

/** `lstat`, with a missing path reported as `undefined`; any other failure propagates. */
export async function lstatIfPresent(path: string, lstatFn: SyncLockOps["lstat"] = lstat): Promise<Stats | undefined> {
	try {
		return await lstatFn(path);
	} catch (error) {
		if (hasErrnoCode(error, "ENOENT")) return undefined;
		throw error;
	}
}

async function snapshotOwner(path: string, ops: SyncLockOps): Promise<OwnerSnapshot | undefined> {
	try {
		const dirInfo = await ops.lstat(path);
		if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return undefined;
		const ownerPath = join(path, "owner.json");
		const fileInfo = await ops.lstat(ownerPath);
		if (!fileInfo.isFile() || fileInfo.isSymbolicLink()) return undefined;
		const raw = await ops.readFile(ownerPath, "utf8");
		return {
			dirDev: dirInfo.dev,
			dirIno: dirInfo.ino,
			fileDev: fileInfo.dev,
			fileIno: fileInfo.ino,
			raw,
		};
	} catch {
		return undefined;
	}
}

function sameSnapshot(left: OwnerSnapshot, right: OwnerSnapshot): boolean {
	return (
		left.dirDev === right.dirDev &&
		left.dirIno === right.dirIno &&
		left.fileDev === right.fileDev &&
		left.fileIno === right.fileIno &&
		left.raw === right.raw
	);
}

/**
 * Create `path` atomically with its `owner.json` already inside: write a private temporary
 * directory, then `rename` it onto `path`. `rename` over a non-empty directory fails
 * (`ENOTEMPTY`/`EEXIST`), and an existing empty directory is refused up front.
 */
async function createLock(path: string, record: string, ops: SyncLockOps): Promise<boolean> {
	if (await lstatIfPresent(path, ops.lstat)) return false;
	const temp = `${path}.new-${ops.pid}-${ops.randomHex(6)}`;
	try {
		await ops.mkdir(temp);
		await ops.writeFile(join(temp, "owner.json"), record);
		await ops.rename(temp, path);
		return true;
	} catch (error) {
		await ops.rm(temp, { recursive: true, force: true }).catch(() => {});
		if (hasErrnoCode(error, "ENOTEMPTY") || hasErrnoCode(error, "EEXIST")) return false;
		throw error;
	}
}

async function ownedBy(dir: string, held: HeldLock, ops: SyncLockOps): Promise<boolean> {
	try {
		const parsed = parseOwnerRecord(JSON.parse(await ops.readFile(join(dir, "owner.json"), "utf8")), true);
		return parsed?.pid === held.pid && parsed.startedAt === held.startedAt && parsed.nonce === held.nonce;
	} catch {
		return false;
	}
}

async function restoreAside(aside: string, target: string, ops: SyncLockOps): Promise<void> {
	await ops.rename(aside, target).catch(() => {
		ops.stderr(`${SYNC_ERROR_PREFIX}could not restore lock ${target}; left at ${aside}\n`);
	});
}

/**
 * Remove a lock only when its `owner.json` proves this run created it. Renames aside first so
 * `path` never passes through an empty or owner-less directory; a mismatch restores it.
 */
export async function releaseLock(held: HeldLock, opsOverrides: Partial<SyncLockOps> = {}): Promise<void> {
	const ops = defaultSyncLockOps(opsOverrides);
	if (!(await ownedBy(held.path, held, ops))) return;
	const aside = `${held.path}.rel-${ops.pid}-${ops.randomHex(6)}`;
	try {
		await ops.rename(held.path, aside);
	} catch {
		return;
	}
	if (await ownedBy(aside, held, ops)) {
		await ops.rm(aside, { recursive: true, force: true });
	} else {
		await restoreAside(aside, held.path, ops);
	}
}

/** A fresh owner record for this process. */
function newOwner(ops: SyncLockOps, boot: string): OwnerRecord {
	return { pid: ops.pid, startedAt: ops.now(), nonce: ops.randomHex(8), ...(boot ? { boot } : {}) };
}

/** The handle for a lock that `owner` just created at `path`. */
function heldLock(path: string, owner: OwnerRecord): HeldLock {
	return { path, pid: owner.pid, startedAt: owner.startedAt, nonce: owner.nonce as string };
}

type MoveAside = { kind: "reclaimed"; reason: string; aside: string } | { kind: "unreadable" } | { kind: "alive" };

/**
 * The one place a lock whose owner is provably dead is taken out of the way (used for both the lock and its
 * reclaim mutex, so a race fix is made once). Re-verifies directory/file inode and raw `owner.json` bytes
 * immediately before renaming `path` to `asideName(owner)`, then re-reads the moved `owner.json` and restores
 * on any mismatch, closing the release-and-reacquire race against a live successor. `unreadable` means there
 * was no readable owner record at all; `alive` means it may still be held (or changed under us).
 */
async function moveAsideIfDead(
	path: string,
	boot: string,
	requireNonce: boolean,
	asideName: (owner: OwnerRecord) => string,
	ops: SyncLockOps,
): Promise<MoveAside> {
	const before = await snapshotOwner(path, ops);
	if (!before) return { kind: "unreadable" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(before.raw);
	} catch {
		return { kind: "alive" };
	}
	const reason = staleReason(parsed, boot, ops.kill, requireNonce);
	if (!reason) return { kind: "alive" };

	const verified = await snapshotOwner(path, ops);
	if (!verified || !sameSnapshot(before, verified)) return { kind: "alive" };

	const aside = asideName(parseOwnerRecord(parsed, requireNonce) as OwnerRecord);
	await ops.rename(path, aside);
	try {
		if ((await ops.readFile(join(aside, "owner.json"), "utf8")) !== before.raw) {
			await restoreAside(aside, path, ops);
			return { kind: "alive" };
		}
	} catch {
		await restoreAside(aside, path, ops);
		return { kind: "alive" };
	}
	return { kind: "reclaimed", reason, aside };
}

/**
 * Take the reclaim mutex by atomic create, or by tombstoning it to `<mutex>.dead-<nonce>` when its holder is
 * provably dead.
 */
async function takeReclaimMutex(mutex: string, ops: SyncLockOps): Promise<HeldLock | undefined> {
	const boot = await ops.bootId();
	const owner = newOwner(ops, boot);
	const held = heldLock(mutex, owner);
	if (await createLock(mutex, JSON.stringify(owner), ops)) return held;
	let moved: MoveAside;
	try {
		moved = await moveAsideIfDead(mutex, boot, true, (dead) => `${mutex}.dead-${dead.nonce}`, ops);
	} catch {
		return undefined;
	}
	if (moved.kind !== "reclaimed") return undefined;
	return (await createLock(mutex, JSON.stringify(owner), ops)) ? held : undefined;
}

/** Remove a lock whose owner is provably dead, mutually exclusive with other reclaimers. */
async function reclaimStale(path: string, ops: SyncLockOps): Promise<boolean> {
	const held = await takeReclaimMutex(`${path}.reclaim`, ops);
	if (!held) return false;
	try {
		const moved = await moveAsideIfDead(
			path,
			await ops.bootId(),
			false,
			() => `${path}.stale-${ops.pid}-${ops.randomHex(6)}`,
			ops,
		);
		if (moved.kind === "unreadable") return !(await lstatIfPresent(path, ops.lstat));
		if (moved.kind === "alive") return false;
		await ops.rm(moved.aside, { recursive: true, force: true });
		ops.stderr(`${SYNC_ERROR_PREFIX}reclaimed stale lock ${path} (${moved.reason})\n`);
		return true;
	} catch {
		return false;
	} finally {
		await releaseLock(held, ops);
	}
}

/** Remove sibling `<lock>.new-*` / `<lock>.rel-*` / `<lock>.stale-*` directories whose owner is dead. */
async function sweepLeftovers(path: string, ops: SyncLockOps): Promise<void> {
	const boot = await ops.bootId();
	const prefix = basename(path);
	let names: string[];
	try {
		names = await ops.readdir(dirname(path));
	} catch {
		return;
	}
	for (const name of names) {
		if (!name.startsWith(`${prefix}.`)) continue;
		const named = LEFTOVER_RE.exec(name.slice(prefix.length + 1));
		if (!named) continue;
		const dir = join(dirname(path), name);
		let owner: unknown;
		try {
			owner = JSON.parse(await ops.readFile(join(dir, "owner.json"), "utf8"));
		} catch {
			// Killed between mkdir and writeFile: fall back to the directory name's PID with a synthetic timestamp.
			owner = { pid: Number(named[1]), startedAt: "1970-01-01T00:00:00.000Z" };
		}
		if (staleReason(owner, boot, ops.kill)) {
			await ops.rm(dir, { recursive: true, force: true }).catch(() => {});
		}
	}
}

/** Acquire an owner-aware directory lock, reclaiming at most once if the existing owner is provably dead. */
export async function acquireLock(path: string, opsOverrides: Partial<SyncLockOps> = {}): Promise<HeldLock> {
	const ops = defaultSyncLockOps(opsOverrides);
	await ops.mkdir(dirname(path), { recursive: true });
	const owner = newOwner(ops, await ops.bootId());
	const record = JSON.stringify(owner);
	let reclaimed = false;
	while (!(await createLock(path, record, ops))) {
		if (reclaimed || !(await reclaimStale(path, ops))) {
			throw new Error(LOCKED_ERROR_MESSAGE);
		}
		reclaimed = true;
	}
	await sweepLeftovers(path, ops);
	return { path, pid: owner.pid, startedAt: owner.startedAt, nonce: owner.nonce as string };
}

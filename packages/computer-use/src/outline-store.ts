import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { debuglog } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { SerializedOutline } from "./outline.ts";
import type { DeliveryProvenance, DesktopRootIdentity, RevocationScopeKey } from "./revocation.ts";

/** Newest outlines kept on disk, across all Pi sessions sharing the agent directory. */
export const OUTLINE_STORE_LIMIT = 512;

/** Maximum distinct helper-lifetime root domains tracked per PID before folding into the PID-wide watermark. */
export const MAX_ROOT_DOMAINS_PER_PID = 4;

/** Current schema version for persisted revocation ledgers and outline records. */
export const DURABLE_STORE_VERSION = 1;

const debugLog = debuglog("pi-computer-use");
const ENTRY_NAME = /^(\d{16})-(\d{6})-([0-9a-f]{32})\.json$/;
const DESKTOP_SCOPE_RE = /^desktop-pid:([1-9]\d*)$/;
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_MIN_MS = 2;
const LOCK_RETRY_MAX_MS = 20;
const LEDGER_KEYS = new Set([
	"version",
	"ledgerId",
	"nextGeneration",
	"maxDesktopRevoked",
	"revokedBefore",
	"maxDesktopPidRevoked",
	"rootDomainsByPid",
]);
const DOMAIN_ENTRY_KEYS = new Set(["max", "roots"]);
const OUTLINE_RECORD_KEYS = new Set(["version", "ledgerId", "stateId", "provenance", "outline"]);
const PROVENANCE_KEYS = new Set(["kind", "scopeKey", "generation", "stateId", "rootIdentity", "ledgerId"]);
const ROOT_IDENTITY_KEYS = new Set(["domain", "id"]);
const LOCK_OWNER_KEYS = new Set(["pid", "hostHash", "token", "createdAt"]);
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const HOST_HASH = createHash("sha256").update(os.hostname()).digest("hex").slice(0, 32);

/** Serialized root-domain watermark map persisted in the durable revocation ledger. */
export interface LedgerRootDomainWatermark {
	readonly max: number;
	readonly roots: Readonly<Record<string, number>>;
}

/** Validated durable revocation ledger stored separately from outline entries. */
export interface RevocationLedgerSnapshot {
	readonly version: 1;
	readonly ledgerId: string;
	readonly nextGeneration: number;
	readonly maxDesktopRevoked: number;
	readonly revokedBefore: Readonly<Record<string, number>>;
	readonly maxDesktopPidRevoked: Readonly<Record<string, number>>;
	readonly rootDomainsByPid: Readonly<Record<string, Readonly<Record<string, LedgerRootDomainWatermark>>>>;
}

/** Outcome of inspecting the durable revocation ledger without mutating it. */
export type LedgerReadResult =
	| { readonly status: "ok"; readonly snapshot: RevocationLedgerSnapshot }
	| { readonly status: "absent" }
	| { readonly status: "invalid"; readonly reason: string };

/** Outcome of initializing or mutating the durable revocation ledger (never `"absent"`). */
export type LedgerWriteResult =
	| { readonly status: "ok"; readonly snapshot: RevocationLedgerSnapshot }
	| { readonly status: "invalid"; readonly reason: string };

/** Durable revocation ledger adapter consumed by `RevocationRegistry`. */
export interface RevocationLedgerStore {
	/** Stable resolved identifier for the currently configured store directory. */
	key(): string;
	/** Read and validate the current ledger without creating one. */
	read(): LedgerReadResult;
	/** Read the current ledger, or initialize a fresh one on a truly empty store. */
	ensure(): LedgerWriteResult;
	/** Serialize a monotone protection increment against the shared ledger and return the committed snapshot. */
	commitProtection(scopeKey: RevocationScopeKey, rootIdentity?: DesktopRootIdentity): LedgerWriteResult;
	/** Record an unpersisted in-memory revocation failure so subsequent store reads/writes fail closed. */
	markTainted(reason: string): void;
}

/** Persisted outline record binding an outline payload to verifiable provenance and ledger identity. */
export interface StoredOutlineRecord {
	readonly version: 1;
	readonly ledgerId: string;
	readonly stateId: string;
	readonly provenance: DeliveryProvenance;
	readonly outline: SerializedOutline;
}

/** Options controlling outline persistence and compare-and-swap graft verification. */
export interface SaveStoredOutlineOptions {
	/** Maximum number of distinct outline entries retained on disk. */
	readonly limit?: number;
	/** Require the existing newest outline for `stateId`, when present, to carry this `lookId`. */
	readonly expectedLookId?: string;
}

interface LockOwner {
	readonly pid: number;
	readonly hostHash: string;
	readonly token: string;
	readonly createdAt: number;
}

interface DirLedgerMemory {
	seenSnapshot?: RevocationLedgerSnapshot;
	taintedReason?: string;
}

const ledgerMemoryByDir = new Map<string, DirLedgerMemory>();

/** Directory holding the durable ledger, lock files, and `outlines/` subdirectory. */
export function storeRootDir(): string {
	return path.resolve(getAgentDir(), "cache", "pi-computer-use");
}

/** Directory holding persisted outlines: `<agent dir>/cache/pi-computer-use/outlines`. */
export function outlineStoreDir(): string {
	return path.join(storeRootDir(), "outlines");
}

/** Path to the durable monotone revocation generation ledger, stored outside `outlines/`. */
export function revocationLedgerPath(): string {
	return path.join(storeRootDir(), "revocation-ledger.json");
}

/** Path to the cross-process exclusive lock file serializing ledger and outline-store operations. */
export function sharedStoreLockPath(): string {
	return path.join(storeRootDir(), "store.lock");
}

function recoverLockPath(rootDir: string): string {
	return path.join(rootDir, "store.lock.recover");
}

function ledgerFileFor(rootDir: string): string {
	return path.join(rootDir, "revocation-ledger.json");
}

function outlinesDirFor(rootDir: string): string {
	return path.join(rootDir, "outlines");
}

function lockFileFor(rootDir: string): string {
	return path.join(rootDir, "store.lock");
}

function dirMemory(rootDir: string): DirLedgerMemory {
	let memory = ledgerMemoryByDir.get(rootDir);
	if (!memory) {
		memory = {};
		ledgerMemoryByDir.set(rootDir, memory);
	}
	return memory;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
	return Object.keys(record).every((key) => allowed.has(key));
}

function isNonEmptyCleanString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.trim() === value && !value.includes("\0");
}

function isNonNegativeSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Whether `scopeKey` is a valid `desktop-pid:<positive-safe-int>` scope key. */
export function isDesktopPidScopeKey(scopeKey: string): scopeKey is `desktop-pid:${number}` {
	const match = DESKTOP_SCOPE_RE.exec(scopeKey);
	return match !== null && Number.isSafeInteger(Number(match[1]));
}

/** Whether `scopeKey` is a valid `cdp:<non-blank>` browser scope key. */
export function isBrowserScopeKey(scopeKey: string): scopeKey is `cdp:${string}` {
	return scopeKey.startsWith("cdp:") && scopeKey.slice(4).trim().length > 0 && !scopeKey.includes("\0");
}

/** Whether `scopeKey` is allowed for `kind`. */
export function validScopeForKind(kind: DeliveryProvenance["kind"], scopeKey: string): boolean {
	if (kind === "desktop") return scopeKey === "global" || isDesktopPidScopeKey(scopeKey);
	if (kind === "browser") return isBrowserScopeKey(scopeKey);
	if (kind === "unscoped") return scopeKey === "global";
	return false;
}

/** Whether `value` is a well-formed {@link DesktopRootIdentity}. */
export function isValidRootIdentity(value: unknown): value is DesktopRootIdentity {
	if (!isPlainRecord(value) || !hasOnlyKeys(value, ROOT_IDENTITY_KEYS)) return false;
	return isNonEmptyCleanString(value.domain) && isNonEmptyCleanString(value.id);
}

/** Return a defensive copy of `rootIdentity` when present. */
export function copyRootIdentity(rootIdentity: DesktopRootIdentity | undefined): DesktopRootIdentity | undefined {
	return rootIdentity === undefined ? undefined : { domain: rootIdentity.domain, id: rootIdentity.id };
}

/** Create an empty generation-0 durable revocation ledger with a fresh random `ledgerId`. */
export function createEmptyLedgerSnapshot(ledgerId: string = randomUUID()): RevocationLedgerSnapshot {
	return {
		version: DURABLE_STORE_VERSION,
		ledgerId,
		nextGeneration: 0,
		maxDesktopRevoked: 0,
		revokedBefore: Object.create(null) as Record<string, number>,
		maxDesktopPidRevoked: Object.create(null) as Record<string, number>,
		rootDomainsByPid: Object.create(null) as Record<string, Record<string, LedgerRootDomainWatermark>>,
	};
}

/** Return the effective watermark for `(kind, scopeKey, rootIdentity)` from a validated ledger snapshot. */
export function ledgerWatermarkFor(
	snapshot: RevocationLedgerSnapshot,
	kind: DeliveryProvenance["kind"],
	scopeKey: RevocationScopeKey,
	rootIdentity?: DesktopRootIdentity,
): number {
	if (kind === "desktop") {
		if (scopeKey === "global") return snapshot.maxDesktopRevoked;
		const globalWatermark = snapshot.revokedBefore.global ?? 0;
		if (!rootIdentity) {
			return Math.max(globalWatermark, snapshot.maxDesktopPidRevoked[scopeKey] ?? 0);
		}
		let watermark = Math.max(globalWatermark, snapshot.revokedBefore[scopeKey] ?? 0);
		const domains = snapshot.rootDomainsByPid[scopeKey];
		if (domains) {
			for (const [domain, entry] of Object.entries(domains)) {
				if (domain === rootIdentity.domain) {
					watermark = Math.max(watermark, entry.roots[rootIdentity.id] ?? 0);
				} else {
					watermark = Math.max(watermark, entry.max);
				}
			}
		}
		return watermark;
	}
	if (kind === "browser") return snapshot.revokedBefore[scopeKey] ?? 0;
	return snapshot.revokedBefore.global ?? 0;
}

/** Apply one protection event onto a cloned snapshot and return the new snapshot with its assigned generation. */
export function applyProtectionToLedgerSnapshot(
	snapshot: RevocationLedgerSnapshot,
	scopeKey: RevocationScopeKey,
	rootIdentity?: DesktopRootIdentity,
): { readonly snapshot: RevocationLedgerSnapshot; readonly generation: number } {
	const next = snapshot.nextGeneration + 1;
	const revokedBefore = Object.assign(Object.create(null) as Record<string, number>, snapshot.revokedBefore);
	const maxDesktopPidRevoked = Object.assign(
		Object.create(null) as Record<string, number>,
		snapshot.maxDesktopPidRevoked,
	);
	const rootDomainsByPid = Object.create(null) as Record<string, Record<string, LedgerRootDomainWatermark>>;
	for (const [pidKey, domains] of Object.entries(snapshot.rootDomainsByPid)) {
		const copiedDomains = Object.create(null) as Record<string, LedgerRootDomainWatermark>;
		for (const [domain, entry] of Object.entries(domains)) {
			copiedDomains[domain] = {
				max: entry.max,
				roots: Object.assign(Object.create(null) as Record<string, number>, entry.roots),
			};
		}
		rootDomainsByPid[pidKey] = copiedDomains;
	}
	let maxDesktopRevoked = snapshot.maxDesktopRevoked;
	if (isDesktopPidScopeKey(scopeKey)) {
		maxDesktopPidRevoked[scopeKey] = next;
		maxDesktopRevoked = next;
		if (rootIdentity) {
			let domains = rootDomainsByPid[scopeKey];
			if (!domains) {
				domains = Object.create(null) as Record<string, LedgerRootDomainWatermark>;
				rootDomainsByPid[scopeKey] = domains;
			} else if (!(rootIdentity.domain in domains) && Object.keys(domains).length >= MAX_ROOT_DOMAINS_PER_PID) {
				const folded = Math.max(revokedBefore[scopeKey] ?? 0, ...Object.values(domains).map((entry) => entry.max));
				revokedBefore[scopeKey] = folded;
				domains = Object.create(null) as Record<string, LedgerRootDomainWatermark>;
				rootDomainsByPid[scopeKey] = domains;
			}
			const existing = domains[rootIdentity.domain];
			const roots = existing
				? Object.assign(Object.create(null) as Record<string, number>, existing.roots)
				: (Object.create(null) as Record<string, number>);
			roots[rootIdentity.id] = next;
			domains[rootIdentity.domain] = { max: next, roots };
		} else {
			revokedBefore[scopeKey] = next;
			delete rootDomainsByPid[scopeKey];
		}
	} else {
		revokedBefore[scopeKey] = next;
		if (scopeKey === "global") maxDesktopRevoked = next;
	}
	return {
		generation: next,
		snapshot: {
			version: DURABLE_STORE_VERSION,
			ledgerId: snapshot.ledgerId,
			nextGeneration: next,
			maxDesktopRevoked,
			revokedBefore,
			maxDesktopPidRevoked,
			rootDomainsByPid,
		},
	};
}

function validateNumberMap(
	value: unknown,
	validateKey: (key: string) => boolean,
	maxAllowed: (key: string) => number,
): Record<string, number> | undefined {
	if (!isPlainRecord(value)) return undefined;
	const out = Object.create(null) as Record<string, number>;
	for (const [key, entry] of Object.entries(value)) {
		if (!validateKey(key) || !isNonNegativeSafeInt(entry) || entry > maxAllowed(key)) return undefined;
		out[key] = entry;
	}
	return out;
}

/** Strictly parse and validate a durable revocation ledger object. */
export function validateLedgerSnapshot(value: unknown): RevocationLedgerSnapshot | undefined {
	if (!isPlainRecord(value) || !hasOnlyKeys(value, LEDGER_KEYS)) return undefined;
	if (value.version !== DURABLE_STORE_VERSION || !isNonEmptyCleanString(value.ledgerId)) return undefined;
	const nextGeneration = value.nextGeneration;
	const maxDesktopRevoked = value.maxDesktopRevoked;
	if (!isNonNegativeSafeInt(nextGeneration) || !isNonNegativeSafeInt(maxDesktopRevoked)) return undefined;
	if (maxDesktopRevoked > nextGeneration) return undefined;
	const maxDesktopPidRevoked = validateNumberMap(
		value.maxDesktopPidRevoked,
		(key) => isDesktopPidScopeKey(key),
		() => maxDesktopRevoked,
	);
	if (!maxDesktopPidRevoked) return undefined;
	const revokedBefore = validateNumberMap(
		value.revokedBefore,
		(key) => validScopeForKind("desktop", key) || isBrowserScopeKey(key),
		(key) => {
			if (key === "global") return maxDesktopRevoked;
			if (isDesktopPidScopeKey(key)) return maxDesktopPidRevoked[key] ?? 0;
			return nextGeneration;
		},
	);
	if (!revokedBefore) return undefined;
	if (!isPlainRecord(value.rootDomainsByPid)) return undefined;
	const rootDomainsByPid = Object.create(null) as Record<string, Record<string, LedgerRootDomainWatermark>>;
	for (const [pidKey, rawDomains] of Object.entries(value.rootDomainsByPid)) {
		if (!isDesktopPidScopeKey(pidKey) || !isPlainRecord(rawDomains)) return undefined;
		const domainEntries = Object.entries(rawDomains);
		if (domainEntries.length > MAX_ROOT_DOMAINS_PER_PID) return undefined;
		const pidMax = maxDesktopPidRevoked[pidKey] ?? 0;
		const domains = Object.create(null) as Record<string, LedgerRootDomainWatermark>;
		for (const [domain, rawEntry] of domainEntries) {
			if (!isNonEmptyCleanString(domain) || !isPlainRecord(rawEntry) || !hasOnlyKeys(rawEntry, DOMAIN_ENTRY_KEYS)) {
				return undefined;
			}
			const domainMax = rawEntry.max;
			if (!isNonNegativeSafeInt(domainMax) || domainMax > pidMax) return undefined;
			const roots = validateNumberMap(
				rawEntry.roots,
				(rootId) => isNonEmptyCleanString(rootId),
				() => domainMax,
			);
			if (!roots) return undefined;
			domains[domain] = { max: domainMax, roots };
		}
		rootDomainsByPid[pidKey] = domains;
	}
	return {
		version: DURABLE_STORE_VERSION,
		ledgerId: value.ledgerId,
		nextGeneration,
		maxDesktopRevoked,
		revokedBefore,
		maxDesktopPidRevoked,
		rootDomainsByPid,
	};
}

/** Verify `candidate` never replaced or rolled back any watermark already observed in `previous`. */
export function isLedgerMonotoneAdvance(
	previous: RevocationLedgerSnapshot,
	candidate: RevocationLedgerSnapshot,
): boolean {
	if (candidate.ledgerId !== previous.ledgerId) return false;
	if (candidate.nextGeneration < previous.nextGeneration) return false;
	if (candidate.maxDesktopRevoked < previous.maxDesktopRevoked) return false;
	for (const [key, prevValue] of Object.entries(previous.revokedBefore)) {
		if ((candidate.revokedBefore[key] ?? 0) < prevValue) return false;
	}
	for (const [pidKey, prevMax] of Object.entries(previous.maxDesktopPidRevoked)) {
		if ((candidate.maxDesktopPidRevoked[pidKey] ?? 0) < prevMax) return false;
	}
	for (const [pidKey, prevDomains] of Object.entries(previous.rootDomainsByPid)) {
		const foldedWatermark = candidate.revokedBefore[pidKey] ?? 0;
		const nextDomains = candidate.rootDomainsByPid[pidKey];
		for (const [domain, prevEntry] of Object.entries(prevDomains)) {
			if (foldedWatermark >= prevEntry.max) continue;
			const nextEntry = nextDomains?.[domain];
			if (!nextEntry || nextEntry.max < prevEntry.max) return false;
			for (const [rootId, prevGen] of Object.entries(prevEntry.roots)) {
				if ((nextEntry.roots[rootId] ?? 0) < prevGen) return false;
			}
		}
	}
	return true;
}

function validateStoredProvenance(
	value: unknown,
	expectedStateId: string,
	expectedLedgerId: string,
): DeliveryProvenance | undefined {
	if (!isPlainRecord(value) || !hasOnlyKeys(value, PROVENANCE_KEYS)) return undefined;
	if (value.kind !== "desktop") return undefined;
	if (typeof value.scopeKey !== "string" || !validScopeForKind("desktop", value.scopeKey)) return undefined;
	if (!isNonNegativeSafeInt(value.generation)) return undefined;
	if (value.stateId !== expectedStateId) return undefined;
	if (!isNonEmptyCleanString(value.ledgerId) || value.ledgerId !== expectedLedgerId) return undefined;
	let rootIdentity: DesktopRootIdentity | undefined;
	if (value.rootIdentity !== undefined) {
		if (!isDesktopPidScopeKey(value.scopeKey) || !isValidRootIdentity(value.rootIdentity)) return undefined;
		rootIdentity = copyRootIdentity(value.rootIdentity);
	}
	return {
		kind: "desktop",
		scopeKey: value.scopeKey as RevocationScopeKey,
		generation: value.generation,
		stateId: expectedStateId,
		ledgerId: expectedLedgerId,
		...(rootIdentity === undefined ? {} : { rootIdentity }),
	};
}

function isSerializedOutlineShape(value: unknown): value is SerializedOutline {
	return isPlainRecord(value) && isPlainRecord(value.root) && typeof value.lookId === "string";
}

function errnoCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

function stateKey(stateId: string): string {
	return createHash("sha256").update(stateId).digest("hex").slice(0, 32);
}

/** Entries newest first. Names sort by monotone write timestamp, then sequence. */
function listEntries(dir: string): Array<{ name: string; stamp: string; seq: number; key: string }> {
	let dirents: import("node:fs").Dirent[];
	try {
		dirents = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const entries: Array<{ name: string; stamp: string; seq: number; key: string }> = [];
	for (const dirent of dirents) {
		if (!dirent.isFile()) continue;
		const match = ENTRY_NAME.exec(dirent.name);
		if (match?.[1] && match[2] && match[3]) {
			entries.push({
				name: dirent.name,
				stamp: match[1],
				seq: Number(match[2]),
				key: match[3],
			});
		}
	}
	return entries.sort((a, b) => (a.name < b.name ? 1 : -1));
}

function removeQuietly(file: string): void {
	try {
		unlinkSync(file);
	} catch (error) {
		debugLog("outline store: could not remove %s: %s", file, String(error));
	}
}

function ensureRealDirectory(dir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stats = lstatSync(dir);
	if (!stats.isDirectory()) {
		throw new Error(`Store path '${dir}' is not a regular directory.`);
	}
}

function readRegularFileUtf8(
	filePath: string,
): { status: "ok"; text: string } | { status: "absent" } | { status: "invalid"; reason: string } {
	let stats: import("node:fs").Stats;
	try {
		stats = lstatSync(filePath);
	} catch (error) {
		if (errnoCode(error) === "ENOENT") return { status: "absent" };
		return { status: "invalid", reason: `could not stat '${filePath}': ${String(error)}` };
	}
	if (!stats.isFile()) return { status: "invalid", reason: `'${filePath}' is not a regular file` };
	try {
		return { status: "ok", text: readFileSync(filePath, "utf8") };
	} catch (error) {
		return { status: "invalid", reason: `could not read '${filePath}': ${String(error)}` };
	}
}

function fsyncDirectoryBestEffort(dir: string): void {
	let dirFd: number | undefined;
	try {
		dirFd = openSync(dir, "r");
		fsyncSync(dirFd);
	} catch (error) {
		debugLog("outline store: could not fsync directory %s: %s", dir, String(error));
	} finally {
		if (dirFd !== undefined) closeSync(dirFd);
	}
}

function writeFileAtomic(dir: string, targetPath: string, content: string): void {
	const tmp = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
	let fd: number | undefined;
	try {
		fd = openSync(tmp, "wx", 0o600);
		writeFileSync(fd, content, "utf8");
		fsyncSync(fd);
		closeSync(fd);
		fd = undefined;
		renameSync(tmp, targetPath);
		fsyncDirectoryBestEffort(dir);
	} catch (error) {
		if (fd !== undefined) closeSync(fd);
		removeQuietly(tmp);
		throw error;
	}
}

function sleepSync(ms: number): void {
	Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return errnoCode(error) !== "ESRCH";
	}
}

function parseLockOwner(text: string): LockOwner | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isPlainRecord(parsed) || !hasOnlyKeys(parsed, LOCK_OWNER_KEYS)) return undefined;
	if (typeof parsed.pid !== "number" || !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0) return undefined;
	if (!isNonEmptyCleanString(parsed.hostHash) || !isNonEmptyCleanString(parsed.token)) return undefined;
	if (!isNonNegativeSafeInt(parsed.createdAt)) return undefined;
	return { pid: parsed.pid, hostHash: parsed.hostHash, token: parsed.token, createdAt: parsed.createdAt };
}

function tryReclaimDeadLock(rootDir: string, lockPath: string): void {
	const recoverPath = recoverLockPath(rootDir);
	let recoverFd: number;
	try {
		recoverFd = openSync(recoverPath, "wx", 0o600);
	} catch {
		return;
	}
	try {
		const raw = readRegularFileUtf8(lockPath);
		if (raw.status !== "ok") return;
		const owner = parseLockOwner(raw.text);
		if (!owner || owner.hostHash !== HOST_HASH || isProcessAlive(owner.pid)) return;
		removeQuietly(lockPath);
	} finally {
		closeSync(recoverFd);
		removeQuietly(recoverPath);
	}
}

function withSharedStoreLock<T>(rootDir: string, work: () => T): T {
	ensureRealDirectory(rootDir);
	const lockPath = lockFileFor(rootDir);
	const token = randomUUID();
	const ownerPayload = JSON.stringify({ pid: process.pid, hostHash: HOST_HASH, token, createdAt: Date.now() });
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	let delayMs = LOCK_RETRY_MIN_MS;
	let acquired = false;
	while (!acquired) {
		let fd: number | undefined;
		try {
			fd = openSync(lockPath, "wx", 0o600);
			writeFileSync(fd, ownerPayload, "utf8");
			fsyncSync(fd);
			closeSync(fd);
			fd = undefined;
			acquired = true;
		} catch (error) {
			if (fd !== undefined) {
				closeSync(fd);
				removeQuietly(lockPath);
				throw error;
			}
			if (errnoCode(error) !== "EEXIST") throw error;
			tryReclaimDeadLock(rootDir, lockPath);
			if (Date.now() >= deadline) {
				throw new Error(`Timed out acquiring shared outline-store lock '${lockPath}'.`);
			}
			sleepSync(delayMs);
			delayMs = Math.min(LOCK_RETRY_MAX_MS, delayMs * 2);
		}
	}
	try {
		return work();
	} finally {
		const current = readRegularFileUtf8(lockPath);
		if (current.status === "ok" && parseLockOwner(current.text)?.token === token) {
			removeQuietly(lockPath);
		}
	}
}

function dirExists(dir: string): boolean {
	try {
		lstatSync(dir);
		return true;
	} catch {
		return false;
	}
}

function readLedgerInternal(rootDir: string): LedgerReadResult {
	const memory = dirMemory(rootDir);
	if (memory.taintedReason) return { status: "invalid", reason: memory.taintedReason };
	const file = readRegularFileUtf8(ledgerFileFor(rootDir));
	if (file.status === "absent") {
		if (memory.seenSnapshot) {
			return { status: "invalid", reason: "revocation ledger disappeared after initialization" };
		}
		if (listEntries(outlinesDirFor(rootDir)).length > 0) {
			return { status: "invalid", reason: "revocation ledger is missing while stored outlines exist" };
		}
		return { status: "absent" };
	}
	if (file.status === "invalid") return file;
	let parsed: unknown;
	try {
		parsed = JSON.parse(file.text);
	} catch (error) {
		return { status: "invalid", reason: `revocation ledger is corrupt JSON: ${String(error)}` };
	}
	const snapshot = validateLedgerSnapshot(parsed);
	if (!snapshot) return { status: "invalid", reason: "revocation ledger failed schema validation" };
	if (memory.seenSnapshot && !isLedgerMonotoneAdvance(memory.seenSnapshot, snapshot)) {
		return { status: "invalid", reason: "revocation ledger rolled back or changed ledgerId" };
	}
	memory.seenSnapshot = snapshot;
	return { status: "ok", snapshot };
}

function ensureLedgerLocked(rootDir: string): LedgerWriteResult {
	const current = readLedgerInternal(rootDir);
	if (current.status !== "absent") return current;
	const created = createEmptyLedgerSnapshot();
	writeFileAtomic(rootDir, ledgerFileFor(rootDir), JSON.stringify(created));
	dirMemory(rootDir).seenSnapshot = created;
	return { status: "ok", snapshot: created };
}

/** Create the file-backed {@link RevocationLedgerStore} rooted at `storeRootDir()`. */
export function createFileRevocationLedger(): RevocationLedgerStore {
	return {
		key: () => storeRootDir(),
		read: () => readLedgerInternal(storeRootDir()),
		ensure: () => {
			const rootDir = storeRootDir();
			try {
				const fast = readLedgerInternal(rootDir);
				if (fast.status !== "absent") return fast;
				return withSharedStoreLock(rootDir, () => ensureLedgerLocked(rootDir));
			} catch (error) {
				return { status: "invalid", reason: `could not initialize revocation ledger: ${String(error)}` };
			}
		},
		commitProtection: (scopeKey, rootIdentity) => {
			const rootDir = storeRootDir();
			try {
				return withSharedStoreLock(rootDir, () => {
					const current = readLedgerInternal(rootDir);
					if (current.status === "invalid") return current;
					const base = current.status === "absent" ? createEmptyLedgerSnapshot() : current.snapshot;
					const updated = applyProtectionToLedgerSnapshot(base, scopeKey, rootIdentity);
					writeFileAtomic(rootDir, ledgerFileFor(rootDir), JSON.stringify(updated.snapshot));
					dirMemory(rootDir).seenSnapshot = updated.snapshot;
					return { status: "ok", snapshot: updated.snapshot };
				});
			} catch (error) {
				return { status: "invalid", reason: `could not persist revocation ledger: ${String(error)}` };
			}
		},
		markTainted: (reason) => {
			dirMemory(storeRootDir()).taintedReason = reason;
		},
	};
}

function parseStoredOutlineRecord(
	text: string,
	stateId: string,
	ledger: RevocationLedgerSnapshot,
): StoredOutlineRecord | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isPlainRecord(parsed) || !hasOnlyKeys(parsed, OUTLINE_RECORD_KEYS)) return undefined;
	if (parsed.version !== DURABLE_STORE_VERSION || parsed.stateId !== stateId) return undefined;
	if (!isNonEmptyCleanString(parsed.ledgerId) || parsed.ledgerId !== ledger.ledgerId) return undefined;
	const provenance = validateStoredProvenance(parsed.provenance, stateId, ledger.ledgerId);
	if (!provenance) return undefined;
	if (provenance.generation > ledger.nextGeneration) return undefined;
	if (
		provenance.generation < ledgerWatermarkFor(ledger, provenance.kind, provenance.scopeKey, provenance.rootIdentity)
	) {
		return undefined;
	}
	if (!isSerializedOutlineShape(parsed.outline)) return undefined;
	return {
		version: DURABLE_STORE_VERSION,
		ledgerId: ledger.ledgerId,
		stateId,
		provenance,
		outline: parsed.outline,
	};
}

function readNewestOutlineEntry(
	dir: string,
	key: string,
	stateId: string,
	ledger: RevocationLedgerSnapshot,
): StoredOutlineRecord | undefined {
	const entry = listEntries(dir).find((candidate) => candidate.key === key);
	if (!entry) return undefined;
	const file = readRegularFileUtf8(path.join(dir, entry.name));
	if (file.status !== "ok") return undefined;
	return parseStoredOutlineRecord(file.text, stateId, ledger);
}

/**
 * Persist `outline` for `stateId` bound to verified `provenance` and the durable revocation ledger,
 * serialized across processes under `sharedStoreLockPath()`. Returns `true` only when the entry
 * was durably committed; missing, invalid, mismatched, stale, or unverifiable provenance or ledger
 * state refuses the write and returns `false` without throwing.
 */
export function saveStoredOutline(
	stateId: string,
	outline: SerializedOutline,
	provenance: DeliveryProvenance | undefined,
	options: SaveStoredOutlineOptions = {},
): boolean {
	if (!isNonEmptyCleanString(stateId) || !isSerializedOutlineShape(outline) || !provenance) return false;
	const rootDir = storeRootDir();
	const dir = outlinesDirFor(rootDir);
	const key = stateKey(stateId);
	const limit = options.limit ?? OUTLINE_STORE_LIMIT;
	try {
		return withSharedStoreLock(rootDir, () => {
			const ledger = readLedgerInternal(rootDir);
			if (ledger.status !== "ok") {
				debugLog(
					"outline store: refused save for %s: %s",
					stateId,
					ledger.status === "absent" ? "missing ledger" : ledger.reason,
				);
				return false;
			}
			const validated = validateStoredProvenance(provenance, stateId, ledger.snapshot.ledgerId);
			if (!validated) return false;
			if (validated.generation > ledger.snapshot.nextGeneration) return false;
			if (
				validated.generation <
				ledgerWatermarkFor(ledger.snapshot, validated.kind, validated.scopeKey, validated.rootIdentity)
			) {
				return false;
			}
			ensureRealDirectory(dir);
			if (options.expectedLookId !== undefined) {
				const existingEntry = listEntries(dir).find((candidate) => candidate.key === key);
				if (existingEntry) {
					const existingFile = readRegularFileUtf8(path.join(dir, existingEntry.name));
					if (existingFile.status !== "ok") return false;
					const existing = parseStoredOutlineRecord(existingFile.text, stateId, ledger.snapshot);
					if (!existing || existing.outline.lookId !== options.expectedLookId) return false;
				}
			}
			const serialized = JSON.stringify({
				version: DURABLE_STORE_VERSION,
				ledgerId: ledger.snapshot.ledgerId,
				stateId,
				provenance: validated,
				outline,
			});
			const latest = listEntries(dir)[0];
			const nowStamp = String(Date.now()).padStart(16, "0");
			const stamp = latest && latest.stamp >= nowStamp ? latest.stamp : nowStamp;
			const seq = latest && latest.stamp === stamp ? latest.seq + 1 : 0;
			const name = `${stamp}-${String(seq).padStart(6, "0")}-${key}.json`;
			writeFileAtomic(dir, path.join(dir, name), serialized);
			// Newest first: drop older copies of the same state, then everything past the cap.
			const seen = new Set<string>();
			for (const entry of listEntries(dir)) {
				if (seen.has(entry.key) || seen.size >= limit) removeQuietly(path.join(dir, entry.name));
				else seen.add(entry.key);
			}
			return true;
		});
	} catch (error) {
		debugLog("outline store: could not save %s: %s", stateId, String(error));
		return false;
	}
}

/**
 * Load the newest outline and its verified provenance for `stateId` under `sharedStoreLockPath()`.
 * Returns `undefined` when missing, legacy, corrupt, evicted, symlinked, or rejected by the ledger.
 * Never falls back to an older copy of the same `stateId`.
 */
export function loadStoredOutlineWithProvenance(
	stateId: string,
): { readonly outline: SerializedOutline; readonly provenance: DeliveryProvenance } | undefined {
	if (!isNonEmptyCleanString(stateId)) return undefined;
	const rootDir = storeRootDir();
	if (!dirExists(rootDir)) return undefined;
	const dir = outlinesDirFor(rootDir);
	const key = stateKey(stateId);
	try {
		return withSharedStoreLock(rootDir, () => {
			const ledger = readLedgerInternal(rootDir);
			if (ledger.status !== "ok") return undefined;
			const record = readNewestOutlineEntry(dir, key, stateId, ledger.snapshot);
			if (!record) return undefined;
			return { outline: record.outline, provenance: record.provenance };
		});
	} catch (error) {
		debugLog("outline store: could not read %s: %s", stateId, String(error));
		return undefined;
	}
}

/** Load the newest verified outline stored for `stateId`; `undefined` when missing, legacy, corrupt, or revoked. */
export function loadStoredOutline(stateId: string): SerializedOutline | undefined {
	return loadStoredOutlineWithProvenance(stateId)?.outline;
}

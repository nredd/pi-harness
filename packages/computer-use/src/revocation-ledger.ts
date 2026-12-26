import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	type Stats,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { debuglog } from "node:util";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

/**
 * Scope under which a protection event invalidates older retained states and derived `@o` pages.
 * Desktop states use `desktop-pid:<pid>` (or `"global"` when no valid positive PID is available).
 * Same-PID narrowing is tracked separately through a proven {@link DesktopRootIdentity}.
 */
export type RevocationScopeKey = `desktop-pid:${number}` | `cdp:${string}` | "global";

/**
 * Comparable platform root/window-instance identity for narrowing same-PID desktop revocation.
 * Two identities are comparable only when their `domain` strings match; mismatches fail closed.
 */
export interface DesktopRootIdentity {
	/** Helper-lifetime comparability domain (e.g. `macos:<epoch>` or `windows:<nonce-hex>`). */
	readonly domain: string;
	/** Stable root identifier within `domain` (e.g. `ref:w<epoch>-<n>` or canonical `hwnd:<decimal>`). */
	readonly id: string;
}

/**
 * Provenance bound to every retained state, derived `@o` output page, and tool delivery.
 * Missing, malformed, future, or stale provenance fails closed.
 *
 * Extension seams:
 * - `#1922`: `ledgerId` binds provenance to the durable cross-process generation ledger behind `RevocationRegistry`.
 * - `#1923`: record browser/CDP revocation events under `kind: "browser"` and `cdp:<targetId>`.
 */
export interface DeliveryProvenance {
	/** Origin class checked against its corresponding watermark. */
	readonly kind: "desktop" | "browser" | "unscoped";
	/** Scope key governing invalidation for this artifact. */
	readonly scopeKey: RevocationScopeKey;
	/** Monotone generation observed when the source artifact was captured. */
	readonly generation: number;
	/** Optional owning state id for audit and durable binding. */
	readonly stateId?: string;
	/** Optional proven comparable root identity; omitted values remain PID-wide. */
	readonly rootIdentity?: DesktopRootIdentity;
	/** Optional durable revocation ledger identifier bound to persisted records and ledger-backed captures. */
	readonly ledgerId?: string;
}

/** Serialized root-domain watermark map persisted in the durable revocation ledger. */
export interface LedgerRootDomainWatermark {
	/** Highest revocation generation recorded under this helper-lifetime domain. */
	readonly max: number;
	/** Highest revocation generation recorded per comparable root identifier within this domain. */
	readonly roots: Readonly<Record<string, number>>;
}

/** Validated durable revocation ledger stored separately from outline entries. */
export interface RevocationLedgerSnapshot {
	/** Schema version (`1`). */
	readonly version: 1;
	/** Random identifier created once when the ledger is initialized. */
	readonly ledgerId: string;
	/** Highest generation assigned across all scopes in this ledger. */
	readonly nextGeneration: number;
	/** Highest generation assigned to any desktop or global revocation. */
	readonly maxDesktopRevoked: number;
	/** Per-scope monotone revocation watermarks (`global`, `desktop-pid:<pid>`, or `cdp:<id>`). */
	readonly revokedBefore: Readonly<Record<string, number>>;
	/** Highest generation assigned to any revocation (narrowed or PID-wide) on each desktop PID scope. */
	readonly maxDesktopPidRevoked: Readonly<Record<string, number>>;
	/** Per-PID helper-lifetime domain watermarks for proven-root narrowing (capped at 4 domains per PID). */
	readonly rootDomainsByPid: Readonly<Record<string, Readonly<Record<string, LedgerRootDomainWatermark>>>>;
}

/**
 * Outcome of inspecting the durable revocation ledger without mutating it. An `"absent"` result lists
 * the pre-`#1962` outline files that ledger initialization must purge first.
 */
export type LedgerReadResult =
	| { readonly status: "ok"; readonly snapshot: RevocationLedgerSnapshot }
	| { readonly status: "absent"; readonly legacyOutlines: readonly string[] }
	| { readonly status: "invalid"; readonly reason: string };

/** Outcome of initializing or mutating the durable revocation ledger (never `"absent"`). */
export type LedgerWriteResult =
	| { readonly status: "ok"; readonly snapshot: RevocationLedgerSnapshot; readonly priorRevoked: boolean }
	| { readonly status: "invalid"; readonly reason: string };

/** Current schema version for persisted revocation ledgers and outline records. */
export const DURABLE_STORE_VERSION = 1;

const MAX_ROOT_DOMAINS_PER_PID = 4;

/** Canonical filename pattern for persisted outline entries under `outlines/`. */
export const OUTLINE_ENTRY_NAME = /^(\d{16})-(\d{6})-([0-9a-f]{32})\.json$/;

const debugLog = debuglog("pi-computer-use");
const DESKTOP_SCOPE_RE = /^desktop-pid:([1-9]\d*)$/;
const CANONICAL_HWND_ID_RE = /^hwnd:([1-9]\d*)$/;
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
const PROVENANCE_KEYS = new Set(["kind", "scopeKey", "generation", "stateId", "rootIdentity", "ledgerId"]);
const ROOT_IDENTITY_KEYS = new Set(["domain", "id"]);
const LOCK_OWNER_KEYS = new Set(["pid", "hostHash", "token", "createdAt"]);
const LEGACY_OUTLINE_KEYS = new Set(["stateId", "outline"]);
/** Larger files are never parsed or purged; far above any serialized outline. */
const MAX_LEGACY_OUTLINE_BYTES = 16 * 1024 * 1024;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const HOST_HASH = createHash("sha256").update(os.hostname()).digest("hex").slice(0, 32);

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

/** Path to the durable monotone revocation generation ledger, stored outside `outlines/`. */
export function revocationLedgerPath(): string {
	return path.join(storeRootDir(), "revocation-ledger.json");
}

/** Path to the cross-process exclusive lock file serializing ledger and outline-store operations. */
export function sharedStoreLockPath(): string {
	return path.join(storeRootDir(), "store.lock");
}

/** Path to the `outlines/` subdirectory beneath `rootDir`. */
export function outlinesDirFor(rootDir: string): string {
	return path.join(rootDir, "outlines");
}

function recoverLockPath(rootDir: string): string {
	return path.join(rootDir, "store.lock.recover");
}

function ledgerFileFor(rootDir: string): string {
	return path.join(rootDir, "revocation-ledger.json");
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

/** Whether `value` is a non-null, non-array plain object candidate. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Whether every own enumerable key of `record` belongs to `allowed`. */
export function hasOnlyKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
	return Object.keys(record).every((key) => allowed.has(key));
}

/** Whether `value` is a non-empty, trimmed string without NUL bytes. */
export function isNonEmptyCleanString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.trim() === value && !value.includes("\0");
}

/** Whether `value` is a non-negative safe integer. */
export function isNonNegativeSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Whether `scopeKey` is a valid `desktop-pid:<positive-safe-int>` scope key. */
export function isDesktopPidScopeKey(scopeKey: string): scopeKey is `desktop-pid:${number}` {
	const match = DESKTOP_SCOPE_RE.exec(scopeKey);
	return match !== null && Number.isSafeInteger(Number(match[1]));
}

/** Whether `scopeKey` is a valid `cdp:<targetId>` browser scope key without leading/trailing whitespace or NUL. */
export function isBrowserScopeKey(scopeKey: string): scopeKey is `cdp:${string}` {
	if (!scopeKey.startsWith("cdp:")) return false;
	const targetId = scopeKey.slice(4);
	return targetId.length > 0 && targetId.trim() === targetId && !targetId.includes("\0");
}

/** Whether `scopeKey` is allowed for `kind`. */
export function validScopeForKind(kind: DeliveryProvenance["kind"], scopeKey: string): boolean {
	if (kind === "desktop") return scopeKey === "global" || isDesktopPidScopeKey(scopeKey);
	if (kind === "browser") return isBrowserScopeKey(scopeKey);
	if (kind === "unscoped") return scopeKey === "global";
	return false;
}

/** Parse a canonical decimal `hwnd:<positive-safe-int>` root id, rejecting hex, leading zeros, spaces, or floats. */
export function parseCanonicalHwndId(id: string): number | undefined {
	const match = CANONICAL_HWND_ID_RE.exec(id);
	if (!match?.[1]) return undefined;
	const parsed = Number(match[1]);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** Whether `value` is a well-formed {@link DesktopRootIdentity} with canonical `hwnd:` ids when prefixed. */
export function isValidRootIdentity(value: unknown): value is DesktopRootIdentity {
	if (!isPlainRecord(value) || !hasOnlyKeys(value, ROOT_IDENTITY_KEYS)) return false;
	if (!isNonEmptyCleanString(value.domain) || !isNonEmptyCleanString(value.id)) return false;
	if (value.id.startsWith("hwnd:") && parseCanonicalHwndId(value.id) === undefined) return false;
	return true;
}

/** Return a defensive copy of `rootIdentity` when present. */
export function copyRootIdentity(rootIdentity: DesktopRootIdentity | undefined): DesktopRootIdentity | undefined {
	return rootIdentity === undefined ? undefined : { domain: rootIdentity.domain, id: rootIdentity.id };
}

/** Create an empty generation-0 durable revocation ledger with `ledgerId` (defaults to a fresh UUID). */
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

function cloneRootDomainsByPid(
	source: RevocationLedgerSnapshot["rootDomainsByPid"],
): Record<string, Record<string, LedgerRootDomainWatermark>> {
	const copy = Object.create(null) as Record<string, Record<string, LedgerRootDomainWatermark>>;
	for (const [pidKey, domains] of Object.entries(source)) {
		const copiedDomains = Object.create(null) as Record<string, LedgerRootDomainWatermark>;
		for (const [domain, entry] of Object.entries(domains)) {
			copiedDomains[domain] = {
				max: entry.max,
				roots: Object.assign(Object.create(null) as Record<string, number>, entry.roots),
			};
		}
		copy[pidKey] = copiedDomains;
	}
	return copy;
}

/** Apply one protection event onto a cloned snapshot and return the new snapshot with its assigned generation. */
export function applyProtectionToLedgerSnapshot(
	snapshot: RevocationLedgerSnapshot,
	scopeKey: RevocationScopeKey,
	rootIdentity?: DesktopRootIdentity,
): { readonly snapshot: RevocationLedgerSnapshot; readonly generation: number } {
	const next = snapshot.nextGeneration + 1;
	if (!Number.isSafeInteger(next)) {
		throw new RangeError(`Revocation ledger generation overflowed safe integer range: '${snapshot.nextGeneration}'.`);
	}
	const revokedBefore = Object.assign(Object.create(null) as Record<string, number>, snapshot.revokedBefore);
	const maxDesktopPidRevoked = Object.assign(
		Object.create(null) as Record<string, number>,
		snapshot.maxDesktopPidRevoked,
	);
	const rootDomainsByPid = cloneRootDomainsByPid(snapshot.rootDomainsByPid);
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

function validateRootDomainsByPid(
	value: unknown,
	maxDesktopPidRevoked: Readonly<Record<string, number>>,
): Record<string, Record<string, LedgerRootDomainWatermark>> | undefined {
	if (!isPlainRecord(value)) return undefined;
	const rootDomainsByPid = Object.create(null) as Record<string, Record<string, LedgerRootDomainWatermark>>;
	for (const [pidKey, rawDomains] of Object.entries(value)) {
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
				(rootId) => isValidRootIdentity({ domain, id: rootId }),
				() => domainMax,
			);
			if (!roots) return undefined;
			domains[domain] = { max: domainMax, roots };
		}
		rootDomainsByPid[pidKey] = domains;
	}
	return rootDomainsByPid;
}

function validateLedgerSnapshot(value: unknown): RevocationLedgerSnapshot | undefined {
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
	const rootDomainsByPid = validateRootDomainsByPid(value.rootDomainsByPid, maxDesktopPidRevoked);
	if (!rootDomainsByPid) return undefined;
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

function isLedgerMonotoneAdvance(previous: RevocationLedgerSnapshot, candidate: RevocationLedgerSnapshot): boolean {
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

/** Validate a persisted desktop provenance object against `expectedStateId` and the current `ledger` watermarks. */
export function validateLedgerBoundProvenance(
	value: unknown,
	expectedStateId: string,
	ledger: RevocationLedgerSnapshot,
): DeliveryProvenance | undefined {
	if (!isPlainRecord(value) || !hasOnlyKeys(value, PROVENANCE_KEYS)) return undefined;
	if (value.kind !== "desktop") return undefined;
	if (typeof value.scopeKey !== "string" || !validScopeForKind("desktop", value.scopeKey)) return undefined;
	if (!isNonNegativeSafeInt(value.generation) || value.generation > ledger.nextGeneration) return undefined;
	if (value.stateId !== expectedStateId) return undefined;
	if (!isNonEmptyCleanString(value.ledgerId) || value.ledgerId !== ledger.ledgerId) return undefined;
	let rootIdentity: DesktopRootIdentity | undefined;
	if (value.rootIdentity !== undefined) {
		if (!isDesktopPidScopeKey(value.scopeKey) || !isValidRootIdentity(value.rootIdentity)) return undefined;
		rootIdentity = copyRootIdentity(value.rootIdentity);
	}
	const scopeKey = value.scopeKey as RevocationScopeKey;
	if (value.generation < ledgerWatermarkFor(ledger, "desktop", scopeKey, rootIdentity)) return undefined;
	return {
		kind: "desktop",
		scopeKey,
		generation: value.generation,
		stateId: expectedStateId,
		ledgerId: ledger.ledgerId,
		...(rootIdentity === undefined ? {} : { rootIdentity }),
	};
}

function errnoCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
	return typeof error.code === "string" ? error.code : undefined;
}

function closeQuietly(fd: number, context: string): void {
	try {
		closeSync(fd);
	} catch (error) {
		debugLog("revocation store: could not close %s: %s", context, String(error));
	}
}

/** Remove `file` best-effort, logging failures under `pi-computer-use`. */
export function removeQuietly(file: string): void {
	try {
		unlinkSync(file);
	} catch (error) {
		debugLog("revocation store: could not remove %s: %s", file, String(error));
	}
}

/** Create `dir` (mode `0o700`) and verify the leaf component is a real directory, not a symlink. */
export function ensureRealDirectory(dir: string): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stats = lstatSync(dir);
	if (!stats.isDirectory()) {
		throw new Error(`Store path '${dir}' is not a regular directory.`);
	}
}

/** Verify `dir` is either absent or a real directory (never following a symlink). */
export function checkRealDirectory(dir: string): "absent" | "ok" | { readonly invalid: string } {
	let stats: Stats;
	try {
		stats = lstatSync(dir);
	} catch (error) {
		if (errnoCode(error) === "ENOENT") return "absent";
		return { invalid: `could not stat '${dir}': ${String(error)}` };
	}
	if (!stats.isDirectory()) return { invalid: `'${dir}' is not a regular directory` };
	return "ok";
}

/** Read a regular non-symlink UTF-8 file, refusing directories, symlinks, and unreadable paths. */
export function readRegularFileUtf8(
	filePath: string,
): { status: "ok"; text: string } | { status: "absent" } | { status: "invalid"; reason: string } {
	let stats: Stats;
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
		debugLog("revocation store: could not fsync directory %s: %s", dir, String(error));
	} finally {
		if (dirFd !== undefined) closeQuietly(dirFd, `directory ${dir}`);
	}
}

/** Atomically write `content` to `targetPath` via a unique same-directory `.tmp` file, `fsync`, and `rename`. */
export function writeFileAtomic(dir: string, targetPath: string, content: string): void {
	const tmp = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
	let fd: number | undefined;
	try {
		fd = openSync(tmp, "wx", 0o600);
		writeFileSync(fd, content, "utf8");
		fsyncSync(fd);
		const toClose = fd;
		fd = undefined;
		closeSync(toClose);
		renameSync(tmp, targetPath);
		fsyncDirectoryBestEffort(dir);
	} catch (error) {
		if (fd !== undefined) closeQuietly(fd, tmp);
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

function tryCreateOwnerLockFile(rootDir: string, targetPath: string, ownerPayload: string): boolean {
	const tmp = path.join(rootDir, `.${path.basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
	let fd: number | undefined;
	try {
		fd = openSync(tmp, "wx", 0o600);
		writeFileSync(fd, ownerPayload, "utf8");
		fsyncSync(fd);
		const toClose = fd;
		fd = undefined;
		closeSync(toClose);
		linkSync(tmp, targetPath);
		fsyncDirectoryBestEffort(rootDir);
		return true;
	} catch (error) {
		if (errnoCode(error) === "EEXIST") return false;
		throw error;
	} finally {
		if (fd !== undefined) closeQuietly(fd, tmp);
		removeQuietly(tmp);
	}
}

function releaseOwnedLock(filePath: string, token: string): void {
	const current = readRegularFileUtf8(filePath);
	if (current.status === "ok" && parseLockOwner(current.text)?.token === token) {
		removeQuietly(filePath);
	}
}

function isDeadSameHostLock(lockPath: string): boolean {
	const raw = readRegularFileUtf8(lockPath);
	if (raw.status !== "ok") return false;
	const owner = parseLockOwner(raw.text);
	return Boolean(owner && owner.hostHash === HOST_HASH && !isProcessAlive(owner.pid));
}

function tryReclaimDeadLock(rootDir: string, lockPath: string, ownerPayload: string, token: string): void {
	// Pre-check read-only before creating `store.lock.recover` so contention on a live/foreign/corrupt
	// lock never spawns recovery files or fsync storms (and `SIGKILL` cannot strand `store.lock.recover`).
	if (!isDeadSameHostLock(lockPath)) return;
	const recoverPath = recoverLockPath(rootDir);
	// Never steal an existing `store.lock.recover`: uncoordinated path unlinking breaks mutual exclusion.
	if (!tryCreateOwnerLockFile(rootDir, recoverPath, ownerPayload)) return;
	try {
		if (isDeadSameHostLock(lockPath)) removeQuietly(lockPath);
	} finally {
		releaseOwnedLock(recoverPath, token);
	}
}

/** Run `work` while holding the cross-process exclusive `store.lock` under `rootDir`. */
export function withSharedStoreLock<T>(rootDir: string, work: () => T): T {
	ensureRealDirectory(rootDir);
	const lockPath = lockFileFor(rootDir);
	const token = randomUUID();
	const ownerPayload = JSON.stringify({ pid: process.pid, hostHash: HOST_HASH, token, createdAt: Date.now() });
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	let delayMs = LOCK_RETRY_MIN_MS;
	while (true) {
		if (tryCreateOwnerLockFile(rootDir, lockPath, ownerPayload)) break;
		tryReclaimDeadLock(rootDir, lockPath, ownerPayload, token);
		if (Date.now() >= deadline) {
			throw new Error(`Timed out acquiring shared store lock '${lockPath}'.`);
		}
		sleepSync(delayMs);
		delayMs = Math.min(LOCK_RETRY_MAX_MS, delayMs * 2);
	}
	try {
		return work();
	} finally {
		releaseOwnedLock(lockPath, token);
	}
}

/**
 * Classify one `outlines/` entry. `"legacy"` means a regular, bounded `{ stateId, outline }` file as
 * written before `#1962`; anything unproven is `"refused"`.
 */
function classifyOutlineEntry(file: string): "legacy" | "vanished" | "refused" {
	try {
		const stats = lstatSync(file);
		if (!stats.isFile() || stats.size > MAX_LEGACY_OUTLINE_BYTES) return "refused";
		const record: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (!isPlainRecord(record) || !hasOnlyKeys(record, LEGACY_OUTLINE_KEYS)) return "refused";
		return typeof record.stateId === "string" && isPlainRecord(record.outline) ? "legacy" : "refused";
	} catch (error) {
		// Another process may purge an entry between the listing and this look.
		return errnoCode(error) === "ENOENT" ? "vanished" : "refused";
	}
}

/** Without a ledger, `outlines/` may hold only legacy files. Read-only. */
function inspectOutlinesForMissingLedger(
	rootDir: string,
): { readonly legacyOutlines: readonly string[] } | { readonly invalid: string } {
	const dir = outlinesDirFor(rootDir);
	const refuse = (problem: string): { readonly invalid: string } => ({
		invalid: `revocation ledger is missing from '${rootDir}' while ${problem}; close every Pi session using this store, delete '${dir}', then retry`,
	});
	const dirCheck = checkRealDirectory(dir);
	if (dirCheck === "absent") return { legacyOutlines: [] };
	if (dirCheck !== "ok") return refuse(`stored outlines cannot be checked (${dirCheck.invalid})`);
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch (error) {
		return refuse(`stored outlines cannot be checked (could not read outlines directory: ${String(error)})`);
	}
	const legacyOutlines: string[] = [];
	for (const name of names) {
		if (!OUTLINE_ENTRY_NAME.test(name)) continue;
		const file = path.join(dir, name);
		const kind = classifyOutlineEntry(file);
		if (kind === "refused") return refuse(`stored outlines exist ('${name}' is not a legacy outline file)`);
		if (kind === "legacy") legacyOutlines.push(file);
	}
	return { legacyOutlines };
}

/** Delete the verified legacy files before the first ledger write. Call only under `store.lock`. */
function purgeLegacyOutlines(files: readonly string[]): void {
	for (const file of files) {
		try {
			unlinkSync(file);
		} catch (error) {
			if (errnoCode(error) === "ENOENT") continue;
			throw new Error(
				`could not purge legacy outlines; close every Pi session using this store, delete '${path.dirname(file)}', then retry (${String(error)})`,
				{ cause: error },
			);
		}
	}
}

function disappearedLedger(rootDir: string): { readonly status: "invalid"; readonly reason: string } {
	return {
		status: "invalid",
		reason: `revocation ledger disappeared after initialization from '${rootDir}'; restart Pi`,
	};
}

/** Read and validate the durable revocation ledger for `rootDir` without creating it or following symlinks. */
export function readLedgerInternal(rootDir: string): LedgerReadResult {
	const memory = dirMemory(rootDir);
	if (memory.taintedReason) return { status: "invalid", reason: memory.taintedReason };
	const rootCheck = checkRealDirectory(rootDir);
	if (rootCheck === "absent") {
		if (memory.seenSnapshot) {
			return disappearedLedger(rootDir);
		}
		return { status: "absent", legacyOutlines: [] };
	}
	if (rootCheck !== "ok") return { status: "invalid", reason: rootCheck.invalid };
	const file = readRegularFileUtf8(ledgerFileFor(rootDir));
	if (file.status === "absent") {
		if (memory.seenSnapshot) {
			return disappearedLedger(rootDir);
		}
		const outlines = inspectOutlinesForMissingLedger(rootDir);
		if ("invalid" in outlines) return { status: "invalid", reason: outlines.invalid };
		return { status: "absent", legacyOutlines: outlines.legacyOutlines };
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

/**
 * Read the current durable ledger, or initialize a fresh one under `store.lock` on a store that is
 * empty or holds only legacy outline files, which are purged first.
 */
export function ensureLedger(rootDir: string): LedgerWriteResult {
	try {
		const fast = readLedgerInternal(rootDir);
		if (fast.status === "invalid") return fast;
		if (fast.status === "ok") return { status: "ok", snapshot: fast.snapshot, priorRevoked: false };
		return withSharedStoreLock(rootDir, () => {
			const current = readLedgerInternal(rootDir);
			if (current.status === "invalid") return current;
			if (current.status === "ok") return { status: "ok", snapshot: current.snapshot, priorRevoked: false };
			purgeLegacyOutlines(current.legacyOutlines);
			const created = createEmptyLedgerSnapshot();
			writeFileAtomic(rootDir, ledgerFileFor(rootDir), JSON.stringify(created));
			dirMemory(rootDir).seenSnapshot = created;
			return { status: "ok", snapshot: created, priorRevoked: false };
		});
	} catch (error) {
		return { status: "invalid", reason: `could not initialize revocation ledger: ${String(error)}` };
	}
}

/**
 * Serialize a monotone protection increment against the shared ledger and return the committed snapshot.
 * When `isPriorRevoked` is supplied, it is evaluated against the pre-increment snapshot under `store.lock`
 * before committing, so callers never stamp a fresh generation over concurrently revoked prior state.
 */
export function commitLedgerProtection(
	scopeKey: RevocationScopeKey,
	rootIdentity: DesktopRootIdentity | undefined,
	rootDir: string,
	isPriorRevoked?: (preSnapshot: RevocationLedgerSnapshot, preStatus: "ok" | "absent") => boolean,
): LedgerWriteResult {
	try {
		return withSharedStoreLock(rootDir, () => {
			const current = readLedgerInternal(rootDir);
			if (current.status === "invalid") return current;
			const base = current.status === "absent" ? createEmptyLedgerSnapshot() : current.snapshot;
			const priorRevoked = isPriorRevoked ? isPriorRevoked(base, current.status) : false;
			if (current.status === "absent") purgeLegacyOutlines(current.legacyOutlines);
			const updated = applyProtectionToLedgerSnapshot(base, scopeKey, rootIdentity);
			writeFileAtomic(rootDir, ledgerFileFor(rootDir), JSON.stringify(updated.snapshot));
			dirMemory(rootDir).seenSnapshot = updated.snapshot;
			return { status: "ok", snapshot: updated.snapshot, priorRevoked };
		});
	} catch (error) {
		return { status: "invalid", reason: `could not persist revocation ledger: ${String(error)}` };
	}
}

/** Record an unpersisted in-memory revocation failure so subsequent reads/writes on `rootDir` fail closed. */
export function markLedgerTainted(reason: string, rootDir: string): void {
	dirMemory(rootDir).taintedReason = reason;
}

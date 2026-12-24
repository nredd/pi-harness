import { createHash } from "node:crypto";
import { type Dirent, readdirSync } from "node:fs";
import path from "node:path";
import { debuglog } from "node:util";
import type { SerializedOutline } from "./outline.ts";
import {
	checkRealDirectory,
	type DeliveryProvenance,
	DURABLE_STORE_VERSION,
	ensureRealDirectory,
	hasOnlyKeys,
	isNonEmptyCleanString,
	isPlainRecord,
	OUTLINE_ENTRY_NAME,
	outlinesDirFor,
	type RevocationLedgerSnapshot,
	readLedgerInternal,
	readRegularFileUtf8,
	removeQuietly,
	storeRootDir,
	validateLedgerBoundProvenance,
	withSharedStoreLock,
	writeFileAtomic,
} from "./revocation-ledger.ts";

/** Newest outlines kept on disk, across all Pi sessions sharing the agent directory. */
export const OUTLINE_STORE_LIMIT = 512;

const debugLog = debuglog("pi-computer-use");
const MAX_ENTRY_SEQ = 999_999;
const OUTLINE_RECORD_KEYS = new Set(["version", "ledgerId", "stateId", "provenance", "outline"]);

/** Options controlling outline persistence and compare-and-swap graft verification. */
export interface SaveStoredOutlineOptions {
	/** Maximum number of distinct outline entries retained on disk. */
	readonly limit?: number;
	/** Require the existing newest outline for `stateId`, when present, to carry this `lookId`. */
	readonly expectedLookId?: string;
}

interface OutlineEntryMeta {
	readonly name: string;
	readonly stamp: string;
	readonly seq: number;
	readonly key: string;
	readonly isFile: boolean;
}

/** Directory holding persisted outlines: `<agent dir>/cache/pi-computer-use/outlines`. */
export function outlineStoreDir(): string {
	return outlinesDirFor(storeRootDir());
}

function stateKey(stateId: string): string {
	return createHash("sha256").update(stateId).digest("hex").slice(0, 32);
}

function isSerializedOutlineShape(value: unknown): value is SerializedOutline {
	return isPlainRecord(value) && isPlainRecord(value.root) && typeof value.lookId === "string";
}

/** Matching entries newest first, retaining non-regular entries so callers fail closed instead of falling back. */
function listOutlineEntries(dir: string): OutlineEntryMeta[] {
	let dirents: Dirent[];
	try {
		dirents = readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const entries: OutlineEntryMeta[] = [];
	for (const dirent of dirents) {
		const match = OUTLINE_ENTRY_NAME.exec(dirent.name);
		if (match?.[1] && match[2] && match[3]) {
			entries.push({
				name: dirent.name,
				stamp: match[1],
				seq: Number(match[2]),
				key: match[3],
				isFile: dirent.isFile(),
			});
		}
	}
	return entries.sort((a, b) => (a.name < b.name ? 1 : -1));
}

function parseStoredOutlineRecord(
	text: string,
	stateId: string,
	ledger: RevocationLedgerSnapshot,
): { readonly outline: SerializedOutline; readonly provenance: DeliveryProvenance } | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!isPlainRecord(parsed) || !hasOnlyKeys(parsed, OUTLINE_RECORD_KEYS)) return undefined;
	if (parsed.version !== DURABLE_STORE_VERSION || parsed.stateId !== stateId) return undefined;
	if (!isNonEmptyCleanString(parsed.ledgerId) || parsed.ledgerId !== ledger.ledgerId) return undefined;
	const provenance = validateLedgerBoundProvenance(parsed.provenance, stateId, ledger);
	if (!provenance || !isSerializedOutlineShape(parsed.outline)) return undefined;
	return { outline: parsed.outline, provenance };
}

/**
 * Persist `outline` for `stateId` bound to verified `provenance` and the durable revocation ledger,
 * serialized across processes under `sharedStoreLockPath()`. Returns `true` only when the entry
 * was durably committed; missing, invalid, mismatched, stale, sequence-overflowed, or unverifiable
 * provenance or ledger state refuses the write and returns `false` without throwing.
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
			const validated = validateLedgerBoundProvenance(provenance, stateId, ledger.snapshot);
			if (!validated) return false;
			ensureRealDirectory(dir);
			const entries = listOutlineEntries(dir);
			if (options.expectedLookId !== undefined) {
				const existingEntry = entries.find((candidate) => candidate.key === key);
				if (existingEntry) {
					if (!existingEntry.isFile) return false;
					const existingFile = readRegularFileUtf8(path.join(dir, existingEntry.name));
					if (existingFile.status !== "ok") return false;
					const existing = parseStoredOutlineRecord(existingFile.text, stateId, ledger.snapshot);
					if (!existing || existing.outline.lookId !== options.expectedLookId) return false;
				}
			}
			const latest = entries.find((candidate) => candidate.isFile);
			const nowStamp = String(Date.now()).padStart(16, "0");
			const stamp = latest && latest.stamp >= nowStamp ? latest.stamp : nowStamp;
			const seq = latest && latest.stamp === stamp ? latest.seq + 1 : 0;
			if (seq > MAX_ENTRY_SEQ) return false;
			const name = `${stamp}-${String(seq).padStart(6, "0")}-${key}.json`;
			const serialized = JSON.stringify({
				version: DURABLE_STORE_VERSION,
				ledgerId: ledger.snapshot.ledgerId,
				stateId,
				provenance: validated,
				outline,
			});
			writeFileAtomic(dir, path.join(dir, name), serialized);
			const allEntries: OutlineEntryMeta[] = [{ name, stamp, seq, key, isFile: true }, ...entries];
			// Newest first: drop older regular copies of the same state and regular entries past the cap.
			const seen = new Set<string>();
			for (const entry of allEntries) {
				if (!entry.isFile) continue;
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
 * Never falls back to an older copy of the same `stateId`, including past a newer non-regular entry.
 */
export function loadStoredOutlineWithProvenance(
	stateId: string,
): { readonly outline: SerializedOutline; readonly provenance: DeliveryProvenance } | undefined {
	if (!isNonEmptyCleanString(stateId)) return undefined;
	const rootDir = storeRootDir();
	if (checkRealDirectory(rootDir) !== "ok") return undefined;
	const dir = outlinesDirFor(rootDir);
	const key = stateKey(stateId);
	try {
		return withSharedStoreLock(rootDir, () => {
			const ledger = readLedgerInternal(rootDir);
			if (ledger.status !== "ok") return undefined;
			if (checkRealDirectory(dir) !== "ok") return undefined;
			const entry = listOutlineEntries(dir).find((candidate) => candidate.key === key);
			if (!entry?.isFile) return undefined;
			const file = readRegularFileUtf8(path.join(dir, entry.name));
			if (file.status !== "ok") return undefined;
			return parseStoredOutlineRecord(file.text, stateId, ledger.snapshot);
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

/**
 * Append-only per-writer op journal for pi-memory.
 *
 * Each local memory directory persists a stable writer ID in `.writer-id`
 * (mode 0600, never exposed inside markdown files) and appends immutable
 * JSONL operations to `journal/<writerId>.jsonl`.
 */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** Provenance source of a memory entry, ordered by trust (`inferred < agent < user`). */
export type MemorySource = "user" | "agent" | "inferred";

/** Supported operation kinds recorded in the append-only memory journal. */
export type MemoryJournalOpKind =
	| "write_long_term"
	| "write_daily"
	| "forget"
	| "restore"
	| "scratchpad_set"
	| "consolidate";

/** A single merged entry produced by a `consolidate` operation. */
export interface ConsolidatedEntry {
	entryId: string;
	content: string;
}

/** One immutable operation line stored in `<memoryDir>/journal/<writerId>.jsonl`. */
export interface MemoryJournalOp {
	version: 1;
	opId: string;
	writerId: string;
	seq: number;
	ts: number;
	isoDate: string;
	kind: MemoryJournalOpKind;
	entryId?: string;
	supersededEntryIds?: string[];
	content?: string;
	mergedEntries?: ConsolidatedEntry[];
	recoveryId?: string;
	source?: MemorySource;
}

/** Input payload for appending a new operation to the local writer journal. */
export interface NewJournalOpInput {
	kind: MemoryJournalOpKind;
	isoDate: string;
	ts?: number;
	entryId?: string;
	supersededEntryIds?: string[];
	content?: string;
	mergedEntries?: ConsolidatedEntry[];
	recoveryId?: string;
	source?: MemorySource;
}

/** Summary and deterministically sorted operations read from all journal files. */
export interface JournalReadResult {
	ops: MemoryJournalOp[];
	localWriterId: string;
	localOpCount: number;
	peerJournalCount: number;
	totalJournalFiles: number;
	skippedLines: number;
}

const WRITER_ID_FILENAME = ".writer-id";
const JOURNAL_DIR_NAME = "journal";
const VALID_WRITER_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

const VALID_OP_KINDS = new Set<string>([
	"write_long_term",
	"write_daily",
	"forget",
	"restore",
	"scratchpad_set",
	"consolidate",
]);

const VALID_MEMORY_SOURCES = new Set<string>(["user", "agent", "inferred"]);

/** Runtime type guard for `MemorySource`. */
export function isMemorySource(value: unknown): value is MemorySource {
	return typeof value === "string" && VALID_MEMORY_SOURCES.has(value);
}

/** Return the `<memoryDir>/journal` directory path. */
export function getJournalDir(memoryDir: string): string {
	return path.join(memoryDir, JOURNAL_DIR_NAME);
}

/** Return the `<memoryDir>/.writer-id` file path. */
export function getWriterIdPath(memoryDir: string): string {
	return path.join(memoryDir, WRITER_ID_FILENAME);
}

/** Return the `<memoryDir>/journal/<writerId>.jsonl` file path. */
export function getWriterJournalPath(memoryDir: string, writerId: string): string {
	return path.join(getJournalDir(memoryDir), `${writerId}.jsonl`);
}

/**
 * Load the persisted local writer ID from `<memoryDir>/.writer-id`, or
 * generate and persist a new UUIDv4 with mode `0600`.
 */
export function getOrCreateWriterId(memoryDir: string): string {
	fs.mkdirSync(memoryDir, { recursive: true });
	const filePath = getWriterIdPath(memoryDir);
	try {
		const existing = fs.readFileSync(filePath, "utf-8").trim();
		if (VALID_WRITER_ID_REGEX.test(existing)) {
			return existing;
		}
	} catch {
		// File does not exist yet; create it below.
	}
	const writerId = randomUUID();
	fs.writeFileSync(filePath, `${writerId}\n`, { encoding: "utf-8", mode: 0o600 });
	fs.chmodSync(filePath, 0o600);
	return writerId;
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);
}

function isConsolidatedEntryArray(value: unknown): value is ConsolidatedEntry[] {
	return (
		Array.isArray(value) &&
		value.every(
			(item) =>
				item !== null &&
				typeof item === "object" &&
				typeof (item as Partial<ConsolidatedEntry>).entryId === "string" &&
				(item as Partial<ConsolidatedEntry>).entryId !== "" &&
				typeof (item as Partial<ConsolidatedEntry>).content === "string",
		)
	);
}

const VALID_ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(value: string): boolean {
	if (!VALID_ISO_DATE_REGEX.test(value)) return false;
	const [yearStr, monthStr, dayStr] = value.split("-");
	const year = Number(yearStr);
	const month = Number(monthStr);
	const day = Number(dayStr);
	const date = new Date(Date.UTC(year, month - 1, day));
	return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Runtime type guard validating a parsed JSON object as a `MemoryJournalOp`. */
export function isMemoryJournalOp(value: unknown): value is MemoryJournalOp {
	if (!value || typeof value !== "object") return false;
	const op = value as Partial<MemoryJournalOp>;
	if (
		op.version !== 1 ||
		typeof op.opId !== "string" ||
		op.opId.length === 0 ||
		typeof op.writerId !== "string" ||
		!VALID_WRITER_ID_REGEX.test(op.writerId) ||
		typeof op.seq !== "number" ||
		!Number.isInteger(op.seq) ||
		op.seq < 1 ||
		typeof op.ts !== "number" ||
		!Number.isFinite(op.ts) ||
		typeof op.isoDate !== "string" ||
		!isValidIsoDate(op.isoDate) ||
		typeof op.kind !== "string" ||
		!VALID_OP_KINDS.has(op.kind)
	) {
		return false;
	}
	if (op.entryId !== undefined && (typeof op.entryId !== "string" || op.entryId.length === 0)) return false;
	if (op.supersededEntryIds !== undefined && !isStringArray(op.supersededEntryIds)) return false;
	if (op.content !== undefined && typeof op.content !== "string") return false;
	if (op.mergedEntries !== undefined && !isConsolidatedEntryArray(op.mergedEntries)) return false;
	if (op.recoveryId !== undefined && (typeof op.recoveryId !== "string" || op.recoveryId.length === 0)) return false;
	if (op.source !== undefined && !isMemorySource(op.source)) return false;
	return true;
}

/** Deterministic total-order comparator for journal ops: `(ts, writerId, seq, opId)`. */
export function compareJournalOps(a: MemoryJournalOp, b: MemoryJournalOp): number {
	if (a.ts !== b.ts) return a.ts - b.ts;
	if (a.writerId !== b.writerId) return a.writerId < b.writerId ? -1 : 1;
	if (a.seq !== b.seq) return a.seq - b.seq;
	if (a.opId !== b.opId) return a.opId < b.opId ? -1 : 1;
	return 0;
}

/**
 * Parse a single JSONL journal file safely, ignoring blank lines and counting
 * malformed or truncated partial lines without failing.
 */
export function readJournalFile(filePath: string): { ops: MemoryJournalOp[]; skippedLines: number } {
	let raw: string;
	try {
		raw = fs.readFileSync(filePath, "utf-8");
	} catch {
		return { ops: [], skippedLines: 0 };
	}
	const ops: MemoryJournalOp[] = [];
	let skippedLines = 0;
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (isMemoryJournalOp(parsed)) {
				ops.push(parsed);
			} else {
				skippedLines++;
			}
		} catch {
			skippedLines++;
		}
	}
	return { ops, skippedLines };
}

/** Return true if `<memoryDir>/journal` contains at least one `.jsonl` file. */
export function hasJournalFiles(memoryDir: string): boolean {
	try {
		return fs.readdirSync(getJournalDir(memoryDir)).some((name) => name.endsWith(".jsonl"));
	} catch {
		return false;
	}
}

/**
 * Read and deterministically sort all operations across `<memoryDir>/journal/*.jsonl`,
 * counting local ops, peer journals, and skipped malformed lines.
 */
export function readAllJournals(memoryDir: string, localWriterId?: string): JournalReadResult {
	const writerId = localWriterId ?? getOrCreateWriterId(memoryDir);
	const journalDir = getJournalDir(memoryDir);
	let files: string[] = [];
	try {
		files = fs
			.readdirSync(journalDir)
			.filter((name) => name.endsWith(".jsonl"))
			.sort();
	} catch {
		files = [];
	}

	const seenOpIds = new Set<string>();
	const ops: MemoryJournalOp[] = [];
	let localOpCount = 0;
	let peerJournalCount = 0;
	let skippedLines = 0;
	const localFileName = `${writerId}.jsonl`;

	for (const file of files) {
		const parsed = readJournalFile(path.join(journalDir, file));
		skippedLines += parsed.skippedLines;
		const isLocal = file === localFileName;
		if (isLocal) {
			localOpCount += parsed.ops.length;
		} else {
			peerJournalCount++;
		}
		for (const op of parsed.ops) {
			if (!seenOpIds.has(op.opId)) {
				seenOpIds.add(op.opId);
				ops.push(op);
			}
		}
	}

	ops.sort(compareJournalOps);
	return {
		ops,
		localWriterId: writerId,
		localOpCount,
		peerJournalCount,
		totalJournalFiles: files.length,
		skippedLines,
	};
}

/** Compute the next monotonically increasing sequence number for `writerId`. */
export function nextWriterSeq(memoryDir: string, writerId: string): number {
	const { ops } = readJournalFile(getWriterJournalPath(memoryDir, writerId));
	let maxSeq = 0;
	for (const op of ops) {
		if (op.seq > maxSeq) maxSeq = op.seq;
	}
	return maxSeq + 1;
}

/** Append one or more operations atomically as JSONL lines to the local writer journal. */
export function appendJournalOps(
	memoryDir: string,
	inputs: readonly NewJournalOpInput[],
	writerId?: string,
): MemoryJournalOp[] {
	if (inputs.length === 0) return [];
	const id = writerId ?? getOrCreateWriterId(memoryDir);
	const journalDir = getJournalDir(memoryDir);
	fs.mkdirSync(journalDir, { recursive: true });

	let seq = nextWriterSeq(memoryDir, id);
	const now = Date.now();
	const created: MemoryJournalOp[] = [];
	const lines: string[] = [];

	for (const input of inputs) {
		const op: MemoryJournalOp = {
			version: 1,
			opId: randomUUID(),
			writerId: id,
			seq: seq++,
			ts: input.ts ?? now,
			isoDate: input.isoDate,
			kind: input.kind,
			...(input.entryId !== undefined ? { entryId: input.entryId } : {}),
			...(input.supersededEntryIds !== undefined ? { supersededEntryIds: input.supersededEntryIds } : {}),
			...(input.content !== undefined ? { content: input.content } : {}),
			...(input.mergedEntries !== undefined ? { mergedEntries: input.mergedEntries } : {}),
			...(input.recoveryId !== undefined ? { recoveryId: input.recoveryId } : {}),
			...(input.source !== undefined ? { source: input.source } : {}),
		};
		created.push(op);
		lines.push(JSON.stringify(op));
	}

	fs.appendFileSync(getWriterJournalPath(memoryDir, id), `${lines.join("\n")}\n`, "utf-8");
	return created;
}

/** Append a single operation as an immutable JSONL line to the local writer journal. */
export function appendJournalOp(memoryDir: string, input: NewJournalOpInput, writerId?: string): MemoryJournalOp {
	return appendJournalOps(memoryDir, [input], writerId)[0] as MemoryJournalOp;
}

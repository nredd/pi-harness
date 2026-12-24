/**
 * Deterministic multi-journal materializer and manual-edit drift capture.
 *
 * Reads all `<memoryDir>/journal/*.jsonl` files, replays operations in
 * `(ts, writerId, seq, opId)` order, captures out-of-band `$EDITOR` edits
 * against `.materialized.json` digests, and atomically writes `MEMORY.md`,
 * `SCRATCHPAD.md`, and `daily/YYYY-MM-DD.md` only when bytes change.
 */

import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	appendJournalOps,
	getOrCreateWriterId,
	hasJournalFiles,
	type JournalReadResult,
	type MemoryJournalOp,
	type MemorySource,
	type NewJournalOpInput,
	readAllJournals,
} from "./journal.ts";

/** One active entry in the materialized memory state. */
export interface MaterializedEntry {
	entryId: string;
	content: string;
	target: "long_term" | "daily";
	isoDate?: string;
	source: MemorySource;
}

/** Snapshot of entry IDs and contents recorded in `.materialized.json` for drift diffing. */
export interface MaterializedBlockRef {
	entryId: string;
	content: string;
}

/** Persisted manifest at `<memoryDir>/.materialized.json` tracking file SHA-256 digests. */
export interface MaterializedManifest {
	version: 1;
	materializedAt: string;
	files: Record<string, string>;
	longTermBlocks: MaterializedBlockRef[];
	dailyBlocks: Record<string, MaterializedBlockRef[]>;
}

/** Full replayed state derived deterministically from a sorted sequence of journal ops. */
export interface MaterializedState {
	longTermEntries: MaterializedEntry[];
	dailyEntries: Map<string, MaterializedEntry[]>;
	scratchpad: string | null;
	tombstonedIds: Set<string>;
	forgottenContents: string[];
}

/** Result returned by `materializeJournals` and `syncAndMaterialize`. */
export interface MaterializeResult {
	state: MaterializedState;
	journal: JournalReadResult;
	manifest: MaterializedManifest | null;
	changedFiles: string[];
	importedBaselineOps: number;
	capturedDriftOps: number;
}

const MANIFEST_FILENAME = ".materialized.json";
const DAILY_FILENAME_REGEX = /^(\d{4}-\d{2}-\d{2})\.md$/;

/** Regex matching pi-memory entry header comments used to delimit logical blocks. */
export const MEMORY_ENTRY_META_COMMENT_REGEX =
	/^<!-- (?:(?:last updated: )?\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}|HANDOFF \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) \[[^\]\r\n]+\] -->$/;

/** Unify line endings and drop a leading byte-order mark. */
function normalizeText(text: string): string {
	return text.replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "");
}

/**
 * Trim each paragraph and fence it so only whole paragraphs match. A stamp line always starts a new
 * paragraph; `keepStamps` leaves it there, otherwise it is dropped.
 */
function toParagraphs(text: string, keepStamps: boolean): string {
	const paragraphs = normalizeText(text)
		.split("\n")
		.map((line) => {
			if (!MEMORY_ENTRY_META_COMMENT_REGEX.test(line)) return line;
			return keepStamps ? `\n${line}` : "";
		})
		.join("\n")
		.split(/\n\s*\n/)
		.map((paragraph) => paragraph.trim())
		.filter(Boolean);
	return `\n\n${paragraphs.join("\n\n")}\n\n`;
}

/**
 * Whether `entry` is in `content` as whole paragraphs, ignoring the whitespace around each one.
 * Text quoted inside a longer paragraph does not count. In a `daily` log stamps tell events apart,
 * so they must match too. In `long_term` memory an overwrite can keep an entry under a new stamp,
 * so stamps are ignored and an entry with nothing but stamps is always present.
 */
export function containsEntry(content: string, entry: string, target: "daily" | "long_term"): boolean {
	const keepStamps = target === "daily";
	const wanted = toParagraphs(entry, keepStamps);
	return !wanted.trim() || toParagraphs(content, keepStamps).includes(wanted);
}

/** Return the `<memoryDir>/.materialized.json` path. */
export function getManifestPath(memoryDir: string): string {
	return path.join(memoryDir, MANIFEST_FILENAME);
}

/** Compute the lowercase hex SHA-256 digest of a UTF-8 string. */
export function sha256Hex(content: string): string {
	return createHash("sha256").update(content, "utf-8").digest("hex");
}

function readTextSafe(filePath: string): string | null {
	try {
		return fs.readFileSync(filePath, "utf-8");
	} catch {
		return null;
	}
}

/** Atomically write `content` to `filePath` via a sibling temporary file and rename. */
export function atomicWriteFile(filePath: string, content: string): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
	fs.writeFileSync(tmpPath, content, "utf-8");
	fs.renameSync(tmpPath, filePath);
}

/**
 * Write `content` to `filePath` atomically only when the on-disk bytes differ.
 * Never creates a new empty file when `content === ""` and the file does not exist.
 */
export function writeFileIfChanged(filePath: string, content: string): boolean {
	const existing = readTextSafe(filePath);
	if (existing === null && content === "") return false;
	if (existing === content) return false;
	atomicWriteFile(filePath, content);
	return true;
}

/**
 * Split markdown content into logical entry blocks. Stamped entries start at a
 * pi-memory metadata comment and continue until the next one; unstamped text
 * before the first stamped entry splits on blank-line paragraphs.
 */
export function splitMarkdownBlocks(content: string): string[] {
	const normalized = normalizeText(content);
	const blocks: string[] = [];
	let currentLines: string[] = [];
	let currentIsStamped = false;

	const flush = () => {
		const current = currentLines.join("\n").trim();
		if (!current) return;
		if (currentIsStamped) {
			blocks.push(current);
		} else {
			blocks.push(
				...current
					.split(/\n{2,}/)
					.map((block) => block.trim())
					.filter(Boolean),
			);
		}
	};

	for (const line of normalized.split("\n")) {
		if (MEMORY_ENTRY_META_COMMENT_REGEX.test(line)) {
			flush();
			currentLines = [line];
			currentIsStamped = true;
		} else {
			currentLines.push(line);
		}
	}
	flush();
	return blocks;
}

function isBlockRefArray(value: unknown): value is MaterializedBlockRef[] {
	return (
		Array.isArray(value) &&
		value.every(
			(item) =>
				item !== null &&
				typeof item === "object" &&
				typeof (item as Partial<MaterializedBlockRef>).entryId === "string" &&
				typeof (item as Partial<MaterializedBlockRef>).content === "string",
		)
	);
}

/** Read and validate `<memoryDir>/.materialized.json`, returning `null` if missing or invalid. */
export function readMaterializedManifest(memoryDir: string): MaterializedManifest | null {
	const raw = readTextSafe(getManifestPath(memoryDir));
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object") return null;
		const candidate = parsed as Partial<MaterializedManifest>;
		if (
			candidate.version !== 1 ||
			typeof candidate.materializedAt !== "string" ||
			!candidate.files ||
			typeof candidate.files !== "object" ||
			Array.isArray(candidate.files) ||
			!isBlockRefArray(candidate.longTermBlocks) ||
			!candidate.dailyBlocks ||
			typeof candidate.dailyBlocks !== "object" ||
			Array.isArray(candidate.dailyBlocks)
		) {
			return null;
		}
		for (const val of Object.values(candidate.files)) {
			if (typeof val !== "string") return null;
		}
		for (const list of Object.values(candidate.dailyBlocks)) {
			if (!isBlockRefArray(list)) return null;
		}
		return candidate as MaterializedManifest;
	} catch {
		return null;
	}
}

/** Deterministically replay a sorted sequence of journal operations into materialized state. */
export function replayJournalOps(ops: readonly MemoryJournalOp[]): MaterializedState {
	const entriesById = new Map<string, { entry: MaterializedEntry; order: number; active: boolean }>();
	const tombstonedIds = new Set<string>();
	const forgottenIds = new Set<string>();
	let orderCounter = 0;
	let scratchpad: string | null = null;

	const tombstone = (id: string) => {
		tombstonedIds.add(id);
		const existing = entriesById.get(id);
		if (existing) existing.active = false;
	};

	const upsertEntry = (entry: MaterializedEntry) => {
		const trimmed = entry.content.trim();
		if (!trimmed) return;
		entriesById.set(entry.entryId, {
			entry: { ...entry, content: trimmed },
			order: ++orderCounter,
			active: true,
		});
		tombstonedIds.delete(entry.entryId);
		forgottenIds.delete(entry.entryId);
	};

	const targetIdsOf = (op: MemoryJournalOp): string[] => [
		...(op.entryId ? [op.entryId] : []),
		...(op.supersededEntryIds ?? []),
	];

	for (const op of ops) {
		const source: MemorySource = op.source ?? "agent";
		if (op.kind === "write_long_term") {
			for (const id of op.supersededEntryIds ?? []) {
				tombstone(id);
			}
			if (op.entryId && op.content !== undefined) {
				upsertEntry({ entryId: op.entryId, content: op.content, target: "long_term", source });
			}
		} else if (op.kind === "write_daily") {
			if (op.entryId && op.content !== undefined) {
				upsertEntry({ entryId: op.entryId, content: op.content, target: "daily", isoDate: op.isoDate, source });
			}
		} else if (op.kind === "forget") {
			for (const id of targetIdsOf(op)) {
				tombstone(id);
				forgottenIds.add(id);
			}
		} else if (op.kind === "restore") {
			for (const id of targetIdsOf(op)) {
				tombstonedIds.delete(id);
				forgottenIds.delete(id);
				const existing = entriesById.get(id);
				if (existing) {
					existing.active = true;
					existing.order = ++orderCounter;
				}
			}
		} else if (op.kind === "scratchpad_set") {
			if (op.content !== undefined) {
				scratchpad = op.content;
			}
		} else {
			for (const id of op.supersededEntryIds ?? []) {
				tombstone(id);
			}
			if (op.mergedEntries) {
				for (const merged of op.mergedEntries) {
					upsertEntry({ entryId: merged.entryId, content: merged.content, target: "long_term", source });
				}
			} else if (op.entryId && op.content !== undefined) {
				upsertEntry({ entryId: op.entryId, content: op.content, target: "long_term", source });
			}
		}
	}

	const activeRecords = [...entriesById.values()].filter((r) => r.active).sort((a, b) => a.order - b.order);
	const longTermEntries: MaterializedEntry[] = [];
	const dailyEntries = new Map<string, MaterializedEntry[]>();

	for (const record of activeRecords) {
		if (record.entry.target === "long_term") {
			longTermEntries.push(record.entry);
		} else {
			const date = record.entry.isoDate as string;
			const list = dailyEntries.get(date);
			if (list) {
				list.push(record.entry);
			} else {
				dailyEntries.set(date, [record.entry]);
			}
		}
	}

	const forgottenContents: string[] = [];
	for (const id of forgottenIds) {
		const record = entriesById.get(id);
		if (record) forgottenContents.push(record.entry.content);
	}

	return { longTermEntries, dailyEntries, scratchpad, tombstonedIds, forgottenContents };
}

/** Render materialized long-term entries into byte-deterministic `MEMORY.md` text. */
export function renderEntries(entries: readonly MaterializedEntry[]): string {
	return entries.map((entry) => entry.content).join("\n\n");
}

/**
 * Diff on-disk markdown blocks against the last materialized entry list,
 * returning removed `entryId`s and newly added block strings.
 */
export function diffBlocksAgainstEntries(
	diskBlocks: readonly string[],
	baseline: readonly MaterializedBlockRef[],
): { removedIds: string[]; addedBlocks: string[] } {
	const availableByContent = new Map<string, string[]>();
	for (const entry of baseline) {
		const queue = availableByContent.get(entry.content);
		if (queue) {
			queue.push(entry.entryId);
		} else {
			availableByContent.set(entry.content, [entry.entryId]);
		}
	}

	const addedBlocks: string[] = [];
	for (const block of diskBlocks) {
		const queue = availableByContent.get(block);
		if (queue && queue.length > 0) {
			queue.shift();
		} else {
			addedBlocks.push(block);
		}
	}

	const removedIds: string[] = [];
	for (const queue of availableByContent.values()) {
		removedIds.push(...queue);
	}

	return { removedIds, addedBlocks };
}

function listDiskDailyDates(memoryDir: string): string[] {
	const dailyDir = path.join(memoryDir, "daily");
	try {
		const dates: string[] = [];
		for (const name of fs.readdirSync(dailyDir).sort()) {
			const match = DAILY_FILENAME_REGEX.exec(name);
			if (match) dates.push(match[1] as string);
		}
		return dates;
	} catch {
		return [];
	}
}

function collectBaselineOps(memoryDir: string, todayIsoDate: string): NewJournalOpInput[] {
	const ops: NewJournalOpInput[] = [];

	const longTerm = readTextSafe(path.join(memoryDir, "MEMORY.md"));
	if (longTerm?.trim()) {
		for (const block of splitMarkdownBlocks(longTerm)) {
			ops.push({ kind: "write_long_term", isoDate: todayIsoDate, entryId: randomUUID(), content: block });
		}
	}

	const scratchpad = readTextSafe(path.join(memoryDir, "SCRATCHPAD.md"));
	if (scratchpad?.trim()) {
		ops.push({ kind: "scratchpad_set", isoDate: todayIsoDate, content: scratchpad });
	}

	for (const date of listDiskDailyDates(memoryDir)) {
		const content = readTextSafe(path.join(memoryDir, "daily", `${date}.md`));
		if (!content?.trim()) continue;
		for (const block of splitMarkdownBlocks(content)) {
			ops.push({ kind: "write_daily", isoDate: date, entryId: randomUUID(), content: block });
		}
	}

	return ops;
}

function collectBlockDriftOps(
	diskContent: string | null,
	expectedHash: string | undefined,
	baseline: readonly MaterializedBlockRef[],
	kind: "write_long_term" | "write_daily",
	isoDate: string,
): NewJournalOpInput[] {
	const ops: NewJournalOpInput[] = [];
	if (expectedHash !== undefined) {
		const diskHash = diskContent !== null ? sha256Hex(diskContent) : null;
		if (diskHash === expectedHash) return ops;
		const { removedIds, addedBlocks } = diffBlocksAgainstEntries(
			diskContent ? splitMarkdownBlocks(diskContent) : [],
			baseline,
		);
		if (removedIds.length > 0) {
			ops.push({ kind: "forget", isoDate, supersededEntryIds: removedIds });
		}
		for (const block of addedBlocks) {
			ops.push({ kind, isoDate, entryId: randomUUID(), content: block, source: "user" });
		}
		return ops;
	}

	if (!diskContent?.trim()) return ops;
	const { addedBlocks } = diffBlocksAgainstEntries(splitMarkdownBlocks(diskContent), baseline);
	for (const block of addedBlocks) {
		ops.push({ kind, isoDate, entryId: randomUUID(), content: block, source: "user" });
	}
	return ops;
}

function collectDriftOps(
	memoryDir: string,
	todayIsoDate: string,
	manifest: MaterializedManifest | null,
	preState: MaterializedState,
): NewJournalOpInput[] {
	const ops: NewJournalOpInput[] = [];

	// Check MEMORY.md drift
	const expectedMemoryHash = manifest?.files["MEMORY.md"];
	ops.push(
		...collectBlockDriftOps(
			readTextSafe(path.join(memoryDir, "MEMORY.md")),
			expectedMemoryHash,
			expectedMemoryHash !== undefined ? (manifest as MaterializedManifest).longTermBlocks : preState.longTermEntries,
			"write_long_term",
			todayIsoDate,
		),
	);

	// Check SCRATCHPAD.md drift
	const diskScratchpad = readTextSafe(path.join(memoryDir, "SCRATCHPAD.md"));
	const expectedScratchpadHash = manifest?.files["SCRATCHPAD.md"];
	if (expectedScratchpadHash !== undefined) {
		const diskScratchpadHash = diskScratchpad !== null ? sha256Hex(diskScratchpad) : null;
		if (diskScratchpadHash !== expectedScratchpadHash) {
			ops.push({ kind: "scratchpad_set", isoDate: todayIsoDate, content: diskScratchpad ?? "" });
		}
	} else if (diskScratchpad?.trim() && !preState.scratchpad?.trim()) {
		ops.push({ kind: "scratchpad_set", isoDate: todayIsoDate, content: diskScratchpad });
	}

	// Check daily/*.md drift
	const dailyDates = new Set<string>([...listDiskDailyDates(memoryDir), ...Object.keys(manifest?.dailyBlocks ?? {})]);
	for (const date of [...dailyDates].sort()) {
		const relPath = `daily/${date}.md`;
		const expectedDailyHash = manifest?.files[relPath];
		const preEntries = preState.dailyEntries.get(date) ?? [];
		ops.push(
			...collectBlockDriftOps(
				readTextSafe(path.join(memoryDir, "daily", `${date}.md`)),
				expectedDailyHash,
				manifest?.dailyBlocks[date] ?? preEntries,
				"write_daily",
				date,
			),
		);
	}

	return ops;
}

function manifestPayloadEqual(a: MaterializedManifest | null, b: MaterializedManifest): boolean {
	if (!a) return false;
	return (
		JSON.stringify({ files: a.files, longTermBlocks: a.longTermBlocks, dailyBlocks: a.dailyBlocks }) ===
		JSON.stringify({ files: b.files, longTermBlocks: b.longTermBlocks, dailyBlocks: b.dailyBlocks })
	);
}

/**
 * Replay all journals in `<memoryDir>/journal/*.jsonl` and atomically write
 * any markdown files whose bytes changed, updating `.materialized.json`.
 * When `preserveExistingFiles` is true (used right after baseline import),
 * existing on-disk bytes are recorded in `.materialized.json` without rewriting.
 */
export function materializeJournals(
	memoryDir: string,
	localWriterId?: string,
	preserveExistingFiles = false,
): MaterializeResult {
	const writerId = localWriterId ?? getOrCreateWriterId(memoryDir);
	const journal = readAllJournals(memoryDir, writerId);
	const previousManifest = readMaterializedManifest(memoryDir);

	if (journal.ops.length === 0 && !previousManifest) {
		return {
			state: {
				longTermEntries: [],
				dailyEntries: new Map(),
				scratchpad: null,
				tombstonedIds: new Set(),
				forgottenContents: [],
			},
			journal,
			manifest: null,
			changedFiles: [],
			importedBaselineOps: 0,
			capturedDriftOps: 0,
		};
	}

	const state = replayJournalOps(journal.ops);
	const changedFiles: string[] = [];
	const files: Record<string, string> = {};

	// MEMORY.md
	const memoryPath = path.join(memoryDir, "MEMORY.md");
	const renderedMemory = renderEntries(state.longTermEntries);
	if (!preserveExistingFiles && writeFileIfChanged(memoryPath, renderedMemory)) {
		changedFiles.push("MEMORY.md");
	}
	const currentMemory = readTextSafe(memoryPath);
	if (currentMemory !== null) {
		files["MEMORY.md"] = sha256Hex(currentMemory);
	}

	// SCRATCHPAD.md
	const scratchpadPath = path.join(memoryDir, "SCRATCHPAD.md");
	if (!preserveExistingFiles && state.scratchpad !== null) {
		if (writeFileIfChanged(scratchpadPath, state.scratchpad)) {
			changedFiles.push("SCRATCHPAD.md");
		}
	}
	const currentScratchpad = readTextSafe(scratchpadPath);
	if (currentScratchpad !== null) {
		files["SCRATCHPAD.md"] = sha256Hex(currentScratchpad);
	}

	// daily/YYYY-MM-DD.md
	const dailyDates = new Set<string>([
		...state.dailyEntries.keys(),
		...Object.keys(previousManifest?.dailyBlocks ?? {}),
	]);
	const dailyBlocks: Record<string, MaterializedBlockRef[]> = {};
	for (const date of [...dailyDates].sort()) {
		const entries = state.dailyEntries.get(date) ?? [];
		const relPath = `daily/${date}.md`;
		const filePath = path.join(memoryDir, "daily", `${date}.md`);
		const rendered = renderEntries(entries);
		if (!preserveExistingFiles && writeFileIfChanged(filePath, rendered)) {
			changedFiles.push(relPath);
		}
		const current = readTextSafe(filePath);
		if (current !== null) {
			files[relPath] = sha256Hex(current);
			dailyBlocks[date] = entries.map((e) => ({ entryId: e.entryId, content: e.content }));
		}
	}

	const nextManifest: MaterializedManifest = {
		version: 1,
		materializedAt: new Date().toISOString(),
		files,
		longTermBlocks: state.longTermEntries.map((e) => ({ entryId: e.entryId, content: e.content })),
		dailyBlocks,
	};

	const persistedManifest = manifestPayloadEqual(previousManifest, nextManifest)
		? (previousManifest as MaterializedManifest)
		: nextManifest;
	if (persistedManifest === nextManifest) {
		atomicWriteFile(getManifestPath(memoryDir), `${JSON.stringify(nextManifest, null, 2)}\n`);
	}

	return {
		state,
		journal,
		manifest: persistedManifest,
		changedFiles,
		importedBaselineOps: 0,
		capturedDriftOps: 0,
	};
}

/**
 * Perform first-run baseline import or manual `$EDITOR` drift capture, then
 * deterministically materialize all journals to disk.
 */
export function syncAndMaterialize(memoryDir: string, todayIsoDate: string): MaterializeResult {
	const writerId = getOrCreateWriterId(memoryDir);
	let importedBaselineOps = 0;
	let capturedDriftOps = 0;

	if (!hasJournalFiles(memoryDir)) {
		const baselineOps = collectBaselineOps(memoryDir, todayIsoDate);
		if (baselineOps.length > 0) {
			appendJournalOps(memoryDir, baselineOps, writerId);
			importedBaselineOps = baselineOps.length;
		}
	} else {
		const manifest = readMaterializedManifest(memoryDir);
		const preJournal = readAllJournals(memoryDir, writerId);
		const preState = replayJournalOps(preJournal.ops);
		const driftOps = collectDriftOps(memoryDir, todayIsoDate, manifest, preState);
		if (driftOps.length > 0) {
			appendJournalOps(memoryDir, driftOps, writerId);
			capturedDriftOps = driftOps.length;
		}
	}

	const result = materializeJournals(memoryDir, writerId, importedBaselineOps > 0);
	return {
		...result,
		importedBaselineOps,
		capturedDriftOps,
	};
}

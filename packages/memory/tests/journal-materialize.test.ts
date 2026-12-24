/** Tests for the append-only journal, multi-writer materializer, drift capture, consolidation, and /memory command. */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import registerExtension, {
	_clearUpdateTimer,
	_getUpdateTimer,
	_setQmdAvailable,
	handleMemoryCommand,
	todayStr,
} from "../src/index.ts";
import {
	appendJournalOp,
	appendJournalOps,
	compareJournalOps,
	getJournalDir,
	getOrCreateWriterId,
	getWriterIdPath,
	getWriterJournalPath,
	hasJournalFiles,
	isMemoryJournalOp,
	type MemoryJournalOp,
	nextWriterSeq,
	readAllJournals,
	readJournalFile,
} from "../src/journal.ts";
import {
	diffBlocksAgainstEntries,
	getManifestPath,
	materializeJournals,
	readMaterializedManifest,
	renderEntries,
	replayJournalOps,
	sha256Hex,
	splitMarkdownBlocks,
	syncAndMaterialize,
	writeFileIfChanged,
} from "../src/materialize.ts";
import { createCtx, createMockPi, type Loose, runTool, stubQmd, useMemoryDir } from "./fixtures/harness.ts";

let memory: ReturnType<typeof useMemoryDir>;
let tools: Record<string, Loose>;
let hooks: Record<string, Loose>;
let commands: Record<string, Loose>;

beforeEach(() => {
	memory = useMemoryDir();
	const mockPi = createMockPi();
	mockPi.pi.events = { emit() {} };
	tools = mockPi.tools;
	hooks = mockPi.hooks;
	commands = mockPi.commands;
	registerExtension(mockPi.pi);
});

afterEach(() => {
	memory.teardown();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

const writeFile = (relPath: string, content: string) => {
	const full = path.join(memory.dir, relPath);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, content, "utf-8");
};

const readFile = (relPath: string) => fs.readFileSync(path.join(memory.dir, relPath), "utf-8");

const makeOp = (overrides: Partial<MemoryJournalOp> = {}): MemoryJournalOp => ({
	version: 1,
	opId: "op-1",
	writerId: "writer-a",
	seq: 1,
	ts: 1_700_000_000_000,
	isoDate: "2026-06-07",
	kind: "write_long_term",
	entryId: "entry-1",
	content: "Fact one",
	...overrides,
});

describe("append-only per-writer op journal", () => {
	test("persists a stable writer ID with mode 0600 and regenerates if corrupted", () => {
		const id1 = getOrCreateWriterId(memory.dir);
		const id2 = getOrCreateWriterId(memory.dir);
		expect(id1).toBe(id2);
		expect(id1).toMatch(/^[0-9a-f-]{36}$/i);

		if (process.platform !== "win32") {
			const mode = fs.statSync(getWriterIdPath(memory.dir)).mode & 0o777;
			expect(mode).toBe(0o600);
		}

		fs.writeFileSync(getWriterIdPath(memory.dir), "   invalid id with spaces!  \n", "utf-8");
		const regenerated = getOrCreateWriterId(memory.dir);
		expect(regenerated).not.toBe(id1);
		expect(regenerated).toMatch(/^[0-9a-f-]{36}$/i);
	});

	test("never exposes writer ID inside materialized markdown files", async () => {
		const writerId = getOrCreateWriterId(memory.dir);
		await runTool(tools, "memory_write", { target: "long_term", content: "durable preference" });
		await runTool(tools, "memory_write", { target: "daily", content: "daily note" });
		await runTool(tools, "scratchpad", { action: "add", text: "todo item" });

		expect(readFile("MEMORY.md")).not.toContain(writerId);
		expect(readFile("SCRATCHPAD.md")).not.toContain(writerId);
		expect(readFile(`daily/${todayStr()}.md`)).not.toContain(writerId);
	});

	test("validates MemoryJournalOp shapes strictly", () => {
		expect(isMemoryJournalOp(null)).toBe(false);
		expect(isMemoryJournalOp("str")).toBe(false);
		expect(isMemoryJournalOp(makeOp())).toBe(true);
		expect(isMemoryJournalOp({ ...makeOp(), version: 2 })).toBe(false);
		expect(isMemoryJournalOp({ ...makeOp(), opId: "" })).toBe(false);
		expect(isMemoryJournalOp({ ...makeOp(), writerId: "bad writer!" })).toBe(false);
		expect(isMemoryJournalOp({ ...makeOp(), seq: 0 })).toBe(false);
		expect(isMemoryJournalOp({ ...makeOp(), seq: 1.5 })).toBe(false);
		expect(isMemoryJournalOp({ ...makeOp(), ts: Number.NaN })).toBe(false);
		expect(isMemoryJournalOp({ ...makeOp(), isoDate: "" })).toBe(false);
		expect(isMemoryJournalOp({ ...makeOp(), kind: "unknown" as unknown as MemoryJournalOp["kind"] })).toBe(false);
		expect(isMemoryJournalOp({ ...makeOp(), entryId: "" })).toBe(false);
		expect(isMemoryJournalOp({ ...makeOp(), supersededEntryIds: [""] })).toBe(false);
		expect(isMemoryJournalOp({ ...makeOp(), supersededEntryIds: "not-array" })).toBe(false);
		expect(isMemoryJournalOp({ ...makeOp(), content: 123 })).toBe(false);
		expect(isMemoryJournalOp({ ...makeOp(), mergedEntries: "bad" })).toBe(false);
		expect(isMemoryJournalOp({ ...makeOp(), mergedEntries: [null] })).toBe(false);
		expect(isMemoryJournalOp({ ...makeOp(), mergedEntries: [{ entryId: "", content: "x" }] })).toBe(false);
		expect(isMemoryJournalOp({ ...makeOp(), mergedEntries: [{ entryId: "e1", content: 42 }] })).toBe(false);
		expect(isMemoryJournalOp({ ...makeOp(), mergedEntries: [{ entryId: "e1", content: "ok" }] })).toBe(true);
		expect(isMemoryJournalOp({ ...makeOp(), recoveryId: "" })).toBe(false);
		expect(isMemoryJournalOp({ ...makeOp(), recoveryId: "rec-1" })).toBe(true);
	});

	test("sorts ops deterministically by (ts, writerId, seq, opId)", () => {
		const base = makeOp();
		expect(compareJournalOps(base, { ...base, ts: base.ts + 1 })).toBeLessThan(0);
		expect(compareJournalOps(base, { ...base, writerId: "writer-b" })).toBeLessThan(0);
		expect(compareJournalOps({ ...base, writerId: "writer-b" }, base)).toBeGreaterThan(0);
		expect(compareJournalOps(base, { ...base, seq: 2 })).toBeLessThan(0);
		expect(compareJournalOps(base, { ...base, opId: "op-2" })).toBeLessThan(0);
		expect(compareJournalOps({ ...base, opId: "op-2" }, base)).toBeGreaterThan(0);
		expect(compareJournalOps(base, { ...base })).toBe(0);
	});

	test("reads journal files safely, counting malformed and truncated lines and deduplicating opIds", () => {
		expect(hasJournalFiles(memory.dir)).toBe(false);
		expect(readJournalFile(path.join(memory.dir, "missing.jsonl"))).toEqual({ ops: [], skippedLines: 0 });
		expect(readAllJournals(memory.dir).ops).toEqual([]);

		const localId = getOrCreateWriterId(memory.dir);
		const op1 = appendJournalOp(memory.dir, {
			kind: "write_long_term",
			isoDate: "2026-06-07",
			ts: 200,
			entryId: "e-local",
			content: "local fact",
		});
		expect(op1.seq).toBe(1);
		expect(hasJournalFiles(memory.dir)).toBe(true);
		expect(nextWriterSeq(memory.dir, localId)).toBe(2);
		expect(appendJournalOps(memory.dir, [])).toEqual([]);

		// Append a truncated line, a schema-invalid JSON line, and a blank line to local journal
		fs.appendFileSync(
			getWriterJournalPath(memory.dir, localId),
			`\n{"truncated": true\n${JSON.stringify({ version: 99 })}\n${JSON.stringify(op1)}\n`,
			"utf-8",
		);
		expect(nextWriterSeq(memory.dir, localId)).toBe(2);

		// Add a peer journal with an earlier timestamp
		const peerOp = makeOp({
			opId: "peer-op-1",
			writerId: "peer-1",
			seq: 1,
			ts: 100,
			entryId: "e-peer",
			content: "peer",
		});
		fs.writeFileSync(path.join(getJournalDir(memory.dir), "peer-1.jsonl"), `${JSON.stringify(peerOp)}\n`, "utf-8");

		const all = readAllJournals(memory.dir);
		expect(all.localWriterId).toBe(localId);
		expect(all.localOpCount).toBe(2); // two valid lines in local file (second is duplicate opId)
		expect(all.peerJournalCount).toBe(1);
		expect(all.totalJournalFiles).toBe(2);
		expect(all.skippedLines).toBe(2);
		expect(all.ops.map((o) => o.opId)).toEqual(["peer-op-1", op1.opId]);
	});
});

describe("deterministic materializer and manual-edit drift capture", () => {
	test("replays all op kinds cleanly, including tombstones, restores, overwrites, and consolidations", () => {
		const ops: MemoryJournalOp[] = [
			makeOp({ opId: "1", seq: 1, ts: 10, kind: "write_long_term", entryId: "lt-1", content: "First" }),
			makeOp({ opId: "2", seq: 2, ts: 20, kind: "write_long_term", entryId: "lt-2", content: "Second" }),
			makeOp({ opId: "3", seq: 3, ts: 30, kind: "write_long_term", entryId: "lt-empty", content: "   " }),
			makeOp({
				opId: "4",
				seq: 4,
				ts: 40,
				kind: "write_daily",
				isoDate: "2026-06-07",
				entryId: "d-1",
				content: "Day 1",
			}),
			makeOp({
				opId: "5",
				seq: 5,
				ts: 50,
				kind: "write_daily",
				isoDate: "2026-06-07",
				entryId: "d-2",
				content: "Day 2",
			}),
			makeOp({ opId: "6", seq: 6, ts: 60, kind: "forget", entryId: "lt-1", supersededEntryIds: ["missing-id"] }),
			makeOp({ opId: "7", seq: 7, ts: 70, kind: "restore", entryId: "lt-1", supersededEntryIds: ["missing-id"] }),
			makeOp({
				opId: "8",
				seq: 8,
				ts: 80,
				kind: "consolidate",
				supersededEntryIds: ["lt-2"],
				entryId: "lt-merged-single",
				content: "Merged single",
			}),
			makeOp({
				opId: "9",
				seq: 9,
				ts: 90,
				kind: "consolidate",
				supersededEntryIds: ["lt-merged-single"],
				mergedEntries: [
					{ entryId: "lt-c1", content: "Curated A" },
					{ entryId: "lt-c2", content: "Curated B" },
				],
			}),
			makeOp({ opId: "10", seq: 10, ts: 100, kind: "scratchpad_set", content: "# Scratchpad\n\n- [ ] Task\n" }),
			makeOp({
				opId: "11",
				seq: 11,
				ts: 110,
				kind: "write_long_term",
				entryId: undefined,
				content: undefined,
				supersededEntryIds: ["lt-c2"],
			}),
			makeOp({ opId: "12", seq: 12, ts: 120, kind: "write_daily", entryId: undefined, content: undefined }),
			makeOp({ opId: "13", seq: 13, ts: 130, kind: "forget", entryId: "lt-nonexistent", content: undefined }),
			makeOp({ opId: "14", seq: 14, ts: 140, kind: "scratchpad_set", entryId: undefined, content: undefined }),
			makeOp({ opId: "15", seq: 15, ts: 150, kind: "consolidate", entryId: undefined, content: undefined }),
		];

		const state = replayJournalOps(ops);
		expect(state.longTermEntries.map((e) => e.content)).toEqual(["First", "Curated A"]);
		expect(renderEntries(state.dailyEntries.get("2026-06-07") ?? [])).toBe("Day 1\n\nDay 2");
		expect(state.scratchpad).toBe("# Scratchpad\n\n- [ ] Task\n");
		expect(state.tombstonedIds.has("lt-c2")).toBe(true);
		expect(state.tombstonedIds.has("lt-1")).toBe(false);
	});

	test("validates .materialized.json manifest and handles corrupt shapes", () => {
		expect(readMaterializedManifest(memory.dir)).toBeNull();
		const manifestPath = getManifestPath(memory.dir);

		fs.writeFileSync(manifestPath, "{ bad json", "utf-8");
		expect(readMaterializedManifest(memory.dir)).toBeNull();

		fs.writeFileSync(manifestPath, "null", "utf-8");
		expect(readMaterializedManifest(memory.dir)).toBeNull();

		fs.writeFileSync(manifestPath, JSON.stringify({ version: 2 }), "utf-8");
		expect(readMaterializedManifest(memory.dir)).toBeNull();

		fs.writeFileSync(
			manifestPath,
			JSON.stringify({
				version: 1,
				materializedAt: "now",
				files: { "MEMORY.md": 123 },
				longTermBlocks: [],
				dailyBlocks: {},
			}),
			"utf-8",
		);
		expect(readMaterializedManifest(memory.dir)).toBeNull();

		fs.writeFileSync(
			manifestPath,
			JSON.stringify({
				version: 1,
				materializedAt: "now",
				files: { "MEMORY.md": "abc" },
				longTermBlocks: [],
				dailyBlocks: { "2026-06-07": ["bad"] },
			}),
			"utf-8",
		);
		expect(readMaterializedManifest(memory.dir)).toBeNull();
	});

	test("diffs duplicate blocks accurately and splits stamped/unstamped markdown", () => {
		const blocks = splitMarkdownBlocks(
			"\uFEFFUnstamped 1\n\nUnstamped 2\n\n<!-- 2026-06-07 10:00:00 [abcd1234] -->\nStamped line 1\n\nStamped line 2",
		);
		expect(blocks).toEqual([
			"Unstamped 1",
			"Unstamped 2",
			"<!-- 2026-06-07 10:00:00 [abcd1234] -->\nStamped line 1\n\nStamped line 2",
		]);

		const diff = diffBlocksAgainstEntries(
			["dup", "added"],
			[
				{ entryId: "e1", content: "dup" },
				{ entryId: "e2", content: "dup" },
				{ entryId: "e3", content: "removed" },
			],
		);
		expect(diff.addedBlocks).toEqual(["added"]);
		expect(diff.removedIds).toEqual(["e2", "e3"]);
	});

	test("splits adjacent stamped entries in a CRLF file that starts with a byte-order mark", () => {
		const first = "<!-- 2026-06-07 10:00:00 [abcd1234] -->\nFirst fact\n\nSupporting detail";
		const second = "<!-- 2026-06-08 10:00:00 [efgh5678] -->\nSecond fact";
		const disk = `\uFEFF${first}\n\n${second}`.replace(/\n/g, "\r\n");
		expect(splitMarkdownBlocks(disk)).toEqual([first, second]);
	});

	test("first-run baseline import captures MEMORY.md, SCRATCHPAD.md, and daily/*.md losslessly", () => {
		writeFile("MEMORY.md", "Baseline fact 1\n\nBaseline fact 2");
		writeFile("SCRATCHPAD.md", "# Scratchpad\n\n- [ ] Baseline task\n");
		writeFile("daily/2026-06-06.md", "Yesterday note");
		writeFile("daily/2026-06-07.md", "   \n");
		writeFile("daily/not-a-date.md", "ignored");

		const res = syncAndMaterialize(memory.dir, "2026-06-07");
		expect(res.importedBaselineOps).toBe(4);
		expect(res.changedFiles).toEqual([]);
		expect(res.state.longTermEntries.map((e) => e.content)).toEqual(["Baseline fact 1", "Baseline fact 2"]);
		expect(res.state.scratchpad).toBe("# Scratchpad\n\n- [ ] Baseline task\n");
		expect(res.state.dailyEntries.get("2026-06-06")?.map((e) => e.content)).toEqual(["Yesterday note"]);
		expect(res.manifest?.files["MEMORY.md"]).toBe(sha256Hex("Baseline fact 1\n\nBaseline fact 2"));
	});

	test("manual $EDITOR edits on MEMORY.md, SCRATCHPAD.md, and daily/*.md merge conflict-free with drop-in peer journals", () => {
		appendJournalOp(memory.dir, {
			kind: "write_long_term",
			isoDate: "2026-06-07",
			ts: 100,
			entryId: "e-a1",
			content: "Use pnpm",
		});
		appendJournalOp(memory.dir, {
			kind: "write_long_term",
			isoDate: "2026-06-07",
			ts: 110,
			entryId: "e-a2",
			content: "Old preference",
		});
		appendJournalOp(memory.dir, {
			kind: "scratchpad_set",
			isoDate: "2026-06-07",
			ts: 120,
			content: "# Scratchpad\n\n- [ ] Initial\n",
		});
		appendJournalOp(memory.dir, {
			kind: "write_daily",
			isoDate: "2026-06-07",
			ts: 130,
			entryId: "d-a1",
			content: "Morning log",
		});

		const initial = materializeJournals(memory.dir);
		expect(initial.changedFiles).toEqual(["MEMORY.md", "SCRATCHPAD.md", "daily/2026-06-07.md"]);

		// Second materialization is a no-op (no bytes changed)
		const second = materializeJournals(memory.dir);
		expect(second.changedFiles).toEqual([]);

		// User edits MEMORY.md (deletes "Old preference", adds "Use Biome"), SCRATCHPAD.md, and daily/2026-06-07.md
		writeFile("MEMORY.md", "Use pnpm\n\nUse Biome");
		writeFile("SCRATCHPAD.md", "# Scratchpad\n\n- [ ] Edited in editor\n");
		writeFile("daily/2026-06-07.md", "Edited daily");

		// Meanwhile, a peer drops a journal file with a new long-term fact
		const peerOp = makeOp({
			opId: "peer-op-vitest",
			writerId: "peer-laptop",
			seq: 1,
			ts: 200,
			entryId: "e-peer-1",
			content: "Use Vitest",
		});
		writeFile("journal/peer-laptop.jsonl", `${JSON.stringify(peerOp)}\n`);

		const synced = syncAndMaterialize(memory.dir, "2026-06-07");
		expect(synced.capturedDriftOps).toBe(5); // forget Old preference, write Use Biome, scratchpad_set, forget Morning log, write Edited daily
		expect(readFile("MEMORY.md")).toContain("Use pnpm");
		expect(readFile("MEMORY.md")).toContain("Use Vitest");
		expect(readFile("MEMORY.md")).toContain("Use Biome");
		expect(readFile("MEMORY.md")).not.toContain("Old preference");
		expect(readFile("SCRATCHPAD.md")).toBe("# Scratchpad\n\n- [ ] Edited in editor\n");
		expect(readFile("daily/2026-06-07.md")).toBe("Edited daily");
	});

	test("captures drift even when .materialized.json is missing or files are deleted on disk", () => {
		appendJournalOp(memory.dir, {
			kind: "write_long_term",
			isoDate: "2026-06-07",
			ts: 100,
			entryId: "e-1",
			content: "Alpha",
		});
		appendJournalOp(memory.dir, {
			kind: "write_daily",
			isoDate: "2026-06-07",
			ts: 105,
			entryId: "d-1",
			content: "Initial daily",
		});
		materializeJournals(memory.dir);

		// Remove .materialized.json and edit files on disk
		fs.rmSync(getManifestPath(memory.dir));
		writeFile("MEMORY.md", "Alpha\n\nBeta");
		writeFile("SCRATCHPAD.md", "# Scratchpad\n\n- [ ] New\n");
		writeFile("daily/2026-06-07.md", "Initial daily\n\nNew daily");

		const res1 = syncAndMaterialize(memory.dir, "2026-06-07");
		expect(res1.capturedDriftOps).toBe(3);
		expect(readFile("MEMORY.md")).toBe("Alpha\n\nBeta");
		expect(readFile("SCRATCHPAD.md")).toBe("# Scratchpad\n\n- [ ] New\n");
		expect(readFile("daily/2026-06-07.md")).toBe("Initial daily\n\nNew daily");

		// Delete SCRATCHPAD.md and daily/2026-06-07.md on disk -> drift captures deletion
		fs.rmSync(path.join(memory.dir, "SCRATCHPAD.md"));
		fs.rmSync(path.join(memory.dir, "daily/2026-06-07.md"));
		const res2 = syncAndMaterialize(memory.dir, "2026-06-07");
		expect(res2.capturedDriftOps).toBe(2);
		expect(res2.state.scratchpad).toBe("");
		expect(res2.state.dailyEntries.get("2026-06-07")).toBeUndefined();
	});

	test("preserves both local disk entries and peer journal entries on first sync with no .materialized.json", () => {
		writeFile("MEMORY.md", "Local fact A");
		writeFile("SCRATCHPAD.md", "# Scratchpad\n\n- [ ] Local task\n");
		writeFile("daily/2026-06-07.md", "Local daily A");

		const peerOps: MemoryJournalOp[] = [
			makeOp({
				opId: "peer-lt-1",
				writerId: "peer-laptop",
				seq: 1,
				ts: 100,
				kind: "write_long_term",
				entryId: "e-peer-b",
				content: "Peer fact B",
			}),
			makeOp({
				opId: "peer-sp-1",
				writerId: "peer-laptop",
				seq: 2,
				ts: 110,
				kind: "scratchpad_set",
				entryId: undefined,
				content: "# Scratchpad\n\n- [ ] Peer task\n",
			}),
			makeOp({
				opId: "peer-daily-1",
				writerId: "peer-laptop",
				seq: 3,
				ts: 120,
				kind: "write_daily",
				isoDate: "2026-06-07",
				entryId: "d-peer-b",
				content: "Peer daily B",
			}),
		];
		writeFile("journal/peer-laptop.jsonl", `${peerOps.map((op) => JSON.stringify(op)).join("\n")}\n`);

		const synced = syncAndMaterialize(memory.dir, "2026-06-07");
		expect(synced.importedBaselineOps).toBe(0);
		expect(synced.capturedDriftOps).toBe(2); // additive write_long_term + write_daily only
		expect(readAllJournals(memory.dir).ops.some((op) => op.kind === "forget")).toBe(false);
		expect(readFile("MEMORY.md")).toContain("Peer fact B");
		expect(readFile("MEMORY.md")).toContain("Local fact A");
		expect(readFile("daily/2026-06-07.md")).toContain("Peer daily B");
		expect(readFile("daily/2026-06-07.md")).toContain("Local daily A");
		expect(readFile("SCRATCHPAD.md")).toBe("# Scratchpad\n\n- [ ] Peer task\n");
	});

	test("captures local SCRATCHPAD.md on first sync with peer journal when peer has no scratchpad", () => {
		writeFile("MEMORY.md", "Local fact A");
		writeFile("SCRATCHPAD.md", "# Scratchpad\n\n- [ ] Local task\n");
		writeFile("daily/2026-06-07.md", "Local daily A");

		const peerOp = makeOp({
			opId: "peer-lt-only",
			writerId: "peer-desktop",
			seq: 1,
			ts: 100,
			kind: "write_long_term",
			entryId: "e-peer-only",
			content: "Peer fact B",
		});
		writeFile("journal/peer-desktop.jsonl", `${JSON.stringify(peerOp)}\n`);

		const synced = syncAndMaterialize(memory.dir, "2026-06-07");
		expect(synced.capturedDriftOps).toBe(3); // additive write_long_term, scratchpad_set, write_daily
		expect(readAllJournals(memory.dir).ops.some((op) => op.kind === "forget")).toBe(false);
		expect(readFile("MEMORY.md")).toContain("Peer fact B");
		expect(readFile("MEMORY.md")).toContain("Local fact A");
		expect(readFile("daily/2026-06-07.md")).toBe("Local daily A");
		expect(readFile("SCRATCHPAD.md")).toBe("# Scratchpad\n\n- [ ] Local task\n");
	});

	test("writeFileIfChanged skips creating empty files and skips identical writes", () => {
		const target = path.join(memory.dir, "empty-check.md");
		expect(writeFileIfChanged(target, "")).toBe(false);
		expect(fs.existsSync(target)).toBe(false);
		expect(writeFileIfChanged(target, "hello")).toBe(true);
		expect(writeFileIfChanged(target, "hello")).toBe(false);
	});

	test("session_start and memory_read trigger qmd update only when materialized bytes change", async () => {
		_setQmdAvailable(true);
		stubQmd((args) => (args[2] === "--json" ? { stdout: '["pi-memory"]' } : { stdout: "[]" }));

		// Drop a peer journal so session_start materializes new bytes
		const peerOp = makeOp({
			opId: "peer-start-1",
			writerId: "peer-2",
			seq: 1,
			ts: 100,
			entryId: "e-start",
			content: "From peer",
		});
		writeFile("journal/peer-2.jsonl", `${JSON.stringify(peerOp)}\n`);

		await hooks.session_start({}, createCtx());
		expect(readFile("MEMORY.md")).toBe("From peer");
		expect(_getUpdateTimer()).not.toBeNull();
		_clearUpdateTimer();

		// Reading with no changes does not schedule qmd update
		const read1 = await runTool(tools, "memory_read", { target: "long_term" });
		expect(read1.text).toBe("From peer");
		expect(_getUpdateTimer()).toBeNull();

		// Drop another peer op -> memory_read materializes it and schedules qmd update
		const peerOp2 = makeOp({
			opId: "peer-start-2",
			writerId: "peer-2",
			seq: 2,
			ts: 200,
			entryId: "e-start-2",
			content: "Second from peer",
		});
		fs.appendFileSync(path.join(memory.dir, "journal/peer-2.jsonl"), `${JSON.stringify(peerOp2)}\n`, "utf-8");
		const read2 = await runTool(tools, "memory_read", { target: "long_term" });
		expect(read2.text).toContain("Second from peer");
		expect(_getUpdateTimer()).not.toBeNull();
	});
});

describe("memory_consolidate, /memory command, and extended memory_status", () => {
	test("memory_consolidate validates inputs, retires superseded entries with recovery, and supports memory_restore", async () => {
		const emptyErr = await runTool(tools, "memory_consolidate", { supersededEntryIds: ["  "], mergedEntries: [] });
		expect(emptyErr.result.isError).toBe(true);
		expect(emptyErr.text).toContain("must contain at least one entry ID");

		const noMatch = await runTool(tools, "memory_consolidate", {
			supersededEntryIds: ["nonexistent"],
			mergedEntries: ["merged"],
		});
		expect(noMatch.result.isError).toBe(true);
		expect(noMatch.text).toContain("No active MEMORY.md entries matched");

		// Overwrite on empty MEMORY.md and forget on empty daily log
		const emptyForgetDaily = await runTool(tools, "memory_forget", { target: "daily", match: "nothing" });
		expect(emptyForgetDaily.text).toContain("Nothing stored in");
		await runTool(tools, "memory_write", { target: "long_term", mode: "overwrite", content: "Initial overwrite" });
		await runTool(tools, "memory_forget", { match: "Initial overwrite" });

		const w1 = await runTool(tools, "memory_write", { target: "long_term", content: "Prefer pnpm over npm" });
		const w2 = await runTool(tools, "memory_write", { target: "long_term", content: "Never run npm install" });
		const id1 = w1.result.details.entryId as string;
		const id2 = w2.result.details.entryId as string;

		const consolidated = await runTool(tools, "memory_consolidate", {
			supersededEntryIds: [id1, id2],
			mergedEntries: ["#preference [[pkg]] Always use pnpm, never npm."],
		});
		expect(consolidated.result.isError).toBeUndefined();
		expect(consolidated.text).toContain("Consolidated 2 entries into 1 curated entry");
		const recoveryId = consolidated.result.details.recoveryId as string;
		expect(recoveryId).toMatch(/^[0-9a-f-]{36}$/i);
		expect(readFile("MEMORY.md")).toContain("Always use pnpm, never npm.");
		expect(readFile("MEMORY.md")).not.toContain("Prefer pnpm over npm");

		// Verify a single consolidate op was appended to the local journal
		const allOps = readAllJournals(memory.dir).ops;
		const consolidateOps = allOps.filter((op) => op.kind === "consolidate");
		expect(consolidateOps).toHaveLength(1);
		expect(consolidateOps[0]?.supersededEntryIds).toEqual([id1, id2]);
		expect(consolidateOps[0]?.recoveryId).toBe(recoveryId);

		// Restore retired entries via memory_restore
		const restored = await runTool(tools, "memory_restore", { recoveryId });
		expect(restored.text).toContain("Restored 2 entries");
		expect(readFile("MEMORY.md")).toContain("Prefer pnpm over npm");

		// Singular consolidation with pre-stamped entry (expanding 1 -> 2 requires force=true)
		const mergedId = consolidated.result.details.mergedEntryIds[0] as string;
		const single = await runTool(tools, "memory_consolidate", {
			supersededEntryIds: [mergedId],
			mergedEntries: ["<!-- 2026-06-07 12:00:00 [abcd1234] -->\nPre-stamped entry 1", "Plain entry 2"],
			force: true,
		});
		expect(single.text).toContain("Consolidated 1 entry into 2 curated entries");
		expect(readFile("MEMORY.md")).toContain("Pre-stamped entry 1");
		expect(readFile("MEMORY.md")).toContain("Plain entry 2");
	});

	test("memory_restore handles legacy recovery records without removedEntryIds for both long_term and daily", async () => {
		const ltRecId = "123e4567-e89b-42d3-a456-426614174001";
		writeFile(
			`recovery/${ltRecId}.json`,
			JSON.stringify({
				version: 1,
				id: ltRecId,
				createdAt: new Date().toISOString(),
				target: "long_term",
				removedContent: ["Legacy long-term fact"],
			}),
		);
		const resLt = await runTool(tools, "memory_restore", { recoveryId: ltRecId });
		expect(resLt.text).toContain("Restored 1 entry");
		expect(readFile("MEMORY.md")).toContain("Legacy long-term fact");

		const dailyRecId = "123e4567-e89b-42d3-a456-426614174002";
		writeFile(
			`recovery/${dailyRecId}.json`,
			JSON.stringify({
				version: 1,
				id: dailyRecId,
				createdAt: new Date().toISOString(),
				target: "daily",
				date: "2026-06-05",
				removedContent: ["Legacy daily note"],
			}),
		);
		const resDaily = await runTool(tools, "memory_restore", { recoveryId: dailyRecId });
		expect(resDaily.text).toContain("Restored 1 entry");
		expect(readFile("daily/2026-06-05.md")).toContain("Legacy daily note");
	});

	test("memory inspections preserve return values and fall back in RPC and headless contexts", async () => {
		const reports: { title: string; body: string }[] = [];
		const pi = {
			events: {
				emit: (_channel: string, payload: { title: string; body: string; claim: (handle: unknown) => void }) => {
					reports.push(payload);
					payload.claim({ update() {}, close() {}, closed: Promise.resolve() });
				},
			},
		};
		const ui = createCtx({ hasUI: true, mode: "tui" });
		for (const name of ["status", "entries", "consolidate", "quarantine"]) {
			const result = await handleMemoryCommand(name, ui, pi as never);
			expect(reports.at(-1)?.body).toBe(result);
		}
		expect(reports.map((report) => report.title)).toEqual([
			"Memory status",
			"Memory entries",
			"Memory consolidation",
			"Memory quarantine",
		]);
		expect(ui.ui.notify).not.toHaveBeenCalled();
		const rpc = createCtx({ hasUI: true, mode: "rpc" });
		const result = await handleMemoryCommand("entries", rpc, pi as never);
		expect(rpc.ui.notify).toHaveBeenCalledWith(result, "info");
		const headless = createCtx({ hasUI: false });
		expect(await handleMemoryCommand("entries", headless, pi as never)).toBe(result);
		expect(headless.ui.notify).not.toHaveBeenCalled();
	});

	test("/memory command handles status, entries, sync, consolidate, unknown subcommands, and completions", async () => {
		const cmd = commands.memory;
		expect(cmd).toBeDefined();
		expect(cmd.getArgumentCompletions("st")).toEqual([{ value: "status", label: "status" }]);
		expect(cmd.getArgumentCompletions("zzz")).toBeNull();

		const uiCtx = createCtx({ hasUI: true });
		const headlessCtx = createCtx({ hasUI: false });

		await cmd.handler("", uiCtx);
		expect(uiCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("pi-memory journal: writer="), "info");

		expect(await handleMemoryCommand("entries", headlessCtx)).toBe("MEMORY.md has no active entries.");
		expect(await handleMemoryCommand("consolidate", headlessCtx)).toBe("No active MEMORY.md entries to consolidate.");
		expect(await handleMemoryCommand("sync", headlessCtx)).toContain("changed=none");
		expect(await handleMemoryCommand("unknown", uiCtx)).toBe(
			"Usage: /memory [status|entries|sync|consolidate|quarantine|promote <id>|refuse <id>]",
		);

		// Write one entry and test singular consolidate + entries
		await runTool(tools, "memory_write", { target: "long_term", content: "Entry alpha" });
		expect(await handleMemoryCommand("entries", headlessCtx)).toContain("Entry alpha");
		expect(await handleMemoryCommand("consolidate", headlessCtx)).toContain("1 MEMORY.md entry.");

		// Drop a peer journal with a comment-only block + second entry to exercise updated status & plural consolidate
		const peerOp = makeOp({
			opId: "peer-cmd-1",
			writerId: "peer-cmd",
			seq: 1,
			ts: Date.now() + 1000,
			entryId: "e-peer-cmd",
			content: "<!-- 2026-06-07 12:00:00 [abcd1234] -->",
		});
		writeFile("journal/peer-cmd.jsonl", `${JSON.stringify(peerOp)}\n`);
		expect(await handleMemoryCommand("status", headlessCtx)).toContain("materializer=updated");
		expect(await handleMemoryCommand("entries", headlessCtx)).toContain("[e-peer-cmd | source=agent]");
		expect(await handleMemoryCommand("consolidate", headlessCtx)).toContain("2 MEMORY.md entries.");

		const peerOp2 = makeOp({
			opId: "peer-cmd-2",
			writerId: "peer-cmd",
			seq: 2,
			ts: Date.now() + 2000,
			entryId: "e-peer-cmd-2",
			content: "Synced via /memory sync",
		});
		fs.appendFileSync(path.join(memory.dir, "journal/peer-cmd.jsonl"), `${JSON.stringify(peerOp2)}\n`, "utf-8");
		expect(await handleMemoryCommand("sync", headlessCtx)).toContain("changed=MEMORY.md");
	});

	test("memory_status reports writer ID, local ops, peer journals, skipped lines, and materializer state", async () => {
		stubQmd(() => ({ error: new Error("no qmd") }));
		await runTool(tools, "memory_write", { target: "long_term", content: "local fact" });

		const peerOp = makeOp({
			opId: "peer-status-1",
			writerId: "peer-status",
			seq: 1,
			ts: Date.now() + 1000,
			entryId: "e-status",
			content: "peer fact",
		});
		writeFile("journal/peer-status.jsonl", `${JSON.stringify(peerOp)}\n{malformed\n`);

		const status1 = await runTool(tools, "memory_status", {});
		expect(status1.text).toContain("## Journal & Materializer");
		expect(status1.text).toContain(`- Writer ID: ${getOrCreateWriterId(memory.dir)}`);
		expect(status1.text).toContain("- Local ops: 1");
		expect(status1.text).toContain("- Peer journals: 1");
		expect(status1.text).toContain("- Skipped malformed lines: 1");
		expect(status1.text).toContain("- Materializer: updated (1 files)");
		expect(status1.result.details.journal).toEqual({
			writerId: getOrCreateWriterId(memory.dir),
			localOpCount: 1,
			peerJournalCount: 1,
			skippedLines: 1,
		});
		expect(status1.result.details.materializer.status).toBe("updated");

		const status2 = await runTool(tools, "memory_status", {});
		expect(status2.text).toContain("- Materializer: synced");
		expect(status2.result.details.materializer.status).toBe("synced");
	});

	test("captures manually recreated SCRATCHPAD.md after an earlier clear/delete", () => {
		writeFile("SCRATCHPAD.md", "- [ ] initial item\n");
		syncAndMaterialize(memory.dir, "2026-06-07");
		expect(readFile("SCRATCHPAD.md")).toContain("initial item");

		// Delete SCRATCHPAD.md -> records empty scratchpad_set and omits SCRATCHPAD.md from manifest.
		fs.unlinkSync(path.join(memory.dir, "SCRATCHPAD.md"));
		syncAndMaterialize(memory.dir, "2026-06-07");
		expect(fs.existsSync(path.join(memory.dir, "SCRATCHPAD.md"))).toBe(false);

		// Manually recreate SCRATCHPAD.md in $EDITOR -> must be captured rather than wiped.
		writeFile("SCRATCHPAD.md", "- [ ] recreated item\n");
		syncAndMaterialize(memory.dir, "2026-06-07");
		expect(readFile("SCRATCHPAD.md")).toContain("recreated item");
	});

	test("memory_read with includeIds=true lists active long_term entry IDs for memory_consolidate and handles empty memory", async () => {
		expect(tools.memory_consolidate.description).toContain('memory_read({ target: "long_term", includeIds: true })');

		// Empty MEMORY.md falls through to the empty-file message.
		const emptyRead = await runTool(tools, "memory_read", { target: "long_term", includeIds: true });
		expect(emptyRead.text).toBe("MEMORY.md is empty or does not exist.");

		// Write two long-term entries, read them with includeIds: true, and consolidate using those IDs.
		const w1 = await runTool(tools, "memory_write", { target: "long_term", content: "Use Biome for formatting" });
		const w2 = await runTool(tools, "memory_write", { target: "long_term", content: "Use Biome for linting" });
		const id1 = w1.result.details.entryId as string;
		const id2 = w2.result.details.entryId as string;

		const readWithIds = await runTool(tools, "memory_read", { target: "long_term", includeIds: true });
		expect(readWithIds.text).toContain(`[entryId: ${id1} | source=agent]`);
		expect(readWithIds.text).toContain("Use Biome for formatting");
		expect(readWithIds.text).toContain(`[entryId: ${id2} | source=agent]`);
		expect(readWithIds.text).toContain("Use Biome for linting");
		expect(readWithIds.result.details.entryIds).toEqual([id1, id2]);

		const consolidated = await runTool(tools, "memory_consolidate", {
			supersededEntryIds: readWithIds.result.details.entryIds as string[],
			mergedEntries: ["#tooling [[biome]] Use Biome for both formatting and linting."],
		});
		expect(consolidated.result.isError).toBeUndefined();
		expect(consolidated.text).toContain("Consolidated 2 entries into 1 curated entry");

		const readAfter = await runTool(tools, "memory_read", { target: "long_term", includeIds: true });
		expect(readAfter.result.details.entryIds).toHaveLength(1);
		expect(readAfter.text).toContain("Use Biome for both formatting and linting.");
		expect(readAfter.text).not.toContain(id1);
		expect(readAfter.text).not.toContain(id2);
	});

	test("isMemoryJournalOp rejects path traversal and impossible calendar isoDate values", () => {
		const base = {
			version: 1,
			opId: "op-1",
			writerId: "writer-1",
			seq: 1,
			ts: 1_700_000_000_000,
			kind: "write_daily",
			content: "hello",
		};
		expect(isMemoryJournalOp({ ...base, isoDate: "2026-06-07" })).toBe(true);
		expect(isMemoryJournalOp({ ...base, isoDate: "../../outside" })).toBe(false);
		expect(isMemoryJournalOp({ ...base, isoDate: "2026-02-30" })).toBe(false);
		expect(isMemoryJournalOp({ ...base, isoDate: "2026-13-01" })).toBe(false);
	});
});

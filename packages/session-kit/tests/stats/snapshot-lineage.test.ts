import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	decodeShard,
	encodeShard,
	eventId,
	exportStats,
	importStats,
	loadCombined,
	type Manifest,
	type RetiredEvent,
	type Shard,
	type SnapshotEvent,
	validateShard,
	validateSnapshot,
} from "../../src/stats/snapshot.ts";
import { assistantLine } from "../fixtures/stats/fixtures.ts";
import { writeShard } from "../fixtures/stats.ts";

let root: string;
let agent: string;
let out: string;
let viewer: string;
beforeEach(({ onTestFinished }) => {
	root = makeTestTempDir("stats-lineage-", onTestFinished);
	agent = join(root, "agent");
	out = join(root, "out");
	viewer = join(root, "viewer");
	clock("2026-10-20");
});
afterEach(() => {
	vi.restoreAllMocks();
});

/** A UTC instant: snapshot months are UTC, so fixtures never depend on the host time zone. */
const utc = (day: string, minute = 0): number => Date.parse(`${day}T12:00:00Z`) + minute * 60_000;
function clock(day: string): void {
	vi.spyOn(Date, "now").mockReturnValue(utc(day));
}

interface Row {
	ms: number;
	model?: string;
	provider?: string;
	input?: number;
	output?: number;
	cost?: number;
}
/** A pi assistant entry from before entry IDs existed: no `id`, so only its tuple and position identify it. */
function legacy({ ms, model = "fixture", provider = "physical", input = 100, output = 10, cost = 0.01 }: Row): string {
	const row = JSON.parse(assistantLine({ ms, provider, model, input, output, cost }));
	delete row.id;
	return JSON.stringify(row);
}
/** One transcript with an explicit header id, so two files can share a session. */
function writeSession(
	file: string,
	id: string,
	lines: readonly string[],
	timestamp = "2026-10-05T11:00:00.000Z",
): void {
	const path = join(agent, "sessions", file);
	mkdirSync(dirname(path), { recursive: true });
	const header = JSON.stringify({ type: "session", version: 3, id, timestamp, cwd: "/x" });
	writeFileSync(path, `${[header, ...lines].join("\n")}\n`);
}
const transcript = (file: string, id: string, rows: readonly Row[]): void => writeSession(file, id, rows.map(legacy));
/** Five October calls; `revision` corrects the third call's output counter. */
const october = (revision = 0): Row[] =>
	Array.from({ length: 5 }, (_, i) => ({
		ms: utc("2026-10-05", i),
		input: 100 + i,
		output: i === 2 ? 10 + revision : 10,
	}));

/** Publish October while it is active, then seal it with a November export. */
async function seal(rows: readonly Row[] = october()): Promise<void> {
	transcript("a.jsonl", "a", rows);
	await exportStats(agent, out);
	clock("2026-11-02");
	await exportStats(agent, out);
}

function outbox(): { dir: string; manifest: Manifest } {
	const id = (JSON.parse(readFileSync(join(agent, "pi-session-kit", "machine.json"), "utf8")) as { machineId: string })
		.machineId;
	const dir = join(out, "machines", id);
	return { dir, manifest: JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest };
}
/** Every published shard of `month`, decoded. */
function shards(month = "2026-10"): Shard[] {
	const { dir, manifest } = outbox();
	return manifest.shards
		.filter((ref) => ref.month === month)
		.map((ref) => decodeShard(readFileSync(join(dir, ref.file)), manifest, ref.month));
}
const counted = (month = "2026-10"): SnapshotEvent[] => shards(month).flatMap((s) => s.events);
const retired = (month = "2026-10"): RetiredEvent[] => shards(month).flatMap((s) => s.retired ?? []);
/** Delete `file` and rebuild the stats cache, so its calls leave the scan (the cache otherwise keeps them). */
function forget(file: string): void {
	rmSync(join(agent, "sessions", file));
	rmSync(join(agent, "pi-session-kit", "stats-cache.json"));
}
/** One identified assistant entry (entry id kept), so dedup drops a legacy copy of the same call. */
const identifiedLine = ({ ms, model = "fixture", input = 100, output = 10, cost = 0.01 }: Row): string =>
	assistantLine({ ms, provider: "physical", model, input, output, cost });
const identified = (file: string, id: string, rows: readonly Row[]): void =>
	writeSession(file, id, rows.map(identifiedLine));
/** The October identified session the regeneration tests correct: one call with entry id `entry-1`. */
const writeIdentified = (output: number): void =>
	writeSession(
		"identified.jsonl",
		"i",
		[JSON.stringify({ ...JSON.parse(identifiedLine({ ms: utc("2026-10-07"), input: 3, output })), id: "entry-1" })],
		"2026-10-07T11:00:00.000Z",
	);
/**
 * Publish, then forget, a second transcript of session `a` whose `rows` an identified copy in session `c`
 * makes dedup drop: only the occupancy record remembers them.
 */
async function hiddenOccupant(file: string, rows: readonly Row[]): Promise<void> {
	identified("c.jsonl", "c", rows);
	transcript(file, "a", rows);
	await exportStats(agent, out);
	rmSync(join(agent, "sessions", "c.jsonl"));
	forget(file);
}
/** Rewrite the published shards of `month` (all by default) through `rewrite`, in place. */
function rewriteShards(rewrite: (shard: Shard) => Shard, month?: string): void {
	const { dir, manifest } = outbox();
	manifest.shards = manifest.shards.map((ref) =>
		month !== undefined && ref.month !== month
			? ref
			: writeShard(dir, rewrite(decodeShard(readFileSync(join(dir, ref.file)), manifest, ref.month))),
	);
	writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
}
/** Rewrite every published shard as a kit before occupancy records published it: no `occupancy`. */
const stripOccupancy = (): void => rewriteShards(({ occupancy: _, ...shard }) => shard);
/** Rewrite `month`'s published shards as a pre-lineage kit published them: version 3 rows, no origins. */
const stripLineage = (month = "2026-10"): void =>
	rewriteShards(
		(shard) => ({
			version: 3,
			machineId: shard.machineId,
			month: shard.month,
			events: shard.events.map(({ origin: _, ...e }) => e),
			sessions: shard.sessions,
			quota: shard.quota,
		}),
		month,
	);
/** What a viewer on another machine counts. */
async function viewed(): Promise<{ output: number; ms: number; model: string }[]> {
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	return (await loadCombined(viewer)).calls.map((c) => ({ output: c.output, ms: c.ms, model: c.model }));
}

describe("row lineage", () => {
	it("persists each legacy row's transcript origin and keeps identified-only shards at version 3", async () => {
		await seal();
		const [shard] = shards();
		expect(shard?.version).toBe(4);
		expect(shard?.events.map((e) => e.origin)).toEqual([0, 1, 2, 3, 4]);
		expect(shard?.retired).toEqual([]);
		// An identified pi session carries no lineage: its month stays byte-compatible version 3.
		const path = join(agent, "sessions", "identified.jsonl");
		writeFileSync(
			path,
			`${[
				JSON.stringify({ type: "session", version: 3, id: "i", timestamp: "2026-11-02T11:00:00.000Z", cwd: "/x" }),
				assistantLine({ ms: utc("2026-11-02", -30), provider: "physical", model: "fixture", input: 5 }),
			].join("\n")}\n`,
		);
		await exportStats(agent, out);
		expect(shards("2026-11").map((s) => s.version)).toEqual([3]);
	});

	it("retires each revised sealed row in place and counts only its successor, ten revisions deep", async () => {
		await seal();
		for (let revision = 1; revision <= 10; revision++) {
			transcript("a.jsonl", "a", october(revision));
			await exportStats(agent, out);
			// Every sealed row is still published: five counted, one retired per revision.
			expect(counted()).toHaveLength(5);
			expect(retired().map((e) => e.output)).toEqual(Array.from({ length: revision }, (_, i) => 10 + i));
			expect(retired().every((e) => e.reason === "revised")).toBe(true);
		}
		// Each retired row names the row that replaced it; the chain ends at the counted row.
		const byId = new Map(retired().map((e) => [e.id, e.successor]));
		const live = new Set(counted().map((e) => e.id));
		let id = retired().find((e) => e.output === 10)?.id as string;
		let hops = 0;
		while (!live.has(id)) {
			id = byId.get(id) as string;
			hops++;
		}
		expect(hops).toBe(10);
		expect(counted().find((e) => e.id === id)).toMatchObject({ output: 20, origin: 2 });
		expect((await viewed()).map((c) => c.output)).toEqual([10, 10, 20, 10, 10]);
	});

	it("keeps every row past the 32-shard cap, packing retired rows losslessly", async () => {
		await seal();
		for (let revision = 1; revision <= 34; revision++) {
			transcript("a.jsonl", "a", october(revision));
			await exportStats(agent, out);
		}
		expect(outbox().manifest.shards.filter((ref) => ref.month === "2026-10").length).toBeLessThanOrEqual(32);
		expect(counted()).toHaveLength(5);
		expect(retired()).toHaveLength(34);
		expect((await viewed()).map((c) => c.output)).toEqual([10, 10, 44, 10, 10]);
	});

	it("keeps retired rows when sealed deltas compact past the cap", async () => {
		await seal();
		const rows = october();
		for (let revision = 1; revision <= 40; revision++) {
			// A late call extends the session end (one more session row per delta) beside each correction.
			rows.push({ ms: utc("2026-10-06", revision), input: 1_000 + revision });
			rows[2] = { ...(rows[2] as Row), output: 10 + revision };
			transcript("a.jsonl", "a", rows);
			await exportStats(agent, out);
		}
		expect(outbox().manifest.shards.filter((ref) => ref.month === "2026-10").length).toBeLessThanOrEqual(32);
		expect(counted()).toHaveLength(45);
		expect(retired()).toHaveLength(40);
		expect(await viewed()).toHaveLength(45);
	});

	it("leaves a retired row retired when the scan reproduces it", async () => {
		await seal();
		transcript("a.jsonl", "a", october(1));
		await exportStats(agent, out);
		transcript("a.jsonl", "a", october(0));
		await exportStats(agent, out);
		// The reproduced row is already published (retired); its successor stays the counted one.
		expect(
			counted()
				.map((e) => e.output)
				.sort((a, b) => a - b),
		).toEqual([10, 10, 10, 10, 11]);
		expect(retired().map((e) => e.output)).toEqual([10]);
		expect((await viewed()).map((c) => c.output)).toEqual([10, 10, 11, 10, 10]);
	});

	it.each([
		["another model", october(1).map((r, i) => (i === 2 ? { ...r, model: "other" } : r)), 6],
		["another month", october(1).map((r, i) => (i === 2 ? { ...r, ms: utc("2026-09-30") } : r)), 6],
		// The first call left the transcript: every later origin shifted onto a row published elsewhere.
		["shifted origins", october().slice(1), 5],
		// A call inserted mid-transcript: every later sealed row is still scanned, one origin further on.
		[
			"an inserted call",
			[...october().slice(0, 2), { ms: utc("2026-10-05", 30), input: 999 }, ...october().slice(2)],
			6,
		],
		// The last call was trimmed and the resumed session's next call reuses its origin in November.
		["trimmed then resumed", [...october().slice(0, 4), { ms: utc("2026-11-01") }], 6],
	])("keeps a sealed row counted when its lineage cannot be established: %s", async (_, rows, calls) => {
		await seal();
		transcript("a.jsonl", "a", rows);
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
		expect(await viewed()).toHaveLength(calls);
	});

	it("publishes no origin for a position two transcripts of one session share, so nothing retires", async () => {
		transcript("b.jsonl", "a", [{ ms: utc("2026-10-06"), input: 7 }]);
		await seal();
		expect(counted().map((e) => e.origin)).toEqual([null, 1, 2, 3, 4, null]);
		transcript(
			"a.jsonl",
			"a",
			october(1).map((r, i) => (i === 0 ? { ...r, output: 99 } : r)),
		);
		await exportStats(agent, out);
		// Unknown prior origins could occupy either position, so both corrections append.
		expect(retired()).toEqual([]);
		expect(await viewed()).toHaveLength(8);
	});

	it("retires nothing when another transcript with the same session id replaces a sealed one", async () => {
		await seal();
		forget("a.jsonl");
		// Distinct calls of the same model at the same origins: no row of the sealed transcript is left to anchor it.
		transcript(
			"b.jsonl",
			"a",
			october().map((r) => ({ ...r, input: (r.input ?? 0) + 100 })),
		);
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
		expect(await viewed()).toHaveLength(10);
	});

	it("retires nothing when only a fork copy in another session still holds the replaced transcript's rows", async () => {
		await seal();
		// A legacy fork copy: the same rows (same ids) under session f, at the same positions.
		transcript("fork.jsonl", "f", october().slice(0, 2));
		forget("a.jsonl");
		transcript(
			"b.jsonl",
			"a",
			october().map((r) => ({ ...r, input: (r.input ?? 0) + 100 })),
		);
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
	});

	it("keeps every row counted when a correction touches every sealed row of a session (no anchor)", async () => {
		await seal();
		transcript(
			"a.jsonl",
			"a",
			october().map((r) => ({ ...r, output: 11 })),
		);
		await exportStats(agent, out);
		// Over-count, never a deletion: both copies of each call stay counted, as before lineage.
		expect(retired()).toEqual([]);
		expect(await viewed()).toHaveLength(10);
	});

	it("anchors a sealed correction on a previously published active-month row", async () => {
		const rows = [{ ms: utc("2026-10-05") }, { ms: utc("2026-11-02"), input: 200 }];
		transcript("a.jsonl", "a", rows);
		clock("2026-11-02");
		await exportStats(agent, out);
		transcript("a.jsonl", "a", [{ ...rows[0], output: 11 } as Row, rows[1] as Row]);
		await exportStats(agent, out);
		expect(retired().map((row) => row.output)).toEqual([10]);
		expect((await viewed()).map((row) => row.output)).toEqual([11, 10]);
	});

	it("does not anchor on a previously published future-month row", async () => {
		const sealed = { ms: utc("2026-10-05") };
		const future = { ms: utc("2026-12-02"), input: 200 };
		transcript("a.jsonl", "a", [sealed, future]);
		clock("2026-11-02");
		await exportStats(agent, out);
		transcript("a.jsonl", "a", [{ ...sealed, output: 11 }, future]);
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
		expect(counted().map((row) => row.output)).toEqual([10, 11]);
		expect((await viewed()).filter((row) => row.ms === sealed.ms).map((row) => row.output)).toEqual([10, 11]);
	});

	// Occupancy evidence, by source. A retirement needs the previous generation to record the anchor and the lost
	// row as sole live occupants of their positions, and no position of the session to record a second one:
	// - published counted row of another session: its own positions, no conflict (retires)
	// - recorded occupant a cross-session dedup discarded, even after it left the scan (vetoes)
	// - recorded occupant at another position of the same session (vetoes the session)
	// - published row whose generation never recorded occupancy (vetoes: no proof)
	// - unpublished candidate: a second row at the successor's position, in the correcting scan (vetoes)
	// - retired rows: superseded occupants, so a later revision retires again (retires; see the ten-deep chain)
	it.each([
		{
			name: "another session's copy of a published row",
			setup: () => transcript("c.jsonl", "c", october().slice(0, 1)),
			retires: true,
		},
		{
			name: "a dedup-discarded occupant at the lost position, gone from the scan",
			setup: () =>
				hiddenOccupant(
					"b.jsonl",
					october().map((r, i) => (i === 2 ? { ...r, input: 777 } : r)),
				),
			retires: false,
		},
		{
			name: "a dedup-discarded occupant at another position of the session",
			setup: () =>
				hiddenOccupant(
					"b.jsonl",
					october().map((r, i) => (i === 4 ? { ...r, input: 777 } : r)),
				),
			retires: false,
		},
		{ name: "no recorded occupancy", setup: () => stripOccupancy(), retires: false },
	])("$name", async ({ setup, retires }) => {
		await seal();
		await setup();
		transcript("a.jsonl", "a", october(1));
		await exportStats(agent, out);
		expect(retired().length).toBe(retires ? 1 : 0);
	});

	it("preserves a retired fingerprint as a conflicting occupant of another session", async () => {
		const a = october();
		const b = a.map((row) => ({ ...row, input: (row.input ?? 0) + 1000 }));
		transcript("a.jsonl", "a", a);
		transcript("b.jsonl", "b", b);
		await exportStats(agent, out);
		clock("2026-11-02");
		await exportStats(agent, out);
		transcript("a.jsonl", "a", october(1));
		await exportStats(agent, out);
		const retiredA = retired()[0];
		const rowB = counted().find((row) => row.input === 1102);
		if (!retiredA || !rowB) throw new Error("Fixture rows missing");
		rewriteShards(
			(shard) => ({
				...shard,
				occupancy: [...(shard.occupancy ?? []), { sessionId: rowB.sessionId, origin: 2, id: retiredA.id }],
			}),
			"2026-10",
		);
		transcript(
			"b.jsonl",
			"b",
			b.map((row, i) => (i === 2 ? { ...row, output: 12 } : row)),
		);
		await exportStats(agent, out);
		expect(retired()).toHaveLength(1);
	});

	it("keeps a revised row counted when a second transcript of its session shares the position", async () => {
		await seal();
		transcript(
			"b.jsonl",
			"a",
			october()
				.map((r) => ({ ...r, input: (r.input ?? 0) + 500 }))
				.slice(0, 3),
		);
		transcript("a.jsonl", "a", october(1));
		await exportStats(agent, out);
		// The scan publishes no origin for a shared position (`flatten`), so no successor exists.
		expect(retired()).toEqual([]);
	});

	it("records no occupancy for a session whose every legacy row a fork copy shadows", async () => {
		await seal();
		transcript("f.jsonl", "f", october());
		await exportStats(agent, out);
		// Dedup keeps the original rows and drops the copy whole: nothing could ever anchor or replace under `f`.
		expect(new Set(shards().flatMap((s) => (s.occupancy ?? []).map((o) => o.sessionId))).size).toBe(1);
	});

	it("records occupants of a session whose rows dedup discards whole once it has published legacy rows", async () => {
		const lost = { ms: utc("2026-10-05") };
		const kept = { ms: utc("2026-10-05", 1), input: 300 };
		const hidden = { ms: utc("2026-11-02"), input: 200 };
		// G1: a publishes sealed L at a:0 and R at a:1.
		transcript("a.jsonl", "a", [lost, kept]);
		clock("2026-11-02");
		await exportStats(agent, out);
		// G2: identified copies in c shadow both rows of a, so none of a's rows is counted.
		identified("c.jsonl", "c", [hidden, kept]);
		transcript("a.jsonl", "a", [hidden, kept]);
		await exportStats(agent, out);
		// G3: c is gone and the hidden call leaves a:0 for an October-dated one.
		rmSync(join(agent, "sessions", "c.jsonl"));
		transcript("a.jsonl", "a", [{ ...hidden, ms: utc("2026-10-06") }, kept]);
		rmSync(join(agent, "pi-session-kit", "stats-cache.json"));
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
	});

	it("refuses a lost position hidden by an identified copy in another session", async () => {
		const sealed = { ms: utc("2026-10-05") };
		const hidden = { ms: utc("2026-11-02"), input: 200 };
		const anchor = { ms: utc("2026-11-02", 1), input: 300 };
		transcript("a.jsonl", "a", [sealed, anchor]);
		clock("2026-11-02");
		await exportStats(agent, out);
		// Dedup drops a's legacy copy of the call: only c's identified row is scanned, so a:0 looks empty.
		identified("c.jsonl", "c", [hidden]);
		transcript("a.jsonl", "a", [hidden, anchor]);
		await exportStats(agent, out);
		transcript("a.jsonl", "a", [{ ...hidden, ms: utc("2026-10-06") }, anchor]);
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
		expect(counted().map((row) => row.input)).toEqual([100, 200]);
	});

	it("refuses a lost position whose prior occupant was discarded by cross-session dedup", async () => {
		const original = { ms: utc("2026-10-05"), input: 100 };
		await seal([original]);
		forget("a.jsonl");
		const hidden = { ms: utc("2026-11-02"), input: 200 };
		const anchor = { ms: utc("2026-11-02", 1), input: 300 };
		transcript("0.jsonl", "c", [hidden]);
		transcript("b.jsonl", "a", [hidden, anchor]);
		await exportStats(agent, out);
		transcript("b.jsonl", "a", [{ ...hidden, ms: utc("2026-10-06") }, anchor]);
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
	});

	it("records every observed row once per position, and carries a previous active month's occupants forward", async () => {
		const sealed = { ms: utc("2026-10-05") };
		const hidden = { ms: utc("2026-11-02"), input: 200 };
		const anchor = { ms: utc("2026-11-02", 1), input: 300 };
		clock("2026-11-02");
		identified("c.jsonl", "c", [hidden]);
		// Two transcripts of one session repeat the same rows: each position records its row once.
		transcript("a.jsonl", "a", [hidden, anchor]);
		transcript("b.jsonl", "a", [hidden, anchor]);
		await exportStats(agent, out);
		const november = (): string[] => shards("2026-11").flatMap((s) => (s.occupancy ?? []).map((o) => `${o.origin}`));
		expect(november().sort()).toEqual(["0", "1"]);
		// The hidden call leaves the scan, but November is rebuilt with its record kept.
		rmSync(join(agent, "sessions", "b.jsonl"));
		rmSync(join(agent, "sessions", "c.jsonl"));
		transcript("a.jsonl", "a", [anchor]);
		rmSync(join(agent, "pi-session-kit", "stats-cache.json"));
		await exportStats(agent, out);
		expect(november().sort()).toEqual(["0", "0", "1"]);
		// With no November row at all, the record still has a shard of its own.
		transcript("a.jsonl", "a", [sealed]);
		rmSync(join(agent, "pi-session-kit", "stats-cache.json"));
		await exportStats(agent, out);
		expect(shards("2026-11").flatMap((s) => [s.events.length, s.occupancy?.length])).toEqual([0, 3]);
	});

	it("refuses a conflicting active anchor", async () => {
		const original = [
			{ ms: utc("2026-10-05"), input: 100 },
			{ ms: utc("2026-10-05", 1), input: 101 },
		];
		await seal(original);
		forget("a.jsonl");
		const anchor = { ms: utc("2026-11-02"), input: 200 };
		transcript("b.jsonl", "a", [anchor]);
		await exportStats(agent, out);
		transcript("b.jsonl", "a", [anchor, { ms: utc("2026-10-05", 2), input: 201 }]);
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
	});

	it("refuses an active anchor conflicting with a sealed row after fingerprint deduplication", async () => {
		const original = { ms: utc("2026-10-05"), input: 100 };
		const conflicting = { ms: utc("2026-10-05", 1), input: 101 };
		const duplicate = { ms: utc("2026-10-05", 2), input: 300 };
		transcript("c.jsonl", "c", [duplicate]);
		await seal([original, conflicting]);
		forget("a.jsonl");
		const anchor = { ms: utc("2026-11-02"), input: 200 };
		transcript("b.jsonl", "a", [duplicate, anchor]);
		await exportStats(agent, out);
		transcript("b.jsonl", "a", [{ ...duplicate, input: 301 }, anchor]);
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
	});

	it.each([
		{ name: "same month", published: "2026-11-02", occupant: "2026-11-02", final: "2026-11-02" },
		{ name: "rollover", published: "2026-11-02", occupant: "2026-11-02", final: "2026-12-02" },
		{ name: "late rollover", published: "2026-12-02", occupant: "2026-12-02", final: "2027-01-02" },
		{ name: "future occupant", published: "2026-11-02", occupant: "2026-12-02", final: "2026-11-02" },
	])("refuses origin reuse: $name", async ({ published, occupant, final }) => {
		const sealed = { ms: utc("2026-10-05") };
		const active = { ms: utc(occupant), input: 200 };
		const anchor = { ms: utc(published, 1), input: 300 };
		transcript("a.jsonl", "a", [sealed]);
		clock(published);
		await exportStats(agent, out);
		forget("a.jsonl");
		transcript("b.jsonl", "a", [active, anchor]);
		await exportStats(agent, out);
		transcript("b.jsonl", "a", [{ ...active, ms: utc("2026-10-06") }, anchor]);
		clock(final);
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
		expect(counted().map((row) => row.input)).toEqual([100, 200]);
	});

	it("refuses origin reuse after the conflicting occupant is sealed", async () => {
		const original = { ms: utc("2026-10-05") };
		const occupant = { ms: utc("2026-11-02"), input: 200 };
		const anchor = { ms: utc("2026-11-02", 1), input: 300 };
		transcript("a.jsonl", "a", [original]);
		clock("2026-11-02");
		await exportStats(agent, out);
		forget("a.jsonl");
		transcript("b.jsonl", "a", [occupant, anchor]);
		await exportStats(agent, out);
		clock("2026-12-02");
		await exportStats(agent, out);
		transcript("b.jsonl", "a", [{ ...occupant, ms: utc("2026-10-06") }, anchor]);
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
		expect(counted().map((row) => row.input)).toEqual([100, 200]);
	});

	it("refuses active origin reuse even with a previously sealed anchor", async () => {
		const sealed = { ms: utc("2026-10-05") };
		const anchor = { ms: utc("2026-10-05", 1), input: 300 };
		const active = { ms: utc("2026-11-02"), input: 200 };
		transcript("a.jsonl", "a", [sealed, anchor]);
		clock("2026-11-02");
		await exportStats(agent, out);
		forget("a.jsonl");
		transcript("b.jsonl", "a", [active, anchor]);
		await exportStats(agent, out);
		transcript("b.jsonl", "a", [{ ...active, ms: utc("2026-10-06") }, anchor]);
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
		expect(counted().map((row) => row.input)).toEqual([100, 300, 200]);
	});

	it("refuses a previously future anchor after a skipped month", async () => {
		const sealed = { ms: utc("2026-10-05") };
		const future = { ms: utc("2026-12-02"), input: 200 };
		transcript("a.jsonl", "a", [sealed, future]);
		clock("2026-11-02");
		await exportStats(agent, out);
		transcript("a.jsonl", "a", [{ ...sealed, output: 11 }, future]);
		clock("2027-01-02");
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
		expect(counted().map((row) => row.output)).toEqual([10, 11]);
	});

	it("refuses an active anchor with an unknown prior origin", async () => {
		const sealed = { ms: utc("2026-10-05") };
		const active = { ms: utc("2026-11-02"), input: 200 };
		const anchor = { ms: utc("2026-11-02", 1), input: 300 };
		transcript("a.jsonl", "a", [sealed]);
		clock("2026-11-02");
		await exportStats(agent, out);
		forget("a.jsonl");
		transcript("b.jsonl", "a", [active, anchor]);
		transcript("c.jsonl", "a", [{ ms: utc("2026-11-02", 2), input: 400 }]);
		await exportStats(agent, out);
		forget("c.jsonl");
		transcript("b.jsonl", "a", [{ ...active, ms: utc("2026-10-06") }, anchor]);
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
		expect(counted().map((row) => row.input)).toEqual([100, 200]);
	});

	it("anchors a sealed correction on the previous active month across rollover", async () => {
		const sealed = { ms: utc("2026-10-05") };
		const active = { ms: utc("2026-11-02"), input: 200 };
		transcript("a.jsonl", "a", [sealed, active]);
		clock("2026-11-02");
		await exportStats(agent, out);
		transcript("a.jsonl", "a", [{ ...sealed, output: 11 }, active]);
		clock("2026-12-02");
		await exportStats(agent, out);
		expect(retired().map((row) => row.output)).toEqual([10]);
		expect((await viewed()).map((row) => row.output)).toEqual([11, 10]);
	});

	it("does not anchor on a changed active-month row", async () => {
		const sealed = { ms: utc("2026-10-05") };
		const active = { ms: utc("2026-11-02"), input: 200 };
		transcript("a.jsonl", "a", [sealed, active]);
		clock("2026-11-02");
		await exportStats(agent, out);
		transcript("a.jsonl", "a", [
			{ ...sealed, output: 11 },
			{ ...active, output: 11 },
		]);
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
		expect((await viewed()).map((row) => row.output)).toEqual([10, 11, 11]);
	});

	it("keeps a single-call session's sealed row counted beside its correction (no anchor)", async () => {
		await seal([{ ms: utc("2026-10-05") }]);
		transcript("a.jsonl", "a", [{ ms: utc("2026-10-05"), output: 11 }]);
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
		expect((await viewed()).map((c) => c.output)).toEqual([10, 11]);
	});

	it("retires no row when two lost rows name one successor", async () => {
		await seal();
		forget("a.jsonl");
		const b = october().map((r) => ({ ...r, input: (r.input ?? 0) + 100 }));
		transcript("b.jsonl", "a", b);
		await exportStats(agent, out);
		// Correct the third call of b: its sealed row and a's at origin 2 both lost, both naming the new row.
		transcript(
			"b.jsonl",
			"a",
			b.map((r, i) => (i === 2 ? { ...r, output: 99 } : r)),
		);
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
		expect(await viewed()).toHaveLength(11);
	});

	it("keeps a sealed row's published session and cost when the scan holds its fingerprint", async () => {
		await seal();
		const published = counted();
		// Session id and cost are not part of the fingerprint: the scanned rows match the sealed ones.
		transcript(
			"a.jsonl",
			"renamed",
			october().map((r) => ({ ...r, cost: 0.5 })),
		);
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
		expect(counted()).toEqual(published);
	});

	it("backfills only after a previous export records the unique origin", async () => {
		await seal();
		stripLineage();
		await exportStats(agent, out);
		expect(counted().map((e) => e.origin)).toEqual([undefined, undefined, undefined, undefined, undefined]);
		await exportStats(agent, out);
		expect(counted().map((e) => e.origin)).toEqual([0, 1, 2, 3, 4]);
		transcript("a.jsonl", "a", october(1));
		await exportStats(agent, out);
		expect(retired()).toHaveLength(1);
	});

	it.each([
		["month", { ms: utc("2026-09-30") }],
		["provider", { provider: "other" }],
		["model", { model: "other" }],
	])("keeps a backfilled row with a successor in a different %s", async (_, change) => {
		await seal();
		stripLineage();
		await exportStats(agent, out);
		await exportStats(agent, out);
		transcript(
			"a.jsonl",
			"a",
			october().map((row, i) => (i === 2 ? { ...row, ...change } : row)),
		);
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
		expect(await viewed()).toHaveLength(6);
	});

	it("does not backfill a lineage-era row published with an ambiguous origin", async () => {
		await seal();
		rewriteShards(
			(shard) => ({
				...shard,
				events: shard.events.map((event) => (event.input === 100 ? { ...event, origin: null } : event)),
			}),
			"2026-10",
		);
		await exportStats(agent, out);
		expect(counted().find((event) => event.input === 100)?.origin).toBeNull();
	});

	it("does not backfill a fingerprint previously recorded at multiple origins", async () => {
		const [duplicate, unique] = october() as [Row, Row, ...Row[]];
		await seal([duplicate, duplicate, unique]);
		stripLineage();
		await exportStats(agent, out);
		transcript("a.jsonl", "a", [duplicate, unique]);
		await exportStats(agent, out);
		expect(counted().find((event) => event.input === duplicate.input)?.origin ?? null).toBeNull();
	});

	it("does not backfill a position with a previously recorded competing occupant", async () => {
		await seal();
		stripLineage();
		await hiddenOccupant("b.jsonl", [{ ms: utc("2026-10-06"), input: 777 }]);
		await exportStats(agent, out);
		expect(counted().find((event) => event.input === 100)?.origin ?? null).toBeNull();
	});

	it("does not backfill a changed row or an ambiguous scanned position", async () => {
		await seal();
		stripLineage();
		await exportStats(agent, out);
		transcript("b.jsonl", "a", [{ ms: utc("2026-10-06"), input: 777 }]);
		transcript("a.jsonl", "a", october(1));
		await exportStats(agent, out);
		expect(counted().find((event) => event.input === 100)?.origin).toBeNull();
		expect(counted().find((event) => event.input === 102 && event.output === 10)?.origin).toBeNull();
		expect(retired()).toEqual([]);
	});

	it("leaves rows published before lineage counted beside a correction", async () => {
		await seal();
		stripLineage();
		transcript("a.jsonl", "a", october(1));
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
		expect((await viewed()).map((c) => c.output)).toEqual([10, 10, 10, 11, 10, 10]);
	});

	it("publishes no origin for a fingerprint shared by two positions before dedup", async () => {
		const [duplicate, unique] = october() as [Row, Row, ...Row[]];
		const rows = [duplicate, duplicate, unique];
		await seal(rows);
		expect(counted().map((e) => e.origin)).toEqual([null, 2]);
		stripLineage();
		const before = outbox().manifest.shards;
		await exportStats(agent, out);
		// Rows are unchanged; the export only records their occupancy in one more delta shard.
		expect(outbox().manifest.shards.slice(0, before.length)).toEqual(before);
		expect(counted().map((e) => e.origin)).toEqual([undefined, undefined]);
	});

	it("does not use a pre-lineage match to retire rows from another transcript reusing the session id", async () => {
		const x = { ms: utc("2026-09-05"), input: 1 };
		const q = { ms: utc("2026-10-05"), input: 2 };
		const r = { ms: utc("2026-10-05", 1), input: 3 };
		const n = { ...r, input: 4 };
		transcript("x.jsonl", "a", [x]);
		await exportStats(agent, out);
		stripLineage("2026-09");
		forget("x.jsonl");
		await seal([q, r]);
		forget("a.jsonl");
		transcript("x.jsonl", "a", [x, n]);
		for (let pass = 0; pass < 2; pass++) {
			await exportStats(agent, out);
			expect(retired()).toEqual([]);
			expect(
				counted()
					.map((e) => e.input)
					.sort(),
			).toEqual([2, 3, 4]);
		}
	});

	it("carries rows published without an occupancy record through a regenerated month", async () => {
		writeIdentified(1);
		await seal();
		stripOccupancy();
		// The legacy rows leave the scan, so only the regeneration's carry shard still holds them.
		forget("a.jsonl");
		writeIdentified(2);
		await exportStats(agent, out);
		expect(retired()).toEqual([]);
		expect(counted().filter((e) => typeof e.origin === "number")).toHaveLength(5);
		expect(shards().flatMap((s) => s.occupancy ?? [])).toEqual([]);
	});

	it("carries retired rows through a month an identified correction regenerates", async () => {
		writeIdentified(1);
		await seal();
		transcript("a.jsonl", "a", october(1));
		await exportStats(agent, out);
		// Correct the identified call and the legacy call again in one export: October is regenerated.
		writeIdentified(2);
		transcript("a.jsonl", "a", october(2));
		await exportStats(agent, out);
		expect(
			retired()
				.map((e) => e.output)
				.sort((a, b) => a - b),
		).toEqual([10, 11]);
		expect((await viewed()).map((c) => c.output).sort((a, b) => a - b)).toEqual([2, 10, 10, 10, 10, 12]);
	});
});

const MACHINE = "6f1c2a43-8a8f-4a7e-9f43-0d4f3c8a1b2e";
const manifest: Manifest = { version: 3, machineId: MACHINE, label: "m", exportedAt: 1, lastGoodAt: {}, shards: [] };
const SESSION = "a".repeat(64);
function legacyEvent(extra: Partial<SnapshotEvent> = {}): SnapshotEvent {
	const e = {
		harness: "pi" as const,
		entryId: null,
		sessionId: SESSION,
		ms: utc("2026-10-05"),
		provider: "physical",
		model: "fixture",
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		...extra,
	};
	return { id: eventId(e), ...e };
}
const lineageShard = (events: SnapshotEvent[], retiredRows: RetiredEvent[] = []): Shard => ({
	version: 4,
	machineId: MACHINE,
	month: "2026-10",
	events,
	sessions: [{ id: SESSION, startMs: utc("2026-10-05"), endMs: utc("2026-10-05"), child: false }],
	quota: [],
	retired: retiredRows,
});
const retire = (e: SnapshotEvent, successor: string, extra: Partial<RetiredEvent> = {}): RetiredEvent => {
	const { origin: _, ...rest } = e;
	return { ...rest, successor, reason: "revised", ...extra };
};

describe("lineage validation", () => {
	const live = legacyEvent({ output: 2, origin: 0 });
	const old = legacyEvent({ output: 1 });

	it("round-trips a lineage shard through its compact wire form", () => {
		const shard = lineageShard([live], [retire(old, live.id)]);
		expect(validateShard(shard, manifest, "2026-10")).toBe(shard);
		expect(decodeShard(encodeShard(shard), manifest, "2026-10")).toEqual(shard);
	});

	it("round-trips an occupancy record, alone or beside retired rows", () => {
		const occupancy = [
			{ sessionId: SESSION, origin: 1, id: old.id },
			{ sessionId: SESSION, origin: 0, id: live.id },
		];
		for (const shard of [
			{ ...lineageShard([], []), occupancy },
			{ ...lineageShard([live], [retire(old, live.id)]), occupancy },
		]) {
			expect(validateShard(shard, manifest, "2026-10")).toBe(shard);
			const decoded = decodeShard(encodeShard(shard), manifest, "2026-10");
			expect(decoded.occupancy).toEqual([occupancy[1], occupancy[0]]);
		}
	});

	it.each([
		["a malformed session", { sessionId: "nope", origin: 0, id: old.id }],
		["a negative origin", { sessionId: SESSION, origin: -1, id: old.id }],
		["a malformed row id", { sessionId: SESSION, origin: 0, id: "nope" }],
		["an extra field", { sessionId: SESSION, origin: 0, id: old.id, extra: 1 }],
	])("rejects an occupant with %s", (_, occupant) => {
		const shard = { ...lineageShard([live]), occupancy: [occupant] } as unknown as Shard;
		expect(() => validateShard(shard, manifest, "2026-10")).toThrow();
	});

	it("rejects a repeated occupant and occupancy outside a lineage shard", () => {
		const occupant = { sessionId: SESSION, origin: 0, id: old.id };
		expect(() =>
			validateShard({ ...lineageShard([live]), occupancy: [occupant, occupant] }, manifest, "2026-10"),
		).toThrow("Invalid occupant");
		expect(() =>
			validateShard({ ...lineageShard([]), version: 3, occupancy: [occupant] }, manifest, "2026-10"),
		).toThrow("Unexpected snapshot fields");
	});

	it.each([
		["an occupant row of the wrong length", (o: unknown[][]) => [[...(o[0] as unknown[]), 0]], "Invalid compact row"],
		[
			"a non-count origin",
			(o: unknown[][]) => [[(o[0] as unknown[])[0], "0", (o[0] as unknown[])[2]]],
			"Invalid occupant",
		],
	])("rejects a wire shard with %s", (_, tamper, message) => {
		const bytes = encodeShard({ ...lineageShard([live]), occupancy: [{ sessionId: SESSION, origin: 0, id: old.id }] });
		const wire = JSON.parse(gunzipSync(bytes).toString("utf8")) as { o: unknown[][] };
		wire.o = tamper(wire.o) as unknown[][];
		expect(() => decodeShard(gzipSync(JSON.stringify(wire)), manifest, "2026-10")).toThrow(message);
	});

	it.each([
		[
			"an origin on an identified row",
			[legacyEvent({ entryId: "b".repeat(24), origin: 0 })],
			[],
			"Invalid event origin",
		],
		["a negative origin", [legacyEvent({ origin: -1 })], [], "Invalid event origin"],
		["no lineage at all", [legacyEvent({ origin: null })], [], "Lineage shard without lineage"],
		["a retired row that is also counted", [live], [retire(live, old.id)], "Invalid retired event"],
		["a self-successor", [live], [retire(old, old.id)], "Invalid retired event"],
		["another reason", [live], [retire(old, live.id, { reason: "x" as never })], "Invalid retired event"],
		["a malformed successor", [live], [retire(old, "nope")], "Invalid retired event"],
		[
			"a retired identified row",
			[live],
			[retire(legacyEvent({ entryId: "b".repeat(24), output: 3 }), live.id)],
			"Invalid retired event",
		],
		["a duplicate event", [live, live], [], "Invalid snapshot event"],
	])("rejects %s", (_, events, retiredRows, message) => {
		expect(() => validateShard(lineageShard(events, retiredRows), manifest, "2026-10")).toThrow(message);
	});

	it("rejects a lineage shard whose retired table is missing", () => {
		expect(() =>
			validateShard({ ...lineageShard([live]), retired: undefined } as unknown as Shard, manifest, "2026-10"),
		).toThrow("Invalid shard header");
	});

	it.each([
		[
			"a successor that is not published",
			[lineageShard([live], [retire(old, legacyEvent({ output: 9 }).id)])],
			"Invalid row lineage",
		],
		[
			"a retired row counted in another shard",
			[lineageShard([live], [retire(old, live.id)]), lineageShard([old])],
			"Invalid row lineage",
		],
		[
			"a row retired twice",
			[
				lineageShard([live], [retire(old, live.id)]),
				lineageShard([legacyEvent({ output: 5, origin: 1 })], [retire(old, live.id)]),
			],
			"Duplicate retired identity",
		],
		[
			"two retired rows naming one successor",
			[lineageShard([live], [retire(old, live.id), retire(legacyEvent({ output: 7 }), live.id)])],
			"Invalid row lineage",
		],
	])("rejects a machine with %s", (_, shardList, message) => {
		expect(() => validateSnapshot({ manifest, shards: shardList })).toThrow(message);
	});

	it("accepts a retired row whose successor was retired in turn", () => {
		const middle = legacyEvent({ output: 3 });
		const shard = lineageShard([live], [retire(old, middle.id), retire(middle, live.id)]);
		expect(() => validateSnapshot({ manifest, shards: [shard] })).not.toThrow();
	});

	it.each([
		["an unknown reason code", (x: unknown[][]) => [[...(x[0] as unknown[]).slice(0, 11), 2]], "Invalid retired row"],
		["a non-array retired table", () => 0, "Invalid compact shard"],
	])("rejects a wire shard with %s", (_, tamper, message) => {
		const bytes = encodeShard(lineageShard([live], [retire(old, live.id)]));
		const wire = JSON.parse(gunzipSync(bytes).toString("utf8")) as { x: unknown[][] };
		wire.x = tamper(wire.x) as unknown[][];
		expect(() => decodeShard(gzipSync(JSON.stringify(wire)), manifest, "2026-10")).toThrow(message);
	});
});

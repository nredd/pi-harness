import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { inspect } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	decodeShard,
	ExportRefusal,
	encodeShard,
	eventId,
	exportStats,
	importStats,
	loadCombined,
	type Manifest,
	readGlobal,
	type Shard,
	type SnapshotQuota,
} from "../../src/stats/snapshot.ts";
import { assistantLine, outboxStatePath, sessionFile } from "../fixtures/stats/fixtures.ts";
import { CANARY, claudeRow, writeLines } from "../fixtures/stats/harness/fixtures.ts";
import { seedHarnessHome } from "../fixtures/stats/harness/home.ts";

vi.mock("node:fs/promises", async (original) => {
	const actual = await original<typeof import("node:fs/promises")>();
	return {
		...actual,
		lstat: vi.fn(actual.lstat),
		mkdir: vi.fn(actual.mkdir),
		unlink: vi.fn(actual.unlink),
		rename: vi.fn(actual.rename),
		readdir: vi.fn(actual.readdir),
		readFile: vi.fn(actual.readFile),
		rmdir: vi.fn(actual.rmdir),
		writeFile: vi.fn(actual.writeFile),
	};
});
/** A UTC instant. Snapshot months are UTC, so fixtures and the pinned clock must not depend on the host time zone. */
const utc = (day: string, hour = 12): number => Date.parse(`${day}T${String(hour).padStart(2, "0")}:00:00Z`);
let root: string;
let agent: string;
let out: string;
let viewer: string;
beforeEach(({ onTestFinished }) => {
	root = makeTestTempDir("stats-revisions-", onTestFinished);
	agent = join(root, "agent");
	out = join(root, "out");
	viewer = join(root, "viewer");
	vi.spyOn(Date, "now").mockReturnValue(utc("2026-11-02"));
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.mocked(lstat).mockRestore();
	vi.mocked(mkdir).mockRestore();
	vi.mocked(unlink).mockRestore();
	vi.mocked(rename).mockRestore();
	vi.mocked(readdir).mockRestore();
	vi.mocked(readFile).mockRestore();
	vi.mocked(rmdir).mockRestore();
	vi.mocked(writeFile).mockRestore();
});
const manifest = (path: string): Manifest => JSON.parse(readFileSync(join(path, "manifest.json"), "utf8")) as Manifest;

it.each(["2026-10-31T23:58:00Z", "2026-11-01T00:00:01Z"])(
	"replaces a streaming call sealed before its final counters at %s",
	async (finalTime) => {
		const home = join(root, "home");
		const roots = seedHarnessHome(home);
		const path = join(roots.claude, "projects", `-Users-${CANARY}-work`, "sess-A.jsonl");
		const options = { harnesses: ["claude"] as const, roots, home, env: {} };
		const clock = vi.spyOn(Date, "now").mockReturnValue(utc("2026-10-31", 23));
		writeLines(path, [
			claudeRow({
				id: "stream",
				requestId: "request",
				ts: "2026-10-31T23:58:00Z",
				usage: { input_tokens: 10, output_tokens: 1 },
			}),
		]);
		await exportStats(agent, out, undefined, options);
		writeLines(path, [
			claudeRow({ id: "stream", requestId: "request", ts: finalTime, usage: { input_tokens: 10, output_tokens: 500 } }),
		]);
		clock.mockReturnValue(utc("2026-11-01", 1));
		await exportStats(agent, out, undefined, options);
		expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
		const combined = await loadCombined(viewer);
		expect(combined.calls).toHaveLength(1);
		expect(combined.calls[0]).toMatchObject({ input: 10, output: 500 });
	},
);

it.each(["start", "child"])("regenerates sealed metadata after its %s changes", async (change) => {
	const path = join(agent, "sessions", "fixture.jsonl");
	const first = assistantLine({ ms: utc("2026-10-16"), provider: "physical", model: "fixture", input: 7 });
	sessionFile(path, { startMs: utc("2026-10-15"), lines: [first] });
	await exportStats(agent, out);
	sessionFile(path, {
		startMs: utc(change === "start" ? "2026-09-30" : "2026-10-15"),
		...(change === "child" ? { parentSession: "fixture-parent", name: "Explore#1234abcd" } : {}),
		lines: [first, assistantLine({ ms: utc("2026-10-17"), provider: "physical", model: "fixture", input: 9 })],
	});
	await exportStats(agent, out);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	const combined = await loadCombined(viewer);
	expect(combined.calls).toHaveLength(2);
	expect(combined.sessionMetadata?.[0]).toMatchObject({
		startMs: utc(change === "start" ? "2026-09-30" : "2026-10-15"),
		child: change === "child",
	});
});

it.each([
	["start", "2026-09-30", "2026-09"],
	["child", "2026-10-15", "2026-10"],
])(
	"keeps sealed session ends under the corrected %s after the late calls are truncated",
	async (change, start, month) => {
		const line = (day: string, input: number) =>
			assistantLine({ ms: utc(day), provider: "physical", model: "fixture", input });
		// Two sessions sealed in one shard, so their carried ends share one shard of the corrected month.
		const files = [
			{ path: join(agent, "sessions", "a.jsonl"), early: line("2026-10-16", 7), late: line("2026-10-17", 9) },
			{ path: join(agent, "sessions", "b.jsonl"), early: line("2026-10-18", 5), late: line("2026-10-19", 6) },
		];
		for (const { path, early, late } of files) sessionFile(path, { startMs: utc("2026-10-15"), lines: [early, late] });
		const first = await exportStats(agent, out);
		for (const { path, early } of files)
			sessionFile(path, {
				startMs: utc(start),
				...(change === "child" ? { parentSession: "fixture-parent", name: "Explore#1234abcd" } : {}),
				lines: [early],
			});
		await exportStats(agent, out);
		expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
		const combined = await loadCombined(viewer);
		// The archived late calls survive, so the sessions they belong to still end at them.
		expect(combined.calls.map((c) => c.input).sort((a, b) => a - b)).toEqual([5, 6, 7, 9]);
		const metadata = combined.sessionMetadata?.map(({ startMs, endMs, child }) => ({ startMs, endMs, child }));
		expect(metadata?.sort((a, b) => a.endMs - b.endMs)).toEqual(
			["2026-10-17", "2026-10-19"].map((end) => ({ startMs: utc(start), endMs: utc(end), child: change === "child" })),
		);
		// Every sealed end moves to the corrected start month; none stays under the superseded start.
		const published = manifest(first.snapshotDir);
		const shards = published.shards
			.map((ref) => ({
				month: ref.month,
				ends: decodeShard(readFileSync(join(first.snapshotDir, ref.file)), published, ref.month)
					.sessions.map((session) => session.endMs)
					.sort((a, b) => a - b),
			}))
			.filter((shard) => shard.ends.length > 0);
		expect(new Set(shards.map((s) => s.month))).toEqual(new Set([month]));
		// The scan's ends share the fresh shard and both carried late ends share ONE carry shard.
		expect(shards.map((s) => s.ends)).toEqual(
			expect.arrayContaining([
				[utc("2026-10-16"), utc("2026-10-18")],
				[utc("2026-10-17"), utc("2026-10-19")],
			]),
		);
		expect(shards.flatMap((s) => s.ends).sort((a, b) => a - b)).toEqual(
			["2026-10-16", "2026-10-17", "2026-10-18", "2026-10-19"].map((day) => utc(day)),
		);
	},
);

it("does not repeat a sealed end the corrected scan reproduces", async () => {
	const path = join(agent, "sessions", "fixture.jsonl");
	const lines = [assistantLine({ ms: utc("2026-10-16"), provider: "physical", model: "fixture", input: 7 })];
	sessionFile(path, { startMs: utc("2026-10-15"), lines });
	const first = await exportStats(agent, out);
	sessionFile(path, { startMs: utc("2026-10-15"), parentSession: "fixture-parent", name: "Explore#1234abcd", lines });
	await exportStats(agent, out);
	const published = manifest(first.snapshotDir);
	expect(published.shards).toHaveLength(1);
	const [ref] = published.shards as [Manifest["shards"][number]];
	expect(decodeShard(readFileSync(join(first.snapshotDir, ref.file)), published, ref.month).sessions).toEqual([
		expect.objectContaining({ endMs: utc("2026-10-16"), child: true }),
	]);
});

/** Each published shard's month and session rows, decoded from the outbox. */
const publishedSessions = (snapshotDir: string) => {
	const published = manifest(snapshotDir);
	return published.shards.flatMap((ref) =>
		decodeShard(readFileSync(join(snapshotDir, ref.file)), published, ref.month).sessions.map((session) => ({
			month: ref.month,
			startMs: session.startMs,
			endMs: session.endMs,
			child: session.child,
		})),
	);
};

it("keeps a distinct earlier sealed end beside the corrected scan end", async () => {
	const path = join(agent, "sessions", "fixture.jsonl");
	const line = (day: string, input: number) =>
		assistantLine({ ms: utc(day), provider: "physical", model: "fixture", input });
	const early = line("2026-10-16", 7);
	sessionFile(path, { startMs: utc("2026-10-15"), lines: [early, line("2026-10-17", 9)] });
	const first = await exportStats(agent, out);
	// The late call is replaced by a later one: the sealed Oct 17 end is distinct from, and earlier than, the scan's.
	sessionFile(path, {
		startMs: utc("2026-10-15"),
		parentSession: "fixture-parent",
		name: "Explore#1234abcd",
		lines: [early, line("2026-10-18", 8)],
	});
	await exportStats(agent, out);
	expect(publishedSessions(first.snapshotDir).sort((a, b) => a.endMs - b.endMs)).toEqual(
		["2026-10-17", "2026-10-18"].map((end) => ({
			month: "2026-10",
			startMs: utc("2026-10-15"),
			endMs: utc(end),
			child: true,
		})),
	);
});

it("drops an active-month end after a child correction", async () => {
	const path = join(agent, "sessions", "fixture.jsonl");
	const line = (ms: number, input: number) => assistantLine({ ms, provider: "physical", model: "fixture", input });
	const early = line(utc("2026-10-16"), 7);
	sessionFile(path, { startMs: utc("2026-10-15"), lines: [early, line(utc("2026-11-01"), 9)] });
	const first = await exportStats(agent, out);
	// October is sealed with this session ending at its November call. The start stays in October, but the
	// deleted November call is the active month's to drop: its end is not carried into the sealed month.
	sessionFile(path, {
		startMs: utc("2026-10-15"),
		parentSession: "fixture-parent",
		name: "Explore#1234abcd",
		lines: [early],
	});
	await exportStats(agent, out);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	const combined = await loadCombined(viewer);
	expect(combined.calls.map((c) => c.input)).toEqual([7]);
	expect(combined.sessionMetadata).toEqual([
		expect.objectContaining({ startMs: utc("2026-10-15"), endMs: utc("2026-10-16"), child: true }),
	]);
	expect(publishedSessions(first.snapshotDir).map((s) => s.endMs)).toEqual([utc("2026-10-16")]);
});

it("covers archived calls when the start moves out of the active month", async () => {
	const path = join(agent, "sessions", "fixture.jsonl");
	const line = (day: string, input: number) =>
		assistantLine({ ms: utc(day), provider: "physical", model: "fixture", input });
	// The header is in November, the active month, so its metadata is not sealed; the Oct 20 call is.
	sessionFile(path, { startMs: utc("2026-11-01"), lines: [line("2026-10-20", 7)] });
	await exportStats(agent, out);
	sessionFile(path, { startMs: utc("2026-10-01"), lines: [line("2026-10-10", 5)] });
	await exportStats(agent, out);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	const combined = await loadCombined(viewer);
	// The archived Oct 20 call survives, so its session still ends at it rather than at the truncated Oct 10.
	expect(combined.calls.map((c) => c.input).sort((a, b) => a - b)).toEqual([5, 7]);
	expect(combined.sessionMetadata).toEqual([
		expect.objectContaining({ startMs: utc("2026-10-01"), endMs: utc("2026-10-20") }),
	]);
});

it("does not floor a session at a reassigned call", async () => {
	const a = join(agent, "sessions", "a.jsonl");
	const b = join(agent, "sessions", "b.jsonl");
	const line = (ms: number, input: number) => assistantLine({ ms, provider: "physical", model: "fixture", input });
	const early = line(utc("2026-10-02"), 7);
	const moved = line(utc("2026-10-20"), 8);
	const own = line(utc("2026-10-19"), 6);
	sessionFile(a, { startMs: utc("2026-10-01"), lines: [early, moved, line(utc("2026-11-01"), 9)] });
	sessionFile(b, { startMs: utc("2026-10-19"), lines: [own] });
	await exportStats(agent, out);
	// The unchanged Oct 20 entry moves to the uncorrected session B, whose own Oct 19 call is truncated (and
	// stays archived): October is regenerated, the fresh B row wins the event dedup, so A no longer owns it.
	sessionFile(a, {
		startMs: utc("2026-10-01"),
		parentSession: "fixture-parent",
		name: "Explore#1234abcd",
		lines: [early],
	});
	sessionFile(b, { startMs: utc("2026-10-19"), lines: [moved] });
	await exportStats(agent, out);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	const combined = await loadCombined(viewer);
	const owners = new Map(combined.sessionMetadata?.map((s) => [s.path, s]));
	expect(
		combined.calls
			.map((c) => ({ input: c.input, child: owners.get(c.session)?.child }))
			.sort((x, y) => x.input - y.input),
	).toEqual([
		{ input: 6, child: false },
		{ input: 7, child: true },
		{ input: 8, child: false },
	]);
	expect(combined.sessionMetadata?.map(({ startMs, endMs, child }) => ({ startMs, endMs, child }))).toEqual(
		expect.arrayContaining([
			{ startMs: utc("2026-10-01"), endMs: utc("2026-10-02"), child: true },
			{ startMs: utc("2026-10-19"), endMs: utc("2026-10-20"), child: false },
		]),
	);
	expect(combined.sessionMetadata).toHaveLength(2);
});

it("floors a session at its call kept in an unrevised sealed month", async () => {
	const a = join(agent, "sessions", "a.jsonl");
	const line = (ms: number, input: number) => assistantLine({ ms, provider: "physical", model: "fixture", input });
	const moved = line(utc("2026-10-20"), 8);
	// The header is in November, the active month, so A's metadata is not sealed; its October calls are.
	sessionFile(a, { startMs: utc("2026-11-01"), lines: [line(utc("2026-10-18"), 6), moved] });
	await exportStats(agent, out);
	// A's start moves to September, which alone is revised, and its Oct 18 call is truncated. The Oct 20 entry
	// moves to the new session B, but October keeps its sealed shard verbatim, so both calls stay published
	// under A and A must end at the later one.
	sessionFile(a, { startMs: utc("2026-09-01"), lines: [line(utc("2026-09-02"), 7)] });
	sessionFile(join(agent, "sessions", "b.jsonl"), { startMs: utc("2026-10-19"), lines: [moved] });
	await exportStats(agent, out);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	const combined = await loadCombined(viewer);
	const session = combined.sessionMetadata?.find((s) => s.startMs === utc("2026-09-01"));
	expect(session).toMatchObject({ endMs: utc("2026-10-20") });
	expect(combined.calls.map((c) => ({ input: c.input, session: c.session }))).toEqual([
		{ input: 7, session: session?.path },
		{ input: 6, session: session?.path },
		{ input: 8, session: session?.path },
	]);
});

it("does not carry a sealed end that precedes the corrected start", async () => {
	const path = join(agent, "sessions", "fixture.jsonl");
	const early = assistantLine({ ms: utc("2026-09-11"), provider: "physical", model: "fixture", input: 7 });
	sessionFile(path, { startMs: utc("2026-09-10"), lines: [early] });
	await exportStats(agent, out);
	// The corrected start is after the sealed end: that row cannot exist, and the scan's end dominates it.
	sessionFile(path, {
		startMs: utc("2026-10-15"),
		lines: [early, assistantLine({ ms: utc("2026-10-16"), provider: "physical", model: "fixture", input: 8 })],
	});
	await exportStats(agent, out);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	expect((await loadCombined(viewer)).sessionMetadata).toEqual([
		expect.objectContaining({ startMs: utc("2026-10-15"), endMs: utc("2026-10-16") }),
	]);
});

it("lets the active month drop a sealed end when the corrected start moves into it", async () => {
	const path = join(agent, "sessions", "fixture.jsonl");
	const line = (ms: number, input: number) => assistantLine({ ms, provider: "physical", model: "fixture", input });
	const early = line(utc("2026-10-16"), 7);
	sessionFile(path, { startMs: utc("2026-10-15"), lines: [early, line(utc("2026-11-01"), 9)] });
	await exportStats(agent, out);
	// October is sealed with this session ending at its November call. Its corrected start is in November,
	// the active month, which mirrors the scan: the deleted November call takes that end with it.
	sessionFile(path, {
		startMs: utc("2026-11-01", 0),
		lines: [early, line(utc("2026-11-01", 6), 8)],
	});
	await exportStats(agent, out);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	const combined = await loadCombined(viewer);
	expect(combined.calls.map((c) => c.input)).toEqual([7, 8]);
	expect(combined.sessionMetadata).toEqual([
		expect.objectContaining({ startMs: utc("2026-11-01", 0), endMs: utc("2026-11-01", 6) }),
	]);
});

it.each([70 * 1024 * 1024, 128 * 1024 * 1024])(
	"bounds total machine expansion with %i bytes charged per shard and retains last-good",
	async (chargedBytes) => {
		sessionFile(join(agent, "sessions", "fixture.jsonl"), {
			startMs: utc("2026-01-01"),
			lines: [
				assistantLine({ ms: utc("2026-01-01"), provider: "physical", model: "fixture", input: 7 }),
				assistantLine({ ms: utc("2026-02-01"), provider: "physical", model: "fixture", input: 9 }),
			],
		});
		await exportStats(agent, out);
		await importStats(viewer, out);
		const before = await readGlobal(viewer);
		const original = Buffer.byteLength;
		// Inject only byte accounting: each real validated shard fits alone, but their total exceeds 128 MiB.
		const measure = vi
			.spyOn(Buffer, "byteLength")
			.mockImplementation((value, encoding) =>
				typeof value === "string" && value.startsWith('{"v":3,') ? chargedBytes : original(value, encoding),
			);
		try {
			expect(await importStats(viewer, out)).toMatchObject({ imported: 0, retained: 1 });
		} finally {
			measure.mockRestore();
		}
		expect((await readGlobal(viewer)).machines).toEqual(before.machines);
	},
);

it("rejects a real gzip stream expanding beyond 128 MiB", () => {
	const bytes = gzipSync(Buffer.alloc(128 * 1024 * 1024 + 1, 32), { level: 1 });
	const m: Manifest = {
		version: 3,
		machineId: "11111111-1111-4111-8111-111111111111",
		label: "fixture",
		exportedAt: utc("2026-11-02"),
		lastGoodAt: {},
		shards: [],
	};
	expect(() => decodeShard(bytes, m, "2026-10")).toThrow();
});

it("preserves recovery files and keeps a vanished harness lost across repeated unreadable manifests", async () => {
	const home = join(root, "home");
	const seeded = seedHarnessHome(home);
	const roots = { ...seeded, codex: join(root, "not-installed") };
	const options = { harnesses: ["pi", "claude", "codex"] as const, roots, home, env: {} };
	writeLines(join(roots.claude, "projects", `-Users-${CANARY}-work`, "sess-A.jsonl"), [
		claudeRow({ id: "sept", requestId: "sept", ts: "2026-09-01T12:00:00Z" }),
		claudeRow({ id: "oct", requestId: "oct", ts: "2026-10-01T12:00:00Z" }),
	]);
	const first = await exportStats(agent, out, undefined, options);
	const before = manifest(first.snapshotDir);
	const valid = before.shards.find((shard) => shard.month === "2026-09");
	if (!valid) throw new Error("Missing valid recovery shard");
	const validBytes = readFileSync(join(first.snapshotDir, valid.file));
	const ref = before.shards.find((shard) => shard.month === "2026-10");
	if (!ref) throw new Error("Missing shard");
	const path = join(first.snapshotDir, ref.file);
	const bytes = readFileSync(path);
	bytes[bytes.length - 1] = 1;
	writeFileSync(path, bytes);
	rmSync(roots.claude, { recursive: true, force: true });
	for (let run = 0; run < 3; run++) {
		// After one recovery export, the active snapshot no longer contains Claude rows.
		if (run < 2) writeFileSync(join(first.snapshotDir, "manifest.json"), "corrupt");
		vi.mocked(Date.now).mockReturnValue(utc("2026-11-02") + (run + 1) * 60_000);
		const result = await exportStats(agent, out, undefined, options);
		expect(readdirSync(first.snapshotDir)).toContain(ref.file);
		expect(readFileSync(join(first.snapshotDir, valid.file))).toEqual(validBytes);
		expect(manifest(first.snapshotDir).lastGoodAt?.claude).toBeUndefined();
		expect(result.harnesses?.claude).toMatchObject({ failed: "lost", consecutiveFailures: run + 1 });
		expect(result.harnesses?.codex?.failed).toBeUndefined();
		expect(manifest(first.snapshotDir).lastGoodAt?.codex).toBe(Date.now());
		expect(result.warnings).toContain(
			"recovery files retained: run clean-recovery to remove those the active snapshot covers",
		);
	}
	const statePath = outboxStatePath(agent, first.snapshotDir);
	const recovery = JSON.parse(readFileSync(statePath, "utf8"));
	expect(recovery.recoveryPending).toBe(true);
	expect(recovery.lostHarnesses).toEqual(["claude"]);
	expect(recovery.failures.codex).toBeUndefined();
	const accepted = await exportStats(agent, out, undefined, { ...options, replaceHarnesses: true });
	expect(accepted.warnings ?? []).toEqual([]);
	expect(readdirSync(first.snapshotDir)).not.toContain(ref.file);
	expect(readdirSync(first.snapshotDir)).not.toContain(valid.file);
	expect(JSON.parse(readFileSync(statePath, "utf8")).recoveryPending).toBe(false);
});

it("clears a lost harness after a clean reappearance before a later absence", async () => {
	const home = join(root, "home");
	const roots = seedHarnessHome(home);
	const options = { harnesses: ["pi", "claude"] as const, roots, home, env: {} };
	const first = await exportStats(agent, out, undefined, options);
	const manifestPath = join(first.snapshotDir, "manifest.json");
	const statePath = outboxStatePath(agent, first.snapshotDir);
	writeFileSync(manifestPath, "corrupt");
	rmSync(roots.claude, { recursive: true });
	const lost = await exportStats(agent, out, undefined, options);
	expect(lost.harnesses?.claude).toMatchObject({ failed: "lost", consecutiveFailures: 1 });
	expect(manifest(first.snapshotDir).lastGoodAt?.claude).toBeUndefined();

	rmSync(join(agent, "pi-session-kit", "stats-harness-cache.json"), { force: true });
	mkdirSync(roots.claude, { recursive: true });
	vi.mocked(Date.now).mockReturnValue(utc("2026-11-03"));
	const restored = await exportStats(agent, out, undefined, options);
	expect(restored.harnesses?.claude).toEqual({ found: true, problems: [] });
	expect(manifest(first.snapshotDir).lastGoodAt?.claude).toBe(Date.now());
	const state = JSON.parse(readFileSync(statePath, "utf8"));
	expect(state.lostHarnesses).not.toContain("claude");
	expect(state.failures.claude).toBeUndefined();

	// No rows survive the clean scan, and the next manifest is unreadable.
	rmSync(roots.claude, { recursive: true });
	writeFileSync(manifestPath, "corrupt");
	vi.mocked(Date.now).mockReturnValue(utc("2026-11-04"));
	const absent = await exportStats(agent, out, undefined, options);
	expect(absent.harnesses?.claude).toEqual({ found: false, problems: [] });
	expect(manifest(first.snapshotDir).lastGoodAt?.claude).toBe(Date.now());
});

it("does not carry a freshness mark from an older export that stamped a lost harness", async () => {
	const home = join(root, "home");
	const roots = seedHarnessHome(home);
	const options = { harnesses: ["pi", "claude"] as const, roots, home, env: {} };
	const first = await exportStats(agent, out, undefined, options);
	const manifestPath = join(first.snapshotDir, "manifest.json");
	writeFileSync(manifestPath, "corrupt");
	rmSync(roots.claude, { recursive: true });
	const lost = await exportStats(agent, out, undefined, options);
	expect(lost.harnesses?.claude?.failed).toBe("lost");

	const previous = manifest(first.snapshotDir);
	previous.lastGoodAt = { ...previous.lastGoodAt, claude: previous.exportedAt };
	writeFileSync(manifestPath, JSON.stringify(previous));
	vi.mocked(Date.now).mockReturnValue(utc("2026-11-03"));
	const next = await exportStats(agent, out, undefined, options);
	expect(next.harnesses?.claude?.failed).toBe("lost");
	expect(manifest(first.snapshotDir).lastGoodAt?.claude).toBeUndefined();
});

it.runIf(process.platform !== "win32")("keeps outbox bookkeeping private", async () => {
	const first = await exportStats(agent, out);
	const path = outboxStatePath(agent, first.snapshotDir);
	expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
	expect(statSync(path).mode & 0o777).toBe(0o600);
	// A umask of 077 would hide a dropped mode on disk: the requested modes are the contract.
	expect(mkdir).toHaveBeenCalledWith(dirname(path), { recursive: true, mode: 0o700 });
	expect(writeFile).toHaveBeenCalledWith(
		expect.stringMatching(new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.[0-9a-f-]+\\.tmp$`)),
		expect.any(String),
		{ mode: 0o600 },
	);
});

it.runIf(process.platform !== "win32")("tightens an existing outbox bookkeeping directory to 0700", async () => {
	const outboxes = join(agent, "pi-session-kit", "outboxes");
	mkdirSync(outboxes, { recursive: true, mode: 0o755 });
	chmodSync(outboxes, 0o755);
	const first = await exportStats(agent, out);
	expect(statSync(outboxes).mode & 0o777).toBe(0o700);
	expect(statSync(outboxStatePath(agent, first.snapshotDir)).mode & 0o777).toBe(0o600);
});

it.runIf(process.platform !== "win32")(
	"refuses an outbox bookkeeping directory that is a symlink or not owned",
	async () => {
		const outboxes = join(agent, "pi-session-kit", "outboxes");
		const elsewhere = join(root, "elsewhere");
		mkdirSync(elsewhere, { mode: 0o755 });
		mkdirSync(dirname(outboxes), { recursive: true });
		symlinkSync(elsewhere, outboxes);
		const refusal = `Outbox bookkeeping directory ${JSON.stringify(outboxes)} is not a directory owned by this user; move it aside and retry`;
		await expect(exportStats(agent, out)).rejects.toThrow(refusal);
		expect(readdirSync(elsewhere)).toEqual([]);
		expect(statSync(elsewhere).mode & 0o777).toBe(0o755);
		expect(readdirSync(out, { recursive: true }).filter((file) => String(file).endsWith("manifest.json"))).toEqual([]);
		rmSync(outboxes);
		mkdirSync(outboxes, { mode: 0o755 });
		vi.spyOn(process, "getuid").mockReturnValue((process.getuid?.() ?? 0) + 1);
		await expect(exportStats(agent, out)).rejects.toThrow(refusal);
		expect(statSync(outboxes).mode & 0o777).toBe(0o755);
	},
);

it("leaves outbox bookkeeping permissions to the platform without POSIX ownership", async () => {
	const getuid = process.getuid;
	process.getuid = undefined;
	try {
		const first = await exportStats(agent, out);
		expect(readFileSync(outboxStatePath(agent, first.snapshotDir), "utf8")).toContain('"version":1');
	} finally {
		process.getuid = getuid;
	}
});

it("prunes post-recovery active generations while retaining only the frozen recovery files", async () => {
	const path = join(agent, "sessions", "active.jsonl");
	const seed = (input: number) => {
		const row = JSON.parse(assistantLine({ ms: Date.now(), provider: "physical", model: "fixture", input }));
		row.id = "active";
		sessionFile(path, { startMs: Date.now(), lines: [JSON.stringify(row)] });
	};
	seed(7);
	const first = await exportStats(agent, out);
	const original = manifest(first.snapshotDir).shards[0];
	if (!original) throw new Error("Missing shard");
	writeFileSync(join(first.snapshotDir, "manifest.json"), "corrupt");
	await exportStats(agent, out);
	for (let i = 0; i < 5; i++) {
		seed(8 + i);
		await exportStats(agent, out);
	}
	const current = manifest(first.snapshotDir);
	const expected = [...new Set(["manifest.json", original.file, ...current.shards.map((ref) => ref.file)])].sort();
	expect(readdirSync(first.snapshotDir).sort()).toEqual(expected);
	const state = JSON.parse(readFileSync(outboxStatePath(agent, first.snapshotDir), "utf8"));
	expect(state.recoveryFiles).toEqual([original.file]);
	expect(state.lostHarnesses).toEqual([]);
});

it.each(["deleted state", "moved outbox"])(
	"keeps frozen recovery files when the outbox's own bookkeeping is lost (%s)",
	async (loss) => {
		const path = join(agent, "sessions", "active.jsonl");
		const seed = (input: number) => {
			const row = JSON.parse(assistantLine({ ms: Date.now(), provider: "physical", model: "fixture", input }));
			row.id = "active";
			sessionFile(path, { startMs: Date.now(), lines: [JSON.stringify(row)] });
		};
		seed(7);
		const first = await exportStats(agent, out);
		const original = manifest(first.snapshotDir).shards[0];
		if (!original) throw new Error("Missing shard");
		writeFileSync(join(first.snapshotDir, "manifest.json"), "corrupt");
		await exportStats(agent, out);
		// A readable manifest again: the archived shard is now only in this outbox's frozen recovery set.
		seed(8);
		await exportStats(agent, out);
		expect(manifest(first.snapshotDir).shards.map((ref) => ref.file)).not.toContain(original.file);
		let target = out;
		if (loss === "deleted state") rmSync(outboxStatePath(agent, first.snapshotDir));
		else {
			target = join(root, "moved");
			renameSync(out, target);
		}
		const snapshotDir = join(target, "machines", basename(first.snapshotDir));
		for (let i = 0; i < 2; i++) {
			// Past every earlier export instant, so no clock warning joins the expected ones.
			vi.mocked(Date.now).mockReturnValue(utc("2026-11-02") + 1000 * (i + 1));
			seed(9 + i);
			const result = await exportStats(agent, target);
			expect(readdirSync(snapshotDir)).toContain(original.file);
			expect(result.warnings).toEqual([
				"recovery files retained: run clean-recovery to remove those the active snapshot covers",
				...(i === 0
					? [
							"no bookkeeping for this outbox: froze 1 unaccounted shard files as recovery files; pass --replace-harnesses to drop them",
						]
					: []),
			]);
		}
		expect(JSON.parse(readFileSync(outboxStatePath(agent, snapshotDir), "utf8")).recoveryFiles).toEqual([
			original.file,
		]);
		// Accepting the loss is explicit.
		await exportStats(agent, target, undefined, { replaceHarnesses: true });
		expect(readdirSync(snapshotDir).sort()).toEqual(
			["manifest.json", ...manifest(snapshotDir).shards.map((ref) => ref.file)].sort(),
		);
	},
);

it("prunes post-recovery generations without losing frozen files to another outbox's stale state", async () => {
	const path = join(agent, "sessions", "active.jsonl");
	const seed = (input: number) => {
		const row = JSON.parse(assistantLine({ ms: Date.now(), provider: "physical", model: "fixture", input }));
		row.id = "active";
		sessionFile(path, { startMs: Date.now(), lines: [JSON.stringify(row)] });
	};
	seed(7);
	const outB = join(root, "out-b");
	const first = await exportStats(agent, out);
	const second = await exportStats(agent, outB);
	const original = manifest(first.snapshotDir).shards[0];
	if (!original) throw new Error("Missing shard");
	writeFileSync(join(first.snapshotDir, "manifest.json"), "corrupt");
	// Barrier: B has read its export state and waits to record it while A freezes recovery.
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	let reached = (): void => {};
	let release = (): void => {};
	const paused = new Promise<void>((resolve) => {
		reached = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let waits = 0;
	vi.mocked(rename).mockImplementation(async (from, to) => {
		if (String(to) === outboxStatePath(agent, second.snapshotDir) && waits++ === 0) {
			reached();
			await gate;
		}
		return actual.rename(from, to);
	});
	const stale = exportStats(agent, outB);
	try {
		// B failing (or finishing) before its checkpoint surfaces here instead of hanging the test.
		await Promise.race([
			paused,
			stale.then(() => {
				throw new Error("B finished before its checkpoint");
			}),
		]);
		await exportStats(agent, out);
	} finally {
		release();
	}
	await stale;
	seed(8);
	await exportStats(agent, out);
	const current = manifest(first.snapshotDir);
	expect(current.shards.map((ref) => ref.file)).not.toContain(original.file);
	expect(readdirSync(first.snapshotDir).sort()).toEqual(
		["manifest.json", original.file, ...current.shards.map((ref) => ref.file)].sort(),
	);
	expect(readdirSync(second.snapshotDir).sort()).toEqual(
		["manifest.json", ...manifest(second.snapshotDir).shards.map((ref) => ref.file)].sort(),
	);
});

it.each(["EACCES", "ENOENT"])(
	"handles orphan removal %s after publication without failing the export",
	async (code) => {
		sessionFile(join(agent, "sessions", "fixture.jsonl"), {
			startMs: utc("2026-10-01"),
			lines: [assistantLine({ ms: utc("2026-10-01"), provider: "physical", model: "fixture", input: 7 })],
		});
		const first = await exportStats(agent, out);
		const orphan = `2025-01-${"a".repeat(64)}.json.gz`;
		writeFileSync(join(first.snapshotDir, orphan), "{}");
		const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		vi.mocked(unlink).mockImplementation(async (path) => {
			if (String(path).endsWith(orphan)) throw Object.assign(new Error("cleanup denied"), { code });
			return actual.unlink(path);
		});
		const result = await exportStats(agent, out);
		expect(result.warnings ?? []).toEqual(code === "ENOENT" ? [] : ["obsolete shard cleanup failed: EACCES=1"]);
		expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
		expect(JSON.parse(readFileSync(outboxStatePath(agent, first.snapshotDir), "utf8")).harnesses).toEqual(["pi"]);
	},
);

it("continues pruning other entries and reports errno counts without raw error details", async () => {
	sessionFile(join(agent, "sessions", "fixture.jsonl"), {
		startMs: utc("2026-10-01"),
		lines: [assistantLine({ ms: utc("2026-10-01"), provider: "physical", model: "fixture", input: 7 })],
	});
	const first = await exportStats(agent, out);
	const orphans = ["a", "b", "c", "d"].map((id) => `2025-01-${id.repeat(64)}.json.gz`);
	for (const name of orphans) writeFileSync(join(first.snapshotDir, name), "{}");
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	vi.mocked(unlink).mockImplementation(async (path) => {
		const name = String(path);
		if (name.endsWith(orphans[0] ?? "missing") || name.endsWith(orphans[1] ?? "missing"))
			throw Object.assign(new Error("private diagnostic"), { code: "EACCES" });
		if (name.endsWith(orphans[2] ?? "missing")) throw Object.assign(new Error("private diagnostic"), { code: "EPERM" });
		return actual.unlink(path);
	});
	const result = await exportStats(agent, out);
	expect(result.warnings).toEqual(["obsolete shard cleanup failed: EACCES=2, EPERM=1"]);
	expect(readdirSync(first.snapshotDir)).not.toContain(orphans[3]);
});

it("reports a failed directory scan without publishing an unbounded diagnostic", async () => {
	const first = await exportStats(agent, out);
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	vi.mocked(readdir).mockImplementation(async (path, options) => {
		if (String(path) === first.snapshotDir) throw null;
		return actual.readdir(path, options);
	});
	const result = await exportStats(agent, out);
	expect(result.warnings).toEqual(["obsolete shard cleanup failed: UNKNOWN=1"]);
	expect(manifest(first.snapshotDir).shards).toEqual([]);
});

it("refuses publication when the durable recovery barrier cannot be written", async () => {
	const home = join(root, "home");
	const roots = seedHarnessHome(home);
	const options = { harnesses: ["pi", "claude"] as const, roots, home, env: {} };
	const first = await exportStats(agent, out, undefined, options);
	const ref = manifest(first.snapshotDir).shards[0];
	if (!ref) throw new Error("Missing shard");
	const manifestPath = join(first.snapshotDir, "manifest.json");
	writeFileSync(manifestPath, "corrupt");
	const before = readFileSync(manifestPath);
	rmSync(roots.claude, { recursive: true, force: true });
	const statePath = outboxStatePath(agent, first.snapshotDir);
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	vi.mocked(writeFile).mockImplementation(async (path, data, options) => {
		if (String(path).startsWith(`${statePath}.`)) throw Object.assign(new Error("barrier denied"), { code: "EACCES" });
		return actual.writeFile(path, data, options);
	});
	await expect(exportStats(agent, out, undefined, options)).rejects.toThrow("barrier denied");
	expect(readFileSync(manifestPath)).toEqual(before);
	expect(readdirSync(first.snapshotDir)).toContain(ref.file);
});

it("reads legacy export state but rejects malformed recovery markers", async () => {
	const first = await exportStats(agent, out);
	const path = join(agent, "pi-session-kit", "export-state.json");
	const outbox = outboxStatePath(agent, first.snapshotDir);
	const state = JSON.parse(readFileSync(path, "utf8"));
	for (const key of ["recoveryPending", "recoveryFiles", "lostHarnesses", "historyHarnesses"]) delete state[key];
	writeFileSync(path, JSON.stringify({ ...state, harnesses: ["pi"] }));
	// An outbox without its own bookkeeping inherits the legacy installation-wide fields, then records its own.
	rmSync(outbox);
	await exportStats(agent, out);
	expect(JSON.parse(readFileSync(outbox, "utf8"))).toMatchObject({ harnesses: ["pi"], recoveryPending: false });
	writeFileSync(path, JSON.stringify({ ...state, recoveryPending: "invalid" }));
	await expect(exportStats(agent, out)).rejects.toMatchObject({
		message: `Invalid export state in ${JSON.stringify(path)}: Invalid export state`,
		refusal: "export-state-invalid",
	});
});

it.each([
	["recoveryFiles", "invalid"],
	["recoveryFiles", [7]],
	["recoveryFiles", ["../outside.json"]],
	["recoveryFiles", [`2026-11-${"a".repeat(64)}.json.gz`, `2026-11-${"a".repeat(64)}.json.gz`]],
	["lostHarnesses", "invalid"],
	["lostHarnesses", ["unknown"]],
	["lostHarnesses", ["pi", "pi"]],
	["historyHarnesses", "invalid"],
	["historyHarnesses", ["unknown"]],
	["historyHarnesses", ["pi", "pi"]],
])("rejects invalid scoped recovery state in %s", async (field, value) => {
	const first = await exportStats(agent, out);
	for (const path of [join(agent, "pi-session-kit", "export-state.json"), outboxStatePath(agent, first.snapshotDir)]) {
		const state = readFileSync(path, "utf8");
		writeFileSync(path, JSON.stringify({ ...JSON.parse(state), [String(field)]: value }));
		await expect(exportStats(agent, out)).rejects.toMatchObject({
			message: `Invalid export state in ${JSON.stringify(path)}: Invalid export state`,
			refusal: "export-state-invalid",
		});
		writeFileSync(path, state);
	}
});

it("passes a state read I/O error through unclassified, so callers keep retrying it", async () => {
	const first = await exportStats(agent, out);
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	for (const path of [join(agent, "pi-session-kit", "export-state.json"), outboxStatePath(agent, first.snapshotDir)]) {
		const failure = Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
		vi.mocked(readFile).mockImplementation(async (file, options) => {
			if (file === path) throw failure;
			return actual.readFile(file, options);
		});
		const error = await exportStats(agent, out).catch((cause: unknown) => cause);
		expect(error).toBe(failure);
		expect(error).not.toHaveProperty("refusal");
		vi.mocked(readFile).mockRestore();
	}
	await expect(exportStats(agent, out)).resolves.toHaveProperty("machineId");
});

it("keeps malformed state contents out of a refusal, its cause and stack included", async () => {
	const first = await exportStats(agent, out);
	for (const path of [join(agent, "pi-session-kit", "export-state.json"), outboxStatePath(agent, first.snapshotDir)]) {
		const state = readFileSync(path);
		writeFileSync(path, '{"salt":XCANARY}');
		const error = await exportStats(agent, out).catch((cause: unknown) => cause);
		expect(error).toMatchObject({
			message: `Invalid export state in ${JSON.stringify(path)}: not valid JSON`,
			refusal: "export-state-invalid",
		});
		expect(inspect(error, { depth: Number.POSITIVE_INFINITY, showHidden: true })).not.toContain("XCANARY");
		writeFileSync(path, state);
	}
});

it.each([
	["manifest", "lstat"],
	["manifest", "readFile"],
	["shard", "lstat"],
	["shard", "readFile"],
])("passes a one-shot %s %s I/O error through unclassified, so the next export publishes", async (target, call) => {
	sessionFile(join(agent, "sessions", "fixture.jsonl"), {
		startMs: utc("2026-10-10"),
		lines: [assistantLine({ ms: utc("2026-10-10"), provider: "physical", model: "fixture", input: 1 })],
	});
	const first = await exportStats(agent, out);
	const published = manifest(first.snapshotDir);
	const ref = published.shards[0];
	if (!ref) throw new Error("Missing shard");
	const file = join(first.snapshotDir, target === "shard" ? ref.file : "manifest.json");
	const before = readFileSync(join(first.snapshotDir, "manifest.json"));
	const files = readdirSync(first.snapshotDir).sort();
	// A failed read says nothing about the file: an intact shard must not be reported as damage.
	const failure = Object.assign(new Error(`EIO: i/o error, ${call} '${file}'`), {
		code: "EIO",
		errno: -5,
		syscall: call === "lstat" ? "lstat" : "read",
		path: file,
	});
	let pending = true;
	const fail = (path: unknown): void => {
		if (!pending || path !== file) return;
		pending = false;
		throw failure;
	};
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	if (call === "lstat")
		vi.mocked(lstat).mockImplementation(async (path, options) => {
			fail(path);
			return actual.lstat(path, options);
		});
	else
		vi.mocked(readFile).mockImplementation(async (path, options) => {
			fail(path);
			return actual.readFile(path, options);
		});
	const error = await exportStats(agent, out).catch((cause: unknown) => cause);
	expect(error).toBe(failure);
	expect(error).not.toHaveProperty("refusal");
	expect(readFileSync(join(first.snapshotDir, "manifest.json"))).toEqual(before);
	expect(readdirSync(first.snapshotDir).sort()).toEqual(files);
	await expect(exportStats(agent, out)).resolves.toHaveProperty("machineId");
	expect(manifest(first.snapshotDir).shards).toEqual(published.shards);
});

it.each([
	["EACCES", false],
	["EACCES", true],
	["EPERM", false],
	["EPERM", true],
	["EIO", false],
	["EIO", true],
])("handles a persistent %s reading the manifest (replaceHarnesses: %s)", async (code, replaceHarnesses) => {
	sessionFile(join(agent, "sessions", "fixture.jsonl"), {
		startMs: utc("2026-10-10"),
		lines: [assistantLine({ ms: utc("2026-10-10"), provider: "physical", model: "fixture", input: 1 })],
	});
	const first = await exportStats(agent, out);
	const path = join(first.snapshotDir, "manifest.json");
	const before = readFileSync(path);
	const files = readdirSync(first.snapshotDir).sort();
	// A later clock and a new call, so a replacement proves it published this scan, not the old manifest.
	const later = utc("2026-11-02") + 60_000;
	vi.mocked(Date.now).mockReturnValue(later);
	sessionFile(join(agent, "sessions", "later.jsonl"), {
		startMs: later,
		lines: [assistantLine({ ms: later, provider: "physical", model: "fixture", input: 2 })],
	});
	const failure = Object.assign(new Error(`${code}: denied, open '${path}'`), { code, syscall: "open", path });
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	// Never cleared by a retry: the owner must act, or explicitly replace the manifest.
	vi.mocked(readFile).mockImplementation(async (file, options) => {
		if (file === path) throw failure;
		return actual.readFile(file, options);
	});
	const result = await exportStats(agent, out, undefined, { replaceHarnesses }).catch((cause: unknown) => cause);
	vi.mocked(readFile).mockRestore();
	if (code === "EIO") {
		// Ambiguous I/O stays fatal and unclassified even under explicit replacement: nothing is published.
		expect(result).toBe(failure);
		expect(readFileSync(path)).toEqual(before);
		expect(readdirSync(first.snapshotDir).sort()).toEqual(files);
	} else if (replaceHarnesses) {
		expect(result).toHaveProperty("machineId");
		expect(readFileSync(path)).not.toEqual(before);
		expect(manifest(first.snapshotDir).exportedAt).toBe(later);
		expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
		expect((await loadCombined(viewer)).calls.map((call) => call.input).sort()).toEqual([1, 2]);
	} else {
		// Restoring read access keeps archived history; replacing would drop what the scan lacks.
		expect(result).toMatchObject({
			message:
				`Published usage manifest is not readable (${code} on manifest.json); restore read access to it ` +
				"and retry before considering --replace-harnesses, which drops published history absent from this scan",
			refusal: "history-unreadable",
		});
		expect((result as Error).message).not.toContain("restore it from the sync checkout");
		expect(readFileSync(path)).toEqual(before);
		expect(readdirSync(first.snapshotDir).sort()).toEqual(files);
	}
});

it("migrates a legacy boolean recovery marker to a frozen file set once", async () => {
	const options = {
		harnesses: ["pi", "codex"] as const,
		roots: { codex: join(root, "not-installed") },
		home: root,
		env: {},
	};
	const path = join(agent, "sessions", "active.jsonl");
	const seed = (input: number) =>
		sessionFile(path, {
			startMs: Date.now(),
			lines: [assistantLine({ ms: Date.now(), provider: "physical", model: "fixture", input })],
		});
	seed(7);
	const first = await exportStats(agent, out, undefined, options);
	const before = manifest(first.snapshotDir).shards;
	const legacyPath = join(agent, "pi-session-kit", "export-state.json");
	const statePath = outboxStatePath(agent, first.snapshotDir);
	const state = { ...JSON.parse(readFileSync(legacyPath, "utf8")), ...JSON.parse(readFileSync(statePath, "utf8")) };
	delete state.lostHarnesses;
	state.recoveryFiles = null;
	state.historyHarnesses = null;
	state.recoveryPending = true;
	writeFileSync(legacyPath, JSON.stringify(state));
	rmSync(statePath);
	writeFileSync(join(first.snapshotDir, "manifest.json"), "corrupt");
	const migrated = await exportStats(agent, out, undefined, options);
	expect(migrated.harnesses?.codex?.failed).toBeUndefined();
	const frozen = JSON.parse(readFileSync(statePath, "utf8")).recoveryFiles;
	expect(frozen).toEqual(before.map((ref) => ref.file));
	seed(8);
	await exportStats(agent, out, undefined, options);
	seed(9);
	await exportStats(agent, out, undefined, options);
	expect(JSON.parse(readFileSync(statePath, "utf8")).recoveryFiles).toEqual(frozen);
	expect(readdirSync(first.snapshotDir).sort()).toEqual(
		["manifest.json", ...new Set([...frozen, ...manifest(first.snapshotDir).shards.map((ref) => ref.file)])].sort(),
	);
});

it("compacts sealed deltas without rewriting the base or losing archived calls", async () => {
	const path = join(agent, "sessions", "fixture.jsonl");
	const lines = Array.from({ length: 100 }, (_, i) => {
		const row = JSON.parse(
			assistantLine({ ms: utc("2026-10-01") + i, provider: "physical", model: "fixture", input: i + 1 }),
		);
		row.id = `fixture-${i}`;
		return JSON.stringify(row);
	});
	sessionFile(path, { startMs: utc("2026-10-01"), lines });
	const first = await exportStats(agent, out);
	const before = manifest(first.snapshotDir);
	const ref = before.shards[0];
	if (!ref) throw new Error("Missing shard");
	const original = readFileSync(join(first.snapshotDir, ref.file));
	const latePath = join(agent, "sessions", "archived.jsonl");
	const lateMs = utc("2026-10-02");
	sessionFile(latePath, {
		startMs: lateMs,
		lines: [assistantLine({ ms: lateMs, provider: "physical", model: "fixture", input: 500 })],
	});
	await exportStats(agent, out);
	rmSync(latePath);
	// Rebuild the usage cache so the archived call exists only in published history.
	rmSync(join(agent, "pi-session-kit", "stats-cache.json"));
	let peak = 0;
	for (let i = 100; i < 140; i++) {
		if (i === 130) {
			// A valid older manifest need not list its deltas in order of increasing session end.
			const { shards, ...header } = manifest(first.snapshotDir);
			writeFileSync(
				join(first.snapshotDir, "manifest.json"),
				JSON.stringify({
					...header,
					shards: [shards[0], ...shards.slice(1).reverse()],
				}),
			);
		}
		const row = JSON.parse(
			assistantLine({ ms: utc("2026-10-01") + i, provider: "physical", model: "fixture", input: i + 1 }),
		);
		row.id = `fixture-${i}`;
		lines.push(JSON.stringify(row));
		sessionFile(path, { startMs: utc("2026-10-01"), lines });
		await exportStats(agent, out);
		peak = Math.max(peak, manifest(first.snapshotDir).shards.length);
	}
	const after = manifest(first.snapshotDir);
	expect(peak).toBe(32);
	// The first overflow (31 ends of one session) still packs losslessly; the next compacts to the
	// maximum end, then 8 more deltas.
	expect(after.shards).toHaveLength(10);
	expect(after.shards).toContainEqual(ref);
	expect(after.shards.reduce((n, s) => n + s.bytes, 0)).toBeLessThan(ref.bytes + 41 * 256);
	await exportStats(agent, out);
	expect(manifest(first.snapshotDir).shards).toEqual(after.shards);
	expect(readFileSync(join(first.snapshotDir, ref.file))).toEqual(original);
	expect(readdirSync(first.snapshotDir).sort()).toEqual(["manifest.json", ...after.shards.map((s) => s.file)].sort());
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	const imported = await loadCombined(viewer);
	expect(imported.calls.map((call) => call.input)).toEqual([...Array.from({ length: 140 }, (_, i) => i + 1), 500]);
	expect(imported.sessions).toHaveLength(2);
	expect(imported.sessions.map((session) => session.endMs)).toEqual([utc("2026-10-01") + 139, lateMs]);
});

it("compacts an already over-cap month missing from the scan and keeps last-good on digest mismatch", async () => {
	const result = await exportStats(agent, out);
	const previous = manifest(result.snapshotDir);
	const month = "2026-10";
	for (let i = 0; i < 33; i++) {
		const bytes = encodeShard({
			version: 3,
			machineId: previous.machineId,
			month,
			events: [],
			sessions: [],
			quota: [
				{
					harness: "pi",
					provider: "fixture",
					limitId: "fixture",
					window: "daily",
					usedPercent: i,
					resetAt: utc("2026-10-02"),
					durationMs: 86_400_000,
					observedAt: utc("2026-10-01") + i,
					planType: null,
					account: "",
				},
			],
		});
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		const file = `${month}-${sha256}.json.gz`;
		writeFileSync(join(result.snapshotDir, file), bytes);
		previous.shards.push({ month, file, sha256, bytes: bytes.length });
	}
	writeFileSync(join(result.snapshotDir, "manifest.json"), JSON.stringify(previous));
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	const oldCache = await readGlobal(viewer);
	const previousFiles = readdirSync(result.snapshotDir).sort();
	vi.mocked(writeFile).mockRejectedValueOnce(Object.assign(new Error("read-only fixture"), { code: "EROFS" }));
	await expect(exportStats(agent, out)).rejects.toThrow("read-only fixture");
	expect(manifest(result.snapshotDir)).toEqual(previous);
	expect(readdirSync(result.snapshotDir).sort()).toEqual(previousFiles);
	await exportStats(agent, out);
	const after = manifest(result.snapshotDir);
	expect(after.shards).toHaveLength(2);
	expect(after.shards[0]).toEqual(previous.shards[0]);
	const compact = after.shards[1];
	if (!compact) throw new Error("Missing compacted shard");
	const path = join(result.snapshotDir, compact.file);
	const bytes = readFileSync(path);
	const corrupt = Buffer.from(bytes);
	corrupt[corrupt.length - 1] = (corrupt.at(-1) ?? 0) ^ 1;
	writeFileSync(path, corrupt);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 0, retained: 1 });
	expect((await readGlobal(viewer)).machines).toEqual(oldCache.machines);
	writeFileSync(path, bytes);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	expect((await loadCombined(viewer)).quota).toEqual([expect.objectContaining({ usedPercent: 32 })]);
});

async function sealedFixture(rows: Partial<Shard>[]) {
	const { snapshotDir } = await exportStats(agent, out);
	const before = manifest(snapshotDir);
	for (const row of rows) {
		const month = row.month ?? "2026-10";
		const bytes = encodeShard({
			version: 3,
			machineId: before.machineId,
			month,
			events: [],
			sessions: [],
			quota: [],
			...row,
		});
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		const file = `${month}-${sha256}.json.gz`;
		writeFileSync(join(snapshotDir, file), bytes);
		before.shards.push({ month, file, sha256, bytes: bytes.length });
	}
	writeFileSync(join(snapshotDir, "manifest.json"), JSON.stringify(before));
	return { before, snapshotDir };
}

const quotaRow = (i: number, resetAt = utc("2026-10-03"), limitId = "fixture"): SnapshotQuota => ({
	harness: "pi",
	provider: "physical",
	limitId,
	window: "daily",
	usedPercent: i,
	resetAt,
	durationMs: 86_400_000,
	observedAt: utc("2026-10-01") + i,
	planType: null,
	account: "",
});
const filler = Array.from({ length: 30 }, (_, i) => ({ quota: [quotaRow(i, undefined, "filler")] }));
const session = (i: number) => ({
	id: i.toString(16).padStart(64, "0"),
	startMs: utc("2026-10-01"),
	endMs: utc("2026-10-01"),
	child: false,
});
const event = (i: number, sessionId: string) => {
	const row = {
		harness: "pi" as const,
		entryId: null,
		sessionId,
		ms: utc("2026-10-01"),
		provider: "physical",
		model: "fixture",
		input: i,
		output: 2,
		cacheRead: 3,
		cacheWrite: 4,
		cost: i / 8,
	};
	return { id: eventId(row), ...row };
};

it("does not publish if preserving quota winners would exceed the cap", async () => {
	const { before, snapshotDir } = await sealedFixture([
		{},
		...Array.from({ length: 32 }, (_, i) => ({ quota: [quotaRow(i, utc("2026-12-01") - i)] })),
	]);
	await expect(exportStats(agent, out)).rejects.toThrow("Sealed month quota history exceeds shard limit");
	expect(manifest(snapshotDir)).toEqual(before);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
});

it("publishes unrelated usage when the sealed base dominates all quota deltas", async () => {
	const { before, snapshotDir } = await sealedFixture([
		{ quota: [quotaRow(99, utc("2026-12-02"))] },
		...Array.from({ length: 32 }, (_, i) => ({ quota: [quotaRow(i, utc("2026-12-01") - i)] })),
	]);
	const base = before.shards[0];
	if (!base) throw new Error("Missing base");
	const path = join(snapshotDir, base.file);
	const bytes = readFileSync(path);
	sessionFile(join(agent, "sessions", "new.jsonl"), {
		startMs: utc("2026-11-01"),
		lines: [assistantLine({ ms: utc("2026-11-01"), provider: "physical", model: "fixture", input: 7 })],
	});
	await exportStats(agent, out);
	const after = manifest(snapshotDir);
	expect(after.shards.filter((ref) => ref.month === base.month)).toEqual([base]);
	expect(readFileSync(path)).toEqual(bytes);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	const combined = await loadCombined(viewer);
	expect(combined.quota).toEqual([quotaRow(99, utc("2026-12-02"))]);
	expect(combined.calls.map((row) => row.input)).toEqual([7]);
});

it.each(["2026-10-03", "2026-11-03"])("quota winner changes after reset on %s", async (reset) => {
	// Run compaction both before and after the newer observation expires.
	const earlyReset = utc(reset);
	const lateReset = utc("2026-12-01");
	const { snapshotDir } = await sealedFixture([
		{ quota: [quotaRow(99, earlyReset, "base")], sessions: [session(101)] },
		{ quota: [quotaRow(99, earlyReset, "base")], sessions: [session(101), session(102)] },
		{ quota: [quotaRow(1, lateReset)] },
		{ quota: [quotaRow(2, earlyReset)] },
		{ quota: [{ ...quotaRow(2, earlyReset), usedPercent: 0 }] },
		...filler,
	]);
	const times = [utc("2026-10-02"), earlyReset - 1, earlyReset, lateReset - 1, lateReset, lateReset + 1];
	const read = (dir: string) => Promise.all(times.map(async (now) => (await loadCombined(dir, undefined, now)).quota));
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	const before = await read(viewer);
	expect(before.map((q) => q.find((row) => row.limitId === "fixture")?.usedPercent)).toEqual([2, 2, 1, 1, 2, 2]);
	await exportStats(agent, out);
	// 30 filler readings of one window still pack losslessly beside the base.
	expect(manifest(snapshotDir).shards).toHaveLength(31);
	const fresh = join(root, "fresh");
	expect(await importStats(fresh, out)).toMatchObject({ imported: 1, problems: [] });
	expect(await read(fresh)).toEqual(before);
});

it("hands a fresher base reading over to an older, later-resetting delta at the base reset", async () => {
	const baseReset = utc("2026-10-03");
	const deltaReset = utc("2026-12-01");
	const { before, snapshotDir } = await sealedFixture([
		{ quota: [quotaRow(99, baseReset)] },
		{ quota: [quotaRow(1, deltaReset)] },
		{ quota: [quotaRow(2, utc("2026-10-02"))] },
		...filler,
	]);
	const times = [utc("2026-10-02"), baseReset - 1, baseReset, baseReset + 1, deltaReset - 1, deltaReset];
	const read = async (dir: string) => {
		expect(await importStats(dir, out)).toMatchObject({ imported: 1, problems: [] });
		return Promise.all(times.map(async (now) => (await loadCombined(dir, undefined, now)).quota));
	};
	const uncompacted = await read(viewer);
	expect(uncompacted.map((rows) => rows.find((row) => row.limitId === "fixture")?.usedPercent)).toEqual([
		99, 99, 1, 1, 1, 99,
	]);
	await exportStats(agent, out);
	const after = manifest(snapshotDir).shards;
	expect(after.length).toBeLessThan(before.shards.length);
	expect(after[0]).toEqual(before.shards[0]);
	expect(await read(join(root, "fresh"))).toEqual(uncompacted);
});

it("keeps reader quota order when compacting a reverse-month manifest", async () => {
	const november = utc("2026-11-01");
	vi.mocked(Date.now).mockReturnValue(utc("2026-12-01"));
	const { before, snapshotDir } = await sealedFixture([
		{ month: "2026-11", quota: [{ ...quotaRow(5, utc("2026-12-01"), "z-november"), observedAt: november }] },
		{ quota: [quotaRow(6, utc("2026-10-03"), "a-october")] },
		{ quota: [quotaRow(7, utc("2026-10-02"), "a-october")] },
		...filler,
		{ quota: [quotaRow(31, undefined, "filler")] },
	]);
	expect(before.shards.map((ref) => ref.month).slice(0, 2)).toEqual(["2026-11", "2026-10"]);
	const read = async (dir: string) => {
		expect(await importStats(dir, out)).toMatchObject({ imported: 1, problems: [] });
		return Promise.all(
			[utc("2026-10-01"), utc("2026-10-02"), utc("2026-12-01")].map(
				async (now) => (await loadCombined(dir, undefined, now)).quota,
			),
		);
	};
	const uncompacted = await read(viewer);
	await exportStats(agent, out);
	expect(manifest(snapshotDir).shards.length).toBeLessThan(before.shards.length);
	expect(await read(join(root, "fresh"))).toEqual(uncompacted);
	expect(uncompacted.map((rows) => rows.map((row) => row.limitId))).toEqual(
		Array.from({ length: 3 }, () => ["a-october", "filler", "z-november"]),
	);
});

it("preserves equal-timestamp call order and totals across compaction", async () => {
	const meta = session(1);
	const [a, b] = [event(1, meta.id), event(2, meta.id)].sort((a, b) => b.id.localeCompare(a.id));
	if (!a || !b) throw new Error("Missing fixture events");
	await sealedFixture([{ sessions: [meta] }, { events: [a] }, { events: [b] }, ...filler]);
	const read = async (dir: string) => {
		expect(await importStats(dir, out)).toMatchObject({ imported: 1, problems: [] });
		return (await loadCombined(dir)).calls;
	};
	const before = await read(viewer);
	await exportStats(agent, out);
	const after = await read(join(root, "fresh"));
	for (const calls of [before, after]) {
		expect(calls).toHaveLength(2);
		for (const [key, total] of [
			["input", 3],
			["output", 4],
			["cacheRead", 6],
			["cacheWrite", 8],
			["cost", 0.375],
		] as const)
			expect(calls.reduce((sum, call) => sum + (call[key] ?? 0), 0)).toBe(total);
	}
	expect(after).toEqual(before);
});

it("keeps a matching pre-lineage shard and records its occupancy in one added delta", async () => {
	const path = join(agent, "sessions", "legacy.jsonl");
	const id = createHash("sha256").update(`session:${path}`).digest("hex");
	const row = event(8, id);
	const { before, snapshotDir } = await sealedFixture([{ events: [row], sessions: [{ ...session(1), id }] }]);
	const { id: _, ...legacy } = JSON.parse(assistantLine({ ...row }));
	sessionFile(path, { startMs: row.ms, lines: [JSON.stringify(legacy)] });
	await exportStats(agent, out);
	const [kept, delta, ...rest] = manifest(snapshotDir).shards;
	expect(kept).toEqual(before.shards[0]);
	expect(rest).toEqual([]);
	const published = decodeShard(
		readFileSync(join(snapshotDir, delta?.file as string)),
		manifest(snapshotDir),
		"2026-10",
	);
	expect(published.events).toEqual([]);
	expect(published.occupancy).toEqual([{ sessionId: id, origin: 0, id: row.id }]);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
});

it.each([
	[0, true],
	[1, false],
])("charges the occupancy-only delta to the machine expansion budget, %i byte over", async (over, fits) => {
	const path = join(agent, "sessions", "legacy.jsonl");
	const id = createHash("sha256").update(`session:${path}`).digest("hex");
	const row = event(8, id);
	const { before, snapshotDir } = await sealedFixture([{ events: [row], sessions: [{ ...session(1), id }] }]);
	const { id: _, ...legacy } = JSON.parse(assistantLine({ ...row }));
	sessionFile(path, { startMs: row.ms, lines: [JSON.stringify(legacy)] });
	const [ref] = before.shards as [Manifest["shards"][number]];
	const sealed = gunzipSync(readFileSync(join(snapshotDir, ref.file))).toString("utf8");
	const delta = encodeShard({
		version: 4,
		machineId: before.machineId,
		month: "2026-10",
		events: [],
		sessions: [],
		quota: [],
		retired: [],
		occupancy: [{ sessionId: id, origin: 0, id: row.id }],
	});
	const measure = Buffer.byteLength;
	// Charge the sealed shard as ballast so the budget holds it plus exactly the delta, or one byte less.
	const padding = 128 * 1024 * 1024 - measure(sealed) - gunzipSync(delta).length + over;
	vi.spyOn(Buffer, "byteLength").mockImplementation(
		(value, encoding) => measure(value, encoding) + (value === sealed ? padding : 0),
	);
	if (fits) {
		await exportStats(agent, out);
		expect(manifest(snapshotDir).shards).toHaveLength(2);
		expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	} else {
		// A coded refusal, not a bare error: the owner learns that no retry of this scan fits.
		await expect(exportStats(agent, out)).rejects.toMatchObject({
			message: expect.stringContaining(
				"then remove pi-session-kit/stats-cache.json from the agent directory to rebuild it; archived sessions stop counting locally, and pass --replace-harnesses to publish the reduced scan without retained history",
			),
			refusal: "history-over-budget",
		});
		expect(manifest(snapshotDir)).toEqual(before);
	}
});

it("omits the replacement advice from an over-budget refusal that already replaces", async () => {
	const path = join(agent, "sessions", "fixture.jsonl");
	sessionFile(path, {
		startMs: utc("2026-10-01"),
		lines: [assistantLine({ ms: utc("2026-10-01"), provider: "physical", model: "fixture", input: 7 })],
	});
	const measure = Buffer.byteLength;
	vi.spyOn(Buffer, "byteLength").mockImplementation((value, encoding) =>
		typeof value === "string" && value.startsWith('{"v":') && JSON.parse(value).e.length > 0
			? 128 * 1024 * 1024 + 1
			: measure(value, encoding),
	);
	const refusal = await exportStats(agent, out, undefined, { replaceHarnesses: true }).catch((error: unknown) => error);
	expect(refusal).toMatchObject({ refusal: "history-over-budget" });
	expect((refusal as Error).message).toContain(
		"then remove pi-session-kit/stats-cache.json from the agent directory to rebuild it; archived sessions stop counting locally",
	);
	expect((refusal as Error).message).not.toContain("--replace-harnesses");
	rmSync(path);
	await expect(exportStats(agent, out, undefined, { replaceHarnesses: true })).rejects.toMatchObject({
		refusal: "history-over-budget",
	});
	rmSync(join(agent, "pi-session-kit", "stats-cache.json"));
	await expect(exportStats(agent, out, undefined, { replaceHarnesses: true })).resolves.toBeDefined();
});

it.each([1, 2])("refuses a retired v%i manifest with a code, and replaces it only on request", async (version) => {
	sessionFile(join(agent, "sessions", "fixture.jsonl"), {
		startMs: utc("2026-10-01"),
		lines: [assistantLine({ ms: utc("2026-10-01"), provider: "physical", model: "fixture", input: 7 })],
	});
	const first = await exportStats(agent, out);
	const path = join(first.snapshotDir, "manifest.json");
	writeFileSync(path, JSON.stringify({ ...manifest(first.snapshotDir), version }));
	const retired = readFileSync(path);
	await expect(exportStats(agent, out)).rejects.toMatchObject({
		message: expect.stringContaining(`snapshot format v${version}`),
		refusal: "manifest-retired-format",
	});
	expect(readFileSync(path)).toEqual(retired);
	await exportStats(agent, out, undefined, { replaceHarnesses: true });
	expect(manifest(first.snapshotDir).version).toBe(3);
});

it("refuses a retired manifest even when it carries no readable exportedAt", async () => {
	const first = await exportStats(agent, out);
	writeFileSync(join(first.snapshotDir, "manifest.json"), JSON.stringify({ version: 1 }));
	await expect(exportStats(agent, out)).rejects.toMatchObject({ refusal: "manifest-retired-format" });
});

it("bounds a replacement of a retired manifest by the readable exportedAt it carries", async () => {
	sessionFile(join(agent, "sessions", "fixture.jsonl"), {
		startMs: utc("2026-10-01"),
		lines: [assistantLine({ ms: utc("2026-10-01"), provider: "physical", model: "fixture", input: 7 })],
	});
	const first = await exportStats(agent, out);
	const ahead = Date.now() + 24 * 60 * 60 * 1000;
	writeFileSync(
		join(first.snapshotDir, "manifest.json"),
		JSON.stringify({ ...manifest(first.snapshotDir), version: 2, exportedAt: ahead }),
	);
	rmSync(outboxStatePath(agent, first.snapshotDir).replace(/\.json$/, ".published.json"), { force: true });
	await exportStats(agent, out, undefined, { replaceHarnesses: true });
	expect(manifest(first.snapshotDir).exportedAt).toBeGreaterThan(ahead);
});

it("refuses with a code when a kept sealed shard no longer fits after the month delta", async () => {
	sessionFile(join(agent, "sessions", "fixture.jsonl"), {
		startMs: utc("2026-09-10"),
		lines: [assistantLine({ ms: utc("2026-09-10"), provider: "physical", model: "fixture", input: 7 })],
	});
	const september = { ...session(1), startMs: utc("2026-09-01"), endMs: utc("2026-09-01") };
	const { before, snapshotDir } = await sealedFixture([
		{ month: "2026-09", sessions: [september] },
		{ sessions: [session(2)] },
	]);
	// A new September call gives the month a delta of its own.
	sessionFile(join(agent, "sessions", "fixture.jsonl"), {
		startMs: utc("2026-09-10"),
		lines: [7, 8].map((input) =>
			assistantLine({ ms: utc("2026-09-10", input), provider: "physical", model: "fixture", input }),
		),
	});
	const texts = before.shards.map((ref) => gunzipSync(readFileSync(join(snapshotDir, ref.file))).toString("utf8"));
	const october = texts.at(-1);
	const measure = Buffer.byteLength;
	// Every kept shard fits exactly when read, but September's new delta, charged first, leaves no room for October's.
	const padding = 128 * 1024 * 1024 - texts.reduce((sum, text) => sum + measure(text), 0);
	vi.spyOn(Buffer, "byteLength").mockImplementation(
		(value, encoding) => measure(value, encoding) + (value === october ? padding : 0),
	);
	await expect(exportStats(agent, out)).rejects.toMatchObject({ refusal: "history-over-budget" });
	expect(manifest(snapshotDir)).toEqual(before);
});

it("compaction respects machine expansion budget", async () => {
	const dense = session(100);
	const events = Array.from({ length: 8000 }, (_, i) => event(i + 1, dense.id));
	const { before, snapshotDir } = await sealedFixture([
		{ month: "2026-09" },
		{},
		{ events, sessions: [dense] },
		...Array.from({ length: 31 }, (_, i) => ({ sessions: [session(i + 1)] })),
	]);
	const expanded = before.shards.map((ref) => gunzipSync(readFileSync(join(snapshotDir, ref.file))).toString());
	const padding = 128 * 1024 * 1024 - expanded.reduce((sum, json) => sum + Buffer.byteLength(json), 0) - 100;
	// Charge unchanged September's authenticated wire as ballast without allocating 128 MiB per test worker.
	const measure = Buffer.byteLength;
	vi.spyOn(Buffer, "byteLength").mockImplementation(
		(value, encoding) => measure(value, encoding) + (value === expanded[0] ? padding : 0),
	);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	const orphanBytes = gzipSync(expanded[0] ?? "", { level: 0 });
	const orphanHash = createHash("sha256").update(orphanBytes).digest("hex");
	const orphan = join(snapshotDir, `2026-09-${orphanHash}.json.gz`);
	writeFileSync(orphan, orphanBytes);
	const files = readdirSync(snapshotDir).sort();
	await expect(exportStats(agent, out)).rejects.toThrow("Machine snapshot exceeds 128 MiB expanded");
	expect(manifest(snapshotDir)).toEqual(before);
	expect(readdirSync(snapshotDir).sort()).toEqual(files);
	expect(readFileSync(orphan)).toEqual(orphanBytes);
	expect(await importStats(join(root, "fresh"), out)).toMatchObject({ imported: 1, problems: [] });
});

it("reports one generated shard over 128 MiB expanded as the machine budget and keeps last-good", async () => {
	const { before, snapshotDir } = await sealedFixture([
		{},
		{ quota: [quotaRow(32)] },
		...filler,
		{ quota: [quotaRow(31)] },
	]);
	const sealed = new Set(
		before.shards.map((ref) => gunzipSync(readFileSync(join(snapshotDir, ref.file))).toString("utf8")),
	);
	const files = readdirSync(snapshotDir).sort();
	const original = Buffer.byteLength;
	// Only the newly generated compacted shard is oversized; every sealed shard still fits.
	const measure = vi
		.spyOn(Buffer, "byteLength")
		.mockImplementation((value, encoding) =>
			typeof value === "string" && value.startsWith('{"v":3,') && !sealed.has(value)
				? 128 * 1024 * 1024 + 1
				: original(value, encoding),
		);
	try {
		await expect(exportStats(agent, out)).rejects.toThrow("Machine snapshot exceeds 128 MiB expanded");
	} finally {
		measure.mockRestore();
	}
	expect(manifest(snapshotDir)).toEqual(before);
	expect(readdirSync(snapshotDir).sort()).toEqual(files);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
});

it.each(["partial shard write", "manifest rename"])("keeps the old generation after a %s failure", async (failure) => {
	const { before, snapshotDir } = await sealedFixture([
		{},
		{ quota: [quotaRow(32)] },
		{ quota: [quotaRow(31)] },
		...filler,
	]);
	const path = join(snapshotDir, "manifest.json");
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	const oldFiles = new Set(before.shards.map((ref) => join(snapshotDir, ref.file)));
	let unpublished: string | undefined;
	vi.mocked(writeFile).mockImplementation(async (file, data, options) => {
		if (String(file).endsWith(".json.gz") && !oldFiles.has(String(file))) {
			unpublished = String(file);
			if (failure === "partial shard write" && Buffer.isBuffer(data)) {
				await actual.writeFile(file, data.subarray(0, 7), options);
				throw new Error(failure);
			}
		}
		await actual.writeFile(file, data, options);
	});
	vi.mocked(rename).mockImplementation(async (from, to) => {
		if (to === path && failure === "manifest rename") throw new Error(failure);
		await actual.rename(from, to);
	});
	await expect(exportStats(agent, out)).rejects.toThrow(failure);
	if (!unpublished) throw new Error("No new compacted shard was written");
	const bytes = readFileSync(unpublished);
	if (failure === "partial shard write") expect(bytes.length).toBe(7);
	else expect(() => gunzipSync(bytes)).not.toThrow();
	expect(manifest(snapshotDir)).toEqual(before);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	vi.mocked(rename).mockRestore();
	vi.mocked(writeFile).mockRestore();
	await exportStats(agent, out);
	expect(manifest(snapshotDir).shards.length).toBeLessThan(before.shards.length);
	expect(await importStats(join(root, "fresh"), out)).toMatchObject({ imported: 1, problems: [] });
});

it.each(["previous manifest read", "manifest rename", "pruning", "state recording"])(
	"holds the export lock during %s",
	async (checkpoint) => {
		const seed = (input: number) =>
			sessionFile(join(agent, "sessions", "active.jsonl"), {
				startMs: utc("2026-11-01"),
				lines: [assistantLine({ ms: utc("2026-11-01"), provider: "physical", model: "fixture", input })],
			});
		seed(3);
		const first = await exportStats(agent, out);
		const path = join(first.snapshotDir, "manifest.json");
		const stale = manifest(first.snapshotDir).shards[0];
		if (!stale) throw new Error("Missing obsolete shard");
		const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		let pause!: () => void;
		const paused = new Promise<void>((resolve) => {
			pause = resolve;
		});
		let resume!: () => void;
		const release = new Promise<void>((resolve) => {
			resume = resolve;
		});
		let blocked = false;
		const barrier = async () => {
			if (blocked) return;
			blocked = true;
			pause();
			await release;
		};
		vi.mocked(readFile).mockImplementation(async (...args) => {
			if (checkpoint === "previous manifest read" && args[0] === path) await barrier();
			return actual.readFile(...args);
		});
		vi.mocked(rename).mockImplementation(async (from, to) => {
			if (checkpoint === "manifest rename" && to === path) await barrier();
			if (checkpoint === "state recording" && to === outboxStatePath(agent, first.snapshotDir)) await barrier();
			await actual.rename(from, to);
		});
		vi.mocked(unlink).mockImplementation(async (file) => {
			if (checkpoint === "pruning" && file === join(first.snapshotDir, stale.file)) await barrier();
			await actual.unlink(file);
		});
		seed(7);
		const a = exportStats(agent, out);
		try {
			await Promise.race([paused, a]);
			expect(blocked).toBe(true);
			await expect(exportStats(agent, out)).rejects.toMatchObject({
				code: "EEXIST",
				path: join(first.snapshotDir, ".export.lock"),
			});
		} finally {
			resume();
			await a;
		}
		expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
		expect((await loadCombined(viewer)).calls.map((call) => call.input)).toEqual([7]);
		seed(13);
		await exportStats(agent, out);
		expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
		expect((await loadCombined(viewer)).calls.map((call) => call.input)).toEqual([13]);
	},
);

it("fails closed when a racing writer releases its lock before the age check", async () => {
	const { snapshotDir } = await exportStats(agent, out);
	const lock = join(snapshotDir, ".export.lock");
	mkdirSync(lock);
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	vi.mocked(lstat).mockImplementation(async (path, options) => {
		if (path === lock) await actual.rmdir(lock);
		return actual.lstat(path, options);
	});
	await expect(exportStats(agent, out)).rejects.toMatchObject({
		code: "EEXIST",
		message: expect.stringContaining(`Export lock is held at ${JSON.stringify(lock)} (age unknown); retry`),
	});
	await expect(exportStats(agent, out)).resolves.toMatchObject({ snapshotDir });
});

it("surfaces a lock inspection failure other than a release race", async () => {
	const { snapshotDir } = await exportStats(agent, out);
	const lock = join(snapshotDir, ".export.lock");
	mkdirSync(lock);
	const denied = Object.assign(new Error("stat denied"), { code: "EACCES" });
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	vi.mocked(lstat).mockImplementation(async (path, options) => {
		if (path === lock) throw denied;
		return actual.lstat(path, options);
	});
	await expect(exportStats(agent, out)).rejects.toMatchObject({
		code: "EACCES",
		path: lock,
		cause: denied,
		message: `Export lock exists at ${JSON.stringify(lock)} but could not be inspected (EACCES); verify no export, restore or cleanup is running before removing the lock directory`,
	});
});

it("preserves non-contention errors when acquiring the lock", async () => {
	const { snapshotDir } = await exportStats(agent, out);
	const lock = join(snapshotDir, ".export.lock");
	const denied = Object.assign(new Error("lock denied"), { code: "EACCES" });
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	vi.mocked(mkdir).mockImplementation(async (path, options) => {
		if (path === lock) throw denied;
		return actual.mkdir(path, options);
	});
	await expect(exportStats(agent, out)).rejects.toBe(denied);
});

it.each(["published", "failed", "refused"])("keeps the %s export outcome when unlocking fails", async (outcome) => {
	const ms = utc("2026-11-01");
	sessionFile(join(agent, "sessions", "new.jsonl"), {
		startMs: ms,
		lines: [assistantLine({ ms, provider: "physical", model: "fixture", input: 7 })],
	});
	const denied = Object.assign(new Error("unlock denied"), { code: "EACCES" });
	let shardsAtUnlock: number | undefined;
	let lock = "";
	vi.mocked(rmdir).mockImplementationOnce(async (path) => {
		lock = String(path);
		if (outcome === "published") shardsAtUnlock = manifest(dirname(lock)).shards.length;
		throw denied;
	});
	if (outcome === "failed") {
		const failure = new Error("manifest rename failed");
		const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		vi.mocked(rename).mockImplementation(async (from, to) => {
			if (basename(String(to)) === "manifest.json") throw failure;
			await actual.rename(from, to);
		});
		const error = await exportStats(agent, out).then(
			() => undefined,
			(reason: unknown) => reason,
		);
		// The primary failure stays first; the unlock failure is a named secondary diagnostic.
		expect(error).toBeInstanceOf(AggregateError);
		expect(error).toMatchObject({ errors: [failure, denied], cause: failure });
		expect((error as Error).message).toBe(
			`Error: manifest rename failed\ncould not release export lock ${JSON.stringify(lock)}; check permissions and remove it only after verifying no export, restore or cleanup is running`,
		);
	} else if (outcome === "refused") {
		const state = join(agent, "pi-session-kit", "export-state.json");
		mkdirSync(dirname(state), { recursive: true });
		writeFileSync(state, "{");
		const error = await exportStats(agent, out).catch((reason: unknown) => reason);
		// A refusal stays top-level and keeps its code; the aggregate is only its cause.
		expect(error).toBeInstanceOf(ExportRefusal);
		expect(error).not.toBeInstanceOf(AggregateError);
		const refused = `Invalid export state in ${JSON.stringify(state)}: not valid JSON`;
		expect(error).toMatchObject({
			refusal: "export-state-invalid",
			message: `${refused}\ncould not release export lock ${JSON.stringify(lock)}; check permissions and remove it only after verifying no export, restore or cleanup is running`,
		});
		const cause = (error as Error).cause;
		expect(cause).toBeInstanceOf(AggregateError);
		expect((cause as AggregateError).errors).toEqual([expect.objectContaining({ message: refused }), denied]);
		expect((cause as AggregateError).errors[0]).toBeInstanceOf(ExportRefusal);
	} else {
		const result = await exportStats(agent, out);
		expect(shardsAtUnlock).toBe(1);
		expect(result.warnings).toEqual([
			expect.stringContaining(
				`could not release export lock ${JSON.stringify(join(result.snapshotDir, ".export.lock"))}`,
			),
		]);
		expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
		expect((await loadCombined(viewer)).calls.map((row) => row.input)).toEqual([7]);
	}
	expect(rmdir).toHaveBeenCalledOnce();
});

it("appends a delta when distinct sessions share a preserved entry identity", async () => {
	const a = join(agent, "sessions", "a.jsonl");
	const b = join(agent, "sessions", "b.jsonl");
	const row = (id: string, input: number) => {
		const value = JSON.parse(assistantLine({ ms: utc("2026-10-01"), provider: "physical", model: "fixture", input }));
		value.id = id;
		return JSON.stringify(value);
	};
	const firstCall = row("deadbeef", 7);
	sessionFile(a, { startMs: utc("2026-10-01"), lines: [firstCall] });
	sessionFile(b, { startMs: utc("2026-10-01"), lines: [row("deadbeef", 9)] });
	const first = await exportStats(agent, out);
	const before = manifest(first.snapshotDir);
	expect(before.shards).toHaveLength(1);
	sessionFile(a, { startMs: utc("2026-10-01"), lines: [firstCall, row("late", 11)] });
	await exportStats(agent, out);
	const after = manifest(first.snapshotDir);
	expect(after.shards).toEqual(expect.arrayContaining(before.shards));
	// One base plus one late delta. A single replacement file would reproduce the regeneration bug.
	expect(after.shards).toHaveLength(2);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	expect((await loadCombined(viewer)).calls).toHaveLength(3);
});

it("keeps unidentified legacy events stable across repeated sealed-month exports", async () => {
	const row = JSON.parse(assistantLine({ ms: utc("2026-10-01"), provider: "physical", model: "fixture", input: 7 }));
	delete row.id;
	sessionFile(join(agent, "sessions", "fixture.jsonl"), { startMs: utc("2026-10-01"), lines: [JSON.stringify(row)] });
	const first = await exportStats(agent, out);
	const before = manifest(first.snapshotDir);
	await exportStats(agent, out);
	expect(manifest(first.snapshotDir).shards).toEqual(before.shards);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	expect((await loadCombined(viewer)).calls).toHaveLength(1);
});

/**
 * The refusal for an ordinary export whose next instant falls in a later month than its clock. It clears
 * with time, so it is a plain `Error` with no refusal code: callers retry it.
 */
const laterMonth = (now: number, published: number, month: string) => ({
	name: "Error",
	message:
		`Clock (${new Date(now).toISOString()}) is in an earlier month than the next export after the last ` +
		`published one (${new Date(published).toISOString()}); publishing would seal months this clock has ` +
		`not left. Fix the clock or wait until ${month}, or pass --replace-harnesses to publish ` +
		"without published history absent from this scan",
});

it("clock rollback preserves sealed history", async () => {
	const path = join(agent, "sessions", "fixture.jsonl");
	const call = (day: string, input: number) =>
		assistantLine({ ms: utc(day), provider: "physical", model: "fixture", input });
	vi.mocked(Date.now).mockReturnValue(utc("2026-10-20"));
	sessionFile(path, { startMs: utc("2026-10-20"), lines: [call("2026-10-20", 7)] });
	const first = await exportStats(agent, out);
	// November seals October; the archived call then exists only in published history.
	vi.mocked(Date.now).mockReturnValue(utc("2026-11-02"));
	await exportStats(agent, out);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	const manifestPath = join(first.snapshotDir, "manifest.json");
	const bytes = readFileSync(manifestPath);
	const files = readdirSync(first.snapshotDir).sort();
	rmSync(path);
	rmSync(join(agent, "pi-session-kit", "stats-cache.json"));
	// Back in October, a new call: publishing after the November export would seal October while this
	// clock is in it, so the ordinary export refuses and the published history stays as it was.
	vi.mocked(Date.now).mockReturnValue(utc("2026-10-25"));
	sessionFile(join(agent, "sessions", "late.jsonl"), { startMs: utc("2026-10-25"), lines: [call("2026-10-25", 8)] });
	await expect(exportStats(agent, out)).rejects.toMatchObject(
		laterMonth(utc("2026-10-25"), utc("2026-11-02"), "2026-11"),
	);
	expect(readFileSync(manifestPath)).toEqual(bytes);
	expect(readdirSync(first.snapshotDir).sort()).toEqual(files);
	expect(existsSync(join(agent, "pi-session-kit", "stats-cache.json"))).toBe(false);
	// An explicit replacement is monotonic: viewers import it, and it drops what the scan lacks.
	const replaced = await exportStats(agent, out, undefined, { replaceHarnesses: true });
	expect(replaced.warnings?.[0]).toMatch(/^clock is behind the last published export/);
	expect(manifest(first.snapshotDir).exportedAt).toBe(utc("2026-11-02") + 1);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	expect((await loadCombined(viewer)).calls.map((c) => c.input)).toEqual([8]);
});

it("does not prematurely seal a newly seen wall month", async () => {
	const path = join(agent, "sessions", "fixture.jsonl");
	const watermark = utc("2026-11-02") + 300 * 86_400_000;
	sessionFile(path, {
		startMs: utc("2026-11-01"),
		lines: [assistantLine({ ms: utc("2026-11-01"), provider: "physical", model: "fixture", input: 7 })],
	});
	const first = await exportStats(agent, out, undefined, { replaceHarnesses: true });
	const manifestPath = join(first.snapshotDir, "manifest.json");
	writeFileSync(manifestPath, JSON.stringify({ ...manifest(first.snapshotDir), exportedAt: watermark }));
	const bytes = readFileSync(manifestPath);
	// Publishing after the watermark would seal November with this call in it, so deleting it later could
	// never remove it: refused, nothing published.
	await expect(exportStats(agent, out)).rejects.toMatchObject(laterMonth(utc("2026-11-02"), watermark, "2027-08"));
	expect(readFileSync(manifestPath)).toEqual(bytes);
	// November stays open while the wall clock is in it: a deleted transcript leaves the next publication.
	rmSync(path);
	rmSync(join(agent, "pi-session-kit", "stats-cache.json"));
	await exportStats(agent, out, undefined, { replaceHarnesses: true });
	expect(manifest(first.snapshotDir)).toMatchObject({ exportedAt: watermark + 1, shards: [] });
});

it("refuses an ordinary export whose next instant crosses into the next month", async () => {
	const last = Date.UTC(2026, 10, 30, 23, 59, 59, 999);
	vi.mocked(Date.now).mockReturnValue(last);
	sessionFile(join(agent, "sessions", "fixture.jsonl"), {
		startMs: utc("2026-11-01"),
		lines: [assistantLine({ ms: utc("2026-11-01"), provider: "physical", model: "fixture", input: 7 })],
	});
	const first = await exportStats(agent, out);
	await expect(exportStats(agent, out)).rejects.toMatchObject(laterMonth(last, last, "2026-12"));
	vi.mocked(Date.now).mockReturnValue(last + 1);
	expect((await exportStats(agent, out)).warnings).toBeUndefined();
	expect(manifest(first.snapshotDir).exportedAt).toBe(last + 1);
});

it("publishes a same-month clock rollback strictly after the last published export", async () => {
	const path = join(agent, "sessions", "fixture.jsonl");
	const line = (input: number) =>
		assistantLine({ ms: utc("2026-11-01"), provider: "physical", model: "fixture", input });
	sessionFile(path, { startMs: utc("2026-11-01"), lines: [line(7)] });
	const first = await exportStats(agent, out);
	expect(manifest(first.snapshotDir).exportedAt).toBe(utc("2026-11-02"));
	// Exporting again within the same millisecond is not a clock problem: no warning, still strictly later.
	expect((await exportStats(agent, out)).warnings).toBeUndefined();
	expect(manifest(first.snapshotDir).exportedAt).toBe(utc("2026-11-02") + 1);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	sessionFile(path, { startMs: utc("2026-11-01"), lines: [line(7), line(8)] });
	vi.mocked(Date.now).mockReturnValue(utc("2026-11-02") - 1);
	const behind = await exportStats(agent, out);
	expect(behind.warnings?.[0]).toMatch(/^clock is behind the last published export/);
	expect(manifest(first.snapshotDir)).toMatchObject({
		exportedAt: utc("2026-11-02") + 2,
		lastGoodAt: { pi: utc("2026-11-02") + 2 },
	});
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	expect((await loadCombined(viewer)).calls.map((c) => c.input).sort()).toEqual([7, 8]);
	// A clock past the published export publishes its own instant again.
	vi.mocked(Date.now).mockReturnValue(utc("2026-11-03"));
	expect((await exportStats(agent, out)).warnings).toBeUndefined();
	expect(manifest(first.snapshotDir).exportedAt).toBe(utc("2026-11-03"));
});

it("deletes from the active month under a same-month rollback while archived sealed rows survive", async () => {
	const call = (day: string, input: number) =>
		assistantLine({ ms: utc(day), provider: "physical", model: "fixture", input });
	const october = join(agent, "sessions", "october.jsonl");
	const november = join(agent, "sessions", "november.jsonl");
	vi.mocked(Date.now).mockReturnValue(utc("2026-10-20"));
	sessionFile(october, { startMs: utc("2026-10-20"), lines: [call("2026-10-20", 7)] });
	const first = await exportStats(agent, out);
	// November seals October.
	vi.mocked(Date.now).mockReturnValue(utc("2026-11-03"));
	const kept = call("2026-11-01", 8);
	sessionFile(november, { startMs: utc("2026-11-01"), lines: [kept, call("2026-11-02", 9)] });
	await exportStats(agent, out);
	const sealed = manifest(first.snapshotDir).shards.filter((ref) => ref.month === "2026-10");
	expect(sealed).toHaveLength(1);
	// October's transcript is gone, so its call lives only in published history; November loses a call.
	rmSync(october);
	rmSync(join(agent, "pi-session-kit", "stats-cache.json"));
	sessionFile(november, { startMs: utc("2026-11-01"), lines: [kept] });
	// A clock rolled back within November still publishes, after the November export.
	vi.mocked(Date.now).mockReturnValue(utc("2026-11-02", 18));
	const behind = await exportStats(agent, out);
	expect(behind.warnings?.[0]).toMatch(/^clock is behind the last published export/);
	expect(manifest(first.snapshotDir).exportedAt).toBe(utc("2026-11-03") + 1);
	expect(manifest(first.snapshotDir).shards.filter((ref) => ref.month === "2026-10")).toEqual(sealed);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	expect((await loadCombined(viewer)).calls.map((c) => c.input)).toEqual([7, 8]);
});

it("keeps a replacement over damaged history monotonic", async () => {
	sessionFile(join(agent, "sessions", "fixture.jsonl"), {
		startMs: utc("2026-11-01"),
		lines: [assistantLine({ ms: utc("2026-11-01"), provider: "physical", model: "fixture", input: 7 })],
	});
	const first = await exportStats(agent, out);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	const shard = manifest(first.snapshotDir).shards[0];
	if (!shard) throw new Error("Missing shard");
	writeFileSync(join(first.snapshotDir, shard.file), "corrupt");
	vi.mocked(Date.now).mockReturnValue(utc("2026-11-01"));
	await exportStats(agent, out, undefined, { replaceHarnesses: true });
	expect(manifest(first.snapshotDir).exportedAt).toBe(utc("2026-11-02") + 1);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
});

describe("implausible watermark", () => {
	const DAY = 86_400_000;
	/** Seal October, then leave it only in published history, with the manifest's `exportedAt` set to `watermark`. */
	const sealWith = async (watermark: number): Promise<{ dir: string; files: string[]; bytes: Buffer }> => {
		const path = join(agent, "sessions", "fixture.jsonl");
		vi.mocked(Date.now).mockReturnValue(utc("2026-10-20"));
		sessionFile(path, {
			startMs: utc("2026-10-20"),
			lines: [assistantLine({ ms: utc("2026-10-20"), provider: "physical", model: "fixture", input: 7 })],
		});
		const first = await exportStats(agent, out);
		vi.mocked(Date.now).mockReturnValue(utc("2026-11-02"));
		await exportStats(agent, out);
		rmSync(path);
		rmSync(join(agent, "pi-session-kit", "stats-cache.json"));
		const file = join(first.snapshotDir, "manifest.json");
		writeFileSync(file, JSON.stringify({ ...manifest(first.snapshotDir), exportedAt: watermark }));
		return { dir: first.snapshotDir, files: readdirSync(first.snapshotDir).sort(), bytes: readFileSync(file) };
	};
	const refusal = (dir: string, watermark: number, now: number) => ({
		refusal: "watermark-ahead",
		message:
			`Published usage manifest exportedAt (${new Date(watermark).toISOString()}) is more than 366 days ahead ` +
			`of this clock (${new Date(now).toISOString()}) or leaves no instant before year 10000 to publish after ` +
			`it (${JSON.stringify(join(dir, "manifest.json"))}); there is no supported in-place repair ` +
			"(https://github.com/nredd/pi-harness/issues/1327): back up this outbox and publish into a fresh one. " +
			"--replace-harnesses does not bypass this",
	});

	it.each([
		["year +010000", Date.UTC(10000, 0, 1)],
		["the JS max timestamp", 8_640_000_000_000_000],
		["5 years ahead", utc("2031-11-02")],
		["366 days and 1 ms ahead", utc("2026-11-02") + 366 * DAY + 1],
	])("refuses %s, replacement included, and keeps sealed history", async (_, watermark) => {
		const sealed = await sealWith(watermark);
		for (const replaceHarnesses of [false, true])
			await expect(exportStats(agent, out, undefined, { replaceHarnesses })).rejects.toMatchObject(
				refusal(sealed.dir, watermark, utc("2026-11-02")),
			);
		expect(readFileSync(join(sealed.dir, "manifest.json"))).toEqual(sealed.bytes);
		expect(readdirSync(sealed.dir).sort()).toEqual(sealed.files);
	});

	it.each([false, true])(
		"refuses a watermark ahead of damaged history (replaceHarnesses %s)",
		async (replaceHarnesses) => {
			const watermark = utc("2031-11-02");
			const sealed = await sealWith(watermark);
			const shard = manifest(sealed.dir).shards[0];
			if (!shard) throw new Error("Missing shard");
			writeFileSync(join(sealed.dir, shard.file), "corrupt");
			const files = readdirSync(sealed.dir).sort();
			// The damaged-history policy would recommend --replace-harnesses, which cannot bypass this.
			await expect(exportStats(agent, out, undefined, { replaceHarnesses })).rejects.toMatchObject(
				refusal(sealed.dir, watermark, utc("2026-11-02")),
			);
			expect(readFileSync(join(sealed.dir, "manifest.json"))).toEqual(sealed.bytes);
			expect(readdirSync(sealed.dir).sort()).toEqual(files);
			expect(existsSync(join(agent, "pi-session-kit", "stats-cache.json"))).toBe(false);
		},
	);

	it.each([
		["30 days", 30 * DAY],
		["exactly 366 days", 366 * DAY],
	])("refuses an ordinary export behind a watermark %s ahead; a replacement publishes after it", async (_, lead) => {
		const watermark = utc("2026-11-02") + lead;
		const sealed = await sealWith(watermark);
		await expect(exportStats(agent, out)).rejects.toMatchObject(
			laterMonth(utc("2026-11-02"), watermark, new Date(watermark + 1).toISOString().slice(0, 7)),
		);
		expect(readFileSync(join(sealed.dir, "manifest.json"))).toEqual(sealed.bytes);
		expect(readdirSync(sealed.dir).sort()).toEqual(sealed.files);
		const result = await exportStats(agent, out, undefined, { replaceHarnesses: true });
		expect(result.warnings?.[0]).toMatch(/^clock is behind the last published export/);
		expect(manifest(sealed.dir).exportedAt).toBe(watermark + 1);
	});

	it("refuses a publication instant past year 9999", async () => {
		const last = Date.UTC(9999, 11, 31, 23, 59, 59, 999);
		vi.mocked(Date.now).mockReturnValue(last);
		const first = await exportStats(agent, out);
		const bytes = readFileSync(join(first.snapshotDir, "manifest.json"));
		await expect(exportStats(agent, out)).rejects.toMatchObject(refusal(first.snapshotDir, last, last));
		expect(readFileSync(join(first.snapshotDir, "manifest.json"))).toEqual(bytes);
	});
});

it("checks and publishes one export instant taken before the published manifest is read", async () => {
	sessionFile(join(agent, "sessions", "fixture.jsonl"), {
		startMs: utc("2026-11-01"),
		lines: [assistantLine({ ms: utc("2026-11-01"), provider: "physical", model: "fixture", input: 7 })],
	});
	const first = await exportStats(agent, out);
	const manifestPath = join(first.snapshotDir, "manifest.json");
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	// The clock moves while the manifest is read: a later capture or a second read would see it.
	const advanceDuringRead = (to: number) =>
		vi.mocked(readFile).mockImplementation(async (path, options) => {
			if (path === manifestPath) vi.mocked(Date.now).mockReturnValue(to);
			return actual.readFile(path, options);
		});
	vi.mocked(Date.now).mockReturnValue(utc("2026-11-02") - 1);
	advanceDuringRead(utc("2026-11-03"));
	expect((await exportStats(agent, out)).warnings?.[0]).toMatch(/^clock is behind the last published export/);
	expect(manifest(first.snapshotDir)).toMatchObject({
		exportedAt: utc("2026-11-02") + 1,
		lastGoodAt: { pi: utc("2026-11-02") + 1 },
	});
	vi.mocked(Date.now).mockReturnValue(utc("2026-11-04"));
	advanceDuringRead(utc("2026-11-05"));
	await exportStats(agent, out);
	expect(manifest(first.snapshotDir)).toMatchObject({
		exportedAt: utc("2026-11-04"),
		lastGoodAt: { pi: utc("2026-11-04") },
	});
});

it.each(["bookkeeping kept", "bookkeeping lost", "no shards"])(
	"treats a deleted manifest as lost history, not a first export (%s)",
	async (variant) => {
		const path = join(agent, "sessions", "fixture.jsonl");
		vi.mocked(Date.now).mockReturnValue(utc("2026-10-20"));
		if (variant !== "no shards")
			sessionFile(path, {
				startMs: utc("2026-10-20"),
				lines: [assistantLine({ ms: utc("2026-10-20"), provider: "physical", model: "fixture", input: 7 })],
			});
		const first = await exportStats(agent, out);
		// November seals October; the archived call then exists only in published history.
		vi.mocked(Date.now).mockReturnValue(utc("2026-11-02"));
		await exportStats(agent, out);
		rmSync(path, { force: true });
		rmSync(join(agent, "pi-session-kit", "stats-cache.json"), { force: true });
		const statePath = outboxStatePath(agent, first.snapshotDir);
		if (variant === "bookkeeping lost") rmSync(statePath);
		rmSync(join(first.snapshotDir, "manifest.json"));
		const files = readdirSync(first.snapshotDir).sort();
		expect(files.length > 0 || variant === "no shards").toBe(true);
		const state = variant === "bookkeeping lost" ? undefined : readFileSync(statePath);
		vi.mocked(Date.now).mockReturnValue(utc("2026-11-03"));
		await expect(exportStats(agent, out)).rejects.toMatchObject({
			message:
				`Published usage manifest is missing from ${JSON.stringify(first.snapshotDir)}, but this outbox published ` +
				"before (its bookkeeping or shard files remain); restore manifest.json from the sync checkout, " +
				"or pass --replace-harnesses to publish without that history",
			refusal: "manifest-missing",
		});
		expect(readdirSync(first.snapshotDir).sort()).toEqual(files);
		if (state) expect(readFileSync(statePath)).toEqual(state);
		else expect(existsSync(statePath)).toBe(false);
		// Accepting the loss is explicit.
		await exportStats(agent, out, undefined, { replaceHarnesses: true });
		expect(manifest(first.snapshotDir).shards).toEqual([]);
	},
);

it("publishes a genuinely first export with no manifest, bookkeeping or shards", async () => {
	sessionFile(join(agent, "sessions", "fixture.jsonl"), {
		startMs: utc("2026-11-01"),
		lines: [assistantLine({ ms: utc("2026-11-01"), provider: "physical", model: "fixture", input: 7 })],
	});
	const result = await exportStats(agent, out);
	expect(result.warnings).toBeUndefined();
	expect(manifest(result.snapshotDir).shards).toHaveLength(1);
});

it.each(["corrupt", "missing"])("keeps the active manifest when one shard among intact ones is %s", async (damage) => {
	const path = join(agent, "sessions", "fixture.jsonl");
	const months = ["2026-08-10", "2026-09-10", "2026-10-10"];
	sessionFile(path, {
		startMs: utc("2026-08-10"),
		lines: months.map((day, i) => {
			const row = JSON.parse(assistantLine({ ms: utc(day), provider: "physical", model: "fixture", input: i + 1 }));
			row.id = `fixture-${i}`;
			return JSON.stringify(row);
		}),
	});
	const first = await exportStats(agent, out);
	const published = manifest(first.snapshotDir);
	expect(published.shards.map((ref) => ref.month)).toEqual(["2026-08", "2026-09", "2026-10"]);
	// The archived calls now exist only in published history.
	rmSync(path);
	rmSync(join(agent, "pi-session-kit", "stats-cache.json"));
	const bad = published.shards[1];
	if (!bad) throw new Error("Missing shard");
	const backup = readFileSync(join(first.snapshotDir, bad.file));
	if (damage === "missing") rmSync(join(first.snapshotDir, bad.file));
	else writeFileSync(join(first.snapshotDir, bad.file), "corrupt");
	const before = readFileSync(join(first.snapshotDir, "manifest.json"));
	const files = readdirSync(first.snapshotDir).sort();
	vi.mocked(Date.now).mockReturnValue(utc("2026-11-03"));
	await expect(exportStats(agent, out)).rejects.toMatchObject({
		message: `Published usage history is unreadable (${bad.file}); restore it from the sync checkout, or pass --replace-harnesses to publish without it`,
		refusal: "history-unreadable",
	});
	expect(readFileSync(join(first.snapshotDir, "manifest.json"))).toEqual(before);
	expect(readdirSync(first.snapshotDir).sort()).toEqual(files);
	// Restoring the shard is enough: the next export publishes over intact history again.
	writeFileSync(join(first.snapshotDir, bad.file), backup);
	await exportStats(agent, out);
	expect(manifest(first.snapshotDir).shards).toEqual(published.shards);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	expect((await loadCombined(viewer)).calls.map((call) => call.input)).toEqual([1, 2, 3]);
});

it("reports published history over the expansion budget apart from files to restore", async () => {
	const path = join(agent, "sessions", "fixture.jsonl");
	sessionFile(path, {
		startMs: utc("2026-09-10"),
		lines: ["2026-09-10", "2026-10-10"].map((day, i) =>
			assistantLine({ ms: utc(day), provider: "physical", model: "fixture", input: i + 1 }),
		),
	});
	const first = await exportStats(agent, out);
	const before = readFileSync(join(first.snapshotDir, "manifest.json"));
	const files = readdirSync(first.snapshotDir).sort();
	const ref = manifest(first.snapshotDir).shards[0];
	if (!ref) throw new Error("Missing shard");
	const text = gunzipSync(readFileSync(join(first.snapshotDir, ref.file))).toString("utf8");
	const measure = Buffer.byteLength;
	// Charge one intact shard past the bound without allocating 128 MiB.
	const spy = vi
		.spyOn(Buffer, "byteLength")
		.mockImplementation((value, encoding) => (value === text ? 128 * 1024 * 1024 + 1 : measure(value, encoding)));
	try {
		await expect(exportStats(agent, out)).rejects.toMatchObject({
			message:
				`Published usage history exceeds the 128 MiB expanded machine budget (from ${ref.file}); those files ` +
				"match the manifest, so restoring them will not help: pass --replace-harnesses to publish without it",
			refusal: "history-over-budget",
		});
	} finally {
		spy.mockRestore();
	}
	expect(readFileSync(join(first.snapshotDir, "manifest.json"))).toEqual(before);
	expect(readdirSync(first.snapshotDir).sort()).toEqual(files);
});

it("names every unreadable shard and replaces history only when the owner asks", async () => {
	const path = join(agent, "sessions", "fixture.jsonl");
	sessionFile(path, {
		startMs: utc("2026-09-10"),
		lines: ["2026-09-10", "2026-10-10"].map((day, i) =>
			assistantLine({ ms: utc(day), provider: "physical", model: "fixture", input: i + 1 }),
		),
	});
	const first = await exportStats(agent, out);
	const refs = manifest(first.snapshotDir).shards;
	for (const ref of refs) writeFileSync(join(first.snapshotDir, ref.file), "corrupt");
	await expect(exportStats(agent, out)).rejects.toThrow(
		`Published usage history is unreadable (${refs.map((ref) => ref.file).join(", ")})`,
	);
	const replaced = await exportStats(agent, out, undefined, { replaceHarnesses: true });
	expect(replaced.warnings ?? []).toEqual([]);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	expect((await loadCombined(viewer)).calls.map((call) => call.input)).toEqual([1, 2]);
});

it("atomically repairs corrupt bytes at an existing content-addressed filename", async () => {
	sessionFile(join(agent, "sessions", "fixture.jsonl"), {
		startMs: utc("2026-10-01"),
		lines: [assistantLine({ ms: utc("2026-10-01"), provider: "physical", model: "fixture", input: 7 })],
	});
	const first = await exportStats(agent, out);
	const ref = manifest(first.snapshotDir).shards[0];
	if (!ref) throw new Error("Missing shard");
	const path = join(first.snapshotDir, ref.file);
	const original = readFileSync(path);
	writeFileSync(path, "corrupt");
	await expect(exportStats(agent, out)).rejects.toThrow(`Published usage history is unreadable (${ref.file})`);
	await exportStats(agent, out, undefined, { replaceHarnesses: true });
	expect(readFileSync(path)).toEqual(original);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
});

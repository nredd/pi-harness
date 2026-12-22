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
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { decodeShard, exportStats, importStats, readGlobal, repairWatermark } from "../../src/stats/snapshot.ts";
import {
	assistantLine,
	denyPathOnRead,
	manifestOf,
	outboxStatePath,
	outboxWatermarkPath,
	sessionFile,
} from "../fixtures/stats/fixtures.ts";

vi.mock("node:fs/promises", async (original) => {
	const actual = await original<typeof import("node:fs/promises")>();
	return { ...actual, readFile: vi.fn(actual.readFile), rename: vi.fn(actual.rename) };
});

/** UTC instants in one month, so no fixture depends on the host time zone or crosses a month. */
const AHEAD = Date.parse("2026-11-20T12:00:00Z");
const WALL = Date.parse("2026-11-02T12:00:00Z");
/** More than 366 days past `AHEAD`. */
const FAR = Date.parse("2028-11-20T12:00:00Z");
const LAST_ISO_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

let root: string;
let agent: string;
let out: string;
beforeEach(({ onTestFinished }) => {
	root = makeTestTempDir("stats-watermark-", onTestFinished);
	agent = join(root, "agent");
	out = join(root, "out");
	vi.spyOn(Date, "now").mockReturnValue(AHEAD);
	sessionFile(join(agent, "sessions", "fixture.jsonl"), {
		startMs: WALL,
		lines: [assistantLine({ ms: WALL, provider: "physical", model: "fixture", input: 1 })],
	});
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.mocked(readFile).mockRestore();
	vi.mocked(rename).mockRestore();
});

const unboundedWarning = (warnings: string[] | undefined): boolean =>
	(warnings ?? []).some((warning) => warning.startsWith("no readable published manifest"));

async function deny(path: string): Promise<void> {
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	vi.mocked(readFile).mockImplementation(denyPathOnRead(actual.readFile, path));
}

it("repairs only the sidecar after a failed manifest rename and preserves sealed history", async () => {
	const viewer = join(root, "viewer");
	const october = Date.parse("2026-10-15T12:00:00Z");
	sessionFile(join(agent, "sessions", "fixture.jsonl"), {
		startMs: october,
		lines: [assistantLine({ ms: october, provider: "fixture", model: "fixture", input: 7 })],
	});
	const published = await exportStats(agent, out);
	const firstManifest = manifestOf(published.snapshotDir);
	const sealedRef = firstManifest.shards.find((ref) => ref.month === "2026-10");
	if (!sealedRef) throw new Error("missing sealed synthetic shard");
	const sealedBytes = readFileSync(join(published.snapshotDir, sealedRef.file));
	const sealedRows = decodeShard(sealedBytes, firstManifest, sealedRef.month).events;
	expect(sealedRows).toHaveLength(1);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	const manifestPath = join(published.snapshotDir, "manifest.json");
	const watermarkPath = outboxWatermarkPath(agent, published.snapshotDir);
	const manifest = readFileSync(manifestPath);
	const files = readdirSync(published.snapshotDir).map(
		(name) => [name, readFileSync(join(published.snapshotDir, name))] as const,
	);
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	vi.mocked(Date.now).mockReturnValue(FAR);
	vi.mocked(rename).mockImplementation(async (from, to) => {
		if (to === manifestPath) throw new Error("manifest rename failed");
		await actual.rename(from, to);
	});
	await expect(exportStats(agent, out)).rejects.toThrow("manifest rename failed");
	vi.mocked(rename).mockRestore();
	vi.mocked(Date.now).mockReturnValue(Date.parse("2026-12-01T12:00:00Z"));
	const before = readdirSync(published.snapshotDir).map(
		(name) => [name, readFileSync(join(published.snapshotDir, name))] as const,
	);
	await repairWatermark(agent, out, AHEAD, FAR);
	expect(readFileSync(manifestPath)).toEqual(manifest);
	for (const [name, bytes] of before) expect(readFileSync(join(published.snapshotDir, name))).toEqual(bytes);
	expect(JSON.parse(readFileSync(watermarkPath, "utf8"))).toEqual({ version: 1, exportedAt: AHEAD });
	rmSync(join(agent, "sessions", "fixture.jsonl"));
	await exportStats(agent, out);
	const shard = files.find(([name]) => name === sealedRef.file);
	if (!shard) throw new Error("missing synthetic shard");
	expect(readFileSync(join(published.snapshotDir, shard[0]))).toEqual(shard[1]);
	const repairedManifest = manifestOf(published.snapshotDir);
	expect(repairedManifest.shards).toContainEqual(sealedRef);
	expect(
		decodeShard(readFileSync(join(published.snapshotDir, sealedRef.file)), repairedManifest, sealedRef.month).events,
	).toEqual(sealedRows);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	const cached = await readGlobal(viewer);
	expect(cached.machines[published.machineId]?.manifest.exportedAt).toBe(repairedManifest.exportedAt);
	expect(repairedManifest.exportedAt).toBeGreaterThan(firstManifest.exportedAt);
	expect(cached.machines[published.machineId]?.wire).toContain(sealedBytes.toString("base64"));
});

it("refuses a symlinked outbox bookkeeping directory without changing it", async () => {
	const published = await exportStats(agent, out);
	const watermark = outboxWatermarkPath(agent, published.snapshotDir);
	writeFileSync(watermark, JSON.stringify({ version: 1, exportedAt: FAR }));
	const directory = join(agent, "pi-session-kit", "outboxes");
	const moved = `${directory}-moved`;
	renameSync(directory, moved);
	chmodSync(moved, 0o755);
	symlinkSync(moved, directory, "dir");
	await expect(repairWatermark(agent, out, AHEAD, FAR)).rejects.toThrow("not a directory owned by this user");
	expect(statSync(moved).mode & 0o777).toBe(0o755);
	expect(JSON.parse(readFileSync(watermark, "utf8")).exportedAt).toBe(FAR);
});

it("refuses stale expectations, lock contention, damaged history and a blocking manifest", async () => {
	const published = await exportStats(agent, out);
	const watermark = outboxWatermarkPath(agent, published.snapshotDir);
	writeFileSync(watermark, JSON.stringify({ version: 1, exportedAt: FAR }));
	await expect(repairWatermark(agent, out, AHEAD - 1, FAR)).rejects.toThrow("do not match");
	await expect(repairWatermark(agent, out, AHEAD, FAR - 1)).rejects.toThrow("do not match");
	mkdirSync(join(published.snapshotDir, ".export.lock"));
	await expect(repairWatermark(agent, out, AHEAD, FAR)).rejects.toThrow();
	rmSync(join(published.snapshotDir, ".export.lock"), { recursive: true });
	const manifest = join(published.snapshotDir, "manifest.json");
	const original = readFileSync(manifest);
	writeFileSync(manifest, "broken");
	await expect(repairWatermark(agent, out, AHEAD, FAR)).rejects.toThrow("complete same-machine");
	await expect(exportStats(agent, out)).rejects.toThrow("No safe sidecar-only repair is available");
	await expect(exportStats(agent, out)).rejects.not.toThrow("node <artifact> repair-watermark");
	writeFileSync(manifest, original);
	const shard = readdirSync(published.snapshotDir).find((name) => name.endsWith(".json.gz"));
	if (!shard) throw new Error("missing synthetic shard");
	const shardPath = join(published.snapshotDir, shard);
	const shardBytes = readFileSync(shardPath);
	rmSync(shardPath);
	await expect(repairWatermark(agent, out, AHEAD, FAR)).rejects.toThrow("complete same-machine");
	await expect(exportStats(agent, out)).rejects.toThrow("No safe sidecar-only repair is available");
	await expect(exportStats(agent, out)).rejects.not.toThrow("node <artifact> repair-watermark");
	writeFileSync(shardPath, shardBytes);
	vi.mocked(Date.now).mockReturnValue(WALL - 400 * 24 * 60 * 60 * 1000);
	await expect(repairWatermark(agent, out, AHEAD, FAR)).rejects.toThrow("cannot safely unblock");
	await expect(exportStats(agent, out)).rejects.toThrow("No safe sidecar-only repair is available");
	await expect(exportStats(agent, out)).rejects.not.toThrow("node <artifact> repair-watermark");
	expect(JSON.parse(readFileSync(watermark, "utf8")).exportedAt).toBe(FAR);
});

it("rejects invalid sidecars, unrelated blocks and missing snapshots", async () => {
	const published = await exportStats(agent, out);
	const watermark = outboxWatermarkPath(agent, published.snapshotDir);
	const manifestPath = join(published.snapshotDir, "manifest.json");
	const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
	const absent = join(out, "absent");
	await expect(repairWatermark(agent, absent, AHEAD, FAR)).rejects.toThrow();
	expect(existsSync(absent)).toBe(false);
	for (const value of [
		{ version: 2, exportedAt: FAR },
		{ version: 1, exportedAt: "bad" },
		{ version: 1, exportedAt: 253402300800000 },
		{ version: 1, exportedAt: FAR, extra: true },
	]) {
		writeFileSync(watermark, JSON.stringify(value));
		await expect(repairWatermark(agent, out, AHEAD, FAR)).rejects.toThrow();
	}
	for (const sidecar of [AHEAD, AHEAD - 1, AHEAD + 1000]) {
		writeFileSync(watermark, JSON.stringify({ version: 1, exportedAt: sidecar }));
		await expect(repairWatermark(agent, out, AHEAD, sidecar)).rejects.toThrow("cannot safely unblock");
	}
	writeFileSync(watermark, JSON.stringify({ version: 1, exportedAt: FAR }));
	manifest.machineId = "00000000-0000-4000-8000-000000000000";
	writeFileSync(manifestPath, JSON.stringify(manifest));
	await expect(repairWatermark(agent, out, AHEAD, FAR)).rejects.toThrow("complete same-machine");
	await expect(exportStats(agent, out)).rejects.toThrow("No safe sidecar-only repair is available");
	rmSync(manifestPath);
	await expect(repairWatermark(agent, out, AHEAD, FAR)).rejects.toThrow("complete same-machine");
	await expect(exportStats(agent, out)).rejects.toThrow("No safe sidecar-only repair is available");
	await expect(exportStats(agent, out)).rejects.not.toThrow("node <artifact> repair-watermark");
});

it("refuses a fractional manifest watermark without suggesting repair", async () => {
	const published = await exportStats(agent, out);
	const watermark = outboxWatermarkPath(agent, published.snapshotDir);
	const path = join(published.snapshotDir, "manifest.json");
	const manifest = manifestOf(published.snapshotDir);
	manifest.exportedAt = AHEAD + 0.5;
	writeFileSync(path, JSON.stringify(manifest));
	writeFileSync(watermark, JSON.stringify({ version: 1, exportedAt: FAR }));
	await expect(exportStats(agent, out)).rejects.toThrow("No safe sidecar-only repair is available");
	await expect(exportStats(agent, out)).rejects.not.toThrow("node <artifact> repair-watermark");
	await expect(repairWatermark(agent, out, manifest.exportedAt, FAR)).rejects.toThrow("cannot safely unblock");
	expect(JSON.parse(readFileSync(watermark, "utf8")).exportedAt).toBe(FAR);
});

it("repairs a sidecar that alone exhausts the ISO timestamp range", async () => {
	const published = await exportStats(agent, out);
	const watermark = outboxWatermarkPath(agent, published.snapshotDir);
	const last = 253402300799999;
	writeFileSync(watermark, JSON.stringify({ version: 1, exportedAt: last }));
	vi.mocked(Date.now).mockReturnValue(last - 1000);
	await repairWatermark(agent, out, AHEAD, last);
	expect(JSON.parse(readFileSync(watermark, "utf8")).exportedAt).toBe(AHEAD);
});

it("refuses when the manifest still forces a later month or exceeds the ISO limit", async () => {
	const published = await exportStats(agent, out);
	const watermark = outboxWatermarkPath(agent, published.snapshotDir);
	writeFileSync(watermark, JSON.stringify({ version: 1, exportedAt: FAR }));
	vi.mocked(Date.now).mockReturnValue(Date.parse("2026-10-31T23:59:59Z"));
	await expect(repairWatermark(agent, out, AHEAD, FAR)).rejects.toThrow("cannot safely unblock");
	await expect(exportStats(agent, out)).rejects.toThrow("No safe sidecar-only repair is available");
	await expect(exportStats(agent, out)).rejects.not.toThrow("node <artifact> repair-watermark");
	const path = join(published.snapshotDir, "manifest.json");
	const manifest = JSON.parse(readFileSync(path, "utf8"));
	manifest.exportedAt = 253402300799999;
	writeFileSync(path, JSON.stringify(manifest));
	writeFileSync(watermark, JSON.stringify({ version: 1, exportedAt: 253402300799999 }));
	vi.mocked(Date.now).mockReturnValue(253402300799999);
	await expect(repairWatermark(agent, out, 253402300799999, 253402300799999)).rejects.toThrow();
});

it("records the published exportedAt beside the outbox bookkeeping", async () => {
	const published = await exportStats(agent, out);
	expect(JSON.parse(readFileSync(outboxWatermarkPath(agent, published.snapshotDir), "utf8"))).toEqual({
		version: 1,
		exportedAt: AHEAD,
	});
	expect(manifestOf(published.snapshotDir).exportedAt).toBe(AHEAD);
});

it.each([
	{ label: "a corrupt manifest", replaceHarnesses: false, damage: "corrupt" },
	{ label: "a corrupt manifest under --replace-harnesses", replaceHarnesses: true, damage: "corrupt" },
	{ label: "a denied manifest under --replace-harnesses", replaceHarnesses: true, damage: "deny" },
	{ label: "a missing manifest under --replace-harnesses", replaceHarnesses: true, damage: "remove" },
])("follows the recorded watermark over $label", async ({ replaceHarnesses, damage }) => {
	const viewer = join(root, "viewer");
	const published = await exportStats(agent, out);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
	const manifest = join(published.snapshotDir, "manifest.json");
	if (damage === "corrupt") writeFileSync(manifest, "corrupt");
	else if (damage === "deny") await deny(manifest);
	else rmSync(manifest);
	vi.mocked(Date.now).mockReturnValue(WALL);
	const next = await exportStats(agent, out, undefined, { replaceHarnesses });
	vi.mocked(readFile).mockRestore();
	expect(unboundedWarning(next.warnings)).toBe(false);
	expect(next.warnings?.[0]).toMatch(/^clock is behind the last published export /);
	expect(manifestOf(published.snapshotDir).exportedAt).toBe(AHEAD + 1);
	// The viewer holding the earlier snapshot accepts this one as newer: no gap to wait out.
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
});

it("follows the recorded watermark past a restored older manifest", async () => {
	const published = await exportStats(agent, out);
	const path = join(published.snapshotDir, "manifest.json");
	const older = readFileSync(path);
	vi.mocked(Date.now).mockReturnValue(AHEAD + 1000);
	await exportStats(agent, out);
	writeFileSync(path, older);
	vi.mocked(Date.now).mockReturnValue(WALL);
	await exportStats(agent, out);
	expect(manifestOf(published.snapshotDir).exportedAt).toBe(AHEAD + 1001);
});

it("refuses a recorded watermark more than 366 days ahead, naming its file", async () => {
	const published = await exportStats(agent, out);
	const path = outboxWatermarkPath(agent, published.snapshotDir);
	writeFileSync(path, JSON.stringify({ version: 1, exportedAt: FAR }));
	await expect(exportStats(agent, out, undefined, { replaceHarnesses: true })).rejects.toMatchObject({
		refusal: "watermark-ahead",
		message: expect.stringMatching(
			new RegExp(
				`^Recorded usage publication watermark exportedAt \\(${new Date(FAR).toISOString()}\\) is more than 366 ` +
					`days ahead .*\\(${JSON.stringify(path).replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}\\)`,
			),
		),
	});
	await expect(exportStats(agent, out)).rejects.toThrow(
		`node <artifact> repair-watermark --agent-dir DIR --output OUT --expected-manifest ${AHEAD} --expected-sidecar ${FAR}`,
	);
	await expect(exportStats(agent, out)).rejects.toThrow("--confirm-never-published");
	await expect(exportStats(agent, out)).rejects.toThrow("viewers that saw the later generation stop advancing");
	await expect(exportStats(agent, out)).rejects.toThrow("Otherwise do not repair it");
	expect(manifestOf(published.snapshotDir).exportedAt).toBe(AHEAD);
});

it.each([
	{ label: "not JSON", contents: "corrupt" },
	{ label: "an extra field", contents: JSON.stringify({ version: 1, exportedAt: AHEAD, extra: 1 }) },
	{ label: "another version", contents: JSON.stringify({ version: 2, exportedAt: AHEAD }) },
	{ label: "a negative instant", contents: JSON.stringify({ version: 1, exportedAt: -1 }) },
	{ label: "a zero instant", contents: JSON.stringify({ version: 1, exportedAt: 0 }) },
	{ label: "an instant past year 9999", contents: JSON.stringify({ version: 1, exportedAt: LAST_ISO_MS + 1 }) },
])("supplies no bound from a recorded watermark with $label, as if it were lost", async ({ contents }) => {
	const published = await exportStats(agent, out);
	writeFileSync(outboxWatermarkPath(agent, published.snapshotDir), contents);
	writeFileSync(join(published.snapshotDir, "manifest.json"), "corrupt");
	vi.mocked(Date.now).mockReturnValue(WALL);
	const next = await exportStats(agent, out);
	expect(unboundedWarning(next.warnings)).toBe(true);
	expect(manifestOf(published.snapshotDir).exportedAt).toBe(WALL);
	// The wall-clock publication recorded a fresh watermark over the invalid one.
	expect(JSON.parse(readFileSync(outboxWatermarkPath(agent, published.snapshotDir), "utf8"))).toEqual({
		version: 1,
		exportedAt: WALL,
	});
});

it("fails the export with nothing published when the watermark cannot be recorded", async () => {
	const published = await exportStats(agent, out);
	const beforeFiles = readdirSync(published.snapshotDir).sort();
	const path = outboxWatermarkPath(agent, published.snapshotDir);
	rmSync(path);
	// A directory in its place: unreadable as a watermark, and no file can be renamed over it.
	mkdirSync(join(path, "blocked"), { recursive: true });
	sessionFile(join(agent, "sessions", "fixture.jsonl"), {
		startMs: WALL,
		lines: [assistantLine({ ms: WALL, provider: "physical", model: "fixture", input: 2 })],
	});
	vi.mocked(Date.now).mockReturnValue(AHEAD + 1000);
	await expect(exportStats(agent, out)).rejects.toMatchObject({ code: "EISDIR" });
	expect(manifestOf(published.snapshotDir).exportedAt).toBe(AHEAD);
	expect(readdirSync(published.snapshotDir).sort()).toEqual(beforeFiles);
});

it("leaves an unpublished exportedAt recorded if manifest rename fails, refusing watermark-ahead after a jumped clock is fixed", async () => {
	const published = await exportStats(agent, out);
	const manifestPath = join(published.snapshotDir, "manifest.json");
	const watermarkPath = outboxWatermarkPath(agent, published.snapshotDir);
	const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	vi.mocked(Date.now).mockReturnValue(FAR);
	vi.mocked(rename).mockImplementation(async (from, to) => {
		if (to === manifestPath) throw new Error("manifest rename failed");
		await actual.rename(from, to);
	});
	await expect(exportStats(agent, out)).rejects.toThrow("manifest rename failed");
	expect(manifestOf(published.snapshotDir).exportedAt).toBe(AHEAD);
	expect(JSON.parse(readFileSync(watermarkPath, "utf8"))).toEqual({ version: 1, exportedAt: FAR });

	vi.mocked(rename).mockRestore();
	vi.mocked(Date.now).mockReturnValue(AHEAD);
	await expect(exportStats(agent, out, undefined, { replaceHarnesses: true })).rejects.toMatchObject({
		refusal: "watermark-ahead",
		message: expect.stringMatching(/^Recorded usage publication watermark exportedAt /),
	});
	expect(manifestOf(published.snapshotDir).exportedAt).toBe(AHEAD);
});

it.each(["corrupt", "restored"] as const)(
	"does not bound past an older kit's unrecorded later export or warn over a %s manifest",
	async (damage) => {
		const viewer = join(root, "viewer");
		vi.mocked(Date.now).mockReturnValue(WALL);
		const first = await exportStats(agent, out);
		const manifestPath = join(first.snapshotDir, "manifest.json");
		const recordedManifest = readFileSync(manifestPath);
		// Older kit publishes at AHEAD: updates manifest.json without advancing .published.json past WALL.
		writeFileSync(
			manifestPath,
			JSON.stringify({ ...manifestOf(first.snapshotDir), exportedAt: AHEAD, lastGoodAt: { pi: AHEAD } }),
		);
		expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });

		if (damage === "corrupt") writeFileSync(manifestPath, "corrupt");
		else writeFileSync(manifestPath, recordedManifest);
		const next = await exportStats(agent, out);
		expect(unboundedWarning(next.warnings)).toBe(false);
		expect(manifestOf(first.snapshotDir).exportedAt).toBe(WALL + 1);
		expect(await importStats(viewer, out)).toMatchObject({
			imported: 0,
			retained: 1,
			problems: [`Incomplete snapshot ${first.machineId}`],
		});
	},
);

it("keeps the bound across a real outbox move when rebound (retaining the greater valid watermark), and warns when not", async () => {
	const viewer = join(root, "viewer");
	const published = await exportStats(agent, out);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });

	// Moving the checkout without rebinding rekeys both files: ordinary export lacks a recorded harness set,
	// and --replace-harnesses publishes unbounded by the wall clock.
	const unrebound = join(root, "unrebound");
	renameSync(out, unrebound);
	const unreboundSnapshot = join(unrebound, "machines", published.machineId);
	writeFileSync(join(unreboundSnapshot, "manifest.json"), "corrupt");
	vi.mocked(Date.now).mockReturnValue(WALL);
	await expect(exportStats(agent, unrebound)).rejects.toMatchObject({ refusal: "harness-set-unknown" });
	const missed = await exportStats(agent, unrebound, undefined, { replaceHarnesses: true });
	expect(unboundedWarning(missed.warnings)).toBe(true);
	expect(manifestOf(unreboundSnapshot).exportedAt).toBe(WALL);

	// Rebinding state + watermark to a fresh destination key preserves the bound across a real move.
	vi.mocked(Date.now).mockReturnValue(AHEAD);
	await exportStats(agent, unrebound);
	const rebound = join(root, "rebound");
	const oldState = outboxStatePath(agent, unreboundSnapshot);
	const oldWatermark = outboxWatermarkPath(agent, unreboundSnapshot);
	renameSync(unrebound, rebound);
	const reboundSnapshot = join(rebound, "machines", published.machineId);
	renameSync(oldState, outboxStatePath(agent, reboundSnapshot));
	renameSync(oldWatermark, outboxWatermarkPath(agent, reboundSnapshot));
	writeFileSync(join(reboundSnapshot, "manifest.json"), "corrupt");
	vi.mocked(Date.now).mockReturnValue(WALL);
	const kept = await exportStats(agent, rebound);
	expect(unboundedWarning(kept.warnings)).toBe(false);
	expect(manifestOf(reboundSnapshot).exportedAt).toBe(AHEAD + 1);
	expect(await importStats(viewer, rebound)).toMatchObject({ imported: 1, problems: [] });

	// Moving back onto a key that already holds a newer valid watermark retains the greater exportedAt.
	mkdirSync(join(out, "machines", published.machineId), { recursive: true });
	const destState = outboxStatePath(agent, published.snapshotDir);
	const destWatermark = outboxWatermarkPath(agent, published.snapshotDir);
	writeFileSync(destWatermark, JSON.stringify({ version: 1, exportedAt: AHEAD + 500 }));
	rmSync(out, { recursive: true });
	const srcState = outboxStatePath(agent, reboundSnapshot);
	const srcWatermark = outboxWatermarkPath(agent, reboundSnapshot);
	renameSync(rebound, out);
	renameSync(srcState, destState);
	const reconciled = Math.max(
		JSON.parse(readFileSync(srcWatermark, "utf8")).exportedAt as number,
		JSON.parse(readFileSync(destWatermark, "utf8")).exportedAt as number,
	);
	writeFileSync(destWatermark, JSON.stringify({ version: 1, exportedAt: reconciled }));
	rmSync(srcWatermark);
	writeFileSync(join(published.snapshotDir, "manifest.json"), "corrupt");
	const merged = await exportStats(agent, out);
	expect(unboundedWarning(merged.warnings)).toBe(false);
	expect(manifestOf(published.snapshotDir).exportedAt).toBe(AHEAD + 501);
	expect(await importStats(viewer, out)).toMatchObject({ imported: 1, problems: [] });
});

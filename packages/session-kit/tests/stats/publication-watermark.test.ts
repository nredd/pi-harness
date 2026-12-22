import {
	chmodSync,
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
import { exportStats, importStats } from "../../src/stats/snapshot.ts";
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

const deletionGuidance =
	"If that export never published, fix the clock, make sure no export is running, delete this file, and retry.";

it("refuses a symlinked outbox bookkeeping directory without changing it", async () => {
	const published = await exportStats(agent, out);
	const watermark = outboxWatermarkPath(agent, published.snapshotDir);
	writeFileSync(watermark, JSON.stringify({ version: 1, exportedAt: FAR }));
	const directory = join(agent, "pi-session-kit", "outboxes");
	const moved = `${directory}-moved`;
	renameSync(directory, moved);
	chmodSync(moved, 0o755);
	symlinkSync(moved, directory, "dir");
	await expect(exportStats(agent, out)).rejects.toThrow("not a directory owned by this user");
	expect(statSync(moved).mode & 0o777).toBe(0o755);
	expect(JSON.parse(readFileSync(watermark, "utf8")).exportedAt).toBe(FAR);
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
	await expect(exportStats(agent, out)).rejects.toThrow(deletionGuidance);
	expect(manifestOf(published.snapshotDir).exportedAt).toBe(AHEAD);
});

const NEXT_MONTH = Date.parse("2026-12-01T12:00:00Z");

async function expectNoDeletionGuidance(refusal: string, context?: string): Promise<void> {
	const result = await exportStats(agent, out).catch((error: unknown) => error);
	expect(result, context).toBeInstanceOf(Error);
	expect((result as Error).message, context).toContain(refusal);
	expect((result as Error).message, context).not.toContain(deletionGuidance);
}

it.each([FAR, NEXT_MONTH])(
	"recovers from an unpublished watermark of %i with a fractional manifest instant",
	async (bound) => {
		const { snapshotDir } = await exportStats(agent, out);
		const manifestPath = join(snapshotDir, "manifest.json");
		const manifest = manifestOf(snapshotDir);
		writeFileSync(manifestPath, JSON.stringify({ ...manifest, exportedAt: AHEAD + 0.5 }));
		const path = outboxWatermarkPath(agent, snapshotDir);
		writeFileSync(path, JSON.stringify({ version: 1, exportedAt: bound }));
		await expect(exportStats(agent, out)).rejects.toThrow(deletionGuidance);

		rmSync(path);
		await exportStats(agent, out);
		expect(manifestOf(snapshotDir).exportedAt).toBe(AHEAD + 1);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ version: 1, exportedAt: AHEAD + 1 });
	},
);

it.each([FAR, NEXT_MONTH])(
	"withholds deletion guidance when the publication bound is %i and history is damaged",
	async (bound) => {
		const published = await exportStats(agent, out);
		const manifest = manifestOf(published.snapshotDir);
		const shard = manifest.shards[0];
		if (!shard) throw new Error("missing synthetic shard");
		const manifestPath = join(published.snapshotDir, "manifest.json");
		const path = outboxWatermarkPath(agent, published.snapshotDir);
		writeFileSync(path, JSON.stringify({ version: 1, exportedAt: bound }));
		const refusal = bound === FAR ? "more than 366 days ahead" : "earlier month";
		for (const damage of ["foreign", "shard", "denied", "missing"]) {
			if (damage === "foreign")
				writeFileSync(
					manifestPath,
					JSON.stringify({ ...manifest, machineId: "00000000-0000-4000-8000-000000000000", shards: [] }),
				);
			if (damage === "shard") {
				writeFileSync(manifestPath, JSON.stringify(manifest));
				rmSync(join(published.snapshotDir, shard.file));
			}
			if (damage === "denied") await deny(manifestPath);
			if (damage === "missing") {
				vi.mocked(readFile).mockRestore();
				rmSync(manifestPath);
			}
			await expectNoDeletionGuidance(refusal, damage);
		}
	},
);

it("names a later-month sidecar and only suggests deletion when it is later than the intact manifest", async () => {
	const published = await exportStats(agent, out);
	const path = outboxWatermarkPath(agent, published.snapshotDir);
	writeFileSync(path, JSON.stringify({ version: 1, exportedAt: NEXT_MONTH }));
	const refused = exportStats(agent, out);
	await expect(refused).rejects.toThrow("next export after the recorded bound");
	await expect(refused).rejects.toThrow(
		`Recorded usage publication watermark: ${JSON.stringify(path)}. ${deletionGuidance}`,
	);
	vi.mocked(Date.now).mockReturnValue(NEXT_MONTH);
	await exportStats(agent, out);
	vi.mocked(Date.now).mockReturnValue(AHEAD);
	await expectNoDeletionGuidance("next export after the last published one");
});

it.each([
	{
		manifestAt: NEXT_MONTH,
		bound: NEXT_MONTH + 1,
		sidecarRefusal: "next export after the recorded bound",
		manifestRefusal: "next export after the last published one",
	},
	{
		manifestAt: NEXT_MONTH,
		bound: FAR,
		sidecarRefusal: "Recorded usage publication watermark exportedAt",
		manifestRefusal: "next export after the last published one",
	},
	{
		manifestAt: FAR,
		bound: FAR + 1,
		sidecarRefusal: "Recorded usage publication watermark exportedAt",
		manifestRefusal: "Published usage manifest exportedAt",
	},
])(
	"withholds deletion guidance when the intact manifest at $manifestAt would still block export with bound $bound",
	async ({ manifestAt, bound, sidecarRefusal, manifestRefusal }) => {
		await exportStats(agent, out);
		vi.mocked(Date.now).mockReturnValue(manifestAt);
		const { snapshotDir } = await exportStats(agent, out);
		const path = outboxWatermarkPath(agent, snapshotDir);
		writeFileSync(path, JSON.stringify({ version: 1, exportedAt: bound }));
		vi.mocked(Date.now).mockReturnValue(AHEAD);
		await expectNoDeletionGuidance(sidecarRefusal);
		rmSync(path);
		await expectNoDeletionGuidance(manifestRefusal);
		expect(manifestOf(snapshotDir).exportedAt).toBe(manifestAt);
	},
);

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
		message: expect.stringContaining(deletionGuidance),
	});
	expect(manifestOf(published.snapshotDir).exportedAt).toBe(AHEAD);
	rmSync(watermarkPath);
	await exportStats(agent, out);
	expect(manifestOf(published.snapshotDir).exportedAt).toBe(AHEAD + 1);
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

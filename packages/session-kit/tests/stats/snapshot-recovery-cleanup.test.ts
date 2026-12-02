import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { lstat, readFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	cleanRecovery,
	ExportRefusal,
	encodeShard,
	eventId,
	exportStats,
	importStats,
	type Manifest,
	machineIdentity,
	restoreSnapshot,
	type Shard,
	type SnapshotEvent,
	type SnapshotQuota,
	type SnapshotSession,
} from "../../src/stats/snapshot.ts";
import { assistantLine, at, outboxStatePath, sessionFile } from "../fixtures/stats/fixtures.ts";

vi.mock("node:fs/promises", async (original) => {
	const actual = await original<typeof import("node:fs/promises")>();
	return {
		...actual,
		lstat: vi.fn(actual.lstat),
		readFile: vi.fn(actual.readFile),
		rename: vi.fn(actual.rename),
		unlink: vi.fn(actual.unlink),
	};
});

let root: string;
let agent: string;
let out: string;
let machineId: string;
let snapshotDir: string;
beforeEach(async ({ onTestFinished }) => {
	root = makeTestTempDir("stats-recovery-cleanup-", onTestFinished);
	agent = join(root, "agent");
	out = join(root, "out");
	vi.spyOn(Date, "now").mockReturnValue(at("2026-11-02"));
	machineId = (await machineIdentity(agent)).machineId;
	snapshotDir = join(out, "machines", machineId);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.mocked(lstat).mockRestore();
	vi.mocked(readFile).mockRestore();
	vi.mocked(rename).mockRestore();
	vi.mocked(unlink).mockRestore();
});

const MONTH = "2026-10";
const missingOrDamaged =
	"Recovery cleanup refused: the active manifest or a shard it references is missing, denied or damaged; " +
	"restore the manifest, the referenced shards or read access, then retry; nothing was removed";
const hex = (seed: string): string => createHash("sha256").update(seed).digest("hex");
const SESSION = hex("session");
const manifestOf = (): Manifest => JSON.parse(readFileSync(join(snapshotDir, "manifest.json"), "utf8")) as Manifest;
const stateOf = () => JSON.parse(readFileSync(outboxStatePath(agent, snapshotDir), "utf8"));

function event(input: number, over: Partial<Omit<SnapshotEvent, "id">> = {}): SnapshotEvent {
	const e = {
		harness: "pi" as const,
		entryId: hex(`entry-${input}`).slice(0, 24),
		sessionId: SESSION,
		ms: at("2026-10-10"),
		provider: "physical",
		model: "fixture",
		input,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		...over,
	};
	return { id: eventId(e), ...e };
}
function session(over: Partial<SnapshotSession> = {}): SnapshotSession {
	return { id: SESSION, startMs: at("2026-10-10", 1), endMs: at("2026-10-10", 20), child: false, ...over };
}
function quota(over: Partial<SnapshotQuota> = {}): SnapshotQuota {
	return {
		harness: "codex",
		provider: "openai",
		limitId: "codex",
		window: "primary",
		usedPercent: 10,
		resetAt: at("2026-10-12"),
		durationMs: 3_600_000,
		observedAt: at("2026-10-11"),
		planType: null,
		account: "",
		...over,
	};
}
function shard(rows: Partial<Pick<Shard, "month" | "events" | "sessions" | "quota">>): Shard {
	return { version: 3, machineId, month: MONTH, events: [], sessions: [], quota: [], ...rows };
}
/** Write `s` under its content address in `targetDir` and return its manifest reference. */
function write(s: Shard, targetDir = snapshotDir): Manifest["shards"][number] {
	const bytes = encodeShard(s);
	const sha256 = createHash("sha256").update(bytes).digest("hex");
	const file = `${s.month}-${sha256}.json.gz`;
	mkdirSync(targetDir, { recursive: true });
	writeFileSync(join(targetDir, file), bytes);
	return { month: s.month, file, sha256, bytes: bytes.length };
}
/** Publish `active` as this machine's v3 manifest in `targetDir`. */
function publish(active: Shard[], over: Partial<Manifest> = {}, targetDir = snapshotDir): Manifest {
	mkdirSync(targetDir, { recursive: true });
	const manifest: Manifest = {
		version: 3,
		machineId,
		label: "fixture",
		exportedAt: Date.now(),
		lastGoodAt: {},
		shards: active.map((s) => write(s, targetDir)),
		...over,
	};
	writeFileSync(join(targetDir, "manifest.json"), JSON.stringify(manifest));
	return manifest;
}
/** This outbox's own bookkeeping, as an export records it. */
function bookkeeping(recoveryFiles: string[] | null, over: Record<string, unknown> = {}): void {
	const path = outboxStatePath(agent, snapshotDir);
	mkdirSync(join(agent, "pi-session-kit", "outboxes"), { recursive: true, mode: 0o700 });
	writeFileSync(
		path,
		JSON.stringify({
			version: 1,
			harnesses: ["pi"],
			failures: {},
			recoveryPending: true,
			recoveryFiles,
			lostHarnesses: [],
			historyHarnesses: ["pi"],
			...over,
		}),
	);
}
const activeShard = (): Shard =>
	shard({
		events: [event(1), event(2)],
		sessions: [session()],
		quota: [quota()],
	});

describe("cleanRecovery", () => {
	it("keeps a frozen shard holding occupancy absent from the active snapshot", async () => {
		const active = activeShard();
		publish([active]);
		const frozen: Shard = {
			...active,
			version: 4,
			events: active.events.map((e) => ({ ...e, origin: null })),
			retired: [],
			occupancy: [{ sessionId: SESSION, origin: 0, id: hex("hidden-occupant") }],
		};
		const ref = write(frozen);
		bookkeeping([ref.file]);
		expect(await cleanRecovery(agent, out)).toMatchObject({
			removed: [],
			kept: [{ file: ref.file, reason: "not covered" }],
		});
		expect(existsSync(join(snapshotDir, ref.file))).toBe(true);
	});

	it("removes a generation frozen at an unreadable manifest once its successor covers it", async () => {
		const path = join(agent, "sessions", "active.jsonl");
		const first = assistantLine({ ms: at("2026-11-02", 1), provider: "physical", model: "fixture", input: 7 });
		sessionFile(path, { startMs: at("2026-11-02", 1), lines: [first] });
		await exportStats(agent, out);
		const superseded = manifestOf().shards[0]?.file;
		const second = assistantLine({ ms: at("2026-11-02", 2), provider: "physical", model: "fixture", input: 8 });
		sessionFile(path, { startMs: at("2026-11-02", 1), lines: [first, second] });
		writeFileSync(join(snapshotDir, "manifest.json"), "corrupt");
		vi.mocked(Date.now).mockReturnValue(at("2026-11-02", 3));
		expect((await exportStats(agent, out)).warnings).toEqual([
			// The recorded watermark still bounds the export over the corrupt manifest.
			expect.stringMatching(/^clock is behind the last published export /),
			"recovery files retained: run clean-recovery to remove those the active snapshot covers",
		]);
		expect(stateOf().recoveryFiles).toEqual([superseded]);

		const result = await cleanRecovery(agent, out);
		expect(result).toEqual({ machineId, snapshotDir, removed: [superseded], failed: [], kept: [] });
		expect(readdirSync(snapshotDir).sort()).toEqual(
			["manifest.json", ...manifestOf().shards.map((r) => r.file)].sort(),
		);
		expect(stateOf()).toMatchObject({ recoveryPending: false, recoveryFiles: [] });
		expect(existsSync(join(snapshotDir, ".export.lock"))).toBe(false);
		vi.mocked(Date.now).mockReturnValue(at("2026-11-02", 13));
		expect((await exportStats(agent, out)).warnings).toBeUndefined();
		expect(await importStats(join(root, "viewer"), out)).toMatchObject({ imported: 1, problems: [] });
	});

	it("removes a frozen generation holding a call the active snapshot corrected", async () => {
		const path = join(agent, "sessions", "active.jsonl");
		const seed = (input: number) => {
			const row = JSON.parse(assistantLine({ ms: Date.now(), provider: "physical", model: "fixture", input }));
			row.id = "active";
			sessionFile(path, { startMs: Date.now(), lines: [JSON.stringify(row)] });
		};
		seed(7);
		await exportStats(agent, out);
		const original = manifestOf().shards[0]?.file;
		writeFileSync(join(snapshotDir, "manifest.json"), "corrupt");
		seed(8);
		await exportStats(agent, out);
		// Same recorded identity (harness, session, entry), other counters: the export's own correction rule.
		expect(await cleanRecovery(agent, out)).toMatchObject({ removed: [original], kept: [] });
		expect(readdirSync(snapshotDir)).not.toContain(original);
	});

	it.each([
		[
			"a subset of the active rows",
			() => shard({ events: [event(1)], sessions: [session({ endMs: at("2026-10-10", 3) })] }),
			true,
		],
		["the same quota reading", () => shard({ quota: [quota()] }), true],
		[
			"an older reading that resets no later",
			() => shard({ quota: [quota({ observedAt: at("2026-10-10"), usedPercent: 5 })] }),
			true,
		],
		["a cost the active event lacks", () => shard({ events: [event(1, { cost: 0.5 })], sessions: [session()] }), false],
		// #1318: an identified call the active snapshot holds under the same recorded identity, other counters.
		[
			"an identified call the active snapshot corrected",
			() => shard({ events: [event(1, { output: 5 })], sessions: [session()] }),
			true,
		],
		[
			"a corrected call of another session",
			() => shard({ events: [event(1, { output: 5, sessionId: hex("other") })] }),
			false,
		],
		[
			"a corrected call of another harness",
			() => shard({ events: [event(1, { output: 5, harness: "codex" })] }),
			false,
		],
		[
			"an uncorrected call under another entry",
			() => shard({ events: [event(9, { entryId: hex("x").slice(0, 24) })] }),
			false,
		],
		[
			"a legacy call with other counters and no recorded retirement",
			() => shard({ events: [event(1, { entryId: null, output: 5 })], sessions: [session()] }),
			false,
		],
		["an event the active snapshot lacks", () => shard({ events: [event(3)], sessions: [session()] }), false],
		["an unknown session", () => shard({ sessions: [session({ id: hex("other") })] }), false],
		["an earlier session start", () => shard({ sessions: [session({ startMs: at("2026-10-10", 0) })] }), false],
		["a later session end", () => shard({ sessions: [session({ endMs: at("2026-10-10", 21) })] }), false],
		["a child marker the active session lacks", () => shard({ sessions: [session({ child: true })] }), false],
		["a quota window the active snapshot lacks", () => shard({ quota: [quota({ window: "secondary" })] }), false],
		[
			"a fresher quota reading",
			() => shard({ quota: [quota({ observedAt: at("2026-10-11", 13), usedPercent: 20 })] }),
			false,
		],
		[
			"an older reading that resets later",
			() => shard({ quota: [quota({ observedAt: at("2026-10-10"), resetAt: at("2026-10-13") })] }),
			false,
		],
	])("decides coverage of a frozen shard with %s", async (_, frozen, covered) => {
		publish([activeShard()]);
		const { file } = write(frozen());
		bookkeeping([file]);
		const result = await cleanRecovery(agent, out);
		expect(result.removed).toEqual(covered ? [file] : []);
		expect(result.kept).toEqual(covered ? [] : [{ file, reason: "not covered" }]);
		expect(existsSync(join(snapshotDir, file))).toBe(!covered);
		expect(stateOf()).toMatchObject({ recoveryPending: !covered, recoveryFiles: covered ? [] : [file] });
	});

	it.each([
		["the retired row the active snapshot keeps", 2, true],
		["a retired row the active snapshot lacks", 3, false],
	])("decides coverage of a frozen lineage shard with %s", async (_, input, covered) => {
		const live = { ...event(1, { entryId: null }), origin: 0 };
		const retiredRow = (n: number) => ({
			...event(n, { entryId: null }),
			successor: live.id,
			reason: "revised" as const,
		});
		publish([{ ...shard({ events: [live], sessions: [session()] }), version: 4, retired: [retiredRow(2)] }]);
		const { file } = write({ ...shard({}), version: 4, retired: [retiredRow(input)] });
		bookkeeping([file]);
		const result = await cleanRecovery(agent, out);
		expect(result.removed).toEqual(covered ? [file] : []);
		expect(result.kept).toEqual(covered ? [] : [{ file, reason: "not covered" }]);
	});

	it.each([
		// A pre-lineage frozen v3 row carries no origin; the same call is now published with one.
		[
			"a pre-lineage row now published with an origin",
			(row: SnapshotEvent) => shard({ events: [row], sessions: [session()] }),
			true,
		],
		// The active snapshot retired the frozen counted row: it is held there as a recorded replacement.
		[
			"a counted row the active snapshot retired",
			() => shard({ events: [event(2, { entryId: null })], sessions: [session()] }),
			true,
		],
		[
			"a counted row with another cost",
			(row: SnapshotEvent) => shard({ events: [{ ...row, cost: 1 }], sessions: [session()] }),
			false,
		],
	])("decides coverage of a frozen shard with %s", async (_, frozen, covered) => {
		const row = event(1, { entryId: null });
		const live = { ...row, origin: 0 };
		const retiredRow = { ...event(2, { entryId: null }), successor: live.id, reason: "revised" as const };
		publish([{ ...shard({ events: [live], sessions: [session()] }), version: 4, retired: [retiredRow] }]);
		const { file } = write(frozen(row));
		bookkeeping([file]);
		const result = await cleanRecovery(agent, out);
		expect(result.removed).toEqual(covered ? [file] : []);
		expect(result.kept).toEqual(covered ? [] : [{ file, reason: "not covered" }]);
	});

	it("keeps active, missing and unreadable frozen files with their reasons, a retired-format file included", async () => {
		publish([activeShard()]);
		const active = manifestOf().shards[0]?.file as string;
		const redundant = write(shard({ events: [event(2)], sessions: [session()] })).file;
		const corrupt = write(shard({ events: [event(1)], sessions: [session()] })).file;
		const bytes = readFileSync(join(snapshotDir, corrupt));
		writeFileSync(join(snapshotDir, corrupt), Buffer.concat([bytes, Buffer.from([0])]));
		const missing = `${MONTH}-${hex("missing")}.json.gz`;
		const legacy = `${MONTH}-${hex("legacy")}.json`;
		writeFileSync(join(snapshotDir, legacy), "{}");
		bookkeeping([active, missing, legacy, corrupt, redundant]);
		const result = await cleanRecovery(agent, out);
		expect(result.removed).toEqual([redundant]);
		expect(result.kept).toEqual([
			{ file: active, reason: "active" },
			{ file: missing, reason: "missing" },
			{ file: legacy, reason: "unreadable" },
			{ file: corrupt, reason: "unreadable" },
		]);
		expect(stateOf()).toMatchObject({ recoveryPending: true, recoveryFiles: [active, missing, legacy, corrupt] });
		expect(readdirSync(snapshotDir).sort()).toEqual([active, corrupt, legacy, "manifest.json"].sort());
	});

	it.runIf(process.platform !== "win32")("never follows a frozen name that is a symlink", async () => {
		publish([activeShard()]);
		// Named by the target's real content address: a reader that followed the link would find it redundant.
		const bytes = encodeShard(shard({ events: [event(1)], sessions: [session()] }));
		const target = join(root, "elsewhere.json.gz");
		writeFileSync(target, bytes);
		const linked = `${MONTH}-${createHash("sha256").update(bytes).digest("hex")}.json.gz`;
		symlinkSync(target, join(snapshotDir, linked));
		bookkeeping([linked]);
		expect((await cleanRecovery(agent, out)).kept).toEqual([{ file: linked, reason: "unreadable" }]);
		expect(existsSync(join(snapshotDir, linked))).toBe(true);
		expect(existsSync(target)).toBe(true);
	});

	it("leaves a frozen set alone when nothing is redundant, even with recovery not pending", async () => {
		publish([activeShard()]);
		const active = manifestOf().shards[0]?.file as string;
		bookkeeping([active], { recoveryPending: false });
		const before = readFileSync(outboxStatePath(agent, snapshotDir));
		expect(await cleanRecovery(agent, out)).toEqual({
			machineId,
			snapshotDir,
			removed: [],
			failed: [],
			kept: [{ file: active, reason: "active" }],
		});
		expect(readFileSync(outboxStatePath(agent, snapshotDir))).toEqual(before);
	});

	it("keeps a file whose unlink failed protected and warns with errno counts only", async () => {
		// No quota rows: the follow-up pi export must not refuse a narrower harness set.
		publish([shard({ events: [event(1), event(2)], sessions: [session()] })]);
		const kept = write(shard({ events: [event(9)], sessions: [session()] })).file;
		const busy = write(shard({ events: [event(1)], sessions: [session()] })).file;
		const gone = write(shard({ events: [event(2)], sessions: [session()] })).file;
		bookkeeping([kept, busy, gone]);
		const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		vi.mocked(unlink).mockImplementation(async (path) => {
			if (String(path).endsWith(busy)) throw Object.assign(new Error("secret path"), { code: "EACCES" });
			if (String(path).endsWith(gone)) await actual.unlink(path);
			return actual.unlink(path);
		});
		const result = await cleanRecovery(agent, out);
		expect(result.removed).toEqual([gone]);
		expect(result.failed).toEqual([busy]);
		expect(result.warnings).toEqual(["redundant recovery file removal failed (they stay protected): EACCES=1"]);
		expect(stateOf().recoveryFiles).toEqual([kept, busy]);
		vi.mocked(unlink).mockImplementation(actual.unlink);
		await exportStats(agent, out);
		expect(readdirSync(snapshotDir)).toContain(busy);
		expect(readdirSync(snapshotDir)).toContain(kept);
	});

	it("tolerates the stale name left when the shrunken recovery set cannot be recorded", async () => {
		// No quota rows: the follow-up pi export must not refuse a narrower harness set.
		publish([shard({ events: [event(1), event(2)], sessions: [session()] })]);
		const redundant = write(shard({ events: [event(1)], sessions: [session()] })).file;
		bookkeeping([redundant]);
		const before = readFileSync(outboxStatePath(agent, snapshotDir));
		vi.mocked(rename).mockRejectedValue(Object.assign(new Error("disk full"), { code: "ENOSPC" }));
		const result = await cleanRecovery(agent, out);
		expect(result).toMatchObject({ removed: [redundant], failed: [], kept: [] });
		expect(result.warnings).toEqual(["recovery set not updated: removed files stay listed as missing (harmless)"]);
		expect(existsSync(join(snapshotDir, redundant))).toBe(false);
		expect(readFileSync(outboxStatePath(agent, snapshotDir))).toEqual(before);
		expect(existsSync(join(snapshotDir, ".export.lock"))).toBe(false);
		vi.mocked(rename).mockRestore();
		expect((await exportStats(agent, out)).warnings).toEqual([
			"recovery files retained: run clean-recovery to remove those the active snapshot covers",
		]);
		expect(stateOf().recoveryFiles).toEqual([redundant]);
		expect((await cleanRecovery(agent, out)).kept).toEqual([{ file: redundant, reason: "missing" }]);
	});

	it("surfaces an outbox that cannot be inspected instead of reporting it absent", async () => {
		publish([activeShard()]);
		const redundant = write(shard({ events: [event(1)], sessions: [session()] })).file;
		bookkeeping([redundant]);
		const before = readFileSync(outboxStatePath(agent, snapshotDir));
		const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		vi.mocked(lstat).mockImplementation(async (path, options) => {
			if (String(path) === snapshotDir) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
			return actual.lstat(path, options);
		});
		vi.mocked(unlink).mockClear();
		await expect(cleanRecovery(agent, out)).rejects.toMatchObject({ code: "EACCES" });
		expect(vi.mocked(unlink)).not.toHaveBeenCalled();
		expect(existsSync(join(snapshotDir, redundant))).toBe(true);
		expect(readFileSync(outboxStatePath(agent, snapshotDir))).toEqual(before);
	});

	/** Run `swap` once, at the recheck's `lstat` of the active shard: after the manifest was read, before the unlink. */
	/** Run `swap` during the active-shard pass of recheck `n` (1-based), after its manifest read. */
	async function duringRecheck(swap: () => void, n = 1): Promise<void> {
		const active = join(snapshotDir, manifestOf().shards[0]?.file as string);
		const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		let reads = 0;
		vi.mocked(lstat).mockImplementation(async (path, options) => {
			const info = await actual.lstat(path, options);
			if (String(path) === active && ++reads === n + 1) swap();
			return info;
		});
	}

	it("preserves a shard a concurrent restore references from a manifest swapped during the recheck", async () => {
		publish([activeShard()]);
		const restored = shard({ events: [event(1)], sessions: [session()] });
		const candidate = write(restored).file;
		bookkeeping([candidate]);
		const before = readFileSync(outboxStatePath(agent, snapshotDir));
		// A restore that skips the lock installs a valid manifest referencing the candidate; every shard stays intact.
		await duringRecheck(() => publish([restored]));
		const result = await cleanRecovery(agent, out);
		expect(result).toMatchObject({ removed: [], failed: [], kept: [{ file: candidate, reason: "changed" }] });
		expect(result.warnings).toEqual([
			"recovery cleanup stopped: the active manifest changed; 1 redundant files left in place",
		]);
		expect(existsSync(join(snapshotDir, candidate))).toBe(true);
		expect(readFileSync(outboxStatePath(agent, snapshotDir))).toEqual(before);
		expect(await importStats(join(root, "viewer"), out)).toMatchObject({ imported: 1, problems: [] });
	});

	it.each([
		["malformed JSON", "corrupt"],
		["valid JSON with an invalid schema", "{}"],
	])("stops, recording earlier unlinks, when the manifest turns into %s during a recheck", async (_, bytes) => {
		publish([shard({ events: [event(1), event(2)], sessions: [session()] })]);
		const first = write(shard({ events: [event(1)], sessions: [session()] })).file;
		const second = write(shard({ events: [event(2)], sessions: [session()] })).file;
		bookkeeping([first, second]);
		await duringRecheck(() => writeFileSync(join(snapshotDir, "manifest.json"), bytes), 2);
		const result = await cleanRecovery(agent, out);
		expect(result).toMatchObject({ removed: [first], failed: [], kept: [{ file: second, reason: "changed" }] });
		expect(result.warnings).toEqual([
			"recovery cleanup stopped: the active manifest changed; 1 redundant files left in place",
		]);
		expect(existsSync(join(snapshotDir, first))).toBe(false);
		expect(existsSync(join(snapshotDir, second))).toBe(true);
		expect(stateOf().recoveryFiles).toEqual([second]);
	});

	it("stops, keeping everything protected, on a transient read error during the recheck", async () => {
		publish([activeShard()]);
		const candidate = write(shard({ events: [event(1)], sessions: [session()] })).file;
		bookkeeping([candidate]);
		const active = join(snapshotDir, manifestOf().shards[0]?.file as string);
		const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		let reads = 0;
		vi.mocked(lstat).mockImplementation(async (path, options) => {
			if (String(path) === active && ++reads === 2)
				throw Object.assign(new Error("EIO: i/o error"), { code: "EIO", syscall: "lstat" });
			return actual.lstat(path, options);
		});
		expect(await cleanRecovery(agent, out)).toMatchObject({
			removed: [],
			kept: [{ file: candidate, reason: "changed" }],
		});
		expect(existsSync(join(snapshotDir, candidate))).toBe(true);
		expect(stateOf().recoveryFiles).toEqual([candidate]);
	});

	it("keeps a candidate replaced during the recheck", async () => {
		publish([activeShard()]);
		const candidate = write(shard({ events: [event(1)], sessions: [session()] })).file;
		bookkeeping([candidate]);
		await duringRecheck(() => writeFileSync(join(snapshotDir, candidate), "replaced"));
		expect(await cleanRecovery(agent, out)).toMatchObject({
			removed: [],
			kept: [{ file: candidate, reason: "changed" }],
		});
		expect(readFileSync(join(snapshotDir, candidate), "utf8")).toBe("replaced");
		expect(stateOf().recoveryFiles).toEqual([candidate]);
	});

	it("keeps survivors protected through the next export after a crash following some unlinks", async () => {
		// No quota rows: the follow-up pi export must not refuse a narrower harness set.
		publish([shard({ events: [event(1), event(2)], sessions: [session()] })]);
		const first = write(shard({ events: [event(1)], sessions: [session()] })).file;
		const second = write(shard({ events: [event(2)], sessions: [session()] })).file;
		bookkeeping([first, second]);
		const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		let unlinked = false;
		vi.mocked(unlink).mockImplementation(async (path) => {
			await actual.unlink(path);
			unlinked = true;
			// A restore installs a valid manifest that does not cover `second`.
			publish([shard({ events: [event(9)], sessions: [session()] })]);
		});
		// Every bookkeeping write after an unlink fails, as a crash there would.
		vi.mocked(rename).mockImplementation(async (from, to) => {
			if (unlinked && String(to) === outboxStatePath(agent, snapshotDir))
				throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
			await actual.rename(from, to);
		});
		const result = await cleanRecovery(agent, out);
		expect(result).toMatchObject({ removed: [first], failed: [], kept: [{ file: second, reason: "changed" }] });
		expect(stateOf()).toMatchObject({ recoveryPending: true, recoveryFiles: [first, second] });
		vi.mocked(unlink).mockImplementation(actual.unlink);
		vi.mocked(rename).mockImplementation(actual.rename);
		await exportStats(agent, out);
		expect(manifestOf().shards.map((ref) => ref.file)).not.toContain(second);
		expect(readdirSync(snapshotDir)).toContain(second);
		expect(stateOf().recoveryFiles).toContain(second);
	});

	it("keeps protecting the files a stopped cleanup did not unlink", async () => {
		publish([activeShard()]);
		const kept = write(shard({ events: [event(9)], sessions: [session()] })).file;
		const first = write(shard({ events: [event(1)], sessions: [session()] })).file;
		const second = write(shard({ events: [event(2)], sessions: [session()] })).file;
		bookkeeping([kept, first, second]);
		const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		vi.mocked(unlink).mockImplementation(async (path) => {
			await actual.unlink(path);
			publish([activeShard()], { label: "restored" });
		});
		const result = await cleanRecovery(agent, out);
		expect(result).toMatchObject({
			removed: [first],
			kept: [
				{ file: kept, reason: "not covered" },
				{ file: second, reason: "changed" },
			],
		});
		expect(stateOf()).toMatchObject({ recoveryPending: true, recoveryFiles: [kept, second] });
	});

	it("refuses while another export holds the lock", async () => {
		publish([activeShard()]);
		bookkeeping([]);
		mkdirSync(join(snapshotDir, ".export.lock"));
		await expect(cleanRecovery(agent, out)).rejects.toThrow("Export lock is held at");
	});

	it("refuses without an outbox and creates none", async () => {
		const error = await cleanRecovery(agent, out).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(ExportRefusal);
		expect(error).toMatchObject({
			refusal: "recovery-outbox-missing",
			message: `Recovery cleanup refused: no outbox for this machine at ${JSON.stringify(snapshotDir)}; nothing was removed`,
		});
		expect(existsSync(out)).toBe(false);
	});

	it("surfaces a transient read of the active snapshot uncoded and changes nothing", async () => {
		publish([activeShard()]);
		const frozen = write(shard({ events: [event(1)], sessions: [session()] })).file;
		bookkeeping([frozen]);
		const manifest = join(snapshotDir, "manifest.json");
		const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		vi.mocked(lstat).mockImplementation(async (path, options) => {
			if (String(path) === manifest)
				throw Object.assign(new Error("EIO: i/o error"), { code: "EIO", syscall: "lstat" });
			return actual.lstat(path, options);
		});
		const error = await cleanRecovery(agent, out).catch((e: unknown) => e);
		expect(error).toMatchObject({ code: "EIO", message: "EIO: i/o error" });
		expect(error).not.toBeInstanceOf(ExportRefusal);
		expect(existsSync(join(snapshotDir, frozen))).toBe(true);
		expect(stateOf().recoveryFiles).toEqual([frozen]);
	});

	it.skipIf(process.getuid?.() === 0)("refuses a denied manifest as unverified", async ({ onTestFinished }) => {
		publish([activeShard()]);
		bookkeeping([]);
		const manifest = join(snapshotDir, "manifest.json");
		chmodSync(manifest, 0o000);
		onTestFinished(() => chmodSync(manifest, 0o600));
		await expect(cleanRecovery(agent, out)).rejects.toMatchObject({
			refusal: "recovery-snapshot-unverified",
			message: missingOrDamaged,
		});
		// An ordinary export refuses it too, so the cleanup must not send the owner there.
		await expect(exportStats(agent, out)).rejects.toMatchObject({ refusal: "history-unreadable" });
	});

	const refusal = (why: string) => `Recovery cleanup refused: ${why}; nothing was removed`;
	const unauthenticated = refusal(
		"the active manifest does not authenticate as this machine's v3 snapshot; export first",
	);
	const unaccounted = refusal(
		"this outbox has no recorded recovery set of its own, so frozen files are unaccounted; export first",
	);
	it.each([
		[
			"a missing manifest",
			() => write(activeShard()),
			missingOrDamaged,
			"recovery-snapshot-unverified",
			"manifest-missing",
		],
		[
			"a corrupt manifest",
			() => {
				publish([]);
				writeFileSync(join(snapshotDir, "manifest.json"), "corrupt");
			},
			unauthenticated,
			"recovery-snapshot-unverified",
		],
		[
			"a damaged referenced shard",
			() => {
				publish([activeShard()]);
				writeFileSync(join(snapshotDir, manifestOf().shards[0]?.file as string), "corrupt");
			},
			missingOrDamaged,
			"recovery-snapshot-unverified",
			"history-unreadable",
		],
		[
			"a retired v2 manifest",
			() => publish([], { version: 2 }),
			"Recovery cleanup refused: the active manifest is retired snapshot format v2, which this kit no longer reads " +
				"(an export refuses it with manifest-retired-format); only an export with --replace-harnesses replaces it; " +
				"nothing was removed",
			"recovery-snapshot-unverified",
			"manifest-retired-format",
		],
		[
			"another machine's manifest",
			() => publish([], { machineId: "11111111-1111-4111-8111-111111111111" }),
			unauthenticated,
			"recovery-snapshot-unverified",
		],
		["no own bookkeeping", () => publish([activeShard()]), unaccounted, "recovery-set-unrecorded"],
		[
			"an uncaptured recovery set",
			() => {
				publish([activeShard()]);
				bookkeeping(null);
			},
			unaccounted,
			"recovery-set-unrecorded",
		],
		[
			"a lost harness",
			() => {
				publish([activeShard()]);
				// An otherwise deletable frozen shard is in the recorded set.
				bookkeeping([write(shard({ events: [event(1)], sessions: [session()] })).file], {
					lostHarnesses: ["pi", "claude"],
				});
			},
			refusal("recovery of lost pi, claude history is pending and may need frozen files"),
			"recovery-harness-lost",
		],
		[
			"invalid own bookkeeping",
			() => {
				publish([activeShard()]);
				bookkeeping([], { recoveryFiles: "not a list" });
			},
			"Invalid export state in",
			"export-state-invalid",
		],
	] as [string, () => void, string, string, string?][])(
		"refuses with %s and changes nothing",
		async (_, arrange, message, code, exported) => {
			arrange();
			const frozen = write(shard({ events: [event(1)], sessions: [session()] })).file;
			const listing = () => readdirSync(out, { recursive: true }).map(String).sort();
			const before = listing();
			const state = () => {
				const path = outboxStatePath(agent, snapshotDir);
				return existsSync(path) ? readFileSync(path) : undefined;
			};
			const recorded = state();
			const error = await cleanRecovery(agent, out).catch((e: unknown) => e);
			expect(error).toBeInstanceOf(ExportRefusal);
			expect(error).toMatchObject({ refusal: code, message: expect.stringContaining(message) });
			expect(listing()).toEqual(before);
			expect(state()).toEqual(recorded);
			expect(existsSync(join(snapshotDir, frozen))).toBe(true);
			// Where the cleanup says to restore rather than export, an ordinary export refuses as well.
			if (exported !== undefined) await expect(exportStats(agent, out)).rejects.toMatchObject({ refusal: exported });
		},
	);
});

describe("restoreSnapshot", () => {
	it("restores from a sync root or direct machine backup and unblocks cleanRecovery and exportStats", async () => {
		const first = shard({ events: [event(1)], sessions: [session()] });
		const second = shard({ events: [event(1), event(2)], sessions: [session()] });
		const syncBackup = join(root, "sync-backup");
		const syncManifest = publish([second], {}, join(syncBackup, "machines", machineId));
		const activeFile = syncManifest.shards[0]?.file as string;
		publish([second]);
		const frozenFile = write(first).file;
		bookkeeping([frozenFile]);

		// Damage both manifest.json (different size: skipped before readFile) and the active shard (same size,
		// different bytes: read and replaced) in the outbox so cleanRecovery and exportStats refuse.
		const targetShard = join(snapshotDir, activeFile);
		const targetManifest = join(snapshotDir, "manifest.json");
		const originalShard = readFileSync(targetShard);
		const sameLengthCorrupt = Buffer.from(originalShard);
		sameLengthCorrupt[0] = (sameLengthCorrupt[0] ?? 0) ^ 0xff;
		writeFileSync(targetShard, sameLengthCorrupt);
		writeFileSync(targetManifest, "oversized-or-truncated-corrupt-manifest");
		await expect(cleanRecovery(agent, out)).rejects.toMatchObject({ refusal: "recovery-snapshot-unverified" });

		// Restore from a sync root (`<SRC>/machines/<UUID>`): repairs the shard first, then manifest.json,
		// without a second, byte-for-byte read of the wrong-sized destination manifest.
		vi.mocked(readFile).mockClear();
		const restored = await restoreSnapshot(agent, syncBackup, out);
		expect(restored).toEqual({
			machineId,
			snapshotDir,
			exportedAt: syncManifest.exportedAt,
			restored: [activeFile, "manifest.json"],
		});
		const readPaths = vi.mocked(readFile).mock.calls.map(([path]) => String(path));
		expect(readPaths).toContain(targetShard);
		expect(vi.mocked(readFile).mock.calls.filter(([path]) => path === targetManifest)).toEqual([
			[targetManifest, "utf8"],
		]);
		expect(existsSync(join(snapshotDir, ".export.lock"))).toBe(false);
		// Re-running when the outbox already holds the exact regular files rewrites nothing.
		expect(await restoreSnapshot(agent, syncBackup, out)).toEqual({
			machineId,
			snapshotDir,
			exportedAt: syncManifest.exportedAt,
			restored: [],
		});
		expect(await cleanRecovery(agent, out)).toEqual({
			machineId,
			snapshotDir,
			removed: [frozenFile],
			failed: [],
			kept: [],
		});

		// Restore from a direct machine backup (`<SRC>/manifest.json`) with a distinct fixed exportedAt.
		const directBackup = join(root, "direct-backup");
		const directExportedAt = at("2026-11-01");
		publish([second], { exportedAt: directExportedAt }, directBackup);
		writeFileSync(join(snapshotDir, "manifest.json"), "corrupt");
		expect(await restoreSnapshot(agent, directBackup, out)).toEqual({
			machineId,
			snapshotDir,
			exportedAt: directExportedAt,
			restored: ["manifest.json"],
		});
		expect(manifestOf().exportedAt).toBe(directExportedAt);
		expect(await importStats(join(root, "viewer"), out)).toMatchObject({ imported: 1, problems: [] });
	});

	it("restores only a damaged shard from a shard-only source or only manifest.json when shards remain in the outbox", async () => {
		// No quota rows: the follow-up pi export must not refuse a narrower harness set.
		const s1 = shard({ events: [event(1)], sessions: [session()], quota: [] });
		const s2 = shard({ events: [event(2)], quota: [] });
		publish([s1, s2]);
		const [ref1] = manifestOf().shards;
		const file1 = ref1?.file as string;
		const savedShard = readFileSync(join(snapshotDir, file1));
		const savedManifest = readFileSync(join(snapshotDir, "manifest.json"));

		// Shard-only source (`manifest.json` absent in source, intact in outbox).
		const shardOnly = join(root, "shard-only");
		mkdirSync(shardOnly, { recursive: true });
		writeFileSync(join(shardOnly, file1), savedShard);
		writeFileSync(join(snapshotDir, file1), "corrupt");
		await expect(exportStats(agent, out)).rejects.toMatchObject({ refusal: "history-unreadable" });
		expect(await restoreSnapshot(agent, shardOnly, out)).toMatchObject({
			restored: [file1],
		});
		await expect(exportStats(agent, out)).resolves.toMatchObject({ machineId, snapshotDir });

		// Manifest-only source (`manifest.json` in source, referenced shards only in outbox).
		publish([s1, s2]);
		const manifestOnly = join(root, "manifest-only");
		mkdirSync(manifestOnly, { recursive: true });
		writeFileSync(join(manifestOnly, "manifest.json"), savedManifest);
		writeFileSync(join(snapshotDir, "manifest.json"), "corrupt");
		expect(await restoreSnapshot(agent, manifestOnly, out)).toMatchObject({
			restored: ["manifest.json"],
		});
		await expect(exportStats(agent, out)).resolves.toMatchObject({ machineId, snapshotDir });
		expect(await importStats(join(root, "viewer"), out)).toMatchObject({ imported: 1, problems: [] });
	});

	it.runIf(process.platform !== "win32")(
		"replaces symlinked or permission-denied files in the outbox with regular files",
		async ({ onTestFinished }) => {
			const active = activeShard();
			const backup = join(root, "backup");
			const manifest = publish([active], {}, backup);
			const shardFile = manifest.shards[0]?.file as string;
			publish([active]);

			// Replace the outbox shard with a symlink to valid bytes and deny read access to manifest.json.
			const shardTarget = join(snapshotDir, shardFile);
			const manifestTarget = join(snapshotDir, "manifest.json");
			unlinkSync(shardTarget);
			symlinkSync(join(backup, shardFile), shardTarget);
			if (process.getuid?.() !== 0) {
				chmodSync(manifestTarget, 0o000);
				onTestFinished(() => {
					if (existsSync(manifestTarget)) chmodSync(manifestTarget, 0o600);
				});
			} else {
				writeFileSync(manifestTarget, "corrupt");
			}

			const result = await restoreSnapshot(agent, backup, out);
			expect(result.restored).toEqual([shardFile, "manifest.json"]);
			const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
			expect((await actual.lstat(shardTarget)).isFile()).toBe(true);
			expect((await actual.lstat(manifestTarget)).isFile()).toBe(true);
			// An EPERM on reading a destination file is also repaired by atomic replacement.
			vi.mocked(readFile).mockImplementation(async (path, options) => {
				if (String(path) === manifestTarget)
					throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM", syscall: "open" });
				return actual.readFile(path, options);
			});
			expect((await restoreSnapshot(agent, backup, out)).restored).toEqual(["manifest.json"]);
			vi.mocked(readFile).mockImplementation(actual.readFile);
			expect(await importStats(join(root, "viewer"), out)).toMatchObject({ imported: 1, problems: [] });
		},
	);

	it("serializes restoreSnapshot and cleanRecovery on .export.lock in both directions", async () => {
		const older = shard({ events: [event(1)], sessions: [session()] });
		const newer = shard({ events: [event(1), event(2)], sessions: [session()] });
		const backup = join(root, "older-backup");
		const olderManifest = publish([older], { exportedAt: at("2026-11-01") }, backup);
		const olderFile = olderManifest.shards[0]?.file as string;
		const newerManifest = publish([newer]);
		const newerFile = newerManifest.shards[0]?.file as string;
		write(older);
		bookkeeping([olderFile]);

		// Direction 1: cleanRecovery holds .export.lock right before unlink(olderFile); concurrent restoreSnapshot
		// fails closed on the lock instead of swapping manifest.json before the unlink.
		const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		let concurrentRestoreError: unknown;
		vi.mocked(unlink).mockImplementationOnce(async (path) => {
			concurrentRestoreError = await restoreSnapshot(agent, backup, out).catch((e: unknown) => e);
			return actual.unlink(path);
		});
		const cleaned = await cleanRecovery(agent, out);
		expect(cleaned).toMatchObject({ removed: [olderFile], failed: [], kept: [] });
		expect(concurrentRestoreError).toMatchObject({
			code: "EEXIST",
			message: expect.stringContaining("Export lock is held at"),
		});
		// After cleanup releases the lock, refuse the older backup even if the newer shard needs repair.
		const newerPath = join(snapshotDir, newerFile);
		const newerBytes = readFileSync(newerPath);
		writeFileSync(newerPath, "corrupt");
		await expect(restoreSnapshot(agent, backup, out)).rejects.toThrow("the outbox has a newer manifest");
		expect(manifestOf()).toEqual(newerManifest);
		expect(existsSync(join(snapshotDir, olderFile))).toBe(false);
		expect(readFileSync(newerPath, "utf8")).toBe("corrupt");
		writeFileSync(newerPath, newerBytes);
		await exportStats(agent, out);
		expect(manifestOf().shards).toEqual(newerManifest.shards);
		expect(readFileSync(newerPath)).toEqual(newerBytes);

		// Direction 2: restoreSnapshot holds .export.lock mid-restore; concurrent cleanRecovery fails closed on the
		// lock, and once restoreSnapshot finishes cleanRecovery sees the repaired shard as active.
		const updatedBackup = publish([newer], { exportedAt: manifestOf().exportedAt + 1 }, backup);
		unlinkSync(newerPath);
		bookkeeping([newerFile]);
		let concurrentCleanupError: unknown;
		vi.mocked(rename).mockImplementationOnce(async (from, to) => {
			concurrentCleanupError = await cleanRecovery(agent, out).catch((e: unknown) => e);
			return actual.rename(from, to);
		});
		expect(await restoreSnapshot(agent, backup, out)).toMatchObject({
			exportedAt: updatedBackup.exportedAt,
			restored: [newerFile, "manifest.json"],
		});
		expect(manifestOf()).toEqual(updatedBackup);
		expect(concurrentCleanupError).toMatchObject({
			code: "EEXIST",
			message: expect.stringContaining("Export lock is held at"),
		});
		expect(await cleanRecovery(agent, out)).toMatchObject({
			removed: [],
			kept: [{ file: newerFile, reason: "active" }],
		});
		expect(await importStats(join(root, "viewer"), out)).toMatchObject({ imported: 1, problems: [] });
	});

	it("rejects over-budget retained wire bytes before reading the excess shard", async () => {
		const backup = join(root, "wire-backup");
		const first = shard({ events: [event(1)], sessions: [session()] });
		const second = shard({ events: [event(2)], sessions: [session()] });
		const { shards: refs } = publish([first, second], {}, backup);
		const budget = refs.reduce((sum, ref) => sum + ref.bytes, 0);
		vi.mocked(readFile).mockClear();
		await expect(restoreSnapshot(agent, backup, out, budget - 1)).rejects.toThrow("retained wire byte budget");
		const readPaths = vi.mocked(readFile).mock.calls.map(([path]) => String(path));
		expect(readPaths).toContain(join(backup, refs[0]?.file as string));
		expect(readPaths).not.toContain(join(backup, refs[1]?.file as string));
		// Lock acquisition creates a target directory even though validation publishes nothing.
		expect(readdirSync(snapshotDir)).toEqual([]);
		expect((await restoreSnapshot(agent, backup, out, budget)).restored).toEqual([
			...refs.map(({ file }) => file),
			"manifest.json",
		]);
	});

	it("rejects invalid restore sources without changing the existing outbox files", async () => {
		publish([activeShard()]);
		const before = readdirSync(snapshotDir)
			.sort()
			.map((name) => [name, readFileSync(join(snapshotDir, name))]);
		const checkUntouched = () => {
			expect(
				readdirSync(snapshotDir)
					.sort()
					.map((name) => [name, readFileSync(join(snapshotDir, name))]),
			).toEqual(before);
		};

		// Non-directory source and nested non-directory `<input>/machines/<machineId>`.
		const fileSource = join(root, "file-source");
		writeFileSync(fileSource, "not a directory");
		await expect(restoreSnapshot(agent, fileSource, out)).rejects.toThrow(
			`Restore source ${JSON.stringify(fileSource)} is not a directory`,
		);
		const badNested = join(root, "bad-nested");
		mkdirSync(join(badNested, "machines"), { recursive: true });
		writeFileSync(join(badNested, "machines", machineId), "not a directory");
		await expect(restoreSnapshot(agent, badNested, out)).rejects.toThrow(
			`Restore source ${JSON.stringify(join(badNested, "machines", machineId))} is not a directory`,
		);

		// Target outbox passed as its own restore source (sync root or direct machine directory).
		await expect(restoreSnapshot(agent, out, out)).rejects.toThrow(
			`Restore source ${JSON.stringify(snapshotDir)} is the target outbox`,
		);
		await expect(restoreSnapshot(agent, snapshotDir, out)).rejects.toThrow(
			`Restore source ${JSON.stringify(snapshotDir)} is the target outbox`,
		);

		// Empty source directory when the outbox already has a manifest.
		const emptySource = join(root, "empty-source");
		mkdirSync(emptySource, { recursive: true });
		await expect(restoreSnapshot(agent, emptySource, out)).rejects.toThrow(
			`Restore source ${JSON.stringify(emptySource)} contains neither manifest.json nor any referenced shard`,
		);

		// Foreign machineId in source manifest.
		const foreign = join(root, "foreign");
		const foreignId = "11111111-1111-4111-8111-111111111111";
		publish([], { machineId: foreignId }, foreign);
		await expect(restoreSnapshot(agent, foreign, out)).rejects.toThrow(
			`Restore manifest machineId (${foreignId}) does not match this installation (${machineId})`,
		);

		// Corrupt shard in source and cross-shard inconsistency (event without session metadata).
		const corruptSource = join(root, "corrupt-source");
		const corruptManifest = publish([activeShard()], {}, corruptSource);
		writeFileSync(join(corruptSource, corruptManifest.shards[0]?.file as string), "corrupt");
		await expect(restoreSnapshot(agent, corruptSource, out)).rejects.toThrow("Invalid shard size/type");

		const inconsistentSource = join(root, "inconsistent-source");
		publish([shard({ events: [event(1)], sessions: [] })], {}, inconsistentSource);
		await expect(restoreSnapshot(agent, inconsistentSource, out)).rejects.toThrow("Missing session metadata");
		checkUntouched();
	});

	it("surfaces non-ENOENT filesystem errors inspecting the restore source or destination", async () => {
		const backup = join(root, "io-backup");
		const manifest = publish([activeShard()], {}, backup);
		const shardFile = manifest.shards[0]?.file as string;
		publish([activeShard()]);
		const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		for (const failingPath of [
			join(backup, "machines", machineId),
			join(backup, "manifest.json"),
			join(backup, shardFile),
			join(snapshotDir, shardFile),
			join(snapshotDir, "manifest.json"),
		]) {
			vi.mocked(lstat).mockImplementation(async (path, options) => {
				if (String(path) === failingPath)
					throw Object.assign(new Error("EIO: i/o error"), { code: "EIO", syscall: "lstat" });
				return actual.lstat(path, options);
			});
			await expect(restoreSnapshot(agent, backup, out)).rejects.toMatchObject({ code: "EIO" });
		}
	});
});

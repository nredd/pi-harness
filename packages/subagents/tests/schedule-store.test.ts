/**
 * schedule-store.test.ts — Persistence + concurrency for ScheduleStore.
 *
 * Mirrors the patterns from pi-chonky-tasks's task-store testing: round-trip
 * load/save, parse-error self-heal, stale-lock recovery.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { isProcessRunning, resolveStorePath, ScheduleStore, validateJob } from "../src/schedule-store.ts";
import type { ScheduledSubagent } from "../src/types.ts";

function makeJob(overrides: Partial<ScheduledSubagent> = {}): ScheduledSubagent {
	return {
		id: `job-${Math.random().toString(36).slice(2, 10)}`,
		name: "test-job",
		description: "test",
		schedule: "5m",
		scheduleType: "interval",
		intervalMs: 5 * 60_000,
		subagent_type: "general-purpose",
		prompt: "hello",
		enabled: true,
		createdAt: new Date().toISOString(),
		runCount: 0,
		...overrides,
	};
}

describe("ScheduleStore", () => {
	let tmp: string;

	beforeEach(({ onTestFinished }) => {
		tmp = makeTestTempDir("schedule-store-test-", onTestFinished);
	});

	it("resolveStorePath produces session-scoped path under .pi/subagent-schedules/", () => {
		const p = resolveStorePath("/repo", "abc123");
		expect(p).toBe("/repo/.pi/subagent-schedules/abc123.json");
	});

	it("starts empty and round-trips a job through add/list", () => {
		const store = new ScheduleStore(join(tmp, "s.json"));
		expect(store.list()).toEqual([]);
		const job = makeJob();
		store.add(job);
		expect(store.list()).toEqual([job]);

		// New instance on same file — verifies persistence
		const fresh = new ScheduleStore(join(tmp, "s.json"));
		expect(fresh.list()).toEqual([job]);
	});

	it("round-trips an unsupported legacy thinking string without blocking another job", () => {
		const file = join(tmp, "s.json");
		const store = new ScheduleStore(file);
		const good = makeJob();
		store.add(good);
		const legacy = makeJob({ thinking: "unsupported" as ScheduledSubagent["thinking"] });
		validateJob(legacy);
		store.add(legacy);
		const fresh = new ScheduleStore(file);
		expect(fresh.get(legacy.id)?.thinking).toBe("unsupported");
		expect(fresh.claim(good.id, { pid: process.pid, leaseUntil: 1 }, 0, { at: 0, schedule: "5m" })?.job.id).toBe(
			good.id,
		);
	});

	it("rejects invalid additions and updates without changing the cache or file", () => {
		const file = join(tmp, "s.json");
		const store = new ScheduleStore(file);
		const good = makeJob();
		store.add(good);
		const raw = readFileSync(file, "utf8");
		const invalid = { ...makeJob(), model: 123 };
		expect(() => validateJob(invalid)).toThrow(/Invalid scheduled job/);
		expect(() => store.add(invalid as unknown as ScheduledSubagent)).toThrow(/Invalid scheduled job/);
		expect(() => store.update(good.id, { model: 123 as unknown as string })).toThrow(/Invalid scheduled job/);
		expect(store.list()).toEqual([good]);
		expect(readFileSync(file, "utf8")).toBe(raw);
		expect(
			store.claim(good.id, { pid: process.pid, leaseUntil: 1, claimId: "claim" }, 0, { at: 0, schedule: "5m" })?.job.id,
		).toBe(good.id);
		const claimed = store.get(good.id);
		const claimedFile = readFileSync(file, "utf8");
		expect(() => store.commitClaim(good.id, "claim", "5m", { model: 123 as unknown as string })).toThrow(
			/Invalid scheduled job/,
		);
		expect(store.get(good.id)).toEqual(claimed);
		expect(readFileSync(file, "utf8")).toBe(claimedFile);
	});

	it("update returns merged record and persists the patch", () => {
		const store = new ScheduleStore(join(tmp, "s.json"));
		const job = makeJob({ name: "before" });
		store.add(job);

		const updated = store.update(job.id, { name: "after", runCount: 3 });
		expect(updated).toMatchObject({ id: job.id, name: "after", runCount: 3 });

		const fresh = new ScheduleStore(join(tmp, "s.json"));
		expect(fresh.list()[0]).toMatchObject({ name: "after", runCount: 3 });
	});

	it("update returns undefined for unknown id and does not create a record", () => {
		const store = new ScheduleStore(join(tmp, "s.json"));
		const r = store.update("nonexistent", { name: "x" });
		expect(r).toBeUndefined();
		expect(store.list()).toEqual([]);
	});

	it("remove returns true on existing job and false on missing", () => {
		const store = new ScheduleStore(join(tmp, "s.json"));
		const job = makeJob();
		store.add(job);
		expect(store.remove(job.id)).toBe(true);
		expect(store.list()).toEqual([]);
		expect(store.remove(job.id)).toBe(false);
	});

	it("hasName excludes a given id (for rename safety)", () => {
		const store = new ScheduleStore(join(tmp, "s.json"));
		const job = makeJob({ name: "alpha" });
		store.add(job);
		expect(store.hasName("alpha")).toBe(true);
		expect(store.hasName("alpha", job.id)).toBe(false); // excluded — own record
		expect(store.hasName("beta")).toBe(false);
	});

	it("uses atomic temp+rename — write produces final file, no .tmp leftover", () => {
		const file = join(tmp, "s.json");
		const store = new ScheduleStore(file);
		store.add(makeJob());
		expect(existsSync(file)).toBe(true);
		expect(existsSync(`${file}.tmp`)).toBe(false);
	});

	it("self-heals from a corrupt JSON file — load silently empties, next save rewrites", () => {
		const file = join(tmp, "s.json");
		writeFileSync(file, "{ this is not valid JSON");
		const store = new ScheduleStore(file);
		expect(store.list()).toEqual([]);

		// Next mutation overwrites the broken file with healthy JSON
		store.add(makeJob({ id: "fresh" }));
		const data = JSON.parse(readFileSync(file, "utf-8"));
		expect(data.version).toBe(1);
		expect(data.jobs).toHaveLength(1);
		expect(data.jobs[0].id).toBe("fresh");
	});

	it("loads a legacy job without optional provenance or revision", () => {
		const file = join(tmp, "s.json");
		const legacy = makeJob();
		writeFileSync(file, JSON.stringify({ jobs: [legacy] }));
		expect(new ScheduleStore(file).list()).toEqual([legacy]);
	});

	it("loads a job with all optional fields", () => {
		const file = join(tmp, "s.json");
		const job = makeJob({
			until: "2030-01-01T00:00:00Z",
			model: "fixture/model",
			thinking: "max",
			overrideFields: ["model", "thinking"],
			max_turns: 2,
			isolated: true,
			isolation: "worktree",
			lastRun: "2020-01-01T00:00:00Z",
			lastStatus: "running",
			runOwner: { pid: 1, leaseUntil: 1, claimId: "claim" },
			lastSlot: 1,
			quotaParked: true,
			revision: 1,
			nextRun: "2030-01-01T00:00:00Z",
		});
		writeFileSync(file, JSON.stringify({ version: 1, jobs: [job] }));
		expect(new ScheduleStore(file).list()).toEqual([job]);
	});

	it.each([null, [], { version: 2, jobs: [] }, { version: 1, jobs: {} }, { jobs: [null] }])(
		"does not overwrite a malformed schedule document: %j",
		(data) => {
			const file = join(tmp, "s.json");
			const raw = JSON.stringify(data);
			writeFileSync(file, raw);
			const store = new ScheduleStore(file);
			expect(store.list()).toEqual([]);
			expect(() => store.add(makeJob())).toThrow(/Cannot read schedule file/);
			expect(readFileSync(file, "utf-8")).toBe(raw);
		},
	);

	it.each([
		["id", 1],
		["name", 1],
		["description", 1],
		["schedule", 1],
		["scheduleType", "bad"],
		["intervalMs", "bad"],
		["until", 1],
		["subagent_type", 1],
		["prompt", 1],
		["model", 123],
		["thinking", 123],
		["overrideFields", ["bad"]],
		["max_turns", "bad"],
		["isolated", "bad"],
		["isolation", "bad"],
		["enabled", "bad"],
		["createdAt", 1],
		["lastRun", 1],
		["lastStatus", "bad"],
		["runOwner", { pid: 1, leaseUntil: "bad" }],
		["runOwner", { pid: "bad", leaseUntil: 1 }],
		["runOwner", { pid: 1, leaseUntil: 1, claimId: 2 }],
		["lastSlot", "bad"],
		["quotaParked", "bad"],
		["revision", "bad"],
		["nextRun", 1],
		["runCount", "bad"],
	])("rejects malformed `%s` without overwriting the file", (field, value) => {
		const file = join(tmp, "s.json");
		const raw = JSON.stringify({ version: 1, jobs: [{ ...makeJob(), [field]: value }] });
		writeFileSync(file, raw);
		const store = new ScheduleStore(file);
		expect(store.list()).toEqual([]);
		expect(() => store.add(makeJob())).toThrow(/Cannot read schedule file/);
		expect(readFileSync(file, "utf-8")).toBe(raw);
	});

	it("keeps cached jobs and reports a malformed row without running the locked operation", () => {
		const file = join(tmp, "s.json");
		const store = new ScheduleStore(file);
		const job = makeJob();
		store.add(job);
		const raw = JSON.stringify({ version: 1, jobs: [{ ...job, model: 42 }] });
		writeFileSync(file, raw);
		const error = vi.fn();
		store.onLoadError = error;
		const check = vi.fn();
		expect(
			store.claim(job.id, { pid: process.pid, leaseUntil: 1 }, 0, { at: 0, schedule: "5m" }, false, check),
		).toBeUndefined();
		expect(check).not.toHaveBeenCalled();
		expect(error).toHaveBeenCalledOnce();
		expect(store.list()).toEqual([job]);
		expect(readFileSync(file, "utf-8")).toBe(raw);
	});

	it("recovers from a stale lock left by a dead process", () => {
		const file = join(tmp, "s.json");
		const lockFile = `${file}.lock`;
		// Simulate a stale lock file containing a non-existent PID.
		// PID 999_999_999 is virtually never a live process — kill -0 returns ESRCH.
		writeFileSync(lockFile, "999999999");

		const store = new ScheduleStore(file);
		// The mutation will detect the stale lock, unlink it, and proceed.
		expect(() => store.add(makeJob())).not.toThrow();
		expect(store.list()).toHaveLength(1);
		expect(existsSync(lockFile)).toBe(false);
	});

	it("releases the lock after a successful mutation so subsequent ones don't deadlock", () => {
		const store = new ScheduleStore(join(tmp, "s.json"));
		const a = makeJob({ id: "a" });
		const b = makeJob({ id: "b" });
		store.add(a);
		store.add(b); // would hang if the lock from the first add wasn't released
		expect(
			store
				.list()
				.map((j) => j.id)
				.sort(),
		).toEqual(["a", "b"]);
	});

	it("does not create the backing directory until a mutation persists", () => {
		const dir = join(tmp, ".pi", "subagent-schedules");
		const file = join(dir, "sess.json");

		// Constructing + read-only use must not touch the filesystem.
		const store = new ScheduleStore(file);
		expect(store.list()).toEqual([]);
		expect(existsSync(dir)).toBe(false);

		// First mutation lazily creates the directory.
		store.add(makeJob());
		expect(existsSync(dir)).toBe(true);
		expect(existsSync(file)).toBe(true);
	});

	it("no-op update/remove of an unknown id never creates the backing directory", () => {
		const dir = join(tmp, ".pi", "subagent-schedules");
		const file = join(dir, "sess.json");
		const store = new ScheduleStore(file);

		expect(store.update("nonexistent", { name: "x" })).toBeUndefined();
		expect(store.remove("nonexistent")).toBe(false);
		expect(existsSync(dir)).toBe(false);
	});

	it("deleteFileIfEmpty unlinks file only when no jobs remain", () => {
		const file = join(tmp, "s.json");
		const store = new ScheduleStore(file);
		const job = makeJob();
		store.add(job);
		store.deleteFileIfEmpty(); // not empty — should be a no-op
		expect(existsSync(file)).toBe(true);

		store.remove(job.id);
		store.deleteFileIfEmpty();
		expect(existsSync(file)).toBe(false);
	});
});

describe("isProcessRunning", () => {
	it("treats EPERM as alive and ESRCH as dead", () => {
		const failing = (code: string) => () => {
			throw Object.assign(new Error(code), { code });
		};
		expect(isProcessRunning(1, failing("EPERM"))).toBe(true);
		expect(isProcessRunning(1, failing("ESRCH"))).toBe(false);
		expect(isProcessRunning(1, () => true)).toBe(true);
		expect(
			isProcessRunning(1, () => {
				throw new Error("no code");
			}),
		).toBe(false);
	});
});

describe("run claims", () => {
	const owner = { pid: process.pid, leaseUntil: 1 };
	const base = {
		id: "j",
		name: "n",
		description: "d",
		schedule: "1m",
		scheduleType: "interval",
		subagent_type: "general-purpose",
		prompt: "p",
		enabled: true,
		createdAt: "2020-01-01T00:00:00.000Z",
		runCount: 0,
	} as const;

	it("refuses a fire at or after the job's deadline", () => {
		const dir = makeTestTempDir("claim-", onTestFinished);
		const store = new ScheduleStore(join(dir, "s.json"));
		store.add({ ...base, until: "2020-01-01T00:01:00.000Z" });
		const until = Date.parse("2020-01-01T00:01:00.000Z");
		expect(store.claim("j", owner, until, { at: until, schedule: "1m" })).toBeUndefined();
		expect(store.claim("j", owner, until - 1, { at: until, schedule: "1m" })?.job.lastStatus).toBe("running");
	});

	it("records a refused slot without replacing an overlapping run's lease", () => {
		const dir = makeTestTempDir("claim-", onTestFinished);
		const store = new ScheduleStore(join(dir, "s.json"));
		const live = { pid: process.pid, leaseUntil: 100, claimId: "same-run" };
		store.add({ ...base, lastStatus: "running", runOwner: live });
		const slot = { at: 2, schedule: "1m" };
		store.claim("j", { ...live, leaseUntil: 200 }, 2, slot, false, () => false);
		expect(store.get("j")).toMatchObject({ lastStatus: "running", lastSlot: 2, runOwner: live });
		expect(store.claim("j", live, 2, slot)).toBeUndefined();
		// The parent PID is live; view it as the owner from this process.
		store.update("j", { runOwner: { ...live, pid: process.ppid } });
		const later = { at: 3, schedule: "1m" };
		expect(store.claim("j", { ...live, claimId: "other-run" }, 3, later)).toBeUndefined();
		store.update("j", { lastStatus: "success", runOwner: undefined });
		expect(store.claim("j", { ...live, claimId: "other-run" }, 3, later)?.job.lastStatus).toBe("running");
	});

	it.each([
		["half-written file", (file: string) => writeFileSync(file, "{")],
		[
			"unreadable path",
			(file: string) => {
				rmSync(file);
				mkdirSync(file);
			},
		],
	])("aborts every locked operation on a %s without writing or dropping the cache", (_kind, damage) => {
		const dir = makeTestTempDir("claim-", onTestFinished);
		const file = join(dir, "s.json");
		const store = new ScheduleStore(file);
		store.add({ ...base });
		damage(file);
		const slot = { at: 1, schedule: "1m" };
		expect(() => store.claim("j", owner, 1, slot)).toThrow(/Cannot read schedule file/);
		const onLoadError = vi.fn();
		store.onLoadError = onLoadError;
		expect(store.claim("j", owner, 1, slot)).toBeUndefined();
		expect(store.update("j", { enabled: false })).toBeUndefined();
		expect(store.commitClaim("j", "tok", "1m", { enabled: false })).toBeUndefined();
		store.renewLease("j", owner);
		expect(store.remove("j")).toBe(false);
		expect(() => store.add({ ...base, id: "k" })).toThrow(/was not saved/);
		expect(onLoadError.mock.calls.map(([id]) => id)).toEqual(["j", "j", "j", "j", "j", "k"]);
		store.reload();
		expect(store.get("j")).toEqual(base);
		if (_kind === "half-written file") expect(readFileSync(file, "utf-8")).toBe("{");
		expect(existsSync(`${file}.lock`)).toBe(false);
	});

	it("does not overwrite a file that was missing at first and is corrupt later", () => {
		const dir = makeTestTempDir("claim-", onTestFinished);
		const file = join(dir, "s.json");
		const store = new ScheduleStore(file);
		writeFileSync(file, "{");
		expect(() => store.add({ ...base })).toThrow(/Cannot read schedule file/);
		expect(readFileSync(file, "utf-8")).toBe("{");
	});

	it("renews only the caller's own lease and matching claimId", () => {
		const dir = makeTestTempDir("claim-", onTestFinished);
		const store = new ScheduleStore(join(dir, "s.json"));
		store.add({ ...base, runOwner: { pid: process.pid + 1, leaseUntil: 5 } });
		store.renewLease("j", { pid: process.pid, leaseUntil: 99 });
		expect(store.get("j")?.runOwner?.leaseUntil).toBe(5);
		store.renewLease("missing", owner);
		store.add({ ...base, id: "k", runOwner: { pid: process.pid, leaseUntil: 5, claimId: "tok-1" } });
		store.renewLease("k", { pid: process.pid, leaseUntil: 99 });
		expect(store.get("k")?.runOwner?.leaseUntil).toBe(99);
		store.update("k", { runOwner: { pid: process.pid, leaseUntil: 10, claimId: "tok-1" } });
		store.renewLease("k", { pid: process.pid, leaseUntil: 50, claimId: "tok-2" });
		expect(store.get("k")?.runOwner?.leaseUntil).toBe(10);
		store.renewLease("k", { pid: process.pid, leaseUntil: 75, claimId: "tok-1" });
		expect(store.get("k")?.runOwner?.leaseUntil).toBe(75);
	});

	it("reclaims a stale running quota-park slot only when recoverPark is true", () => {
		const dir = makeTestTempDir("recover-park-", onTestFinished);
		const store = new ScheduleStore(join(dir, "s.json"));
		const target = Date.parse("2020-01-01T01:00:00.000Z");
		const slot = { at: target, schedule: new Date(target).toISOString() };
		const deadOwner = { pid: 2 ** 31 - 2, leaseUntil: target + 1000, claimId: "dead-tok" };
		const park = {
			...base,
			id: "p",
			schedule: slot.schedule,
			scheduleType: "once" as const,
			quotaParked: true,
			lastStatus: "running" as const,
			lastSlot: target,
			runOwner: deadOwner,
		};
		store.add(park);
		const nextOwner = { pid: process.pid, leaseUntil: target + 5000, claimId: "new-tok" };
		// Default recoverPark=false refuses the spent slot.
		expect(store.claim("p", nextOwner, target, slot)).toBeUndefined();
		// Earlier slot is never recoverable.
		expect(store.claim("p", nextOwner, target, { at: target - 1, schedule: slot.schedule }, true)).toBeUndefined();
		// Non-quota-parked job is not recoverable.
		store.update("p", { quotaParked: false });
		expect(store.claim("p", nextOwner, target, slot, true)).toBeUndefined();
		// Non-running job is not recoverable.
		store.update("p", { quotaParked: true, lastStatus: "error" });
		expect(store.claim("p", nextOwner, target, slot, true)).toBeUndefined();
		// Live foreign owner blocks recovery.
		store.update("p", {
			lastStatus: "running",
			runOwner: { pid: process.ppid, leaseUntil: target + 1000, claimId: "live" },
		});
		expect(store.claim("p", nextOwner, target, slot, true)).toBeUndefined();
		// Dead owner allows recovery and clears prior status.
		store.update("p", { runOwner: deadOwner });
		const claimed = store.claim("p", nextOwner, target, slot, true);
		expect(claimed).toBeDefined();
		expect(claimed?.prior).toBeUndefined();
		expect(claimed?.job.runOwner).toEqual(nextOwner);
	});

	it("commits a claim atomically only when id, schedule, and claimId still match", () => {
		const dir = makeTestTempDir("commit-claim-", onTestFinished);
		const path = join(dir, "s.json");
		const store = new ScheduleStore(path);
		const other = new ScheduleStore(path);
		expect(store.commitClaim("missing", "tok-1", "1m", { enabled: false })).toBeUndefined();
		store.add({ ...base, runOwner: { pid: process.pid, leaseUntil: 100, claimId: "tok-1" } });
		// Mismatched schedule
		expect(store.commitClaim("j", "tok-1", "5m", { enabled: false })).toBeUndefined();
		expect(store.get("j")?.enabled).toBe(true);
		// Disabled job
		other.reload();
		other.update("j", { enabled: false });
		expect(store.commitClaim("j", "tok-1", "1m", { enabled: true })).toBeUndefined();
		expect(store.get("j")?.enabled).toBe(false);
		other.update("j", { enabled: true });
		// Mismatched claimId
		expect(store.commitClaim("j", "tok-2", "1m", { enabled: false })).toBeUndefined();
		expect(store.get("j")?.enabled).toBe(true);
		// Missing runOwner
		other.reload();
		other.update("j", { runOwner: undefined });
		expect(store.commitClaim("j", "tok-1", "1m", { enabled: false })).toBeUndefined();
		// Matching commit succeeds
		other.update("j", { runOwner: { pid: process.pid, leaseUntil: 100, claimId: "tok-1" } });
		const committed = store.commitClaim("j", "tok-1", "1m", { enabled: false, lastStatus: "error" });
		expect(committed).toMatchObject({ id: "j", enabled: false, lastStatus: "error" });
		// Removed on disk by another store instance
		other.reload();
		other.remove("j");
		expect(store.commitClaim("j", "tok-1", "1m", { enabled: true })).toBeUndefined();
	});
});

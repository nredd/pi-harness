/**
 * schedule-store.ts — File-backed store for scheduled subagents.
 *
 * Session-scoped: each pi session owns its own schedules at
 * `<cwd>/.pi/subagent-schedules/<sessionId>.json`. `/new` starts a fresh
 * empty store; `/resume` reloads.
 *
 * Concurrency model lifted from pi-chonky-tasks/src/task-store.ts: every
 * mutation acquires a PID-based exclusion lock, re-reads the latest state
 * from disk, applies the change, atomic-writes via temp+rename, releases.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { RunOwner, ScheduledSubagent, ScheduleStoreData } from "./types.ts";

const LOCK_RETRY_MS = 50;
const LOCK_MAX_RETRIES = 100;

const jobSchema = Type.Object({
	id: Type.String(),
	name: Type.String(),
	description: Type.String(),
	schedule: Type.String(),
	scheduleType: Type.Union([Type.Literal("cron"), Type.Literal("once"), Type.Literal("interval")]),
	intervalMs: Type.Optional(Type.Number()),
	until: Type.Optional(Type.String()),
	subagent_type: Type.String(),
	prompt: Type.String(),
	model: Type.Optional(Type.String()),
	thinking: Type.Optional(Type.String()),
	overrideFields: Type.Optional(Type.Array(Type.Union([Type.Literal("model"), Type.Literal("thinking")]))),
	max_turns: Type.Optional(Type.Number()),
	isolated: Type.Optional(Type.Boolean()),
	isolation: Type.Optional(Type.Union([Type.Literal("off"), Type.Literal("worktree")])),
	enabled: Type.Boolean(),
	createdAt: Type.String(),
	lastRun: Type.Optional(Type.String()),
	lastStatus: Type.Optional(Type.Union([Type.Literal("success"), Type.Literal("error"), Type.Literal("running")])),
	runOwner: Type.Optional(
		Type.Object({ pid: Type.Number(), leaseUntil: Type.Number(), claimId: Type.Optional(Type.String()) }),
	),
	lastSlot: Type.Optional(Type.Number()),
	quotaParked: Type.Optional(Type.Boolean()),
	revision: Type.Optional(Type.Number()),
	nextRun: Type.Optional(Type.String()),
	runCount: Type.Number(),
});
const storeSchema = Type.Object({
	version: Type.Optional(Type.Literal(1)),
	jobs: Type.Optional(Type.Array(jobSchema)),
});

/** Reject a job that cannot round-trip through the schedule store. */
export function validateJob(job: unknown): asserts job is ScheduledSubagent {
	if (!Check(jobSchema, job)) throw new Error("Invalid scheduled job");
}

/** How long a run claim stays valid without renewal. */
export const LEASE_MS = 120_000;
/** How often a live owner renews its lease. */
export const LEASE_RENEW_MS = 30_000;

/**
 * Is `pid` a live process? (signal 0 probe). EPERM means it exists but belongs
 * to another user, so it is alive. `kill` is injectable for tests.
 */
export function isProcessRunning(
	pid: number,
	kill: (pid: number, signal: 0) => unknown = (p, sig) => process.kill(p, sig),
): boolean {
	try {
		kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException | undefined)?.code === "EPERM";
	}
}

/** The fire a timer was armed for: its shared time and the schedule it was armed against. */
export interface FireSlot {
	/** Epoch ms every process computes alike for the same fire. */
	at: number;
	/** The job's `schedule` when the timer was armed; a differing stored value means the timer is stale. */
	schedule: string;
}

/** A live pid stays authoritative this long past its lease, so a host sleep does not orphan a live run. */
export const LEASE_GRACE_MS = 3 * LEASE_MS;

/**
 * Does another live process hold the claim? A claim by this pid never counts: its runs
 * are tracked in-process. A live pid holds it until its lease lapsed by more than
 * `LEASE_GRACE_MS`, which also bounds how long a reused pid can hold a dead owner's name.
 */
export function foreignOwnerLive(owner: RunOwner | undefined, now: number): boolean {
	return (
		owner !== undefined &&
		owner.pid !== process.pid &&
		owner.leaseUntil + LEASE_GRACE_MS >= now &&
		isProcessRunning(owner.pid)
	);
}

function acquireLock(lockPath: string): void {
	for (let i = 0; i < LOCK_MAX_RETRIES; i++) {
		try {
			writeFileSync(lockPath, `${process.pid}`, { flag: "wx" });
			return;
		} catch (e: any) {
			if (e.code === "EEXIST") {
				try {
					const pid = parseInt(readFileSync(lockPath, "utf-8"), 10);
					if (pid && !isProcessRunning(pid)) {
						unlinkSync(lockPath);
						continue;
					}
				} catch {
					/* ignore — try again */
				}
				const start = Date.now();
				while (Date.now() - start < LOCK_RETRY_MS) {
					/* busy wait */
				}
				continue;
			}
			throw e;
		}
	}
	throw new Error(`Failed to acquire schedule lock: ${lockPath}`);
}

function releaseLock(lockPath: string): void {
	try {
		unlinkSync(lockPath);
	} catch {
		/* ignore */
	}
}

/** Resolve the storage path for a session-scoped store. */
export function resolveStorePath(cwd: string, sessionId: string): string {
	return join(cwd, ".pi", "subagent-schedules", `${sessionId}.json`);
}

export class ScheduleStore {
	private filePath: string;
	private lockPath: string;
	private jobs = new Map<string, ScheduledSubagent>();
	/** The file was once read or found missing, so a bad read now may not be overwritten. */
	private loaded = false;

	/** Told of a locked operation aborted on an unreadable file; without it the operation throws. */
	onLoadError?: (jobId: string, error: Error) => void;

	constructor(filePath: string) {
		this.filePath = filePath;
		this.lockPath = `${filePath}.lock`;
		this.reload();
	}

	/** Backing file path (identifies the store across rebuilt instances). */
	get path(): string {
		return this.filePath;
	}

	/** Re-read the backing file, picking up writes made through another instance; a failed read keeps the cache. */
	reload(): void {
		try {
			this.load();
		} catch {
			/* every mutation reads again under the lock and reports the failure */
		}
	}

	/** Create the backing directory lazily — only when we're about to persist. */
	private ensureDir(): void {
		mkdirSync(dirname(this.filePath), { recursive: true });
	}

	/** Load from disk into the cache. A missing file empties it; a failed read or parse throws and keeps it. */
	private load(): void {
		try {
			const data: unknown = JSON.parse(readFileSync(this.filePath, "utf-8"));
			// Unlike an initially corrupt JSON file, a valid JSON file with invalid rows must never be overwritten.
			if (!Check(storeSchema, data))
				throw Object.assign(new Error("Invalid schedule file"), { code: "INVALID_SCHEDULE" });
			this.jobs = new Map(
				(data.jobs ?? []).map((job) => {
					// Legacy effort strings are accepted on disk and clamped by the host.
					validateJob(job);
					return [job.id, job];
				}),
			);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
			this.jobs.clear();
		}
		this.loaded = true;
	}

	/** Atomic write via temp file + rename (POSIX-atomic). */
	private save(): void {
		const data: ScheduleStoreData = { version: 1, jobs: [...this.jobs.values()] };
		const tmp = `${this.filePath}.tmp`;
		writeFileSync(tmp, JSON.stringify(data, null, 2));
		renameSync(tmp, this.filePath);
		this.loaded = true;
	}

	/**
	 * Acquire lock → reload → mutate → save → release. An unreadable file aborts before `fn`
	 * and writes nothing; only a file that was corrupt from the start is rewritten.
	 */
	private withLock<T>(jobId: string, fn: () => T, write = true): T | undefined {
		this.ensureDir();
		acquireLock(this.lockPath);
		try {
			try {
				this.load();
			} catch (e) {
				// A filesystem error carries a `code`; bad content does not.
				if (this.loaded || (e as NodeJS.ErrnoException).code !== undefined) {
					// The cause is not quoted: a parse message repeats file content, prompts included.
					const error = new Error(`Cannot read schedule file '${this.filePath}'; nothing was written`, { cause: e });
					if (!this.onLoadError) throw error;
					this.onLoadError(jobId, error);
					return undefined;
				}
			}
			if (!write) return fn();
			const before = new Map(this.jobs);
			try {
				const result = fn();
				for (const job of this.jobs.values()) validateJob(job);
				this.save();
				return result;
			} catch (error) {
				this.jobs = before;
				throw error;
			}
		} finally {
			releaseLock(this.lockPath);
		}
	}

	/** Re-read a pending fire under the lock without writing or renewing its lease. */
	currentClaim(id: string, claimId: string): ScheduledSubagent | undefined {
		return this.withLock(
			id,
			() => {
				const job = this.jobs.get(id);
				return job?.enabled && job.runOwner?.claimId === claimId ? job : undefined;
			},
			false,
		);
	}

	/** Read-only — returns a snapshot of the in-memory cache. */
	list(): ScheduledSubagent[] {
		return [...this.jobs.values()];
	}

	/** Read-only check — uses the cache. */
	hasName(name: string, exceptId?: string): boolean {
		for (const j of this.jobs.values()) {
			if (j.id !== exceptId && j.name === name) return true;
		}
		return false;
	}

	get(id: string): ScheduledSubagent | undefined {
		return this.jobs.get(id);
	}

	/** Throws when the file is unreadable, even with `onLoadError` set: a caller must not believe it was added. */
	add(job: ScheduledSubagent): void {
		validateJob(job);
		const added = this.withLock(job.id, () => {
			this.jobs.set(job.id, job);
			return true;
		});
		if (!added) throw new Error(`Scheduled job "${job.name}" was not saved`);
	}

	/** `patch` may be a function of the freshly reloaded job, evaluated under the lock. */
	update(
		id: string,
		patch: Partial<ScheduledSubagent> | ((job: ScheduledSubagent) => Partial<ScheduledSubagent>),
	): ScheduledSubagent | undefined {
		// No-op fast path — an unknown id changes nothing, so don't lock or touch
		// disk (which would otherwise lazily create the backing directory).
		if (!this.jobs.has(id)) return undefined;
		return this.withLock(id, () => {
			const existing = this.jobs.get(id);
			if (!existing) return undefined;
			const updated = { ...existing, ...(typeof patch === "function" ? patch(existing) : patch) };
			this.jobs.set(id, updated);
			return updated;
		});
	}

	/**
	 * Claim a fire under the store lock: reload, verify the job is still enabled,
	 * before its deadline, still on the schedule `slot` was armed for, for a slot
	 * later than the last claimed one (or reclaiming the same slot of a quota-parked
	 * job left `"running"` by a dead/lapsed owner when `recoverPark` is true), and not
	 * held by another live process, then write `lastStatus: "running"`, the owner and
	 * `lastSlot` in the same write. A synchronous `check` sees the locked job before
	 * that write. On `false`, record the failed slot without creating a running lease,
	 * preserving an overlapping run's existing claim; `disable` also disables the job atomically.
	 * On `undefined`, leave the slot for another process.
	 * Returns the job (with the status it replaced as `prior`), or undefined when the fire is lost.
	 */
	claim(
		id: string,
		owner: RunOwner,
		now: number,
		slot: FireSlot,
		recoverPark = false,
		check?: (job: ScheduledSubagent) => boolean | "disable" | undefined,
	): { job: ScheduledSubagent; prior: ScheduledSubagent["lastStatus"] } | undefined {
		return this.withLock(id, () => {
			const job = this.jobs.get(id);
			if (!job?.enabled) return undefined;
			if (job.until !== undefined && now >= new Date(job.until).getTime()) return undefined;
			if (job.schedule !== slot.schedule) return undefined;
			let recovered = false;
			if (job.lastSlot !== undefined && slot.at <= job.lastSlot) {
				recovered =
					recoverPark &&
					slot.at === job.lastSlot &&
					job.quotaParked === true &&
					job.lastStatus === "running" &&
					!foreignOwnerLive(job.runOwner, now);
				if (!recovered) return undefined;
			}
			if (job.lastStatus === "running" && foreignOwnerLive(job.runOwner, now)) return undefined;
			const verdict = check ? check(job) : true;
			if (verdict === undefined) return undefined;
			const overlapping =
				job.lastStatus === "running" &&
				job.runOwner?.pid === owner.pid &&
				owner.claimId !== undefined &&
				job.runOwner.claimId === owner.claimId;
			const claimed: ScheduledSubagent =
				verdict !== true
					? {
							...job,
							...(verdict === "disable" ? { enabled: false, nextRun: undefined } : {}),
							lastStatus: overlapping ? "running" : "error",
							lastRun: new Date(now).toISOString(),
							lastSlot: slot.at,
							runOwner: overlapping ? job.runOwner : undefined,
						}
					: { ...job, lastStatus: "running", runOwner: owner, lastSlot: slot.at };
			this.jobs.set(id, claimed);
			return { job: claimed, prior: recovered ? undefined : job.lastStatus };
		});
	}

	/**
	 * Atomically verify under the store lock that `id` still exists, is enabled, and
	 * stays on `schedule` with `runOwner.claimId === claimId`, apply `patch`, and return
	 * the updated job. Returns `undefined` without mutating the store if the job was
	 * removed, disabled, edited, or its claim was superseded.
	 */
	commitClaim(
		id: string,
		claimId: string,
		schedule: string,
		patch: Partial<ScheduledSubagent> | ((job: ScheduledSubagent) => Partial<ScheduledSubagent>),
	): ScheduledSubagent | undefined {
		if (!this.jobs.has(id)) return undefined;
		return this.withLock(id, () => {
			const existing = this.jobs.get(id);
			if (!existing?.enabled || existing.schedule !== schedule || existing.runOwner?.claimId !== claimId) {
				return undefined;
			}
			const updated = { ...existing, ...(typeof patch === "function" ? patch(existing) : patch) };
			this.jobs.set(id, updated);
			return updated;
		});
	}

	/** Extend this process's claim; a claim lost to another owner or removed is left alone. */
	renewLease(id: string, owner: RunOwner): void {
		if (!this.jobs.has(id)) return;
		this.withLock(id, () => {
			const job = this.jobs.get(id);
			if (job?.runOwner?.pid === owner.pid && (owner.claimId === undefined || job.runOwner.claimId === owner.claimId)) {
				this.jobs.set(id, { ...job, runOwner: owner });
			}
		});
	}

	remove(id: string): boolean {
		// No-op fast path — see update().
		if (!this.jobs.has(id)) return false;
		return this.withLock(id, () => this.jobs.delete(id)) ?? false;
	}

	/** Delete the backing file (used when no jobs remain, optional cleanup). */
	deleteFileIfEmpty(): void {
		if (this.jobs.size === 0 && existsSync(this.filePath)) {
			try {
				unlinkSync(this.filePath);
			} catch {
				/* ignore */
			}
		}
	}
}

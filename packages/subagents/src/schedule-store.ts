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

import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { emitDiagnostic } from "./diagnostics.ts";
import { errorMessage } from "./error-message.ts";
import type { RunOwner, ScheduledSubagent, ScheduleStoreData } from "./types.ts";

const LOCK_RETRY_MS = 50;
const LOCK_MAX_RETRIES = 100;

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
	/** The last load or save error, the `cause` of a refused `add`. */
	private failure: unknown;

	constructor(filePath: string) {
		this.filePath = filePath;
		this.lockPath = `${filePath}.lock`;
		this.load();
	}

	/** Backing file path (identifies the store across rebuilt instances). */
	get path(): string {
		return this.filePath;
	}

	/** Re-read the backing file, picking up writes made through another instance. */
	reload(): void {
		this.load();
	}

	/** Create the backing directory lazily — only when we're about to persist. */
	private ensureDir(): void {
		mkdirSync(dirname(this.filePath), { recursive: true });
	}

	/** Load from disk into the cache. An unreadable file is reported, keeps the cache and returns false. */
	private load(): boolean {
		try {
			const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(this.filePath));
			const data: ScheduleStoreData = JSON.parse(text);
			if (!Array.isArray(data.jobs)) throw new Error("no jobs array");
			const jobs = new Map(data.jobs.map((j) => [j.id, j]));
			// A save writes the map back, so records without an id of their own would be dropped.
			if (jobs.size !== data.jobs.length || ![...jobs.keys()].every((id) => typeof id === "string"))
				throw new Error("jobs without a unique id");
			this.jobs = jobs;
			return true;
		} catch (err) {
			// A dangling symlink reads as ENOENT too, and a save would replace it.
			const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
			if (missing && !lstatSync(this.filePath, { throwIfNoEntry: false })) return true;
			this.failure = err;
			emitDiagnostic(
				`Unreadable schedule file ${this.filePath}, left as it is. Repair or move it, then /reload: ${errorMessage(err)}`,
			);
			return false;
		}
	}

	/** Atomic write via temp file + rename (POSIX-atomic). */
	private save(): void {
		const data: ScheduleStoreData = { version: 1, jobs: [...this.jobs.values()] };
		const tmp = `${this.filePath}.tmp`;
		writeFileSync(tmp, JSON.stringify(data, null, 2));
		renameSync(tmp, this.filePath);
	}

	/**
	 * Acquire lock → reload → mutate → save → release. Undefined, with the file and cache unchanged,
	 * if the file is unreadable or the save fails: every mutation, claims included, then answers as
	 * for a job it does not hold.
	 */
	private withLock<T>(fn: () => T): T | undefined {
		this.ensureDir();
		acquireLock(this.lockPath);
		try {
			if (!this.load()) return undefined;
			const onDisk = this.jobs;
			this.jobs = new Map(onDisk);
			const result = fn();
			try {
				this.save();
			} catch (err) {
				this.jobs = onDisk;
				this.failure = err;
				emitDiagnostic(`Schedule file ${this.filePath} not saved: ${errorMessage(err)}`);
				return undefined;
			}
			return result;
		} finally {
			releaseLock(this.lockPath);
		}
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

	/** Throws when the job could not be saved. */
	add(job: ScheduledSubagent): void {
		const saved = this.withLock(() => this.jobs.set(job.id, job));
		if (!saved) throw new Error(`Schedule not saved to ${this.filePath}.`, { cause: this.failure });
	}

	/** `patch` may be a function of the freshly reloaded job, evaluated under the lock. */
	update(
		id: string,
		patch: Partial<ScheduledSubagent> | ((job: ScheduledSubagent) => Partial<ScheduledSubagent>),
	): ScheduledSubagent | undefined {
		// No-op fast path — an unknown id changes nothing, so don't lock or touch
		// disk (which would otherwise lazily create the backing directory).
		if (!this.jobs.has(id)) return undefined;
		return this.withLock(() => {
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
	 * `lastSlot` in the same write.
	 * Returns the job (with the status it replaced as `prior`), or undefined when the fire is lost.
	 */
	claim(
		id: string,
		owner: RunOwner,
		now: number,
		slot: FireSlot,
		recoverPark = false,
	): { job: ScheduledSubagent; prior: ScheduledSubagent["lastStatus"] } | undefined {
		return this.withLock(() => {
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
			const claimed: ScheduledSubagent = { ...job, lastStatus: "running", runOwner: owner, lastSlot: slot.at };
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
		patch: Partial<ScheduledSubagent>,
	): ScheduledSubagent | undefined {
		if (!this.jobs.has(id)) return undefined;
		return this.withLock(() => {
			const existing = this.jobs.get(id);
			if (!existing?.enabled || existing.schedule !== schedule || existing.runOwner?.claimId !== claimId) {
				return undefined;
			}
			const updated = { ...existing, ...patch };
			this.jobs.set(id, updated);
			return updated;
		});
	}

	/** Extend this process's claim; a claim lost to another owner or removed is left alone. */
	renewLease(id: string, owner: RunOwner): void {
		if (!this.jobs.has(id)) return;
		this.withLock(() => {
			const job = this.jobs.get(id);
			if (job?.runOwner?.pid === owner.pid && (owner.claimId === undefined || job.runOwner.claimId === owner.claimId)) {
				this.jobs.set(id, { ...job, runOwner: owner });
			}
		});
	}

	remove(id: string): boolean {
		// No-op fast path — see update().
		if (!this.jobs.has(id)) return false;
		return this.withLock(() => this.jobs.delete(id)) ?? false;
	}
}

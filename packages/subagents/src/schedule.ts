/**
 * schedule.ts — `SubagentScheduler`: timer-driven dispatcher of scheduled subagents.
 *
 * Mirrors the engine shape of pi-cron-schedule/src/scheduler.ts:
 *   - two-Map split (jobs = croner Cron, intervals = setInterval/setTimeout)
 *   - addJob/removeJob/updateJob/scheduleJob/unscheduleJob/executeJob
 *   - static parsers for cron / "+10m" / "5m" / ISO formats
 *
 * Differences vs pi-cron-schedule:
 *   - Persistence is via ScheduleStore (PID-locked, session-scoped, atomic).
 *   - `executeJob` calls `manager.spawn(..., { bypassQueue: true })` instead
 *     of dispatching a user message — schedule fires bypass maxConcurrent so
 *     a 5-minute interval can't be deferred behind 4 long-running agents.
 *   - With override approval on, an explicit `model`/`thinking` job is a one-shot
 *     whose claim lives in memory only: never persisted, gone on stop or restart.
 *   - Result delivery is implicit: spawn → background completion → existing
 *     `subagent-notification` path. No new delivery code.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Cron } from "croner";
import { nanoid } from "nanoid";
import type { AgentManager } from "./agent-manager.ts";
import { normalizeMaxTurns } from "./agent-runner.ts";
import { getAgentConfig, resolveSpawnType } from "./agent-types.ts";
import { type Clock, realClock, type TimerHandle } from "./clock.ts";
import { resolveTurnCap } from "./invocation-config.ts";
import { notifyScopeWarning } from "./model-scope.ts";
import {
	admitModelSelection,
	definitionInputs,
	type ModelSelection,
	selectionInputs,
	selectModel,
} from "./model-selection.ts";
import { THINKING_LEVELS } from "./model-tiers.ts";
import { type OverrideClaim, type OverrideRequest, overrideFields } from "./override-policy.ts";
import {
	type AdmissionOptions,
	checkAdmission,
	describeBlock,
	modelRef,
	PARKED_RESUME_DELAY_MS,
	type ParkPlan,
	parkPlan,
	type QuotaBlock,
} from "./quota-admission.ts";
import {
	type FireSlot,
	foreignOwnerLive,
	LEASE_MS,
	LEASE_RENEW_MS,
	type ScheduleStore,
	validateJob,
} from "./schedule-store.ts";
import type { IsolationMode, ScheduledSubagent, SubagentType, ThinkingLevel } from "./types.ts";

/** Event emitted on `pi.events` for cross-extension consumers. */
export type ScheduleChangeEvent =
	| { type: "added"; job: ScheduledSubagent }
	| { type: "removed"; jobId: string }
	| { type: "updated"; job: ScheduledSubagent }
	| { type: "fired"; jobId: string; agentId: string; name: string }
	| { type: "error"; jobId: string; error: string };

/** After an edit retain only the request for refusal, even if the edit cleared the explicit fields. */
type HeldClaim = { claim: OverrideClaim; call: string } | { claim: Pick<OverrideClaim, "request">; call: undefined };

/** The fields of a job an approval covers: its timing and everything that reaches the launch. */
function approvedCall(job: ScheduledSubagent): string {
	return JSON.stringify([
		job.revision,
		job.scheduleType,
		job.schedule,
		job.quotaParked,
		job.until,
		job.subagent_type,
		job.prompt,
		job.model,
		job.thinking,
		job.overrideFields,
		job.max_turns,
		job.isolated,
		job.isolation,
	]);
}

/** The request a stored job makes for `fields`, for the policy's refusal. */
function requestOf(job: ScheduledSubagent, fields: readonly (keyof OverrideRequest)[]): OverrideRequest {
	return {
		model: fields.includes("model") ? job.model : undefined,
		thinking: fields.includes("thinking") ? job.thinking : undefined,
	};
}

/** Params accepted at job creation — ID, timestamps, and state are derived. */
export interface NewJobInput {
	name: string;
	description: string;
	schedule: string;
	subagent_type: SubagentType;
	prompt: string;
	model?: string;
	thinking?: ThinkingLevel;
	/** The explicitly passed fields; omitted counts every supplied `model`/`thinking` as explicit. */
	overrideFields?: readonly (keyof OverrideRequest)[];
	max_turns?: number;
	isolated?: boolean;
	isolation?: IsolationMode;
	/** Set by quota admission; see `ScheduledSubagent.quotaParked`. */
	quotaParked?: boolean;
}

/** A quota park asked again (`refresh: true`) after the router's warm-up delay instead of waiting out a timestamp. */
export interface Revalidation {
	kind: "revalidate";
	/**
	 * True only for a genuine restart restore, whose sole timing is the persisted wall-clock target: an
	 * admit then keeps waiting for that target. False for a live (same-process) wait that elapsed, where
	 * an admit starts the job and no wall clock is consulted.
	 */
	floored: boolean;
}

/**
 * How a quota-parked one-shot is armed, instead of trusting its persisted wall-clock timestamp:
 * `revalidate` asks the router after the warm-up delay; `wait` counts a relative budget against
 * elapsed time.
 */
export type ParkTiming = Revalidation | { kind: "wait"; waitMs: number };

/** A quota park's arming, kept so an edit or disable/enable of the job carries the remaining wait. */
interface ParkBudget {
	/** The one-shot timestamp this budget belongs to; an edited schedule invalidates it. */
	schedule: string;
	timing: ParkTiming;
	/** Elapsed-time stamp (`stamp()`) when `timing` was armed. */
	armedAt: number;
}

/** The first interval slot after `now` on the `anchor + k * intervalMs` grid; never slot 0, whatever the clock. */
function nextIntervalSlot(anchor: number, intervalMs: number, now: number): number {
	return Math.max(1, Math.floor((now - anchor) / intervalMs) + 1);
}

/** Longest delay a native timer honors (2^31 - 1 ms). */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Process-global registry of claimed, unsettled scheduled fires, keyed by store
 * path + job id. Schedulers, stores and managers are rebuilt on every activation
 * (/resume, /new, /reload) while runs outlive them, so liveness lives here. While
 * a job has any fire, one timer renews this process's lease on it.
 */
const LIVE_RUNS = Symbol.for("pi-subagents:scheduled-runs");

interface LiveFires {
	fires: Set<string>;
	/** The subset of `fires` whose agent was spawned (the rest are pending admissions). */
	spawned: Set<string>;
	/** Latest `claimId` held by this process for this job, passed to `renewLease`. */
	claimId: string;
	lease?: TimerHandle;
}

function liveRuns(): Map<string, LiveFires> {
	const g = globalThis as { [LIVE_RUNS]?: Map<string, LiveFires> };
	const existing = g[LIVE_RUNS];
	if (existing) return existing;
	const created = new Map<string, LiveFires>();
	g[LIVE_RUNS] = created;
	return created;
}

function runKey(store: ScheduleStore, jobId: string): string {
	return `${store.path}\0${jobId}`;
}

/** Another process holds the claim: this process's settling must not touch the owner or status. */
function lostClaim(job: ScheduledSubagent): boolean {
	return job.runOwner !== undefined && job.runOwner.pid !== process.pid;
}

/** Register a claimed fire; the first one for a job starts its lease renewal. */
function holdFire(store: ScheduleStore, clock: Clock, jobId: string, claimId: string): string {
	const token = nanoid();
	const key = runKey(store, jobId);
	const entry = liveRuns().get(key) ?? { fires: new Set<string>(), spawned: new Set<string>(), claimId };
	entry.fires.add(token);
	liveRuns().set(key, entry);
	if (!entry.lease) {
		entry.lease = clock.setInterval(() => {
			try {
				store.renewLease(jobId, { pid: process.pid, leaseUntil: clock.now() + LEASE_MS, claimId: entry.claimId });
			} catch {
				/* a failed renewal is retried next tick; the lease only lapses after LEASE_MS */
			}
		}, LEASE_RENEW_MS);
		entry.lease.unref?.();
	}
	return token;
}

/** Drop a fire. Returns how many fires remain, and how many of those spawned. The last one stops the lease renewal. */
function releaseFire(store: ScheduleStore, jobId: string, token: string): { fires: number; spawned: number } {
	const key = runKey(store, jobId);
	const entry = liveRuns().get(key);
	if (!entry) return { fires: 0, spawned: 0 };
	entry.fires.delete(token);
	entry.spawned.delete(token);
	if (entry.fires.size > 0) return { fires: entry.fires.size, spawned: entry.spawned.size };
	entry.lease?.cancel();
	liveRuns().delete(key);
	return { fires: 0, spawned: 0 };
}

/** What `start()` binds, captured by a fire so a later session switch cannot leak into it. */
interface BoundSession {
	store: ScheduleStore;
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	manager: AgentManager;
}

/** Optional in-process scheduling dependencies; omitted clock uses native time. */
export interface SubagentSchedulerOptions {
	homeDir?: string;
	clock?: Clock;
	/** Per-session dedup set for `scopeWarning` notifications; omitted uses a scheduler-local set. */
	warnedScopeMessages?: Set<string>;
}

export class SubagentScheduler {
	private readonly clock: Clock;
	private jobs = new Map<string, Cron>();
	private intervals = new Map<string, TimerHandle>();
	private deadlines = new Map<string, TimerHandle>();
	private scheduled = new Map<string, object>();
	private parkBudgets = new Map<string, ParkBudget>();
	/** Scheduled approvals and invalidated requests by job id. */
	private claims = new Map<string, HeldClaim>();
	private admissions = new Map<string, Set<AbortController>>();
	/** Newest pending admission per job that wrote "running", with the status it replaced. */
	private pendingRuns = new Map<string, { token: AbortController; prior: ScheduledSubagent["lastStatus"] }>();
	private store: ScheduleStore | undefined;
	private pi: ExtensionAPI | undefined;
	private ctx: ExtensionContext | undefined;
	private manager: AgentManager | undefined;
	private readonly warnedScopeMessages: Set<string>;

	private readonly options: SubagentSchedulerOptions;
	constructor(options: SubagentSchedulerOptions = {}) {
		this.options = options;

		this.clock = options.clock ?? realClock;
		this.warnedScopeMessages = options.warnedScopeMessages ?? new Set();
	}

	/** Start the scheduler: bind to a session's store and arm enabled jobs. */
	start(pi: ExtensionAPI, ctx: ExtensionContext, manager: AgentManager, store: ScheduleStore): void {
		this.stop();
		if (!this.options.warnedScopeMessages) this.warnedScopeMessages.clear();
		this.pi = pi;
		this.ctx = ctx;
		this.manager = manager;
		this.store = store;
		store.onLoadError = (jobId, error) => this.emit({ type: "error", jobId, error: error.message });

		for (const job of store.list()) {
			if (job.enabled) {
				// A park this process still has a budget for (a re-bind) keeps counting elapsed time; a
				// park with none is a restart restore, which `quotaArming(undefined)` revalidates with floor.
				this.scheduleJob(job, this.carriedTiming(job));
			}
			this.reapOrphan(store, { ...job, ...store.get(job.id) });
		}
	}

	/**
	 * A disabled job left "running" with no live run in this process and no live
	 * foreign owner (dead pid or lapsed lease) was cut off; nothing can finalize it,
	 * so it must not hold its name forever. A run this process still owns (a /resume,
	 * /new or /reload re-bind) is in the registry and settles itself. A run owned by
	 * another LIVE process on the same session is not ours to error. Returns the
	 * job as it stands afterwards.
	 */
	private reapOrphan(store: ScheduleStore, job: ScheduledSubagent): ScheduledSubagent {
		if (job.enabled || job.lastStatus !== "running") return job;
		if (this.hasLiveRun(store, job.id)) return job;
		// Re-check under the lock: another process may have claimed the job since our cache loaded.
		const now = this.clock.now();
		store.update(job.id, (fresh) =>
			fresh.enabled || fresh.lastStatus !== "running" || foreignOwnerLive(fresh.runOwner, now)
				? {}
				: { lastStatus: "error", runOwner: undefined },
		);
		return { ...job, ...store.get(job.id) };
	}

	/** Is any fire of this job, in this process, claimed and not yet settled? */
	private hasLiveRun(store: ScheduleStore, jobId: string): boolean {
		return (liveRuns().get(runKey(store, jobId))?.fires.size ?? 0) > 0;
	}

	/** Stop all timers; drop refs. Safe to call repeatedly. */
	stop(): void {
		for (const cron of this.jobs.values()) cron.stop();
		this.jobs.clear();
		for (const t of this.intervals.values()) t.cancel();
		this.intervals.clear();
		for (const t of this.deadlines.values()) t.cancel();
		this.deadlines.clear();
		for (const admissions of this.admissions.values()) for (const admission of admissions) admission.abort();
		this.admissions.clear();
		this.pendingRuns.clear();
		this.scheduled.clear();
		// A re-bind or session switch cannot carry an approval over.
		this.claims.clear();
		// `parkBudgets` outlives a stop: a same-process re-bind resumes each park's elapsed wait.
		this.store = undefined;
		this.pi = undefined;
		this.ctx = undefined;
		this.manager = undefined;
	}

	/** True if start() has bound a store and the scheduler is active. */
	isActive(): boolean {
		return this.store !== undefined;
	}

	list(): ScheduledSubagent[] {
		return this.store?.list() ?? [];
	}

	/**
	 * Build a `ScheduledSubagent` from user input. Validates the schedule
	 * format and tags `scheduleType`. Throws on invalid input.
	 */
	buildJob(input: NewJobInput): ScheduledSubagent & { overrideFields: (keyof OverrideRequest)[] } {
		const detected = SubagentScheduler.detectSchedule(input.schedule, this.clock.now());
		return {
			id: nanoid(10),
			name: input.name,
			description: input.description,
			schedule: detected.normalized,
			scheduleType: detected.type,
			intervalMs: detected.intervalMs,
			until: detected.until,
			subagent_type: input.subagent_type,
			prompt: input.prompt,
			model: input.model,
			thinking: input.thinking,
			overrideFields: [...(input.overrideFields ?? overrideFields(input))],
			max_turns: input.max_turns,
			isolated: input.isolated,
			isolation: input.isolation,
			quotaParked: input.quotaParked,
			enabled: true,
			createdAt: new Date(this.clock.now()).toISOString(),
			runCount: 0,
		};
	}

	/**
	 * Add a job, persist, and arm if enabled. `timing` arms a quota park against elapsed time.
	 * With override approval on, explicit fields need the `overrideClaim` approved for this call
	 * and a one-shot schedule; nothing is written otherwise. Returns the stored job.
	 */
	addJob(input: NewJobInput, timing?: ParkTiming, overrideClaim?: OverrideClaim): ScheduledSubagent {
		const store = this.requireStore();
		// A run finalized by a pre-re-bind scheduler wrote through its own store.
		store.reload();
		const sameName = store.list().filter((old) => old.name === input.name);
		if (sameName.some((old) => !this.isFinished(old))) {
			throw new Error(`A scheduled job named "${input.name}" already exists.`);
		}
		// Validate before reaping: a rejected add must not delete anything.
		const job = this.buildJob(input);
		validateJob(job);
		const fields = job.overrideFields;
		const { overrides } = this.requireManager();
		if (fields.length > 0 && overrides.enabled) {
			const refuse = (reason: string): Error =>
				overrides.refuse(requestOf(job, fields), reason, { caller: "root", type: job.subagent_type });
			if (job.scheduleType !== "once") throw refuse("a recurring schedule cannot carry a one-off override");
			if (!overrideClaim) throw refuse("no approval for this scheduled call");
		}
		// Transfer the decision before any store write, never reusing the tool's claim.
		const held =
			overrideClaim &&
			overrides.defer(overrideClaim, job.prompt, requestOf(job, fields), job.quotaParked ? undefined : job.schedule);
		// A finished job only holds its name for display; the new job takes it over.
		for (const old of sameName) this.removeJob(old.id);
		store.add(job);
		if (held) this.claims.set(job.id, { claim: held, call: approvedCall(job) });
		const initialTiming =
			timing ??
			(job.quotaParked ? { kind: "wait", waitMs: new Date(job.schedule).getTime() - this.clock.now() } : undefined);
		this.scheduleJob(job, initialTiming); // buildJob always creates an enabled job
		this.emit({ type: "added", job });
		return job;
	}

	removeJob(id: string): boolean {
		const store = this.requireStore();
		if (!store.get(id)) return false;
		this.unscheduleJob(id);
		this.parkBudgets.delete(id);
		this.claims.delete(id);
		const ok = store.remove(id);
		if (ok) this.emit({ type: "removed", jobId: id });
		return ok;
	}

	/**
	 * Toggle / mutate a job. Re-arms based on the new `enabled` state. A quota park keeps the
	 * wait it has left (or its restart revalidation) unless `timing` replaces it, so editing or
	 * disabling and re-enabling it cannot fall back to a wall-clock subtraction.
	 */
	updateJob(id: string, patch: Partial<ScheduledSubagent>, timing?: ParkTiming): ScheduledSubagent | undefined {
		const store = this.requireStore();
		// A new schedule restarts slot numbering; the old one's last slot would block it.
		let scheduleChanged = false;
		let timingChanged = false;
		const updated = store.update(id, (job) => {
			timingChanged = timing !== undefined || ("quotaParked" in patch && patch.quotaParked !== job.quotaParked);
			scheduleChanged = patch.schedule !== undefined && patch.schedule !== job.schedule;
			const next = { ...patch, ...(scheduleChanged ? { lastSlot: undefined } : {}) };
			// Stored, so an edit here voids an approval another process holds even after it is undone.
			const material =
				timingChanged ||
				(patch.enabled !== undefined && patch.enabled !== job.enabled) ||
				approvedCall({ ...job, ...next, revision: job.revision }) !== approvedCall(job);
			return { ...next, revision: material ? (job.revision ?? 0) + 1 : job.revision };
		});
		if (!updated) return undefined;
		// Only the scheduler's own quota re-park may move an approved launch.
		const held = this.claims.get(id);
		if (held && (timingChanged || scheduleChanged || !updated.enabled || held.call !== approvedCall(updated))) {
			this.claims.set(id, { claim: { request: held.claim.request }, call: undefined });
		}
		this.unscheduleJob(id);
		if (updated.enabled) {
			const nextTiming =
				timing ??
				this.carriedTiming(updated) ??
				(scheduleChanged && updated.quotaParked
					? { kind: "wait", waitMs: new Date(updated.schedule).getTime() - this.clock.now() }
					: undefined);
			this.scheduleJob(updated, nextTiming);
		}
		this.emit({ type: "updated", job: updated });
		return updated;
	}

	/** Elapsed-time stamp: monotonic when the host provides it, else wall time. */
	private stamp(): number {
		return this.clock.monotonicNow?.() ?? this.clock.now();
	}

	/** The timing a quota park still owes, from its last arming; undefined once its schedule was edited. */
	private carriedTiming(job: ScheduledSubagent): ParkTiming | undefined {
		const budget = this.parkBudgets.get(job.id);
		if (!job.quotaParked || !budget || budget.schedule !== job.schedule) return undefined;
		if (budget.timing.kind === "revalidate") return budget.timing;
		return { kind: "wait", waitMs: budget.timing.waitMs - Math.max(0, this.stamp() - budget.armedAt) };
	}

	/**
	 * True once a job can never fire again and is not mid-run: a fired one-shot,
	 * or a repeating job whose `until` deadline passed. Its name is reusable.
	 */
	private isFinished(old: ScheduledSubagent): boolean {
		if (old.enabled) return false;
		if (this.hasLiveRun(this.requireStore(), old.id)) return false;
		// A run whose owner died or lapsed since we last looked frees the name now.
		const job = this.reapOrphan(this.requireStore(), old);
		if (job.lastStatus === "running") return false;
		if (job.scheduleType === "once") return job.lastRun !== undefined || job.lastStatus === "error";
		return this.pastDeadline(job);
	}

	/** Next-run time as ISO, or undefined if not currently armed or past the deadline. */
	getNextRun(jobId: string): string | undefined {
		const next = this.nextRunUnbounded(jobId);
		const until = this.store?.get(jobId)?.until;
		return next && until && new Date(next).getTime() >= new Date(until).getTime() ? undefined : next;
	}

	private nextRunUnbounded(jobId: string): string | undefined {
		const cron = this.jobs.get(jobId);
		if (cron) return cron.nextRun(new Date(this.clock.now()))?.toISOString();
		const job = this.store?.get(jobId);
		if (!job?.enabled) return undefined;
		if (job.scheduleType === "once") return job.schedule;
		if (job.scheduleType === "interval" && job.intervalMs) {
			// The next slot on the same createdAt grid armInterval aims at, so the display matches the fire.
			const anchor = new Date(job.createdAt).getTime();
			return new Date(
				anchor + nextIntervalSlot(anchor, job.intervalMs, this.clock.now()) * job.intervalMs,
			).toISOString();
		}
		return undefined;
	}

	// ── Scheduling primitives ────────────────────────────────────────────

	private scheduleJob(job: ScheduledSubagent, parkTiming?: ParkTiming): void {
		const store = this.requireStore();
		if (this.pastDeadline(job)) {
			this.expireJob(job);
			return;
		}
		this.scheduled.set(job.id, {});
		try {
			if (job.scheduleType === "interval" && job.intervalMs) {
				this.intervals.set(job.id, this.armInterval(job, job.intervalMs));
			} else if (job.scheduleType === "once") {
				const target = new Date(job.schedule).getTime();
				const fire = (revalidate?: Revalidation): void => {
					// Only an approved UTC assignment must recheck wall time after an elapsed wait.
					const remaining = target - this.clock.now();
					if (remaining > 0 && !job.quotaParked && this.claims.has(job.id)) {
						this.intervals.set(job.id, this.armRelative(remaining, fire));
						return;
					}
					const claimed = this.executeJob(job.id, { at: target, schedule: job.schedule }, revalidate);
					// Auto-disable one-shots after they fire (mirrors pi-cron-schedule). Only the claimant may
					// disable it, and a fire still waiting on admission is disabled when it concludes instead:
					// cancelling it (stop, edit, quit) must leave the job armed for the next session, not disabled
					// and never fired.
					if (claimed && (this.admissions.get(job.id)?.size ?? 0) === 0) this.disableFired(store, job);
				};
				const arming = job.quotaParked
					? this.quotaArming(parkTiming)
					: { delay: target - this.clock.now(), timing: undefined };
				if (arming.delay > 0) {
					if (arming.timing)
						this.parkBudgets.set(job.id, { schedule: job.schedule, timing: arming.timing, armedAt: this.stamp() });
					this.intervals.set(
						job.id,
						this.armRelative(arming.delay, () =>
							fire(arming.timing?.kind === "revalidate" ? arming.timing : undefined),
						),
					);
				} else {
					// Past timestamp (never a quota park, which always arms) — disable, mark error, never fire
					this.scheduled.delete(job.id);
					this.claims.delete(job.id);
					store.update(job.id, { enabled: false, lastStatus: "error" });
					this.emit({ type: "error", jobId: job.id, error: `Scheduled time ${job.schedule} is in the past` });
				}
			} else {
				// Pattern only: no croner timer, so the tick a callback fires for is the one we armed.
				const cron = new Cron(job.schedule);
				this.intervals.set(job.id, this.armCron(job, cron));
				this.jobs.set(job.id, cron);
			}
			// Disable at the deadline itself, not at the next (possibly days away) tick.
			if (job.until !== undefined && this.scheduled.has(job.id)) this.armDeadline(job, new Date(job.until).getTime());
		} catch (err) {
			// Nothing armed, so no token: a stale entry would admit a fire for a job with no timer.
			this.scheduled.delete(job.id);
			this.claims.delete(job.id);
			this.emit({ type: "error", jobId: job.id, error: err instanceof Error ? err.message : String(err) });
		}
	}

	/**
	 * The single arming rule for a quota park (first park, re-park, restart, edit, re-enable).
	 * A restart, a re-enabled park with no retained budget, or a wait that is already spent, is a
	 * re-admission after the warm-up delay with `refresh`, never an error and never a spawn without
	 * asking the router. Otherwise the wait counts against elapsed time from `timing`. A spent live
	 * wait stays unfloored (`floored: false`); a restart or unbudgeted restore keeps the persisted target.
	 */
	private quotaArming(timing: ParkTiming | undefined): { delay: number; timing: ParkTiming } {
		if (!timing) return { delay: PARKED_RESUME_DELAY_MS, timing: { kind: "revalidate", floored: true } };
		if (timing.kind === "revalidate") return { delay: PARKED_RESUME_DELAY_MS, timing };
		if (timing.waitMs > 0) return { delay: timing.waitMs, timing };
		return { delay: PARKED_RESUME_DELAY_MS, timing: { kind: "revalidate", floored: false } };
	}

	/** Disable a fired one-shot unless another process re-parked or edited it meanwhile. */
	private disableFired(store: ScheduleStore, job: ScheduledSubagent): void {
		const updated = store.update(job.id, (fresh) => (fresh.schedule === job.schedule ? { enabled: false } : {}));
		if (updated) this.emit({ type: "updated", job: updated });
	}

	/**
	 * Arm a one-shot timer for `delayMs` of elapsed time, stepping in `MAX_TIMER_MS`
	 * chunks without re-reading wall time so a clock rollback cannot extend the wait.
	 * Elapsed time is the host's `monotonicNow()` when it has one (a late wake counts what
	 * passed), else the native timer step; `stamp()` uses the same monotonic source and falls
	 * back to wall time only where no timer can report elapsed time for it.
	 */
	private armRelative(delayMs: number, onFire: () => void): TimerHandle {
		let remaining = delayMs;
		let current!: TimerHandle;
		const arm = (): void => {
			const step = Math.min(remaining, MAX_TIMER_MS);
			const startedAt = this.clock.monotonicNow?.();
			current = this.clock.setTimeout(() => {
				const monotonic = this.clock.monotonicNow?.();
				// A late wake (suspend) still counts the monotonic time that passed, never less than the step.
				const elapsed =
					startedAt !== undefined && monotonic !== undefined ? Math.max(step, Math.floor(monotonic - startedAt)) : step;
				remaining -= elapsed;
				if (remaining > 0) {
					arm();
					return;
				}
				onFire();
			}, step);
		};
		arm();
		return { cancel: () => current.cancel() };
	}

	/**
	 * Fire on slots `createdAt + k * intervalMs`, which every process on the session
	 * shares, whatever time it armed at. A timer claims the slot it was armed for, never
	 * a later one, so a late callback cannot take an interval that is not yet due, and a timer beyond `MAX_TIMER_MS` re-arms in steps. Chained
	 * timeouts re-aim at the next slot after the current time, which keeps a resumed or
	 * late-joining process on the grid and skips slots missed while asleep.
	 */
	private armInterval(job: ScheduledSubagent, intervalMs: number): TimerHandle {
		const anchor = new Date(job.createdAt).getTime();
		const nextSlot = (): number => nextIntervalSlot(anchor, intervalMs, this.clock.now());
		let current: TimerHandle | undefined;
		const arm = (k: number): void => {
			const due = anchor + k * intervalMs;
			current = this.clock.setTimeout(
				() => {
					if (this.clock.now() < due) {
						arm(k); // a capped timer woke before its slot
						return;
					}
					arm(Math.max(k + 1, nextSlot()));
					this.executeJob(job.id, { at: due, schedule: job.schedule });
				},
				Math.min(Math.max(0, due - this.clock.now()), MAX_TIMER_MS),
			);
		};
		arm(nextSlot());
		return { cancel: () => current?.cancel() };
	}

	/**
	 * Fire on the pattern's ticks, which every process computes alike. A timer claims the tick
	 * it was armed for, never a later one, so a late callback cannot take a tick that is not yet
	 * due; re-arming after the current time skips ticks missed while asleep. Timers beyond
	 * `MAX_TIMER_MS` re-arm in steps.
	 */
	private armCron(job: ScheduledSubagent, cron: Cron): TimerHandle {
		// A 6-field pattern without `maxRuns` or `stopAt` always has a next tick.
		const after = (): number => (cron.nextRun(new Date(this.clock.now())) as Date).getTime();
		let current: TimerHandle | undefined;
		const arm = (tick: number): void => {
			current = this.clock.setTimeout(
				() => {
					if (this.clock.now() < tick) {
						arm(tick);
						return;
					}
					arm(after());
					this.executeJob(job.id, { at: tick, schedule: job.schedule });
				},
				Math.min(Math.max(0, tick - this.clock.now()), MAX_TIMER_MS),
			);
		};
		arm(after());
		return { cancel: () => current?.cancel() };
	}

	/** Arm the deadline timer, re-arming in `MAX_TIMER_MS` steps when it is out of timer range. */
	private armDeadline(job: ScheduledSubagent, untilMs: number): void {
		const remaining = untilMs - this.clock.now();
		this.deadlines.set(
			job.id,
			this.clock.setTimeout(
				() => {
					if (this.clock.now() >= untilMs) this.expireJob(job);
					else this.armDeadline(job, untilMs);
				},
				Math.min(remaining, MAX_TIMER_MS),
			),
		);
	}

	private pastDeadline(job: ScheduledSubagent): boolean {
		return job.until !== undefined && this.clock.now() >= new Date(job.until).getTime();
	}

	/** The deadline passed: stop timers and disable without firing. */
	private expireJob(job: ScheduledSubagent): void {
		this.unscheduleJob(job.id);
		this.claims.delete(job.id);
		const patch = { enabled: false, nextRun: undefined };
		this.requireStore().update(job.id, patch);
		this.emit({ type: "updated", job: { ...job, ...patch } });
	}

	private unscheduleJob(id: string): void {
		this.scheduled.delete(id);
		for (const admission of this.admissions.get(id) ?? []) admission.abort();
		this.admissions.delete(id);
		const cron = this.jobs.get(id);
		if (cron) {
			cron.stop();
			this.jobs.delete(id);
		}
		const t = this.intervals.get(id);
		if (t) {
			t.cancel();
			this.intervals.delete(id);
		}
		this.deadlines.get(id)?.cancel();
		this.deadlines.delete(id);
	}

	/**
	 * Fire a job: persist running state, spawn (bypassing the concurrency
	 * queue), persist completion. Fire-and-forget: the timer tick returns
	 * immediately so other jobs keep firing. Returns `true` only when
	 * `ScheduleStore.claim` succeeded for this fire.
	 */
	private executeJob(id: string, slot: FireSlot, revalidate?: Revalidation): boolean {
		const store = this.store;
		const pi = this.pi;
		const ctx = this.ctx;
		const manager = this.manager;
		const scheduled = this.scheduled.get(id);
		if (!store || !pi || !ctx || !manager || !scheduled) return false;
		const cached = store.get(id);
		if (!cached?.enabled) return false;
		if (this.pastDeadline(cached)) {
			this.expireJob(cached);
			return false;
		}

		// Claim the fire under the store lock: another process on this session may have
		// fired this slot, or disabled, edited or removed the job since our cache loaded. The claim writes
		// "running" and the owner in one write; a lost claim skips the fire.
		const now = this.clock.now();
		const claimId = liveRuns().get(runKey(store, id))?.claimId ?? nanoid();
		const recoverPark = revalidate !== undefined && !this.hasLiveRun(store, id);
		const owner = { pid: process.pid, leaseUntil: now + LEASE_MS, claimId };
		let selection: ModelSelection | undefined;
		let error = "";
		const claim = store.claim(id, owner, now, slot, recoverPark, (job) => {
			try {
				selection = this.selectForFire(ctx, job);
				return true;
			} catch (err) {
				error = err instanceof Error ? err.message : String(err);
				// Another process may hold a one-shot approval; recurring overrides can never have one.
				const { enabled } = manager.overrides;
				const unheld = enabled && !this.claims.has(id) && (job.overrideFields ?? overrideFields(job)).length > 0;
				return unheld ? (job.scheduleType === "once" ? undefined : "disable") : false;
			}
		});
		if (!claim) {
			if (error) this.emit({ type: "error", jobId: id, error });
			return false;
		}

		// A fire that overlaps a pending admission inherits its prior status.
		const previous = this.pendingRuns.get(id);
		const prior = previous ? previous.prior : claim.prior;
		this.pendingRuns.delete(id);

		if (!selection) {
			if (!claim.job.enabled) {
				this.unscheduleJob(id);
				this.emit({ type: "updated", job: claim.job });
			}
			this.parkBudgets.delete(id);
			this.claims.delete(id);
			this.emit({ type: "error", jobId: id, error });
			return true;
		}
		const token = holdFire(store, this.clock, id, claimId);
		this.dispatchFire(
			{ store, pi, ctx, manager },
			{ id, job: claim.job, scheduled, token, claimId, prior, selection, revalidate },
		);
		return true;
	}

	/**
	 * Resolve and validate the locked assignment before recording a running claim.
	 * Throws on an invalid route or stale approval.
	 */
	private selectForFire(ctx: ExtensionContext, job: ScheduledSubagent): ModelSelection {
		const dispatch = resolveSpawnType(job.subagent_type);
		if (!dispatch.ok) throw new Error(dispatch.message);
		const config = getAgentConfig(dispatch.type);
		const inputs = this.launchInputs(job);
		const selection = selectModel({
			homeDir: this.options.homeDir,
			agentType: dispatch.type,
			...definitionInputs(config),
			paramModel: inputs.model,
			parentModel: ctx.model,
			registry: ctx.modelRegistry,
			cwd: ctx.cwd,
		});
		if (typeof selection === "string") {
			const target = { caller: "root", type: dispatch.type, definitionModel: config?.model };
			this.requireManager().overrides.selectionFailed(inputs, target, selection);
			throw new Error(selection);
		}
		if (inputs.claim)
			this.requireManager().overrides.validate(inputs.claim, {
				type: dispatch.type,
				prompt: job.prompt,
				selection,
			});
		notifyScopeWarning(ctx, selection.scopeWarning, this.warnedScopeMessages);
		return selection;
	}

	/**
	 * The `model`, `thinking` and claim a fire may launch with. With override approval on,
	 * only explicit fields are read from the file, so a captured or forged value falls back
	 * to configuration. Throws when an explicit field, or one of unknown source, has no
	 * approval for exactly this call; clearing fields on an approved job changes the call.
	 */
	private launchInputs(job: ScheduledSubagent): OverrideRequest & { claim?: OverrideClaim } {
		const { overrides } = this.requireManager();
		if (!overrides.enabled) return { model: job.model, thinking: job.thinking };
		const fields = job.overrideFields ?? overrideFields(job);
		const held = this.claims.get(job.id);
		if (!held && fields.length === 0) return {};
		if (!held || held.call !== approvedCall(job)) {
			throw overrides.refuse(
				held?.claim.request ?? requestOf(job, fields),
				"scheduled approval spent, changed or lost on restart; recreate older jobs with saved model or thinking values",
				{ caller: "root", type: job.subagent_type },
			);
		}
		return { ...requestOf(job, fields), claim: held.claim };
	}

	/** Hand a resolved fire to admission or straight to spawn. */
	private dispatchFire(
		session: BoundSession,
		{
			id,
			job,
			scheduled,
			token,
			claimId,
			prior,
			selection,
			revalidate,
		}: {
			id: string;
			job: ScheduledSubagent;
			scheduled: object;
			token: string;
			claimId: string;
			prior: ScheduledSubagent["lastStatus"];
			selection: ModelSelection;
			/** Set when a quota park is being asked again (restart, or a spent wait). */
			revalidate?: Revalidation;
		},
	): void {
		const { store, pi, ctx } = session;
		const refresh = revalidate !== undefined;
		const rollbackClaim = (fires: number): void => {
			store.update(id, (fresh) =>
				fresh.lastStatus === "running" && fresh.runOwner?.claimId === claimId
					? { lastStatus: prior, lastSlot: undefined, ...(fires === 0 ? { runOwner: undefined } : {}) }
					: {},
			);
		};
		const failClaim = (error: string): void => {
			const { fires } = releaseFire(store, id, token);
			const updated = store.commitClaim(id, claimId, job.schedule, {
				...(job.scheduleType === "once" ? { enabled: false } : {}),
				lastRun: new Date(this.clock.now()).toISOString(),
				lastStatus: "error",
				...(fires === 0 ? { runOwner: undefined } : {}),
			});
			if (!updated) {
				rollbackClaim(fires);
				return;
			}
			this.parkBudgets.delete(id);
			this.claims.delete(id);
			if (job.scheduleType === "once") this.emit({ type: "updated", job: updated });
			this.emit({ type: "error", jobId: id, error });
		};

		// The one place a fire turns into a spawn, a re-park or an error, whether or not it was
		// admitted. A restart restore has no proof an admit is fresh (inferred
		// marks are memory-only, a warm-up read can fail open, a model-less job is never asked),
		// so only a fresh refusal with its own wait overrides the saved target, which stays a
		// floor while it is still ahead.
		const conclude = (block: QuotaBlock | undefined): void => {
			const plan = block ? parkPlan(block, this.clock.now()) : undefined;
			if (block && !plan) {
				// Refused and it cannot wait (`wait: false`, no reset, or a reset already past):
				// only an explicit admission may spawn, so persist the failure instead of
				// starting on an exhausted provider.
				failClaim(`${describeBlock(block)} The agent was not started.`);
				return;
			}
			const park = plan ?? (revalidate?.floored ? this.savedFloor(job) : undefined);
			if (park) {
				this.repark(store, job, park, token, claimId, rollbackClaim, failClaim);
				return;
			}
			const updated = store.commitClaim(
				id,
				claimId,
				job.schedule,
				job.scheduleType === "once" ? { enabled: false } : {},
			);
			if (!updated) {
				rollbackClaim(releaseFire(store, id, token).fires);
				return;
			}
			if (job.scheduleType === "once") this.emit({ type: "updated", job: updated });
			this.spawnJob(session, updated, selection, token);
		};

		// A quota-parked job re-asks the router before starting: the window it
		// waited for may have refilled while another is still exhausted.
		const admissionModel = selection.model;
		const asks = (job.quotaParked || selection.tierBinding) && admissionModel;
		// A revalidation settles asynchronously even with nothing to ask (a model-less park), so its
		// floor and its disable run through the same cancellable path as an admission.
		if (!asks && !refresh) {
			this.spawnJob(session, job, selection, token);
			return;
		}
		const options: AdmissionOptions = { clock: this.clock, refresh };
		const controller = new AbortController();
		options.signal = controller.signal;
		const admissions = this.admissions.get(id) ?? new Set<AbortController>();
		admissions.add(controller);
		this.admissions.set(id, admissions);
		this.pendingRuns.set(id, { token: controller, prior });
		// Cancelled before spawn: undo this admission's "running", never a newer one's.
		controller.signal.addEventListener(
			"abort",
			() => {
				const { fires } = releaseFire(store, id, token);
				if (this.pendingRuns.get(id)?.token !== controller) return;
				this.pendingRuns.delete(id);
				rollbackClaim(fires);
			},
			{ once: true },
		);
		const probe = (recheck?: () => void) =>
			!asks
				? Promise.resolve(undefined)
				: selection.tierBinding
					? admitModelSelection(selection, ctx.modelRegistry, pi.events, options, recheck)
					: checkAdmission(pi.events, modelRef(admissionModel), options);
		const held = this.claims.get(id);
		const admission = held
			? session.manager.overrides
					.admit(
						held.claim,
						{
							type: selectionInputs(selection)!.agentType,
							prompt: job.prompt,
							selection,
						},
						(recheck) =>
							probe(() => {
								recheck();
								// A previous probe can outlive an edit or cancellation in another process.
								const latest = store.currentClaim(id, claimId);
								if (!latest || held.call !== approvedCall(latest))
									throw session.manager.overrides.refuse(
										held.claim.request,
										"scheduled job changed during quota admission",
										{
											caller: "root",
											type: job.subagent_type,
											selection,
										},
									);
							}),
					)
					.then(({ result, next }) => {
						// Updates replace the map entry, so this cannot restore an edited or cancelled job.
						held.claim = next;
						return result;
					})
			: probe();
		const settle = (): void => {
			if (this.pendingRuns.get(id)?.token === controller) this.pendingRuns.delete(id);
		};
		void admission
			.then((block) => {
				if (this.store !== store || this.ctx !== ctx || this.scheduled.get(id) !== scheduled) return;
				settle();
				conclude(block);
			})
			.catch((error) => {
				if (this.store !== store || this.scheduled.get(id) !== scheduled) return;
				settle();
				failClaim(error instanceof Error ? error.message : String(error));
			})
			.finally(() => {
				admissions.delete(controller);
				if (admissions.size === 0 && this.admissions.get(id) === admissions) this.admissions.delete(id);
			});
	}

	/** A fired quota park's saved target while it is still ahead, as the plan to keep waiting for it. */
	private savedFloor(job: ScheduledSubagent): ParkPlan | undefined {
		const startAt = new Date(job.schedule).getTime();
		const waitMs = startAt - this.clock.now();
		return waitMs > 0 ? { startAt, waitMs } : undefined;
	}

	/**
	 * Re-arm a quota-parked one-shot at `plan` instead of starting it, only if
	 * this fire still owns the claim on the unchanged, still-enabled schedule.
	 */
	private repark(
		store: ScheduleStore,
		job: ScheduledSubagent,
		plan: ParkPlan,
		token: string,
		claimId: string,
		onLoss: (fires: number) => void,
		onRefusal: (error: string) => void,
	): void {
		// This re-park moves the approval with the job. A job edited since it was approved is not re-parked.
		const held = this.claims.get(job.id);
		let edited = false;
		const updated = store.commitClaim(job.id, claimId, job.schedule, (stored) => {
			edited = held !== undefined && held.call !== approvedCall(stored);
			if (edited) return {};
			return {
				enabled: true,
				schedule: new Date(plan.startAt).toISOString(),
				lastStatus: undefined,
				lastSlot: undefined,
				runOwner: undefined,
				quotaParked: true,
			};
		});
		if (updated && edited) {
			const { request } = (held as HeldClaim).claim;
			const target = { caller: "root", type: updated.subagent_type };
			const reason = "scheduled job changed during quota admission";
			onRefusal(this.requireManager().overrides.refuse(request, reason, target).message);
			return;
		}
		const { fires } = releaseFire(store, job.id, token);
		if (!updated) {
			onLoss(fires);
			return;
		}
		if (held) this.claims.set(job.id, { claim: held.claim as OverrideClaim, call: approvedCall(updated) });
		this.unscheduleJob(job.id);
		this.scheduleJob(updated, { kind: "wait", waitMs: plan.waitMs });
		this.emit({ type: "updated", job: updated });
	}

	/** Spawn a fired job (bypassing the concurrency queue) and persist its outcome. */
	private spawnJob(
		{ store, pi, ctx, manager }: BoundSession,
		job: ScheduledSubagent,
		selection: ModelSelection,
		token: string,
	): void {
		const id = job.id;
		this.parkBudgets.delete(id);

		let agentId: string;
		try {
			// Re-resolve at fire time against the registry as it stands. This does not
			// reload from disk (the scheduler has no reason to rebuild process-global
			// state from a timer), so it catches changes that went through /agents or
			// an Agent call — not a file deleted directly from a shell. The catch below turns
			// this into lastStatus: "error" plus an error event, like any other
			// fire-time failure.
			const dispatch = resolveSpawnType(job.subagent_type);
			if (!dispatch.ok) throw new Error(dispatch.message);
			const maxTurns = resolveTurnCap(job.max_turns, getAgentConfig(dispatch.type)?.maxTurns);
			// Re-checked after any admission wait, then spent: one start, no refund.
			const inputs = this.launchInputs(job);
			const { claim } = inputs;
			// Keep effort and route from the same fire-time snapshot, even across an admission wait.
			const raw =
				inputs.thinking ?? (manager.overrides.enabled ? selectionInputs(selection)?.definitionThinking : undefined);
			// Pi clamps unknown legacy values to its lowest supported level.
			const thinking = raw === undefined ? undefined : (THINKING_LEVELS.find((level) => level === raw) ?? "off");
			this.claims.delete(id);
			agentId = manager.spawn(pi, ctx, dispatch.type, job.prompt, {
				description: job.description,
				isBackground: true,
				bypassQueue: true,
				model: selection.model,
				modelSelection: selection,
				maxTurns,
				isolated: job.isolated,
				thinkingLevel: thinking,
				overrideClaim: claim,
				isolation: job.isolation,
				// A scheduled run has no tool call to build this, so without it the
				// conversation viewer shows nothing about how the job was configured.
				// The model is left out on purpose: agent-manager fills in the effective
				// one when the session reports it, and naming the pre-session pick here
				// would only be right until then.
				invocation: {
					thinking,
					// Normalized like the Agent tool's own snapshot: `0` means unlimited,
					// and rendering it as "max turns: 0" would read as a limit of none.
					maxTurns: normalizeMaxTurns(maxTurns),
					isolated: job.isolated,
					runInBackground: true,
					isolation: job.isolation,
				},
			});
		} catch (err) {
			const error = err instanceof Error ? err.message : String(err);
			this.endFire(store, id, token, { lastRun: new Date(this.clock.now()).toISOString(), lastStatus: "error" });
			this.emit({ type: "error", jobId: id, error });
			return;
		}

		liveRuns().get(runKey(store, id))?.spawned.add(token);
		this.emit({ type: "fired", jobId: id, agentId, name: job.name });

		const finalize = (status: "success" | "error") => {
			// An overlapping run is still live: count this one, leave the status "running".
			const left = releaseFire(store, id, token);
			const othersLive = left.spawned > 0;
			// The finishing run may belong to a pre-re-bind scheduler whose store cache is stale.
			store.reload();
			const next = this.getNextRun(id);
			// Never overwrite a claim another process took after our lease lapsed.
			store.update(id, (job) => ({
				lastRun: new Date(this.clock.now()).toISOString(),
				runCount: job.runCount + 1,
				nextRun: next,
				...(lostClaim(job) || othersLive ? {} : { lastStatus: status }),
				...(lostClaim(job) || left.fires > 0 ? {} : { runOwner: undefined }),
			}));
		};

		// AgentManager's promise resolves either way (its .catch returns ""), so we
		// can't infer success/failure from the promise — read record.status instead.
		// Terminal states: completed/steered = success; error/aborted/stopped = error.
		// awaitStartup first: with isolation: "worktree" the run promise only exists
		// once the repo copy is made, and a failed copy rejects here.
		// The start gate comes first: `bypassQueue` skips the pool but not the
		// process budget (`maxActiveSubagents`), so a fired job can sit "queued"
		// with no startup and no promise yet, and would otherwise finalize at once.
		Promise.resolve(manager.getRecord(agentId)?.startGate)
			.then(() => manager.awaitStartup(agentId))
			.then(() => manager.getRecord(agentId)?.promise)
			.then(() => {
				const r = manager.getRecord(agentId);
				const failed = r?.status === "error" || r?.status === "aborted" || r?.status === "stopped";
				finalize(failed ? "error" : "success");
			})
			.catch(() => finalize("error"));
	}

	/** Settle a claimed fire that never produced a run: persist `patch`, and free the claim if it was the last. */
	private endFire(
		store: ScheduleStore,
		id: string,
		token: string,
		patch: Partial<ScheduledSubagent> & { lastRun: string },
	): void {
		this.parkBudgets.delete(id);
		this.claims.delete(id);
		const { fires } = releaseFire(store, id, token);
		store.update(id, (job) => {
			// A claim another process took after our lease lapsed keeps its status and owner.
			if (lostClaim(job)) return { lastRun: patch.lastRun };
			return fires > 0 ? patch : { ...patch, runOwner: undefined };
		});
	}

	/** Emit, and show a policy refusal to the owner. Other errors can carry untrusted text, so they are only emitted. */
	private emit(event: ScheduleChangeEvent): void {
		if (event.type === "error" && event.error.includes(" override refused:"))
			this.ctx?.ui.notify(
				"Scheduled override refused: no valid approval for this call. Check /agents audit. If no other process can run the job, cancel it before recreating it.",
				"warning",
			);
		if (this.pi) this.pi.events.emit("subagents:scheduled", event);
	}

	/** The bound manager; only reached from a started scheduler. */
	private requireManager(): AgentManager {
		return this.manager as AgentManager;
	}

	private requireStore(): ScheduleStore {
		if (!this.store) throw new Error("Scheduler not started — no active session.");
		return this.store;
	}

	// ── Format detection / parsers (statics — pure) ──────────────────────

	/**
	 * Sniff a schedule string and tag its type. Throws on invalid input.
	 * Order matters: relative ("+10m") and interval ("5m") both match digit+unit;
	 * relative requires the leading "+" to disambiguate.
	 */
	static detectSchedule(
		s: string,
		now = Date.now(),
	): { type: "cron" | "once" | "interval"; intervalMs?: number; normalized: string; until?: string } {
		const bounded = s.trim().match(/^(.*\S)\s+until\s+(\S+)$/i);
		if (bounded) {
			const base = SubagentScheduler.detectSchedule(bounded[1]!, now);
			if (base.until !== undefined) throw new Error(`Invalid schedule "${s}". Only one "until" is allowed.`);
			if (base.type === "once")
				throw new Error(`Invalid schedule "${s}". "until" only applies to cron or interval schedules.`);
			const deadline = SubagentScheduler.parseRelativeTime(bounded[2]!, now) ?? bounded[2]!;
			const until = new Date(deadline);
			if (!/^\d{4}-\d{2}-\d{2}T/.test(deadline!) || Number.isNaN(until.getTime())) {
				throw new Error(
					`Invalid deadline "${bounded[2]}" in "${s}". Use an ISO timestamp or "+10m"-style relative time.`,
				);
			}
			if (until.getTime() <= now) throw new Error(`Deadline ${until.toISOString()} is in the past.`);
			return { ...base, until: until.toISOString() };
		}
		const trimmed = s.trim();
		// "+10m" — relative one-shot
		const rel = SubagentScheduler.parseRelativeTime(trimmed, now);
		if (rel !== null) return { type: "once", normalized: rel };
		// "5m" — interval
		const ivl = SubagentScheduler.parseInterval(trimmed);
		if (ivl !== null) return { type: "interval", intervalMs: ivl, normalized: trimmed };
		// ISO timestamp — one-shot. Reject past timestamps upfront so we never
		// create a dead-on-arrival record (scheduleJob's safety net still catches
		// micro-races from `+0s`-style relatives).
		if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
			const d = new Date(trimmed);
			if (!Number.isNaN(d.getTime())) {
				if (d.getTime() <= now) {
					throw new Error(`Scheduled time ${d.toISOString()} is in the past.`);
				}
				return { type: "once", normalized: d.toISOString() };
			}
		}
		// Cron — 6-field
		const cronCheck = SubagentScheduler.validateCronExpression(trimmed);
		if (cronCheck.valid) return { type: "cron", normalized: trimmed };
		throw new Error(
			`Invalid schedule "${s}". Use 6-field cron (e.g. "0 0 9 * * 1" — 9am every Monday), interval ("5m"/"1h"), or one-shot ("+10m" / ISO). Append " until <ISO|+2h>" to a cron or interval to stop at a deadline.`,
		);
	}

	/** 6-field cron — 'second minute hour dom month dow'. */
	static validateCronExpression(expr: string): { valid: boolean; error?: string } {
		const fields = expr.trim().split(/\s+/);
		if (fields.length !== 6) {
			return {
				valid: false,
				error: `Cron must have 6 fields (second minute hour dom month dow), got ${fields.length}. Example: "0 0 9 * * 1" for 9am every Monday.`,
			};
		}
		try {
			// Croner validates by construction; with no callback it arms no timer.
			new Cron(expr);
			return { valid: true };
		} catch (e) {
			// Croner only throws Error subclasses (TypeError, RangeError).
			return { valid: false, error: (e as Error).message };
		}
	}

	/** "+10s"/"+5m"/"+1h"/"+2d" → ISO timestamp. */
	static parseRelativeTime(s: string, now = Date.now()): string | null {
		const m = s.match(/^\+(\d+)(s|m|h|d)$/);
		if (!m) return null;
		const ms = parseInt(m[1]!, 10) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
		return new Date(now + ms).toISOString();
	}

	/** "10s"/"5m"/"1h"/"2d" → milliseconds. */
	static parseInterval(s: string): number | null {
		const m = s.match(/^(\d+)(s|m|h|d)$/);
		if (!m) return null;
		return parseInt(m[1]!, 10) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
	}
}

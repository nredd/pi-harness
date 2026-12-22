/**
 * Local virtual quota tracking for subscription providers without a collector and for
 * user-declared `providers.<id>.windows`.
 *
 * Persists minute-bucketed usage, confirmed 429 allowance clamps and the limits learned from them atomically under
 * `<agentDir>/router-state/v1/virtual-usage.json`, bounded to 256 KiB. Every process on one agent directory
 * shares that file with no lock: a ledger reloads it before each change and writes that one change onto what it
 * reloaded, so two writers that race lose the earlier writer's one change and nothing else.
 */

import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DayOfWeek, WindowConfig } from "./config.ts";
import { DEFAULT_ALLOWANCE_COOLDOWN_MS, replacesHeld } from "./exhaustion.ts";
import type { UsageMeter, UsageSnapshot, UsageSpanSource, UsageWindow } from "./usage.ts";

/** Hard cap on the serialized `virtual-usage.json` file (256 KiB). */
export const MAX_VIRTUAL_USAGE_BYTES = 256 * 1024;
const BUCKET_MS = 60_000;
const MAX_RETENTION_MS = 35 * 24 * 60 * 60_000;
const HOUR_MS = 60 * BUCKET_MS;
const DAY_MS = 24 * HOUR_MS;
/** The span a group with no learned limit reports its counts over: the longest period a refusal names in words. */
const UNOBSERVED_SPAN_MS = 30 * DAY_MS;
/** A learned level blocks for the longer of this and its own period after the refusal that last confirmed it. */
const BLOCK_FLOOR_MS = 7 * DAY_MS;
/** How long a reading the ledger synthesises itself stays fresh: the local counts are exact, so a minute is enough. */
export const VIRTUAL_SNAPSHOT_TTL_MS = 60_000;

const WEEKDAY_INDEX: Readonly<Record<DayOfWeek, number>> = {
	sunday: 0,
	monday: 1,
	tuesday: 2,
	wednesday: 3,
	thursday: 4,
	friday: 5,
	saturday: 6,
};

const SHORT_WEEKDAY_INDEX: Readonly<Record<string, number>> = {
	Sun: 0,
	Mon: 1,
	Tue: 2,
	Wed: 3,
	Thu: 4,
	Fri: 5,
	Sat: 6,
};

/** One minute-bucketed usage aggregate for a `(quotaGroup, modelId)` pair. */
export interface UsageBucket {
	/** Minute-aligned epoch ms (`Math.floor(at / 60_000) * 60_000`). */
	t: number;
	/** Model ID that generated this usage. */
	m: string;
	/** Request count. */
	r: number;
	/** Billable tokens (`input + output + cacheWrite`, excluding `cacheRead`). */
	k: number;
	/** Cost in USD. */
	u: number;
}

/** Persisted allowance clamp from a confirmed 429 response. */
export interface AllowanceClamp {
	resetAt: number;
	hasReset: boolean;
}

/**
 * A limit learned from quota refusals: what the group had sent in one period, less its last request, when the
 * provider refused. A unit at 0 was not learned; at least one unit is positive.
 */
export interface LearnedLevel {
	/** Length of the period the refusal named. Every learned period is read as rolling. */
	periodMs: number;
	requests: number;
	/** Billable tokens. */
	tokens: number;
	/**
	 * Epoch ms of the latest refusal that set or confirmed the level. The level blocks while
	 * `now - at <= max(7 d, periodMs)`; after that it is re-checked: it ranks and no longer blocks.
	 */
	at: number;
}

/** A unit a level is learned in. */
export type LearnedUnit = "requests" | "tokens";
const UNITS: readonly LearnedUnit[] = ["requests", "tokens"];

/** The size of one answered request. */
export interface RequestSize {
	requests: number;
	tokens: number;
}

/** One quota group's stored state. `levels` (ascending `periodMs`) and `last` exist only for a group that learns. */
export interface GroupUsage {
	buckets: UsageBucket[];
	clamp?: AllowanceClamp;
	levels?: LearnedLevel[];
	/** The latest answered request, which a refusal subtracts: the provider admitted it below the limit. */
	last?: RequestSize;
}

/** On-disk representation of virtual usage state. */
export interface VirtualUsagePersisted {
	version: 1;
	groups: Record<string, GroupUsage>;
}

/** Whether `entry` holds nothing worth keeping. A request size alone is no state. */
function idle(entry: GroupUsage): boolean {
	return entry.buckets.length === 0 && !entry.clamp && !entry.levels?.length;
}

/** Copy `entry` with only the fields it holds, in the stored key order. */
function copyGroup(entry: GroupUsage, buckets: UsageBucket[] = entry.buckets): GroupUsage {
	return {
		buckets,
		...(entry.clamp ? { clamp: { ...entry.clamp } } : {}),
		...(entry.levels?.length ? { levels: entry.levels.map((level) => ({ ...level })) } : {}),
		...(entry.last ? { last: { ...entry.last } } : {}),
	};
}

/** How a period is named: whole days from two days up, hours below (`30d`, `7d`, `24h`, `5h`). */
function spanLabel(ms: number): string {
	return ms >= 2 * DAY_MS && ms % DAY_MS === 0 ? `${ms / DAY_MS}d` : `${ms / HOUR_MS}h`;
}

/** First bucket a rolling span of `durationMs` ending at `at` still counts: the one after the cutoff's. */
function rollingStart(at: number, durationMs: number): number {
	return Math.floor((at - durationMs) / BUCKET_MS) * BUCKET_MS + 1;
}

function count(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Requests and billable tokens in buckets from `start` to `at`, and the oldest bucket that holds any. */
function sum(buckets: readonly UsageBucket[], start: number, at: number): RequestSize & { oldest?: number } {
	const total: RequestSize & { oldest?: number } = { requests: 0, tokens: 0 };
	for (const bucket of buckets) {
		if (bucket.t < start || bucket.t > at) continue;
		total.requests += bucket.r;
		total.tokens += bucket.k;
		if (bucket.r + bucket.k > 0 && (total.oldest === undefined || bucket.t < total.oldest)) total.oldest = bucket.t;
	}
	return total;
}

/** Injectable persistence seam for deterministic tests. */
export interface VirtualUsageStore {
	load(): VirtualUsagePersisted | undefined;
	save(state: VirtualUsagePersisted): void;
	/**
	 * Change signal for a store that other ledgers also write: a token that differs when the stored state may
	 * differ from an earlier read, this ledger's own `save` included. With it a ledger reloads before every change
	 * and, when the token moved, before a read. A store without it belongs to one ledger and is read once.
	 */
	revision?(): string | undefined;
}

/** Compute billable tokens (`input + output + cacheWrite`, excluding `cacheRead`). */
export function billableTokens(usage?: {
	input?: number;
	output?: number;
	cacheWrite?: number;
	cacheRead?: number;
}): number {
	if (!usage) return 0;
	const clean = (value: number | undefined): number =>
		typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
	return clean(usage.input) + clean(usage.output) + clean(usage.cacheWrite);
}

interface LocalDateParts {
	year: number;
	month: number;
	day: number;
	weekday: number;
	hour: number;
	minute: number;
	second: number;
}

function localParts(epochMs: number, timeZone: string): LocalDateParts {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		weekday: "short",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hourCycle: "h23",
	}).formatToParts(epochMs);
	const map: Record<string, string> = Object.create(null);
	for (const part of parts) map[part.type] = part.value;
	return {
		year: Number(map.year),
		month: Number(map.month),
		day: Number(map.day),
		weekday: SHORT_WEEKDAY_INDEX[map.weekday as string] as number,
		hour: Number(map.hour),
		minute: Number(map.minute),
		second: Number(map.second),
	};
}

/** Convert a local wall time in `timeZone` to epoch ms, advancing nonexistent spring-forward times past the gap. */
function localToEpoch(
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
	timeZone: string,
): number {
	const targetUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
	let guess = targetUtc;
	const seen = new Set<number>([guess]);
	for (let i = 0; i < 4; i++) {
		const p = localParts(guess, timeZone);
		const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
		const diff = asUtc - targetUtc;
		if (diff === 0) break;
		const next = guess - diff;
		if (seen.has(next)) {
			// Spring-forward gap: choose the later instant (post-transition) so resets never fire 1h early.
			return Math.max(guess, next);
		}
		seen.add(next);
		guess = next;
	}
	return guess;
}

/** Compute the DST-safe `[start, end)` bounds of a daily or weekly IANA calendar window containing `now`. */
export function calendarBounds(
	now: number,
	resetRule: { at: string; timeZone: string; every: "day" | "week"; dayOfWeek?: DayOfWeek },
): { start: number; end: number; durationMs: number } {
	const [hourText, minuteText] = resetRule.at.split(":");
	const hour = Number(hourText);
	const minute = Number(minuteText);
	const local = localParts(now, resetRule.timeZone);
	if (resetRule.every === "day") {
		const todayReset = localToEpoch(local.year, local.month, local.day, hour, minute, resetRule.timeZone);
		if (now < todayReset) {
			const start = localToEpoch(local.year, local.month, local.day - 1, hour, minute, resetRule.timeZone);
			return { start, end: todayReset, durationMs: todayReset - start };
		}
		const end = localToEpoch(local.year, local.month, local.day + 1, hour, minute, resetRule.timeZone);
		return { start: todayReset, end, durationMs: end - todayReset };
	}
	const targetDow = WEEKDAY_INDEX[resetRule.dayOfWeek ?? "monday"];
	const daysBack = (local.weekday - targetDow + 7) % 7;
	const thisWeekReset = localToEpoch(local.year, local.month, local.day - daysBack, hour, minute, resetRule.timeZone);
	if (now < thisWeekReset) {
		const start = localToEpoch(local.year, local.month, local.day - daysBack - 7, hour, minute, resetRule.timeZone);
		return { start, end: thisWeekReset, durationMs: thisWeekReset - start };
	}
	const end = localToEpoch(local.year, local.month, local.day - daysBack + 7, hour, minute, resetRule.timeZone);
	return { start: thisWeekReset, end, durationMs: end - thisWeekReset };
}

function ensureRealDirectory(path: string): void {
	mkdirSync(path, { recursive: true, mode: 0o700 });
	const stat = lstatSync(path);
	if (!stat.isDirectory()) throw new Error("Expected a router state directory");
}

function sanitizePersisted(raw: unknown): VirtualUsagePersisted | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const doc = raw as Record<string, unknown>;
	if (doc.version !== 1 || !doc.groups || typeof doc.groups !== "object" || Array.isArray(doc.groups)) {
		return undefined;
	}
	const groups: VirtualUsagePersisted["groups"] = Object.create(null);
	for (const [group, entry] of Object.entries(doc.groups as Record<string, unknown>)) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const rec = entry as Record<string, unknown>;
		const buckets: UsageBucket[] = [];
		if (Array.isArray(rec.buckets)) {
			for (const b of rec.buckets) {
				if (!b || typeof b !== "object" || Array.isArray(b)) continue;
				const item = b as Record<string, unknown>;
				if (
					typeof item.t === "number" &&
					Number.isFinite(item.t) &&
					typeof item.m === "string" &&
					typeof item.r === "number" &&
					Number.isFinite(item.r) &&
					item.r >= 0 &&
					typeof item.k === "number" &&
					Number.isFinite(item.k) &&
					item.k >= 0 &&
					typeof item.u === "number" &&
					Number.isFinite(item.u) &&
					item.u >= 0
				) {
					buckets.push({ t: item.t, m: item.m, r: item.r, k: item.k, u: item.u });
				}
			}
		}
		let clamp: AllowanceClamp | undefined;
		if (rec.clamp && typeof rec.clamp === "object" && !Array.isArray(rec.clamp)) {
			const c = rec.clamp as Record<string, unknown>;
			if (typeof c.resetAt === "number" && Number.isFinite(c.resetAt) && typeof c.hasReset === "boolean") {
				clamp = { resetAt: c.resetAt, hasReset: c.hasReset };
			}
		}
		const levels: LearnedLevel[] = [];
		for (const l of Array.isArray(rec.levels) ? rec.levels : []) {
			if (!l || typeof l !== "object") continue;
			const { periodMs, requests, tokens, at } = l as Record<string, unknown>;
			if (
				count(periodMs) &&
				periodMs > 0 &&
				periodMs <= MAX_RETENTION_MS &&
				count(requests) &&
				count(tokens) &&
				requests + tokens > 0 &&
				typeof at === "number" &&
				Number.isFinite(at) &&
				!levels.some((level) => level.periodMs === periodMs)
			) {
				levels.push({ periodMs, requests, tokens, at });
			}
		}
		levels.sort((a, b) => a.periodMs - b.periodMs);
		const size = rec.last && typeof rec.last === "object" ? (rec.last as Record<string, unknown>) : {};
		const last =
			count(size.requests) && count(size.tokens) ? { requests: size.requests, tokens: size.tokens } : undefined;
		const kept = copyGroup({ buckets, ...(clamp ? { clamp } : {}), levels, ...(last ? { last } : {}) });
		if (!idle(kept)) groups[group] = kept;
	}
	return { version: 1, groups };
}

/** Serialize state within `MAX_VIRTUAL_USAGE_BYTES`, evicting oldest buckets first if needed. */
export function encodeBoundedState(state: VirtualUsagePersisted, maxBytes = MAX_VIRTUAL_USAGE_BYTES): string {
	let json = JSON.stringify(state);
	if (Buffer.byteLength(json) <= maxBytes) return json;
	// Clone groups so eviction never mutates the caller's live arrays unexpectedly.
	const working: VirtualUsagePersisted = {
		version: 1,
		groups: Object.fromEntries(
			Object.entries(state.groups).map(([g, entry]) => [
				g,
				{ ...entry, buckets: [...entry.buckets].sort((a, b) => a.t - b.t) },
			]),
		),
	};
	while (Buffer.byteLength(json) > maxBytes) {
		let oldestGroup: string | undefined;
		let oldestTime = Infinity;
		for (const [group, entry] of Object.entries(working.groups)) {
			const first = entry.buckets[0];
			if (first && first.t < oldestTime) {
				oldestTime = first.t;
				oldestGroup = group;
			}
		}
		if (!oldestGroup) {
			// Only clamps and learned levels remain and still exceed cap: drop groups until within cap.
			const drop = Object.keys(working.groups)[0];
			if (!drop) break;
			delete working.groups[drop];
		} else {
			const target = working.groups[oldestGroup] as GroupUsage;
			// Drop oldest quarter (at least 1) for fast convergence on large histories.
			target.buckets.splice(0, Math.max(1, Math.ceil(target.buckets.length / 4)));
			if (idle(target)) delete working.groups[oldestGroup];
		}
		json = JSON.stringify(working);
	}
	return json;
}

/** Atomic, symlink-safe file store under `<agentDir>/router-state/v1/virtual-usage.json`. */
export class FileVirtualUsageStore implements VirtualUsageStore {
	private readonly root: string;
	private readonly dir: string;
	private readonly file: string;

	constructor(agentDir: string) {
		this.root = join(agentDir, "router-state");
		this.dir = join(this.root, "v1");
		this.file = join(this.dir, "virtual-usage.json");
	}

	load(): VirtualUsagePersisted | undefined {
		try {
			if (!lstatSync(this.root).isDirectory()) return undefined;
			if (!lstatSync(this.dir).isDirectory()) return undefined;
			const stat = lstatSync(this.file);
			if (!stat.isFile() || stat.size > MAX_VIRTUAL_USAGE_BYTES) return undefined;
			return sanitizePersisted(JSON.parse(readFileSync(this.file, "utf-8")));
		} catch {
			return undefined;
		}
	}

	/** Inode, mtime and size of the state file: every `save` renames a new file into place. */
	revision(): string | undefined {
		try {
			const stat = lstatSync(this.file);
			return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
		} catch {
			return undefined;
		}
	}

	save(state: VirtualUsagePersisted): void {
		let temp: string | undefined;
		try {
			ensureRealDirectory(this.root);
			ensureRealDirectory(this.dir);
			const json = encodeBoundedState(state);
			temp = join(this.dir, `.virtual-usage-${randomUUID()}.tmp`);
			writeFileSync(temp, json, { mode: 0o600, flag: "wx" });
			renameSync(temp, this.file);
			temp = undefined;
		} catch {
			// Best-effort persistence: disk failures must never break routing.
			if (temp) rmSync(temp, { force: true });
		}
	}
}

/** Input to `VirtualUsageLedger.record`. */
export interface VirtualUsageRecord {
	quotaGroup: string;
	modelId: string;
	at?: number;
	requests?: number;
	tokens?: number;
	usd?: number;
	/**
	 * The group learns its limit from refusals (no collector, no declared windows): remember this request's size and
	 * raise a learned level this request started above.
	 */
	learns?: boolean;
}

/** What a group with no learned limit has sent over `span`, for status. Counts only: no limit, no percentage. */
export interface SentUsage {
	requests: number;
	tokens: number;
	/** The span's name, e.g. `30d`. */
	span: string;
}

/** Input to `VirtualUsageLedger.snapshotFor`. */
export interface VirtualSnapshotInput {
	provider: string;
	quotaGroup: string;
	declaredWindows?: readonly WindowConfig[];
	/** Whether previously learned levels apply to this provider. */
	learns?: boolean;
	now?: number;
}

/** Tracks local request, token and USD usage, persisted 429 allowance clamps and learned limits per `quotaGroup`. */
export class VirtualUsageLedger {
	private readonly groups = new Map<string, GroupUsage>();
	/** The store revision this ledger last read. Its own write does not advance it, so that write is read back. */
	private seen: string | undefined;

	constructor(
		private readonly store?: VirtualUsageStore,
		private readonly now: () => number = Date.now,
	) {
		// Revision before state: a write that lands between the two is read again, never skipped.
		this.seen = this.store?.revision?.();
		this.adopt(this.store?.load());
	}

	/** Replace this ledger's state with a stored one; an unreadable store keeps what is held. */
	private adopt(loaded: VirtualUsagePersisted | undefined): void {
		if (!loaded) return;
		this.groups.clear();
		for (const [group, entry] of Object.entries(loaded.groups)) {
			this.groups.set(
				group,
				copyGroup(
					entry,
					entry.buckets.map((bucket) => ({ ...bucket })),
				),
			);
		}
	}

	/**
	 * Take up what another ledger wrote. A read reloads when the revision moved. A change (`write`) always reloads,
	 * so it never rests on the change signal: it is applied to the stored state as of this call and written at
	 * once, and the delta a racing writer can overwrite is that one change.
	 */
	private sync(write = false): void {
		const store = this.store;
		if (!store?.revision) return;
		const revision = store.revision();
		if (!write && revision === this.seen) return;
		this.seen = revision;
		this.adopt(store.load());
	}

	/**
	 * Record one completed turn's usage under `quotaGroup` and persist boundedly. For a group that `learns`, a
	 * success never creates or lowers a level: each learned unit rises to the usage this request started from.
	 */
	record(entry: VirtualUsageRecord): void {
		const at = entry.at ?? this.now();
		const bucketTime = Math.floor(at / BUCKET_MS) * BUCKET_MS;
		const requests =
			typeof entry.requests === "number" && Number.isFinite(entry.requests) && entry.requests > 0 ? entry.requests : 0;
		const tokens =
			typeof entry.tokens === "number" && Number.isFinite(entry.tokens) && entry.tokens > 0 ? entry.tokens : 0;
		const usd = typeof entry.usd === "number" && Number.isFinite(entry.usd) && entry.usd > 0 ? entry.usd : 0;
		this.sync(true);
		const group = this.ensureGroup(entry.quotaGroup);
		if (entry.learns) {
			for (const level of group.levels ?? []) {
				const before = sum(group.buckets, rollingStart(at, level.periodMs), at);
				if (level.requests > 0) level.requests = Math.max(level.requests, before.requests);
				if (level.tokens > 0) level.tokens = Math.max(level.tokens, before.tokens);
			}
			// A repeat of the same response reports no request: its tokens belong to the request before it.
			group.last =
				requests > 0 || !group.last
					? { requests, tokens }
					: { requests: group.last.requests, tokens: group.last.tokens + tokens };
		}
		const existing = group.buckets.find((b) => b.t === bucketTime && b.m === entry.modelId);
		if (existing) {
			existing.r += requests;
			existing.k += tokens;
			existing.u += usd;
		} else {
			group.buckets.push({ t: bucketTime, m: entry.modelId, r: requests, k: tokens, u: usd });
		}
		this.prune(at);
		this.persist();
	}

	/**
	 * Clamp `quotaGroup` to 100% until `resetAt` (or default cooldown when omitted) and persist. A clamp still
	 * running keeps the later reset, so two refusals give one answer in either order; a stated reset wins a tie
	 * (`replacesHeld`).
	 */
	clamp(quotaGroup: string, at: number, resetAt?: number): void {
		const hasReset = resetAt !== undefined && Number.isFinite(resetAt) && resetAt > at;
		const target = hasReset ? (resetAt as number) : at + DEFAULT_ALLOWANCE_COOLDOWN_MS;
		this.sync(true);
		const group = this.ensureGroup(quotaGroup);
		if (replacesHeld(group.clamp?.resetAt, target, hasReset)) {
			group.clamp = { resetAt: target, hasReset };
		}
		this.prune(at);
		this.persist();
	}

	/**
	 * Learn `quotaGroup`'s limit for a period of `periodMs` from a quota refusal observed at `at`, taken to arrive at
	 * request start. The measure is what the group sent since the period began (`resetAt - periodMs` when the refusal
	 * states a reset inside the period, else `at - periodMs`), less its last answered request: the provider admitted
	 * that one below the limit. Usage is held by the minute, and a minute the period began inside cannot say which
	 * side of that start its usage is on, so it is left out: the measure can come out low, never above the limit.
	 * A refusal that names the `unit` that ran out measures that unit alone and leaves the other as stored; one
	 * that names none cannot tell which ran out, so it measures both. It becomes the level when none is stored, or when it is at or below the stored
	 * level in every learned unit (a lowered limit, or usage from other clients); a higher measure changes nothing
	 * but `at`. A measure of nothing creates no level and changes none, but it is a refusal all the same: it dates a
	 * stored level like any other. A period the ledger does not retain learns nothing.
	 */
	learn(quotaGroup: string, at: number, periodMs: number, resetAt?: number, unit?: LearnedUnit): void {
		if (!(periodMs > 0) || periodMs > MAX_RETENTION_MS) return;
		this.sync(true);
		const group = this.groups.get(quotaGroup);
		if (!group) return;
		const began = resetAt !== undefined && resetAt > at && resetAt - periodMs <= at ? resetAt - periodMs : undefined;
		// Only whole minutes after the period began: the bucket it began in may also hold the period before's usage.
		const start = began === undefined ? rollingStart(at, periodMs) : Math.ceil(began / BUCKET_MS) * BUCKET_MS;
		const sent = sum(group.buckets, start, at);
		const measure: RequestSize = {
			requests: Math.max(0, sent.requests - (group.last?.requests ?? 0)),
			tokens: Math.max(0, sent.tokens - (group.last?.tokens ?? 0)),
		};
		const units = UNITS.filter((name) => unit === undefined || name === unit);
		const levels = group.levels ?? [];
		const held = levels.find((level) => level.periodMs === periodMs);
		const measured = units.some((name) => measure[name] > 0);
		if (!held) {
			if (!measured) return;
			const level: LearnedLevel = { periodMs, requests: 0, tokens: 0, at };
			for (const name of units) level[name] = measure[name];
			group.levels = [...levels, level].sort((a, b) => a.periodMs - b.periodMs);
		} else {
			if (measured && units.every((name) => held[name] === 0 || measure[name] <= held[name]))
				for (const name of units) held[name] = measure[name];
			held.at = Math.max(held.at, at);
		}
		this.persist();
	}

	/** What `quotaGroup` sent in the last 30 days: the status line of a group whose limit was never observed. */
	sent(quotaGroup: string, at = this.now()): SentUsage {
		this.sync();
		const buckets = this.groups.get(quotaGroup)?.buckets ?? [];
		const { requests, tokens } = sum(buckets, rollingStart(at, UNOBSERVED_SPAN_MS), at);
		return { requests, tokens, span: spanLabel(UNOBSERVED_SPAN_MS) };
	}

	/** Active 429 allowance clamp for `quotaGroup` at `now`, pruning if expired. */
	activeClamp(quotaGroup: string, at = this.now()): AllowanceClamp | undefined {
		this.sync();
		return this.liveClamp(quotaGroup, at);
	}

	private liveClamp(quotaGroup: string, at: number): AllowanceClamp | undefined {
		const group = this.groups.get(quotaGroup);
		if (!group?.clamp) return undefined;
		if (group.clamp.resetAt <= at) {
			delete group.clamp;
			if (idle(group)) this.groups.delete(quotaGroup);
			this.persist();
			return undefined;
		}
		return group.clamp;
	}

	/** All active clamps at `now` in sorted `quotaGroup` order. */
	activeClamps(at = this.now()): { quotaGroup: string; resetAt: number; hasReset: boolean }[] {
		const result: { quotaGroup: string; resetAt: number; hasReset: boolean }[] = [];
		this.sync();
		for (const quotaGroup of [...this.groups.keys()].sort()) {
			const clamp = this.liveClamp(quotaGroup, at);
			if (clamp) result.push({ quotaGroup, ...clamp });
		}
		return result;
	}

	/** Clear the clamp for one `quotaGroup`, or every clamp on `/router reset`. Learned levels stay: see `forget`. */
	clearClamp(quotaGroup?: string): void {
		this.sync(true);
		let changed = false;
		if (quotaGroup !== undefined) {
			const group = this.groups.get(quotaGroup);
			if (group?.clamp) {
				delete group.clamp;
				if (idle(group)) this.groups.delete(quotaGroup);
				changed = true;
			}
		} else {
			for (const [key, group] of this.groups) {
				if (group.clamp) {
					delete group.clamp;
					if (idle(group)) this.groups.delete(key);
					changed = true;
				}
			}
		}
		if (changed) this.persist();
	}

	/**
	 * Forget every learned level and last request size on `/router reset`: each group is unobserved again. Usage
	 * and clamps stay. Applied to the stored state as of this call, like any change: a write that races it from
	 * another process can bring the levels back.
	 */
	forget(): void {
		this.sync(true);
		let changed = false;
		for (const [key, group] of this.groups) {
			if (!group.levels && !group.last) continue;
			delete group.levels;
			delete group.last;
			if (idle(group)) this.groups.delete(key);
			changed = true;
		}
		if (changed) this.persist();
	}

	/**
	 * Synthesize a `UsageSnapshot` from declared windows, or with none declared from the group's learned levels, plus
	 * any active clamp; none of them means no snapshot. Each learned level is one rolling provider window, as full
	 * as its fuller learned unit. It blocks at 100% while `at - level.at <= max(7 d, periodMs)`; past that it says
	 * `blocks: false` and only ranks, until a refusal confirms the level again. A level dated ahead of this clock
	 * (another process's) blocks.
	 */
	snapshotFor(input: VirtualSnapshotInput): UsageSnapshot<UsageSpanSource> | undefined {
		const at = input.now ?? this.now();
		const specs: readonly WindowConfig[] = input.declaredWindows ?? [];
		this.sync();
		const clamp = this.liveClamp(input.quotaGroup, at);
		const group = this.groups.get(input.quotaGroup);
		// Declared windows are the user's statement of the limit: they replace anything learned.
		const levels = input.learns && input.declaredWindows === undefined ? (group?.levels ?? []) : [];
		if (specs.length === 0 && !clamp && levels.length === 0) return undefined;

		const buckets = group?.buckets ?? [];
		const windows: UsageWindow<UsageSpanSource>[] = [];
		const meters: UsageMeter[] = [];

		const clampResetAt = clamp?.hasReset ? clamp.resetAt : undefined;

		for (const spec of specs) {
			const bounds = this.windowBounds(spec, at);
			const base = {
				name: spec.name,
				kind: spec.kind,
				durationMs: bounds.durationMs,
				...(spec.kind === "calendar" ? { resetRule: spec.resetRule } : {}),
				spanSource: "reported" as const,
				basis: "observed" as const,
			};
			const measure = (modelId?: string): { total: number; oldest?: number } => {
				let total = 0;
				let oldest: number | undefined;
				for (const bucket of buckets) {
					if (bucket.t < bounds.start || bucket.t > at) continue;
					if (modelId !== undefined && bucket.m !== modelId) continue;
					const amount = spec.unit === "requests" ? bucket.r : spec.unit === "tokens" ? bucket.k : bucket.u;
					if (amount > 0 && (oldest === undefined || bucket.t < oldest)) oldest = bucket.t;
					total += amount;
				}
				return { total, oldest };
			};
			const windowReset = (oldest?: number): number | undefined =>
				bounds.resetAt ?? (oldest !== undefined ? oldest + bounds.durationMs : undefined);

			if (spec.scope === "provider") {
				const { total: used, oldest } = measure();
				const resetAt = windowReset(oldest);
				const limit = spec.limits;
				if (limit === undefined) {
					meters.push({
						...base,
						scope: "provider",
						...(resetAt !== undefined ? { resetAt } : {}),
						quantity: { unit: spec.unit, used },
					});
				} else {
					const rawPercent = (used / limit) * 100;
					const capped = clamp ? 100 : Math.min(100, rawPercent);
					const effectiveReset = clamp ? clampResetAt : resetAt;
					windows.push({
						...base,
						scope: "provider",
						usedPercent: capped,
						...(effectiveReset !== undefined ? { resetAt: effectiveReset } : {}),
						quantity: { unit: spec.unit, used, limit, remaining: Math.max(0, limit - used) },
					});
				}
			} else if (spec.limits) {
				for (const [modelId, limit] of Object.entries(spec.limits)) {
					const { total: used, oldest } = measure(modelId);
					const rawPercent = (used / limit) * 100;
					const capped = clamp ? 100 : Math.min(100, rawPercent);
					const effectiveReset = clamp ? clampResetAt : windowReset(oldest);
					windows.push({
						...base,
						scope: "model",
						families: [modelId],
						usedPercent: capped,
						...(effectiveReset !== undefined ? { resetAt: effectiveReset } : {}),
						quantity: { unit: spec.unit, used, limit, remaining: Math.max(0, limit - used) },
					});
				}
			} else {
				const models = [...new Set(buckets.filter((b) => b.t >= bounds.start && b.t <= at).map((b) => b.m))].sort();
				for (const modelId of models) {
					const { total: used, oldest } = measure(modelId);
					const resetAt = windowReset(oldest);
					meters.push({
						...base,
						scope: "model",
						families: [modelId],
						...(resetAt !== undefined ? { resetAt } : {}),
						quantity: { unit: spec.unit, used },
					});
				}
			}
		}

		for (const level of levels) {
			const used = sum(buckets, rollingStart(at, level.periodMs), at);
			const fuller = UNITS.filter((unit) => level[unit] > 0)
				.map((unit) => ({ unit, used: used[unit], limit: level[unit] }))
				.reduce((a, b) => (b.used / b.limit > a.used / a.limit ? b : a));
			windows.push({
				name: spanLabel(level.periodMs),
				kind: "rolling",
				durationMs: level.periodMs,
				scope: "provider",
				usedPercent: Math.min(100, (fuller.used / fuller.limit) * 100),
				...(used.oldest !== undefined ? { resetAt: used.oldest + level.periodMs } : {}),
				spanSource: "inferred",
				basis: "inferred",
				learnedAt: level.at,
				...(at - level.at > Math.max(BLOCK_FLOOR_MS, level.periodMs) ? { blocks: false } : {}),
				quantity: { ...fuller, remaining: Math.max(0, fuller.limit - fuller.used) },
			});
		}

		// A full window that no longer blocks does not stand in for the clamp.
		if (clamp && !windows.some((w) => w.scope === "provider" && w.usedPercent >= 100 && w.blocks !== false)) {
			windows.push({
				name: "allowance",
				scope: "provider",
				usedPercent: 100,
				...(clampResetAt !== undefined ? { resetAt: clampResetAt } : {}),
				spanSource: "inferred",
				basis: "inferred",
			});
		}

		return {
			provider: input.provider,
			status: "available",
			windows,
			...(meters.length > 0 ? { meters } : {}),
			retrievedAt: at,
			ttlMs: VIRTUAL_SNAPSHOT_TTL_MS,
			expiresAt: at + VIRTUAL_SNAPSHOT_TTL_MS,
		};
	}

	private windowBounds(spec: WindowConfig, now: number): { start: number; durationMs: number; resetAt?: number } {
		if (spec.kind === "calendar") {
			const { start, end, durationMs } = calendarBounds(now, spec.resetRule);
			return { start, durationMs, resetAt: end };
		}
		const durationMs = spec.durationMinutes * 60_000;
		return { start: rollingStart(now, durationMs), durationMs };
	}

	private ensureGroup(quotaGroup: string): GroupUsage {
		let group = this.groups.get(quotaGroup);
		if (!group) {
			group = { buckets: [] };
			this.groups.set(quotaGroup, group);
		}
		return group;
	}

	private prune(now: number): void {
		const cutoff = now - MAX_RETENTION_MS;
		for (const [key, group] of this.groups) {
			group.buckets = group.buckets.filter((b) => b.t >= cutoff);
			if (group.clamp && group.clamp.resetAt <= now) delete group.clamp;
			if (idle(group)) this.groups.delete(key);
		}
	}

	private persist(): void {
		if (!this.store) return;
		const groups: VirtualUsagePersisted["groups"] = Object.create(null);
		for (const [key, entry] of this.groups) groups[key] = copyGroup(entry);
		this.store.save({ version: 1, groups });
	}
}

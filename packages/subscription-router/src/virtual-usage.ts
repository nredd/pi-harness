/**
 * Local virtual quota tracking for subscription providers without a collector and for
 * user-declared `providers.<id>.windows`.
 *
 * Persists minute-bucketed usage and confirmed 429 allowance clamps atomically under
 * `<agentDir>/router-state/v1/virtual-usage.json`, bounded to 256 KiB. Every process on one agent directory
 * shares that file with no lock: a ledger reloads it before each change and writes that one change onto what it
 * reloaded, so two writers that race lose the earlier writer's one change and nothing else.
 */

import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DayOfWeek, WindowConfig } from "./config.ts";
import { DEFAULT_ALLOWANCE_COOLDOWN_MS } from "./exhaustion.ts";
import type { UsageMeter, UsageSnapshot, UsageSpanSource, UsageWindow } from "./usage.ts";

/** Hard cap on the serialized `virtual-usage.json` file (256 KiB). */
export const MAX_VIRTUAL_USAGE_BYTES = 256 * 1024;
const BUCKET_MS = 60_000;
const MAX_RETENTION_MS = 35 * 24 * 60 * 60_000;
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

/** On-disk representation of virtual usage state. */
export interface VirtualUsagePersisted {
	version: 1;
	groups: Record<string, { buckets: UsageBucket[]; clamp?: AllowanceClamp }>;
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
		if (buckets.length > 0 || clamp) groups[group] = clamp ? { buckets, clamp } : { buckets };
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
				{ buckets: [...entry.buckets].sort((a, b) => a.t - b.t), ...(entry.clamp ? { clamp: entry.clamp } : {}) },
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
			// Only clamps remain and still exceed cap: drop groups until within cap.
			const drop = Object.keys(working.groups)[0];
			if (!drop) break;
			delete working.groups[drop];
		} else {
			const target = working.groups[oldestGroup] as { buckets: UsageBucket[]; clamp?: AllowanceClamp };
			// Drop oldest quarter (at least 1) for fast convergence on large histories.
			target.buckets.splice(0, Math.max(1, Math.ceil(target.buckets.length / 4)));
			if (target.buckets.length === 0 && !target.clamp) delete working.groups[oldestGroup];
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
}

/** Input to `VirtualUsageLedger.snapshotFor`. */
export interface VirtualSnapshotInput {
	provider: string;
	quotaGroup: string;
	declaredWindows?: readonly WindowConfig[];
	now?: number;
}

/** Tracks local request, token and USD usage plus persisted 429 allowance clamps per `quotaGroup`. */
export class VirtualUsageLedger {
	private readonly groups = new Map<string, { buckets: UsageBucket[]; clamp?: AllowanceClamp }>();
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
			this.groups.set(group, {
				buckets: entry.buckets.map((bucket) => ({ ...bucket })),
				...(entry.clamp ? { clamp: { ...entry.clamp } } : {}),
			});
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

	/** Record one completed turn's usage under `quotaGroup` and persist boundedly. */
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
	 * running keeps the later reset, so two refusals give one answer in either order; a stated reset wins a tie.
	 */
	clamp(quotaGroup: string, at: number, resetAt?: number): void {
		const hasReset = resetAt !== undefined && Number.isFinite(resetAt) && resetAt > at;
		const target = hasReset ? (resetAt as number) : at + DEFAULT_ALLOWANCE_COOLDOWN_MS;
		this.sync(true);
		const group = this.ensureGroup(quotaGroup);
		const held = group.clamp;
		if (!held || target > held.resetAt || (target === held.resetAt && hasReset)) {
			group.clamp = { resetAt: target, hasReset };
		}
		this.prune(at);
		this.persist();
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
			if (group.buckets.length === 0) this.groups.delete(quotaGroup);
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

	/** Clear the clamp for one `quotaGroup`, or every clamp on `/router reset`. */
	clearClamp(quotaGroup?: string): void {
		this.sync(true);
		let changed = false;
		if (quotaGroup !== undefined) {
			const group = this.groups.get(quotaGroup);
			if (group?.clamp) {
				delete group.clamp;
				if (group.buckets.length === 0) this.groups.delete(quotaGroup);
				changed = true;
			}
		} else {
			for (const [key, group] of this.groups) {
				if (group.clamp) {
					delete group.clamp;
					if (group.buckets.length === 0) this.groups.delete(key);
					changed = true;
				}
			}
		}
		if (changed) this.persist();
	}

	/** Synthesize a `UsageSnapshot` from declared windows plus any active clamp; neither means no snapshot. */
	snapshotFor(input: VirtualSnapshotInput): UsageSnapshot<UsageSpanSource> | undefined {
		const at = input.now ?? this.now();
		const specs: readonly WindowConfig[] = input.declaredWindows ?? [];
		this.sync();
		const clamp = this.liveClamp(input.quotaGroup, at);
		if (specs.length === 0 && !clamp) return undefined;

		const group = this.groups.get(input.quotaGroup);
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

		if (clamp && !windows.some((w) => w.scope === "provider" && w.usedPercent >= 100)) {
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
			expiresAt: at + VIRTUAL_SNAPSHOT_TTL_MS,
		};
	}

	private windowBounds(spec: WindowConfig, now: number): { start: number; durationMs: number; resetAt?: number } {
		if (spec.kind === "calendar") {
			const { start, end, durationMs } = calendarBounds(now, spec.resetRule);
			return { start, durationMs, resetAt: end };
		}
		const durationMs = spec.durationMinutes * 60_000;
		const cutoff = now - durationMs;
		return { start: Math.floor(cutoff / BUCKET_MS) * BUCKET_MS + 1, durationMs };
	}

	private ensureGroup(quotaGroup: string): { buckets: UsageBucket[]; clamp?: AllowanceClamp } {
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
			if (group.buckets.length === 0 && !group.clamp) this.groups.delete(key);
		}
	}

	private persist(): void {
		if (!this.store) return;
		const groups: VirtualUsagePersisted["groups"] = Object.create(null);
		for (const [key, entry] of this.groups) {
			groups[key] = entry.clamp ? { buckets: entry.buckets, clamp: entry.clamp } : { buckets: entry.buckets };
		}
		this.store.save({ version: 1, groups });
	}
}

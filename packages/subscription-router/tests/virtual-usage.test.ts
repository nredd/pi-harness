import { mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, expect, it } from "vitest";
import type { WindowConfig } from "../src/config.ts";
import { DEFAULT_ALLOWANCE_COOLDOWN_MS } from "../src/exhaustion.ts";
import {
	billableTokens,
	calendarBounds,
	encodeBoundedState,
	FileVirtualUsageStore,
	type GroupUsage,
	MAX_VIRTUAL_USAGE_BYTES,
	VIRTUAL_SNAPSHOT_TTL_MS,
	VirtualUsageLedger,
	type VirtualUsagePersisted,
	type VirtualUsageStore,
} from "../src/virtual-usage.ts";

const T0 = Date.parse("2026-06-10T15:30:00Z"); // Wednesday
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const cleanups: (() => void)[] = [];
function makeTempDir(): string {
	return makeTestTempDir("pi-virtual-usage-", (cleanup) => cleanups.push(cleanup));
}

afterEach(() => {
	while (cleanups.length) {
		(cleanups.pop() as () => void)();
	}
});

describe("billableTokens", () => {
	it("sums input, output, and cacheWrite while excluding cacheRead and invalid values", () => {
		expect(billableTokens()).toBe(0);
		expect(billableTokens({ input: 100, output: 50, cacheWrite: 25, cacheRead: 9999 })).toBe(175);
		expect(billableTokens({ input: -5, output: Number.NaN, cacheWrite: Infinity })).toBe(0);
	});
});

describe("calendarBounds", () => {
	it("computes daily UTC bounds before and after the reset time", () => {
		const after = calendarBounds(Date.parse("2026-06-10T10:00:00Z"), {
			at: "08:00",
			timeZone: "UTC",
			every: "day",
		});
		expect(after.start).toBe(Date.parse("2026-06-10T08:00:00Z"));
		expect(after.end).toBe(Date.parse("2026-06-11T08:00:00Z"));
		expect(after.durationMs).toBe(DAY);

		const before = calendarBounds(Date.parse("2026-06-10T06:00:00Z"), {
			at: "08:00",
			timeZone: "UTC",
			every: "day",
		});
		expect(before.start).toBe(Date.parse("2026-06-09T08:00:00Z"));
		expect(before.end).toBe(Date.parse("2026-06-10T08:00:00Z"));
		expect(before.durationMs).toBe(DAY);
	});

	it("handles DST spring-forward (23h) and fall-back (25h) days in America/Los_Angeles", () => {
		// 2026-03-08 is US spring-forward (PST -08:00 -> PDT -07:00 at 02:00 local).
		const spring = calendarBounds(Date.parse("2026-03-08T18:00:00Z"), {
			at: "00:00",
			timeZone: "America/Los_Angeles",
			every: "day",
		});
		expect(spring.start).toBe(Date.parse("2026-03-08T08:00:00Z"));
		expect(spring.end).toBe(Date.parse("2026-03-09T07:00:00Z"));
		expect(spring.durationMs).toBe(23 * HOUR);

		// 2026-11-01 is US fall-back (PDT -07:00 -> PST -08:00 at 02:00 local).
		const fall = calendarBounds(Date.parse("2026-11-01T18:00:00Z"), {
			at: "00:00",
			timeZone: "America/Los_Angeles",
			every: "day",
		});
		expect(fall.start).toBe(Date.parse("2026-11-01T07:00:00Z"));
		expect(fall.end).toBe(Date.parse("2026-11-02T08:00:00Z"));
		expect(fall.durationMs).toBe(25 * HOUR);

		// 2026-03-29 in Europe/Berlin springs forward at 02:00 CET -> 03:00 CEST; nonexistent 02:30 must not fire 1h early.
		const berlinGap = calendarBounds(Date.parse("2026-03-29T00:45:00Z"), {
			at: "02:30",
			timeZone: "Europe/Berlin",
			every: "day",
		});
		expect(berlinGap.end).toBeGreaterThanOrEqual(Date.parse("2026-03-29T01:00:00Z"));
	});

	it("computes weekly bounds defaulting to Monday and honoring explicit dayOfWeek before/after reset", () => {
		// 2026-06-10 is Wednesday.
		const defaultMonday = calendarBounds(Date.parse("2026-06-10T12:00:00Z"), {
			at: "09:00",
			timeZone: "UTC",
			every: "week",
		});
		expect(defaultMonday.start).toBe(Date.parse("2026-06-08T09:00:00Z")); // Monday
		expect(defaultMonday.end).toBe(Date.parse("2026-06-15T09:00:00Z"));
		expect(defaultMonday.durationMs).toBe(7 * DAY);

		// Before reset on the exact reset weekday (Wednesday 08:00 < 09:00) rolls back to previous Wednesday.
		const beforeReset = calendarBounds(Date.parse("2026-06-10T08:00:00Z"), {
			at: "09:00",
			timeZone: "UTC",
			every: "week",
			dayOfWeek: "wednesday",
		});
		expect(beforeReset.start).toBe(Date.parse("2026-06-03T09:00:00Z"));
		expect(beforeReset.end).toBe(Date.parse("2026-06-10T09:00:00Z"));
	});
});

describe("VirtualUsageLedger", () => {
	it("tracks rolling and calendar windows across requests, tokens, usd, provider and model scopes", () => {
		let now = T0;
		const saved: VirtualUsagePersisted[] = [];
		const store: VirtualUsageStore = {
			load: () => undefined,
			save: (state) => saved.push(structuredClone(state)),
		};
		const ledger = new VirtualUsageLedger(store, () => now);
		ledger.record({ quotaGroup: "grp", modelId: "m1", requests: 1, tokens: 500, usd: 0.25 });
		// Same minute + same model merges into existing bucket; negative/NaN values clamp to 0.
		ledger.record({ quotaGroup: "grp", modelId: "m1", requests: 1, tokens: 500, usd: -1 });
		ledger.record({ quotaGroup: "grp", modelId: "m2", at: now + 2 * MINUTE, requests: 1, tokens: 200, usd: 0.75 });
		// Future bucket is ignored by current window sums.
		ledger.record({ quotaGroup: "grp", modelId: "m1", at: now + 10 * MINUTE, requests: 99, tokens: 99999, usd: 99 });

		const declaredWindows: WindowConfig[] = [
			{ name: "1h-tok", kind: "rolling", durationMinutes: 60, unit: "tokens", scope: "provider", limits: 2000 },
			{ name: "1h-req", kind: "rolling", durationMinutes: 60, unit: "requests", scope: "provider" },
			{ name: "1h-usd", kind: "rolling", durationMinutes: 60, unit: "usd", scope: "provider", limits: 2 },
			{
				name: "daily-model",
				kind: "calendar",
				resetRule: { at: "00:00", timeZone: "UTC", every: "day" },
				unit: "tokens",
				scope: "model",
				limits: { m1: 1000, m2: 1000 },
			},
			{ name: "model-meter", kind: "rolling", durationMinutes: 60, unit: "requests", scope: "model" },
		];

		now = T0 + 3 * MINUTE;
		const snap = ledger.snapshotFor({ provider: "p", quotaGroup: "grp", declaredWindows, now });
		expect(snap?.status).toBe("available");
		expect(snap?.windows).toEqual([
			expect.objectContaining({ name: "1h-tok", usedPercent: 60, basis: "observed", spanSource: "reported" }),
			expect.objectContaining({ name: "1h-usd", usedPercent: 50, basis: "observed", spanSource: "reported" }),
			expect.objectContaining({
				name: "daily-model",
				scope: "model",
				families: ["m1"],
				usedPercent: 100,
				basis: "observed",
			}),
			expect.objectContaining({
				name: "daily-model",
				scope: "model",
				families: ["m2"],
				usedPercent: 20,
				basis: "observed",
			}),
		]);
		expect(snap?.meters).toEqual([
			expect.objectContaining({ name: "1h-req", resetAt: T0 + HOUR, quantity: { unit: "requests", used: 3 } }),
			expect.objectContaining({
				name: "model-meter",
				scope: "model",
				families: ["m1"],
				quantity: { unit: "requests", used: 2 },
			}),
			expect.objectContaining({
				name: "model-meter",
				scope: "model",
				families: ["m2"],
				quantity: { unit: "requests", used: 1 },
			}),
		]);
		expect(saved.length).toBeGreaterThan(0);

		// Unused rolling windows and meters omit resetAt rather than advertising a perpetually sliding reset.
		ledger.record({ quotaGroup: "zero-usd", modelId: "m0", at: now, requests: 1, tokens: 0, usd: 0 });
		const emptySnap = ledger.snapshotFor({
			provider: "p",
			quotaGroup: "zero-usd",
			declaredWindows: [
				{ name: "1h-tok", kind: "rolling", durationMinutes: 60, unit: "tokens", scope: "provider", limits: 1000 },
				{ name: "1h-usd-meter", kind: "rolling", durationMinutes: 60, unit: "usd", scope: "provider" },
				{ name: "1h-model", kind: "rolling", durationMinutes: 60, unit: "usd", scope: "model", limits: { m0: 5 } },
				{ name: "1h-model-meter", kind: "rolling", durationMinutes: 60, unit: "usd", scope: "model" },
			],
			now,
		});
		expect(emptySnap?.windows.every((w) => w.resetAt === undefined)).toBe(true);
		expect(emptySnap?.meters?.every((m) => m.resetAt === undefined)).toBe(true);

		// Empty specs with no clamp returns undefined; default clock works on snapshotFor/activeClamp/activeClamps.
		expect(ledger.snapshotFor({ provider: "p", quotaGroup: "grp", declaredWindows: [] })).toBeUndefined();
		expect(ledger.activeClamp("grp")).toBeUndefined();
		expect(ledger.activeClamps()).toEqual([]);
	});

	it("gives undeclared usage no windows unless clamped by 429, while user-declared windows hard-block at 100%", () => {
		let now = T0;
		const ledger = new VirtualUsageLedger(undefined, () => now);
		const declaredWindows: WindowConfig[] = [
			{ name: "5h", kind: "rolling", durationMinutes: 300, unit: "tokens", scope: "provider", limits: 2_000_000 },
			{ name: "30d", kind: "rolling", durationMinutes: 43_200, unit: "requests", scope: "provider", limits: 2_000 },
		];
		ledger.record({ quotaGroup: "google-ai-ultra", modelId: "gemini-4-neon", requests: 5000, tokens: 9_000_000 });

		// Recorded usage without declared windows is no reading at all: nothing is assumed about the limit.
		expect(ledger.snapshotFor({ provider: "google-ai-ultra", quotaGroup: "google-ai-ultra", now })).toBeUndefined();
		const declared = ledger.snapshotFor({
			provider: "google-ai-ultra",
			quotaGroup: "google-ai-ultra",
			declaredWindows,
			now,
		});
		expect(
			declared?.windows.every((w) => w.usedPercent === 100 && w.basis === "observed" && w.spanSource === "reported"),
		).toBe(true);

		// Real 429 clamps to 100% until resetAt.
		ledger.clamp("google-ai-ultra", now, now + 2 * HOUR);
		const clamped = ledger.snapshotFor({
			provider: "google-ai-ultra",
			quotaGroup: "google-ai-ultra",
			declaredWindows,
			now,
		});
		expect(clamped?.windows.every((w) => w.usedPercent === 100 && w.resetAt === now + 2 * HOUR)).toBe(true);
		expect(ledger.activeClamps(now)).toEqual([
			{ quotaGroup: "google-ai-ultra", resetAt: now + 2 * HOUR, hasReset: true },
		]);

		// Model-only windows + clamp adds a synthetic provider-level allowance window at 100%.
		const modelOnly = ledger.snapshotFor({
			provider: "google-ai-ultra",
			quotaGroup: "google-ai-ultra",
			declaredWindows: [
				{ name: "m", kind: "rolling", durationMinutes: 60, unit: "requests", scope: "model", limits: { x: 10 } },
			],
			now,
		});
		expect(modelOnly?.windows.some((w) => w.name === "allowance" && w.usedPercent === 100)).toBe(true);

		// Default cooldown when clamp has no resetAt omits resetAt on synthesized windows (wait: false).
		ledger.clamp("other", now);
		expect(ledger.activeClamp("other", now)).toEqual({
			resetAt: now + DEFAULT_ALLOWANCE_COOLDOWN_MS,
			hasReset: false,
		});
		const unknownResetSnap = ledger.snapshotFor({
			provider: "other",
			quotaGroup: "other",
			declaredWindows,
			now,
		});
		expect(unknownResetSnap?.windows.every((w) => w.usedPercent === 100 && w.resetAt === undefined)).toBe(true);
		const unknownSynthetic = ledger.snapshotFor({ provider: "other", quotaGroup: "other", now });
		expect(unknownSynthetic?.windows[0]).toMatchObject({ name: "allowance", usedPercent: 100 });
		expect(unknownSynthetic?.windows[0]?.resetAt).toBeUndefined();
		// Group with both buckets and an expired clamp keeps buckets after expiry.
		ledger.record({ quotaGroup: "both", modelId: "m", requests: 1 });
		ledger.clamp("both", now, now + MINUTE);
		now += DEFAULT_ALLOWANCE_COOLDOWN_MS;
		expect(ledger.activeClamp("other", now)).toBeUndefined();
		expect(ledger.activeClamp("both", now)).toBeUndefined();
		ledger.clearClamp("nonexistent");
		ledger.clamp("only-clamp", now, now + HOUR);
		ledger.clearClamp("only-clamp");
		expect(ledger.activeClamp("only-clamp", now)).toBeUndefined();
		ledger.clearClamp("google-ai-ultra");
		expect(ledger.activeClamp("google-ai-ultra", now)).toBeUndefined();
		ledger.record({ quotaGroup: "zero-rec", modelId: "m" });
		ledger.clamp("a", now, now + HOUR);
		ledger.clamp("b", now, now + HOUR);
		ledger.record({ quotaGroup: "c", modelId: "m", requests: 1 });
		ledger.clamp("c", now, now + HOUR);
		ledger.clearClamp();
		expect(ledger.activeClamps(now)).toEqual([]);
		ledger.clearClamp(); // no-op when already clear

		// Old buckets beyond 35d and expired clamps are pruned on next record.
		ledger.clamp("stale-clamp", now, now + MINUTE);
		now += 40 * DAY;
		ledger.record({ quotaGroup: "fresh", modelId: "m", requests: 1 });
		expect(
			ledger.snapshotFor({
				provider: "google-ai-ultra",
				quotaGroup: "google-ai-ultra",
				declaredWindows,
				now,
			})?.windows[0]?.usedPercent,
		).toBe(0);

		// A model-scoped declared window hard-blocks at 100% too.
		const modelDeclared: WindowConfig[] = [
			{ name: "m-def", kind: "rolling", durationMinutes: 60, unit: "requests", scope: "model", limits: { m: 1 } },
		];
		ledger.record({ quotaGroup: "fresh", modelId: "m", requests: 10 });
		expect(
			ledger.snapshotFor({ provider: "p", quotaGroup: "fresh", declaredWindows: modelDeclared, now })?.windows[0]
				?.usedPercent,
		).toBe(100);
	});

	it("loads a version 1 state file written before #1876 unchanged and writes the same shape back", () => {
		const dir = makeTempDir();
		const v1Dir = join(dir, "router-state", "v1");
		const file = join(v1Dir, "virtual-usage.json");
		mkdirSync(v1Dir, { recursive: true });
		// The bytes an earlier release wrote: two groups, one with a clamp, and nothing else.
		const old =
			`{"version":1,"groups":{"provider-a":{"buckets":[{"t":${T0 - HOUR},"m":"model-x","r":3,"k":1200,"u":0.25},` +
			`{"t":${T0},"m":"model-y","r":1,"k":40,"u":0}],"clamp":{"resetAt":${T0 + HOUR},"hasReset":true}},` +
			`"provider-b":{"buckets":[{"t":${T0},"m":"model-x","r":2,"k":0,"u":0}]}}}`;
		writeFileSync(file, old);
		const store = new FileVirtualUsageStore(dir);
		expect(JSON.stringify(store.load())).toBe(old);

		const ledger = new VirtualUsageLedger(store, () => T0);
		expect(ledger.activeClamp("provider-a")).toEqual({ resetAt: T0 + HOUR, hasReset: true });
		const window: WindowConfig = {
			name: "5h",
			kind: "rolling",
			durationMinutes: 300,
			unit: "requests",
			scope: "provider",
			limits: 8,
		};
		ledger.clearClamp("provider-a");
		expect(
			ledger.snapshotFor({ provider: "provider-a", quotaGroup: "provider-a", declaredWindows: [window] })?.windows[0],
		).toMatchObject({ usedPercent: 50, quantity: { unit: "requests", used: 4, limit: 8, remaining: 4 } });

		// A write keeps the format: an earlier release reads the new file as it read its own.
		ledger.record({ quotaGroup: "provider-b", modelId: "model-x", requests: 1, tokens: 5 });
		expect(readFileSync(file, "utf-8")).toBe(
			`{"version":1,"groups":{"provider-a":{"buckets":[{"t":${T0 - HOUR},"m":"model-x","r":3,"k":1200,"u":0.25},` +
				`{"t":${T0},"m":"model-y","r":1,"k":40,"u":0}]},` +
				`"provider-b":{"buckets":[{"t":${T0},"m":"model-x","r":3,"k":5,"u":0}]}}}`,
		);
	});

	it("persists atomically with 0o700/0o600 permissions, recovers from corrupt/symlink files, and enforces 256 KiB cap", () => {
		const dir = makeTempDir();
		const store = new FileVirtualUsageStore(dir);
		const ledger = new VirtualUsageLedger(store, () => T0);
		ledger.record({ quotaGroup: "xai", modelId: "grok-4", requests: 2, tokens: 1000, usd: 0 });
		ledger.clamp("xai", T0, T0 + HOUR);

		const v1Dir = join(dir, "router-state", "v1");
		const file = join(v1Dir, "virtual-usage.json");
		expect(statSync(v1Dir).mode & 0o777).toBe(0o700);
		expect(statSync(file).mode & 0o777).toBe(0o600);

		// Reloading into a new ledger restores buckets and clamps.
		const reloaded = new VirtualUsageLedger(new FileVirtualUsageStore(dir), () => T0);
		expect(reloaded.activeClamp("xai", T0)).toEqual({ resetAt: T0 + HOUR, hasReset: true });

		// Corrupt JSON, non-object, wrong version, malformed entries, and symlinks recover cleanly.
		writeFileSync(file, "{corrupt");
		expect(store.load()).toBeUndefined();
		writeFileSync(file, "null");
		expect(store.load()).toBeUndefined();
		writeFileSync(file, JSON.stringify({ version: 2, groups: {} }));
		expect(store.load()).toBeUndefined();
		writeFileSync(
			file,
			JSON.stringify({
				version: 1,
				groups: {
					bad: null,
					ok: { buckets: [null, { t: "x" }], clamp: { resetAt: "bad", hasReset: true } },
					arrClamp: { buckets: [], clamp: [] },
					bucketsOnly: { buckets: [{ t: T0, m: "m1", r: 1, k: 10, u: 0 }] },
					clampOnly: { buckets: "nope", clamp: { resetAt: T0 + HOUR, hasReset: true } },
				},
			}),
		);
		expect(store.load()).toEqual({
			version: 1,
			groups: {
				bucketsOnly: { buckets: [{ t: T0, m: "m1", r: 1, k: 10, u: 0 }] },
				clampOnly: { buckets: [], clamp: { resetAt: T0 + HOUR, hasReset: true } },
			},
		});
		const clampReload = new VirtualUsageLedger(store, () => T0);
		expect(clampReload.activeClamp("clampOnly", T0)).toEqual({ resetAt: T0 + HOUR, hasReset: true });
		writeFileSync(file, "x".repeat(MAX_VIRTUAL_USAGE_BYTES + 10));
		expect(store.load()).toBeUndefined();

		const target = join(dir, "outside.json");
		writeFileSync(target, JSON.stringify({ version: 1, groups: {} }));
		rmSync(file);
		symlinkSync(target, file);
		expect(store.load()).toBeUndefined();

		// When destination file is occupied by a directory, renameSync fails and cleans up temp file safely.
		const renameFailDir = makeTempDir();
		mkdirSync(join(renameFailDir, "router-state", "v1", "virtual-usage.json"), { recursive: true });
		expect(() => new FileVirtualUsageStore(renameFailDir).save({ version: 1, groups: {} })).not.toThrow();

		// Symlink directory is rejected on both load and save without throwing.
		const symRoot = makeTempDir();
		const realTarget = makeTempDir();
		symlinkSync(realTarget, join(symRoot, "router-state"));
		const symStore = new FileVirtualUsageStore(symRoot);
		expect(symStore.load()).toBeUndefined();
		expect(() => symStore.save({ version: 1, groups: {} })).not.toThrow();

		// Non-directory v1 path is rejected on load.
		const badV1 = makeTempDir();
		mkdirSync(join(badV1, "router-state"), { recursive: true });
		writeFileSync(join(badV1, "router-state", "v1"), "not-a-dir");
		expect(new FileVirtualUsageStore(badV1).load()).toBeUndefined();

		// File reading works cleanly; verify bounded encoding drops oldest buckets and clamps under tiny cap.
		const huge: VirtualUsagePersisted = {
			version: 1,
			groups: {
				g1: {
					buckets: Array.from({ length: 200 }, (_, i) => ({
						t: T0 + i * MINUTE,
						m: `model-${i}`,
						r: 1,
						k: 100,
						u: 0.01,
					})),
				},
				g2: { buckets: [], clamp: { resetAt: T0 + HOUR, hasReset: true } },
			},
		};
		const bounded = encodeBoundedState(huge, 1024);
		expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(1024);
		const tiny = encodeBoundedState(huge, 40);
		expect(JSON.parse(tiny)).toEqual({ version: 1, groups: {} });
		expect(JSON.parse(encodeBoundedState(huge, 10))).toEqual({ version: 1, groups: {} });
		expect(readFileSync(target, "utf-8")).toContain("version");
	});
});

/**
 * Limits learned from quota refusals (#1877). Assumed throughout, and untested against any real provider: a
 * refusal arrives at request start, so the refused request adds no usage; every learned period is read as rolling;
 * and requests in flight together overshoot by at most their count, which leaves the level low.
 */
describe("learned limits", () => {
	const GROUP = "provider-a";
	const PERIOD = 5 * HOUR;

	function learner(loaded?: VirtualUsagePersisted) {
		let now = T0;
		let saved: VirtualUsagePersisted | undefined;
		let writes = 0;
		const store: VirtualUsageStore = {
			load: () => structuredClone(loaded),
			save: (state) => {
				saved = structuredClone(state);
				writes++;
			},
		};
		const ledger = new VirtualUsageLedger(store, () => now);
		return {
			ledger,
			/** Answer `count` requests of `tokens` each for a group that learns. */
			send: (count: number, tokens = 100, learns = true): void => {
				for (let index = 0; index < count; index++)
					ledger.record({ quotaGroup: GROUP, modelId: "model-x", requests: 1, tokens, learns });
			},
			advance: (ms: number): void => {
				now += ms;
			},
			now: () => now,
			group: (): GroupUsage | undefined => saved?.groups[GROUP],
			saved: (): VirtualUsagePersisted | undefined => saved,
			writes: () => writes,
			windows: () => ledger.snapshotFor({ provider: GROUP, quotaGroup: GROUP, learns: true })?.windows ?? [],
		};
	}

	it("exposes learned windows only when learning is enabled, without hiding a clamp", () => {
		const h = learner();
		h.send(2);
		h.ledger.learn(GROUP, T0, PERIOD);
		const input = { provider: GROUP, quotaGroup: GROUP };
		expect(h.ledger.snapshotFor(input)).toBeUndefined();
		expect(h.ledger.snapshotFor({ ...input, learns: true })?.windows).toHaveLength(1);
		h.ledger.clamp(GROUP, T0, T0 + HOUR);
		const snapshot = h.ledger.snapshotFor(input);
		expect(snapshot?.windows.map((window) => window.name)).toEqual(["allowance"]);
		expect(snapshot?.ttlMs).toBe(VIRTUAL_SNAPSHOT_TTL_MS);
	});

	it("learns what the group had sent before its last answered request, and nothing before a refusal", () => {
		const h = learner();
		h.send(12);
		// Usage alone is no limit: no level, no snapshot, and the size of the last request beside the buckets.
		expect(h.group()).toEqual({
			buckets: [{ t: T0, m: "model-x", r: 12, k: 1_200, u: 0 }],
			last: { requests: 1, tokens: 100 },
		});
		expect(h.ledger.snapshotFor({ provider: GROUP, quotaGroup: GROUP })).toBeUndefined();
		expect(h.ledger.sent(GROUP)).toEqual({ requests: 12, tokens: 1_200, span: "30d" });

		h.ledger.learn(GROUP, T0, PERIOD);
		expect(h.group()?.levels).toEqual([{ periodMs: PERIOD, requests: 11, tokens: 1_100, at: T0 }]);
		// One rolling window that is full: twelve sent against the eleven the provider is known to admit from.
		expect(h.windows()).toEqual([
			{
				name: "5h",
				kind: "rolling",
				durationMs: PERIOD,
				scope: "provider",
				usedPercent: 100,
				resetAt: T0 + PERIOD,
				spanSource: "inferred",
				basis: "inferred",
				learnedAt: T0,
				quantity: { unit: "requests", used: 12, limit: 11, remaining: 0 },
			},
		]);
		// Once the usage has aged out the window is empty, has no reset, and the level stands.
		h.advance(PERIOD + MINUTE);
		expect(h.windows()).toEqual([
			expect.objectContaining({ usedPercent: 0, quantity: { unit: "requests", used: 0, limit: 11, remaining: 11 } }),
		]);
		expect(h.windows()[0]).not.toHaveProperty("resetAt");
		// The fuller unit sets the percentage: three large requests are 27% of the requests and 68% of the tokens.
		h.send(3, 250);
		expect(h.windows()[0]).toMatchObject({
			usedPercent: (750 / 1_100) * 100,
			quantity: { unit: "tokens", used: 750, limit: 1_100, remaining: 350 },
		});
	});

	it("learns nothing from a refusal that measures nothing, a period it cannot hold, or a group it never saw", () => {
		const h = learner();
		h.ledger.learn(GROUP, T0, PERIOD);
		h.send(1);
		// One request sent and refused on the next: nothing had been sent before the last one admitted.
		h.ledger.learn(GROUP, T0, PERIOD);
		for (const period of [0, -HOUR, Number.NaN, Number.POSITIVE_INFINITY, 36 * DAY]) h.ledger.learn(GROUP, T0, period);
		expect(h.group()).toEqual({ buckets: [expect.anything()], last: { requests: 1, tokens: 100 } });
		expect(h.writes()).toBe(1);
		// The longest period the ledger retains is learned.
		h.send(1);
		h.ledger.learn(GROUP, T0, 35 * DAY);
		expect(h.group()?.levels).toEqual([{ periodMs: 35 * DAY, requests: 1, tokens: 100, at: T0 }]);
		expect(h.windows()[0]).toMatchObject({ name: "35d", durationMs: 35 * DAY });
	});

	it("measures from the period's start when the refusal states a reset inside the period", () => {
		const h = learner();
		h.send(4);
		h.advance(3 * HOUR);
		h.send(6);
		// A fixed period that began two hours ago: only the six sent since count, less the last.
		h.ledger.learn(GROUP, h.now(), PERIOD, h.now() + 3 * HOUR);
		expect(h.group()?.levels).toEqual([{ periodMs: PERIOD, requests: 5, tokens: 500, at: h.now() }]);
		// A period that began on the minute of the first four counts them: that whole minute is inside it.
		h.ledger.learn(GROUP, h.now(), 7 * HOUR, h.now() + 4 * HOUR);
		// One that began inside that minute, a millisecond or half a minute in, leaves the minute out: the four may
		// be the period before's.
		h.ledger.learn(GROUP, h.now(), 8 * HOUR, h.now() + 5 * HOUR + 1);
		h.ledger.learn(GROUP, h.now(), 9 * HOUR, h.now() + 6 * HOUR + 30_000);
		// No reset, a reset already past, and one further away than the whole period all read the rolling period.
		h.ledger.learn(GROUP, h.now(), 2 * HOUR);
		h.ledger.learn(GROUP, h.now(), 4 * HOUR, h.now() - MINUTE);
		h.ledger.learn(GROUP, h.now(), 6 * HOUR, h.now() + 7 * HOUR);
		expect(h.group()?.levels?.map(({ periodMs, requests }) => [periodMs / HOUR, requests])).toEqual([
			[2, 5],
			[4, 9],
			[5, 5],
			[6, 9],
			[7, 9],
			[8, 5],
			[9, 5],
		]);
		expect(h.windows().map(({ name }) => name)).toEqual(["2h", "4h", "5h", "6h", "7h", "8h", "9h"]);
	});

	it("replaces the level with a refusal at or below it and keeps it against one above", () => {
		const h = learner();
		h.send(12);
		h.ledger.learn(GROUP, T0, PERIOD);
		h.advance(PERIOD + MINUTE);
		// The limit dropped: refused after five, so four had been sent before the last.
		h.send(5);
		h.ledger.learn(GROUP, h.now(), PERIOD);
		expect(h.group()?.levels).toEqual([{ periodMs: PERIOD, requests: 4, tokens: 400, at: h.now() }]);
		// The same level again confirms it: only the time moves.
		h.advance(PERIOD + MINUTE);
		h.send(5);
		h.ledger.learn(GROUP, h.now(), PERIOD);
		expect(h.group()?.levels).toEqual([{ periodMs: PERIOD, requests: 4, tokens: 400, at: h.now() }]);
		// Above the level in one unit (fewer requests, more tokens) is not at or below it: the level stays, and
		// an earlier refusal read late never moves the time back. Recorded without `learns`, so that no success
		// raised the level first: the measure a lost write between two processes leaves behind.
		h.advance(PERIOD + MINUTE);
		h.send(3, 1_000, false);
		h.ledger.learn(GROUP, h.now(), PERIOD);
		h.ledger.learn(GROUP, h.now() - HOUR, PERIOD);
		expect(h.group()?.levels).toEqual([{ periodMs: PERIOD, requests: 4, tokens: 400, at: h.now() }]);
	});

	it("treats a unit that counted nothing as not learned", () => {
		const h = learner();
		// A reporter that sends no usage: requests are counted, tokens are not.
		h.send(6, 0);
		h.ledger.learn(GROUP, T0, PERIOD);
		expect(h.group()?.levels).toEqual([{ periodMs: PERIOD, requests: 5, tokens: 0, at: T0 }]);
		expect(h.windows()[0]).toMatchObject({ usedPercent: 100, quantity: { unit: "requests", used: 6, limit: 5 } });
		// Tokens arriving later are not measured against a token level nobody learned, and never raise one.
		h.advance(PERIOD + MINUTE);
		h.send(2, 9_000);
		expect(h.group()?.levels?.[0]).toMatchObject({ requests: 5, tokens: 0 });
		expect(h.windows()[0]).toMatchObject({ usedPercent: 40, quantity: { unit: "requests", used: 2, limit: 5 } });
		// A lower refusal replaces it whatever its tokens, and from then on both units are learned.
		h.send(1, 9_000);
		h.ledger.learn(GROUP, h.now(), PERIOD);
		expect(h.group()?.levels?.[0]).toMatchObject({ requests: 2, tokens: 18_000 });
	});

	it("learns only the unit a refusal names, and leaves the other as stored", () => {
		const h = learner();
		h.send(12, 1_000);
		// The refusal says tokens ran out: the eleven requests behind it are no request limit.
		h.ledger.learn(GROUP, T0, PERIOD, undefined, "tokens");
		expect(h.group()?.levels).toEqual([{ periodMs: PERIOD, requests: 0, tokens: 11_000, at: T0 }]);
		// Small requests are measured in tokens alone: twenty of them are 18% of the level, not past it.
		h.advance(PERIOD + MINUTE);
		h.send(20, 100);
		expect(h.windows()[0]).toMatchObject({
			usedPercent: (2_000 / 11_000) * 100,
			quantity: { unit: "tokens", used: 2_000, limit: 11_000 },
		});
		// A refusal naming requests adds that unit beside the token level it does not touch: two named limits.
		h.ledger.learn(GROUP, h.now(), PERIOD, undefined, "requests");
		expect(h.group()?.levels).toEqual([{ periodMs: PERIOD, requests: 19, tokens: 11_000, at: h.now() }]);
		// Each named refusal is compared in its own unit: more tokens than the level changes nothing but the time,
		// fewer requests replaces the request level, and neither moves the other unit.
		h.advance(PERIOD + MINUTE);
		h.send(5, 3_000, false);
		h.ledger.learn(GROUP, h.now(), PERIOD, undefined, "tokens");
		expect(h.group()?.levels).toEqual([{ periodMs: PERIOD, requests: 19, tokens: 11_000, at: h.now() }]);
		h.ledger.learn(GROUP, h.now(), PERIOD, undefined, "requests");
		expect(h.group()?.levels).toEqual([{ periodMs: PERIOD, requests: 4, tokens: 11_000, at: h.now() }]);
		// A named unit that measures nothing teaches nothing, whatever the other unit holds.
		const empty = learner();
		empty.send(3, 0);
		empty.ledger.learn(GROUP, T0, PERIOD, undefined, "tokens");
		expect(empty.group()).not.toHaveProperty("levels");
		// A refusal that names no unit still measures both.
		empty.ledger.learn(GROUP, T0, PERIOD);
		expect(empty.group()?.levels).toEqual([{ periodMs: PERIOD, requests: 2, tokens: 0, at: T0 }]);
	});

	it("raises a level only from a success that started above it, and only for a group that learns", () => {
		const h = learner();
		h.send(4);
		h.ledger.learn(GROUP, T0, PERIOD);
		expect(h.group()?.levels?.[0]).toMatchObject({ requests: 3, tokens: 300 });
		// Started from four sent, above the level of three: both units rise to where it started.
		h.send(1);
		expect(h.group()?.levels?.[0]).toMatchObject({ requests: 4, tokens: 400, at: T0 });
		// A caller that does not say the group learns (declared windows) changes neither the level nor `last`.
		h.send(1, 700, false);
		expect(h.group()).toMatchObject({ levels: [{ requests: 4, tokens: 400 }], last: { requests: 1, tokens: 100 } });
		// A success never lowers a level: after the usage aged out it starts from nothing.
		h.advance(PERIOD + MINUTE);
		h.send(1);
		expect(h.group()?.levels?.[0]).toMatchObject({ requests: 4, tokens: 400, at: T0 });
	});

	it("raises only the unit a stored level learned", () => {
		// Stored by a refusal whose requests were all in the last one: tokens were learned, requests were not.
		const h = learner({
			version: 1,
			groups: { [GROUP]: { buckets: [], levels: [{ periodMs: PERIOD, requests: 0, tokens: 500, at: T0 }] } },
		});
		h.send(1, 900);
		h.send(1, 100);
		expect(h.group()?.levels).toEqual([{ periodMs: PERIOD, requests: 0, tokens: 900, at: T0 }]);
		expect(h.windows()[0]).toMatchObject({ usedPercent: 100, quantity: { unit: "tokens", used: 1_000, limit: 900 } });
	});

	it("adds usage a response reports later to the last request, not a second request", () => {
		const h = learner();
		// With nothing before it, a repeat is the request.
		h.ledger.record({ quotaGroup: GROUP, modelId: "model-x", requests: 0, tokens: 40, learns: true });
		expect(h.group()?.last).toEqual({ requests: 0, tokens: 40 });
		h.send(3);
		h.ledger.record({ quotaGroup: GROUP, modelId: "model-x", requests: 0, tokens: 50, learns: true });
		expect(h.group()?.last).toEqual({ requests: 1, tokens: 150 });
		h.ledger.learn(GROUP, T0, PERIOD);
		expect(h.group()?.levels?.[0]).toMatchObject({ requests: 2, tokens: 240 });
	});

	it("keeps a level through clamp resets, expiry, pruning and a group with nothing else", () => {
		const h = learner();
		h.send(3);
		h.ledger.clamp(GROUP, T0, T0 + HOUR);
		h.ledger.learn(GROUP, T0, PERIOD, T0 + HOUR);
		const level = { periodMs: PERIOD, requests: 2, tokens: 200, at: T0 };
		// The clamped window is the learned one: no second `allowance` window beside a full one.
		expect(h.windows().map(({ name, usedPercent }) => [name, usedPercent])).toEqual([["5h", 100]]);
		h.ledger.clearClamp(GROUP);
		expect(h.group()).toEqual({ buckets: [expect.anything()], levels: [level], last: { requests: 1, tokens: 100 } });
		h.ledger.clamp(GROUP, T0);
		h.ledger.clearClamp();
		expect(h.group()?.levels).toEqual([level]);

		// Past retention every bucket is pruned: the group survives on its level alone, through each way a clamp ends.
		h.advance(36 * DAY);
		h.ledger.record({ quotaGroup: "provider-b", modelId: "model-x", requests: 1 });
		expect(h.group()).toEqual({ buckets: [], levels: [level], last: { requests: 1, tokens: 100 } });
		// Under its level a clamp adds the `allowance` window, and the learned one keeps its real share.
		h.ledger.clamp(GROUP, h.now(), h.now() + HOUR);
		expect(h.windows().map(({ name, usedPercent }) => [name, usedPercent])).toEqual([
			["5h", 0],
			["allowance", 100],
		]);
		h.ledger.clearClamp(GROUP);
		expect(h.group()?.levels).toEqual([level]);
		h.ledger.clamp(GROUP, h.now(), h.now() + HOUR);
		h.ledger.clearClamp();
		expect(h.group()?.levels).toEqual([level]);
		h.ledger.clamp(GROUP, h.now(), h.now() + HOUR);
		h.advance(2 * HOUR);
		expect(h.ledger.activeClamp(GROUP)).toBeUndefined();
		expect(h.group()).toEqual({ buckets: [], levels: [level], last: { requests: 1, tokens: 100 } });
		expect(h.windows()).toHaveLength(1);
		expect(h.ledger.sent(GROUP)).toEqual({ requests: 0, tokens: 0, span: "30d" });
		expect(h.ledger.sent("provider-z")).toEqual({ requests: 0, tokens: 0, span: "30d" });
	});

	const WEEK = 7 * DAY;
	/** A stored level of two requests per `periodMs`, confirmed at `T0`, with three requests sent at `sentAt`. */
	const confirmed = (periodMs: number, sentAt = T0): VirtualUsagePersisted => ({
		version: 1,
		groups: {
			[GROUP]: {
				buckets: [{ t: sentAt, m: "model-x", r: 3, k: 300, u: 0 }],
				levels: [{ periodMs, requests: 2, tokens: 200, at: T0 }],
				last: { requests: 1, tokens: 100 },
			},
		},
	});

	it.each([
		// [period, time since the refusal that last confirmed the level, whether it still blocks]
		["5h", PERIOD, 0, true],
		["5h", PERIOD, PERIOD + 1, true],
		["5h", PERIOD, WEEK, true],
		["5h", PERIOD, WEEK + 1, false],
		["24h", DAY, WEEK, true],
		["24h", DAY, WEEK + 1, false],
		["7d", WEEK, WEEK, true],
		["7d", WEEK, WEEK + 1, false],
		// A period longer than seven days blocks for its own length.
		["30d", 30 * DAY, WEEK + 1, true],
		["30d", 30 * DAY, 30 * DAY, true],
		["30d", 30 * DAY, 30 * DAY + 1, false],
		["35d", 35 * DAY, 35 * DAY, true],
		["35d", 35 * DAY, 35 * DAY + 1, false],
		// Confirmed by a process whose clock runs ahead: it blocks, however far ahead.
		["24h", DAY, -1, true],
		["24h", DAY, -30 * DAY, true],
	])("blocks on a %s level for the longer of seven days and its period: %#", (name, periodMs, since, blocks) => {
		// The usage is still inside the period, so the window is full either way.
		const h = learner(confirmed(periodMs, T0 + since));
		h.advance(since);
		const [window] = h.windows();
		expect(window).toMatchObject({ name, usedPercent: 100, learnedAt: T0, basis: "inferred", kind: "rolling" });
		// Blocking is the absent flag; a level that is due says `blocks: false` and nothing else changes.
		expect(window?.blocks).toBe(blocks ? undefined : false);
		expect(Object.hasOwn(window ?? {}, "blocks")).toBe(!blocks);
	});

	it("says a due level does not block whether its window is full or empty, and stores nothing by saying so", () => {
		const h = learner(confirmed(PERIOD));
		h.advance(WEEK + 1);
		// The three requests aged out days ago.
		expect(h.windows()).toEqual([
			{
				name: "5h",
				kind: "rolling",
				durationMs: PERIOD,
				scope: "provider",
				usedPercent: 0,
				spanSource: "inferred",
				basis: "inferred",
				learnedAt: T0,
				blocks: false,
				quantity: { unit: "requests", used: 0, limit: 2, remaining: 2 },
			},
		]);
		expect(h.writes()).toBe(0);
	});

	it("starts blocking again from a refusal, and never from a success that raises the level", () => {
		const h = learner(confirmed(PERIOD));
		h.advance(WEEK + 1);
		// Not blocked, so requests go out: the third starts from two sent, the fourth from three, above the level.
		h.send(4);
		expect(h.group()?.levels).toEqual([{ periodMs: PERIOD, requests: 3, tokens: 300, at: T0 }]);
		expect(h.windows()[0]).toMatchObject({ usedPercent: 100, blocks: false, quantity: { used: 4, limit: 3 } });
		// The provider refuses the fifth: four sent less the last is the level again, and the refusal dates it.
		const refusedAt = h.now();
		h.ledger.learn(GROUP, refusedAt, PERIOD);
		expect(h.group()?.levels).toEqual([{ periodMs: PERIOD, requests: 3, tokens: 300, at: refusedAt }]);
		expect(h.windows()[0]).toMatchObject({ usedPercent: 100, learnedAt: refusedAt });
		expect(h.windows()[0]).not.toHaveProperty("blocks");
		// It blocks for seven days from that refusal, to the millisecond.
		h.advance(WEEK);
		expect(h.windows()[0]).not.toHaveProperty("blocks");
		h.advance(1);
		expect(h.windows()[0]).toMatchObject({ blocks: false, learnedAt: refusedAt });
	});

	it("dates a stored level from a refusal that measures nothing, and leaves the level as it is", () => {
		// The limit dropped to one request: the re-check's only request is refused, with nothing sent before it.
		const h = learner(confirmed(PERIOD));
		h.advance(WEEK + 1);
		h.send(1);
		expect(h.windows()[0]).toMatchObject({ usedPercent: 50, blocks: false });
		h.ledger.learn(GROUP, h.now(), PERIOD);
		expect(h.group()?.levels).toEqual([{ periodMs: PERIOD, requests: 2, tokens: 200, at: h.now() }]);
		expect(h.windows()[0]).not.toHaveProperty("blocks");
		// Only the level of the period the refusal names, and never one that is not stored.
		h.ledger.learn(GROUP, h.now() + MINUTE, DAY);
		expect(h.group()?.levels).toEqual([{ periodMs: PERIOD, requests: 2, tokens: 200, at: h.now() }]);
	});

	it("keeps a clamp blocking beside a full window that no longer blocks", () => {
		const h = learner(confirmed(PERIOD, T0 + WEEK));
		h.advance(WEEK + 1);
		// A refusal whose wording names no period clamps and confirms nothing: the window stays due.
		h.ledger.clamp(GROUP, h.now(), h.now() + HOUR);
		expect(h.windows().map(({ name, usedPercent, blocks }) => [name, usedPercent, blocks])).toEqual([
			["5h", 100, false],
			["allowance", 100, undefined],
		]);
		// While the level blocks the full learned window is the clamped one, as before.
		const blocking = learner(confirmed(PERIOD));
		blocking.ledger.clamp(GROUP, T0, T0 + HOUR);
		expect(blocking.windows().map(({ name }) => name)).toEqual(["5h"]);
	});

	it("forgets every level and last request size, and keeps usage and clamps", () => {
		const level = { periodMs: PERIOD, requests: 2, tokens: 200, at: T0 };
		const bucket = { t: T0, m: "model-x", r: 3, k: 300, u: 0 };
		const clamp = { resetAt: T0 + HOUR, hasReset: true };
		const h = learner({
			version: 1,
			groups: {
				[GROUP]: {
					buckets: [bucket],
					levels: [level, { ...level, periodMs: DAY }],
					last: { requests: 1, tokens: 100 },
				},
				// Only a level, its usage long pruned: nothing is left of the group.
				"provider-b": { buckets: [], levels: [level], last: { requests: 1, tokens: 100 } },
				"provider-c": { buckets: [], clamp, levels: [level] },
				// A request size and no level: a group that never refused.
				"provider-d": { buckets: [bucket], last: { requests: 1, tokens: 100 } },
				"provider-e": { buckets: [bucket], clamp },
			},
		});
		h.ledger.forget();
		expect(h.saved()).toEqual({
			version: 1,
			groups: {
				[GROUP]: { buckets: [bucket] },
				"provider-c": { buckets: [], clamp },
				"provider-d": { buckets: [bucket] },
				"provider-e": { buckets: [bucket], clamp },
			},
		});
		expect(h.writes()).toBe(1);
		// Unobserved again: no window, and the counts status prints are still there.
		expect(h.ledger.snapshotFor({ provider: GROUP, quotaGroup: GROUP })).toBeUndefined();
		expect(h.ledger.sent(GROUP)).toEqual({ requests: 3, tokens: 300, span: "30d" });
		expect(h.ledger.snapshotFor({ provider: "provider-c", quotaGroup: "provider-c" })?.windows).toMatchObject([
			{ name: "allowance", usedPercent: 100 },
		]);
		// Nothing left to forget writes nothing.
		h.ledger.forget();
		expect(h.writes()).toBe(1);
		// The next refusal learns from scratch: no last request to leave out, so all three count.
		h.ledger.learn(GROUP, T0, PERIOD);
		expect(h.group()?.levels).toEqual([{ periodMs: PERIOD, requests: 3, tokens: 300, at: T0 }]);
	});

	it("lets declared windows replace anything learned", () => {
		const h = learner();
		h.send(3);
		h.ledger.learn(GROUP, T0, PERIOD);
		const declared: WindowConfig = {
			name: "daily",
			kind: "rolling",
			durationMinutes: 24 * 60,
			unit: "requests",
			scope: "provider",
			limits: 30,
		};
		expect(h.ledger.snapshotFor({ provider: GROUP, quotaGroup: GROUP, learns: true })?.windows).toHaveLength(1);
		const snapshot = (declaredWindows: WindowConfig[]) =>
			h.ledger.snapshotFor({ provider: GROUP, quotaGroup: GROUP, declaredWindows, learns: true });
		expect(snapshot([declared])?.windows.map(({ name, usedPercent }) => [name, usedPercent])).toEqual([["daily", 10]]);
		// Declaring no window at all is still the user's statement: nothing learned is shown.
		expect(snapshot([])).toBeUndefined();
	});

	it("reloads levels from the state file, drops malformed ones and keeps a file without them readable", () => {
		const dir = makeTempDir();
		const file = join(dir, "router-state", "v1", "virtual-usage.json");
		const first = new VirtualUsageLedger(new FileVirtualUsageStore(dir), () => T0);
		for (let index = 0; index < 3; index++)
			first.record({ quotaGroup: GROUP, modelId: "model-x", requests: 1, tokens: 100, learns: true });
		first.learn(GROUP, T0, PERIOD);
		// The format: `levels` and `last` beside `buckets` and `clamp`, and still `version: 1`.
		const written = readFileSync(file, "utf-8");
		expect(written).toBe(
			`{"version":1,"groups":{"provider-a":{"buckets":[{"t":${T0},"m":"model-x","r":3,"k":300,"u":0}],` +
				`"levels":[{"periodMs":${PERIOD},"requests":2,"tokens":200,"at":${T0}}],"last":{"requests":1,"tokens":100}}}}`,
		);
		const second = new VirtualUsageLedger(new FileVirtualUsageStore(dir), () => T0);
		expect(second.snapshotFor({ provider: GROUP, quotaGroup: GROUP, learns: true })?.windows[0]).toMatchObject({
			name: "5h",
			usedPercent: 100,
			learnedAt: T0,
		});

		// A release from before #1877 keeps `buckets` and `clamp` and ignores the rest: what it reads from this
		// file is a file of its own format, so it routes as it always did and only forgets the level when it writes.
		const { levels: _levels, last: _last, ...old } = JSON.parse(written).groups[GROUP];
		expect(old).toEqual({ buckets: [{ t: T0, m: "model-x", r: 3, k: 300, u: 0 }] });

		const level = { periodMs: PERIOD, requests: 2, tokens: 200, at: T0 };
		const group = (extra: object) => ({ buckets: [], ...extra });
		writeFileSync(
			file,
			JSON.stringify({
				version: 1,
				groups: {
					// Kept, in period order, without the duplicate period and the malformed entries.
					kept: group({
						levels: [
							{ ...level, periodMs: DAY },
							level,
							{ ...level, requests: 9 },
							null,
							"5h",
							{ ...level, periodMs: 0 },
							{ ...level, periodMs: 36 * DAY },
							{ ...level, periodMs: "5h" },
							{ ...level, periodMs: HOUR, requests: -1 },
							{ ...level, periodMs: HOUR, tokens: Number.NaN },
							{ ...level, periodMs: HOUR, requests: 0, tokens: 0 },
							{ ...level, periodMs: HOUR, at: "now" },
							{ ...level, periodMs: HOUR, at: null },
						],
						last: { requests: 1, tokens: 100 },
					}),
					// A request size is no state by itself, and a malformed one is dropped.
					onlyLast: group({ last: { requests: 1, tokens: 100 } }),
					badLast: group({ levels: [level], last: { requests: 1 } }),
					wrongTypes: group({ levels: "none", last: "none", clamp: { resetAt: T0 + HOUR, hasReset: true } }),
				},
			}),
		);
		expect(new FileVirtualUsageStore(dir).load()).toEqual({
			version: 1,
			groups: {
				kept: { buckets: [], levels: [level, { ...level, periodMs: DAY }], last: { requests: 1, tokens: 100 } },
				badLast: { buckets: [], levels: [level] },
				wrongTypes: { buckets: [], clamp: { resetAt: T0 + HOUR, hasReset: true } },
			},
		});
	});

	it("keeps levels when the size cap evicts buckets, and drops whole groups only when nothing else is left", () => {
		const level = { periodMs: PERIOD, requests: 2, tokens: 200, at: T0 };
		const buckets = Array.from({ length: 400 }, (_unused, index) => ({
			t: T0 + index * MINUTE,
			m: "model-x",
			r: 1,
			k: 1,
			u: 0,
		}));
		const state: VirtualUsagePersisted = {
			version: 1,
			groups: {
				learned: { buckets, levels: [level], last: { requests: 1, tokens: 100 } },
				plain: { buckets: buckets.map((bucket) => ({ ...bucket, t: bucket.t - DAY })) },
			},
		};
		// Room for the levels and nothing else: every bucket goes, the unlearned group with them.
		const kept = {
			version: 1,
			groups: { learned: { buckets: [], levels: [level], last: { requests: 1, tokens: 100 } } },
		};
		expect(JSON.parse(encodeBoundedState(state, Buffer.byteLength(JSON.stringify(kept))))).toEqual(kept);
		expect(state.groups.learned?.buckets).toHaveLength(400);
		// Not even the levels fit: groups are dropped whole, never a truncated file.
		expect(JSON.parse(encodeBoundedState(state, 40))).toEqual({ version: 1, groups: {} });
	});
});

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
	MAX_VIRTUAL_USAGE_BYTES,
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

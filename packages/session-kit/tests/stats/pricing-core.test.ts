/** Release gate against the package's real estimator, never an injected pricing stub. */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { estimateTokenCost } from "../../src/stats/estimate.ts";
import { opaqueId } from "../../src/stats/load.ts";
import { createValuer, valuation } from "../../src/stats/pricing.ts";
import { exportStats, importStats, loadCombined, machineIdentity, makeSnapshot } from "../../src/stats/snapshot.ts";
import { call } from "../fixtures/stats/fixtures.ts";
import { PRICING_ASSESSMENT, PRICING_DATE, PRICING_MODEL, PRICING_RATES } from "../fixtures/stats/pricing.ts";

const date = PRICING_DATE;
const assessment = PRICING_ASSESSMENT;
const rates = PRICING_RATES;
const model = PRICING_MODEL;
const event = call(date, model.provider, model.id, 0, 0, { cost: 99 });
beforeEach(() => {
	// Assessments expire after 90 days, so default-date pricing needs a pinned clock.
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(`${PRICING_DATE}T12:00:00Z`);
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network forbidden in offline pricing gate"));
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

// nredd/pi-harness#1715: stock pi-ai ships no estimator, so the package-local one must be the default.
it("resolves the package-local estimator, independent of the pi-ai peer", () => {
	expect(typeof estimateTokenCost).toBe("function");
});
it("leaves a stock-shaped model without a pricing assessment unknown, never zero", () => {
	const stock = { provider: "example-provider", id: "stock", cost: { ...rates } };
	const stockEvent = call(date, stock.provider, stock.id, 1000000, 0, { cost: 99 });
	expect(createValuer([stock])(stockEvent)).toEqual({
		cost: null,
		reason: "Rates have not been verified.",
	});
});

describe("matching-core pricing contract", () => {
	it("converts per-million rates while preserving recorded zero/stale observations", () => {
		const value = createValuer([model]);
		const zero = { ...event, input: 1000000, output: 1000000, cacheRead: 1000000, cost: 0 };
		const stale = { ...zero, cost: 123 };
		const before = structuredClone([zero, stale]);
		expect(value(zero).cost).toBeCloseTo(19.2);
		expect(valuation([zero, stale], value).cost).toBeCloseTo(38.4);
		expect([zero, stale]).toEqual(before);
		expect(globalThis.fetch).not.toHaveBeenCalled();
	});
	it.each([0, 1])("selects request-wide context tier at cached boundary +%i", (extra) => {
		const value = createValuer([model]);
		const counters = { ...event, input: 1, output: 1, cacheRead: 99 + extra };
		expect(value(counters).cost).toBeCloseTo(extra ? 0.000039 : 0.0000219, 12);
	});
	it("keeps cached input separate from uncached input and never subtracts it twice", () => {
		const value = createValuer([model]);
		expect(value({ ...event, input: 1, cacheRead: 99 }).cost).toBeCloseTo((2 + 9.9) / 1000000, 12);
	});
	it("prices explicit cache lifetimes and refuses missing historical TTL", () => {
		const value = createValuer([model]);
		const oneHour = { ...event, cacheWrite: 1000000, cacheWrite1h: 1000000 };
		const twelveHour = { ...event, cacheWrite: 1000000, cacheWrite12h: 1000000 };
		const mixed = { ...event, cacheWrite: 1000000, cacheWrite1h: 400000, shortCacheWrites: true };
		expect(value(oneHour).cost).toBe(8);
		expect(value(twelveHour).cost).toBe(10);
		expect(value(mixed).cost).toBeCloseTo(6.2);
		expect(value({ ...event, cacheWrite: 1 }).cost).toBeNull();
	});
	it("distinguishes verified free, unknown and unmapped aliases", () => {
		const free = {
			...model,
			id: "free",
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, assessment: { ...assessment, status: "free" } },
		};
		const unknown = {
			...model,
			id: "unknown",
			cost: { ...rates, assessment: { status: "unknown", reason: "Unverified source" } },
		};
		const value = createValuer([model, free, unknown]);
		expect(value({ ...event, model: "free", input: 1000000 }).cost).toBe(0);
		expect(value({ ...event, model: "unknown", input: 1000000 }).cost).toBeNull();
		expect(value({ ...event, model: "unmapped-alias", input: 1000000 }).cost).toBeNull();
	});
	it("values local/imported/deleted cached events without changing transcripts, snapshot bytes or IDs", async () => {
		const root = makeTestTempDir("pricing-core-contract-", onTestFinished);
		const producer = join(root, "producer");
		const viewer = join(root, "viewer");
		const repo = join(root, "repo");
		const producerSessions = join(producer, "sessions");
		const viewerSessions = join(viewer, "sessions");
		await mkdir(producerSessions, { recursive: true });
		await mkdir(viewerSessions, { recursive: true });
		const stamp = `${date}T12:00:00Z`;
		const message = (id: string, input: number, cacheWrite: number, cost: number) => ({
			type: "message",
			id,
			timestamp: stamp,
			message: {
				role: "assistant",
				provider: model.provider,
				model: model.id,
				usage: { input, output: 1000000, cacheRead: 0, cacheWrite, cost: { total: cost } },
			},
		});
		const shared = message("copied-entry", 1000000, 0, 0);
		const producerText = `${[{ type: "session", id: "synthetic-producer", timestamp: stamp }, shared, message("remote-only", 1000000, 0, 3)].map((entry) => JSON.stringify(entry)).join("\n")}\n`;
		const viewerText = `${[{ type: "session", id: "synthetic-viewer", timestamp: stamp }, shared, message("local-unknown-ttl", 1, 10, 7)].map((entry) => JSON.stringify(entry)).join("\n")}\n`;
		const producerFile = join(producerSessions, "original.jsonl");
		const viewerFile = join(viewerSessions, "copy.jsonl");
		await writeFile(producerFile, producerText);
		await writeFile(viewerFile, viewerText);
		const published = await exportStats(producer, repo, producerSessions);
		const producerSnapshot = makeSnapshot(
			await loadCombined(producer),
			await machineIdentity(producer),
			Date.parse(stamp),
		);
		const producerIds = producerSnapshot.shards.flatMap((shard) => shard.events.map((event) => event.id));
		expect(producerIds).toHaveLength(2);
		expect((await importStats(viewer, repo)).imported).toBe(1);
		const loaded = await loadCombined(viewer);
		const identity = await machineIdentity(viewer);
		expect(identity.machineId).not.toBe(published.machineId);
		expect(loaded.coverage.remoteMachines).toBe(1);
		expect(loaded.calls).toHaveLength(3);
		expect(
			loaded.calls.filter((c) => c.entryId?.slice(0, 24) === opaqueId("entry:copied-entry").slice(0, 24)),
		).toHaveLength(1);
		expect(
			loaded.calls.find((c) => c.entryId?.slice(0, 24) === opaqueId("entry:remote-only").slice(0, 24)),
		).toMatchObject({
			input: 1000000,
			output: 1000000,
			cacheWrite: 0,
			cost: 3,
		});
		const before = structuredClone(loaded.calls);
		const snapshot = makeSnapshot(loaded, identity, Date.parse(stamp));
		const combinedIds = snapshot.shards.flatMap((shard) => shard.events.map((event) => event.id));
		for (const id of producerIds) expect(combinedIds).toContain(id);
		const manifestFile = join(published.snapshotDir, "manifest.json");
		const manifestBytes = await readFile(manifestFile);
		const value = createValuer([model]);
		expect(valuation(loaded.calls, value)).toMatchObject({
			cost: 38,
			pricedEvents: 2,
			unpricedEvents: 1,
			pricedTokens: 4000000,
			unpricedTokens: 1000011,
		});
		expect(loaded.calls.reduce((sum, c) => sum + (c.cost ?? 0), 0)).toBe(10);
		expect(loaded.calls).toEqual(before);
		expect(makeSnapshot(loaded, identity, Date.parse(stamp))).toEqual(snapshot);
		expect(await readFile(producerFile, "utf8")).toBe(producerText);
		expect(await readFile(viewerFile, "utf8")).toBe(viewerText);
		expect(await readFile(manifestFile)).toEqual(manifestBytes);
		await rm(viewerFile);
		await rm(producerFile);
		const deleted = await loadCombined(viewer);
		expect(deleted.calls).toEqual(loaded.calls);
		expect(deleted.coverage.remoteMachines).toBe(1);
		expect(valuation(deleted.calls, value).cost).toBe(38);
		expect(globalThis.fetch).not.toHaveBeenCalled();
	});
});

import { parseColor, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StatsView, summary } from "../../src/stats/component.ts";
import { dedupCalls, flatten, parseSession } from "../../src/stats/load.ts";
import { createValuer, type PricingModel, valuation, valuationLines } from "../../src/stats/pricing.ts";
import { call } from "../fixtures/stats/fixtures.ts";
import { PRICING_ASSESSMENT, PRICING_DATE, PRICING_MODEL, PRICING_RATES } from "../fixtures/stats/pricing.ts";

const date = PRICING_DATE;
const model = PRICING_MODEL;
const priced = call(date, model.provider, model.id, 100, 10, { cost: 99 });

beforeEach(() => {
	// Assessments expire after 90 days, so default-date pricing needs a pinned clock.
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(`${PRICING_DATE}T12:00:00Z`);
});
afterEach(() => {
	vi.useRealTimers();
});

// nredd/pi-harness#799: delegate arithmetic to core, price physical events before aggregating, preserve recorded data.
describe("offline current-rate valuation", () => {
	it("uses only exact loaded identities and the package-local estimator, never a refresh or auth method", () => {
		const before = structuredClone(priced);
		const result = createValuer([model])({ ...priced, input: 100, output: 0 });
		expect(result.cost).toBeCloseTo(0.0002, 12);
		expect(result.basis).toBe(
			`https://example.test/pricing; ${date}; usd-per-million-tokens; Synthetic Standard token baseline`,
		);
		expect(priced).toEqual(before);
		expect(createValuer([model])({ ...priced, model: "alias" })).toEqual({
			cost: null,
			reason: "Model or exact alias mapping is unavailable.",
		});
		const slash: PricingModel = { ...model, provider: "example/provider", id: "physical" };
		expect(createValuer([slash])({ ...priced, provider: "example", model: "provider/physical" }).cost).toBeNull();
	});
	it("fails closed on unknown models, malformed metadata and non-finite totals", () => {
		expect(createValuer([])(priced)).toEqual({
			cost: null,
			reason: "Model or exact alias mapping is unavailable.",
		});
		const huge = { ...model, cost: { ...PRICING_RATES, input: 1e308, assessment: PRICING_ASSESSMENT } };
		expect(createValuer([huge])({ ...priced, input: 1e10 })).toEqual({ cost: null, reason: "Invalid estimate." });
		const bad: [unknown, string][] = [
			[null, "cost"],
			[0, "cost"],
			[{}, "cost.input"],
			[{ ...PRICING_RATES, assessment: null }, "assessment"],
			[{ ...PRICING_RATES, assessment: { ...PRICING_ASSESSMENT, source: 9 } }, "assessment.source"],
		];
		for (const [cost, field] of bad) {
			expect(createValuer([{ ...model, cost }])(priced)).toEqual({
				cost: null,
				reason: `Invalid pricing metadata: ${field}.`,
			});
		}
	});
	it("counts priced/free/unknown coverage without treating partial sums as full value", () => {
		const calls = [
			priced,
			{ ...priced, model: "free", input: 20 },
			{ ...priced, model: "unknown", input: 30 },
			{ ...priced, model: "unknown", input: 40 },
		];
		const before = structuredClone(calls);
		const value = (c: typeof priced) => ({
			cost: c.model === "unknown" ? null : c.model === "free" ? 0 : 2,
			reason: c.model === "unknown" ? "Missing TTL" : undefined,
			basis: c.model === "physical" ? "Published baseline" : undefined,
		});
		const totals = valuation(calls, value);
		expect(totals).toMatchObject({
			cost: 2,
			pricedEvents: 2,
			unpricedEvents: 2,
			pricedTokens: 140,
			unpricedTokens: 90,
		});
		expect(totals.reasons.get("Missing TTL")).toBe(2);
		expect(valuationLines(calls, value).join("\n")).toContain("$2.00 (priced subset only)");
		expect(valuationLines(calls, value)).toContain("Price basis: Published baseline");
		expect(valuationLines([priced], () => ({ cost: null })).join("\n")).toContain("unknown");
		expect(valuationLines([priced], () => ({ cost: 0 }))[0]).toBe("Current-rate API-equivalent estimate: $0.00");
		expect(valuation([], value).cost).toBeNull();
		expect(calls).toEqual(before);
		const text = summary(calls, [], priced.ms + 1, value);
		expect(text).toContain("recorded cost");
		expect(text).toContain("current estimate");
		expect(text).toContain("unknown");
		expect(text).toContain("$99.00");
		expect(
			summary([priced, { ...priced, input: 1 }], [], priced.ms + 1, () => ({ cost: null, reason: "\u001b[31munsafe" })),
		).not.toContain("\u001b");
		const partial = summary([priced, { ...priced, input: 1 }], [], priced.ms + 1, (c) => ({
			cost: c.input === 1 ? null : 2,
		}));
		expect(partial).toContain("$2.00 subset");
	});
	it("renders scoped current value and coverage on both tabs, with basis on Machines", () => {
		const valueCall = (c: typeof priced) => ({
			cost: c.model === "unmapped" ? null : 2,
			reason: "Unmapped",
			basis: "AWS Standard/global published baseline; synthetic test",
		});
		const calls = [priced, { ...priced, model: "unmapped", input: 1 }];
		const theme = {
			fg: (_c: unknown, s: string) => s,
			bg: (_c: unknown, s: string) => s,
			bold: (s: string) => s,
			style: (s: string) => s,
			colors: { accent: parseColor("#426a79") },
		};
		const view = new StatsView({
			calls,
			sessions: [],
			valueCall,
			theme: theme as never,
			rows: () => 100,
			now: priced.ms + 1,
			requestRender() {},
			onClose() {},
		});
		for (const tab of ["Overview", "Models"]) {
			expect(view.state.tab).toBe(tab);
			for (const width of [1, 40, 60, 120, 320]) {
				const lines = view.render(width);
				expect(lines).toHaveLength(100);
				expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
				if (width === 320)
					expect(lines.join("\n")).toContain(tab === "Overview" ? "$2.00 subset" : "$2.00 (priced subset only)");
			}
			view.handleInput("\t");
		}
		expect(view.state.tab).toBe("Machines");
		expect(view.render(320).join("\n")).toContain("AWS Standard/global published baseline");
		expect(view.render(320).join("\n")).toContain("request-date billing");
	});
	it("strips control sequences from model-supplied basis and reasons on every surface", () => {
		const esc = "\u001b";
		const hostile = (c: typeof priced) => ({
			cost: c.model === "unmapped" ? null : 2,
			reason: `${esc}[31mbad reason${esc}]0;title\u0007`,
			basis: `${esc}[2Jbad basis\u0007`,
		});
		const calls = [priced, { ...priced, model: "unmapped", input: 1 }];
		const lines = valuationLines(calls, hostile).join("\n");
		expect(lines).toContain("bad basis");
		expect(lines).toContain("bad reason");
		expect([...lines].filter((ch) => ch !== "\n" && (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127))).toEqual([]);
		const theme = {
			fg: (_c: unknown, t: string) => t,
			bg: (_c: unknown, t: string) => t,
			bold: (t: string) => t,
			style: (t: string) => t,
			colors: { accent: parseColor("#426a79") },
		};
		const view = new StatsView({
			calls,
			sessions: [],
			valueCall: hostile,
			theme: theme as never,
			rows: () => 100,
			now: priced.ms + 1,
			requestRender() {},
			onClose() {},
		});
		view.handleInput("\t");
		view.handleInput("\t");
		const machines = view.render(320).join("\n");
		expect(machines).toContain("bad basis");
		expect(machines).not.toContain(esc);
	});
	it("caps distinct bases and reasons, keeping counts", () => {
		const calls = Array.from({ length: 12 }, (_, i) => ({ ...priced, model: `m${i}`, input: i + 1 }));
		const value = (c: typeof priced) => {
			const n = Number(c.model.slice(1));
			return n < 6 ? { cost: 1, basis: `basis ${n}` } : { cost: null, reason: `reason ${n}` };
		};
		const lines = valuationLines(calls, value);
		expect(lines.filter((l) => l.startsWith("Price basis: basis"))).toHaveLength(5);
		expect(lines).toContain("Price basis: +1 more");
		expect(lines.filter((l) => /^Unpriced: 1 events: reason/.test(l))).toHaveLength(5);
		expect(lines).toContain("Unpriced: +1 more reasons, 1 events");
		expect(lines.join("\n")).toContain("6 priced / 6 unpriced events");
		expect(valuationLines(calls.slice(0, 5), value).join("\n")).not.toContain("more");
	});
	it("caches valuation per harness, filter and range, and recomputes when any changes", () => {
		const calls = [
			priced,
			{ ...priced, harness: "claude" as const, provider: "other", model: "alt", input: 7 },
			{ ...priced, ms: priced.ms - 40 * 86400000, input: 3 },
		];
		const value = vi.fn((c: typeof priced) => ({ cost: c.input / 100, basis: "b" }));
		const theme = {
			fg: (_c: unknown, t: string) => t,
			bg: (_c: unknown, t: string) => t,
			bold: (t: string) => t,
			style: (t: string) => t,
			colors: { accent: parseColor("#426a79") },
		};
		const view = new StatsView({
			calls,
			sessions: [],
			valueCall: value,
			theme: theme as never,
			rows: () => 100,
			now: priced.ms + 1,
			requestRender() {},
			onClose() {},
		});
		const text = () => view.render(200).join("\n");
		const first = text();
		const baseline = value.mock.calls.length;
		expect(baseline).toBeGreaterThan(0);
		expect(text()).toBe(first);
		view.handleInput("\t");
		expect(value.mock.calls.length).toBe(baseline);
		view.handleInput("\t");
		expect(value.mock.calls.length).toBe(baseline);
		view.handleInput("\t");
		for (const key of ["r", "m", "h"]) {
			const before = value.mock.calls.length;
			const previous = text();
			view.handleInput(key);
			const next = text();
			expect(value.mock.calls.length, key).toBeGreaterThan(before);
			expect(next, key).not.toBe(previous);
			const again = value.mock.calls.length;
			expect(text()).toBe(next);
			expect(value.mock.calls.length, key).toBe(again);
		}
	});
	it("keeps copied/forked physical event IDs and transcript bytes unchanged", () => {
		const entry = {
			type: "message",
			id: "event-one",
			timestamp: `${date}T12:00:00Z`,
			message: {
				role: "assistant",
				provider: model.provider,
				model: model.id,
				usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
			},
		};
		const text = [
			{ type: "session", id: "session-one", timestamp: `${date}T11:00:00Z` },
			entry,
			{ ...entry, id: "virtual", message: { ...entry.message, provider: "router" } },
			{ type: "message", message: { role: "toolResult", usage: { input: 99999 } } },
		]
			.map((value) => JSON.stringify(value))
			.join("\n");
		const original = text;
		const loaded = flatten({ "/synthetic/one": parseSession(text), "/synthetic/fork": parseSession(text) });
		expect(loaded.calls).toHaveLength(1);
		const before = structuredClone(loaded.calls);
		expect(valuation(dedupCalls(loaded.calls), () => ({ cost: 123 })).cost).toBe(123);
		expect(loaded.calls).toEqual(before);
		expect(text).toBe(original);
		expect(loaded.calls[0]?.cost).toBe(0);
	});
});

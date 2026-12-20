/**
 * The world simulator (#1873) and the baseline it reports for each policy. The baseline rows are measurements, not
 * thresholds: a change that moves one replaces the row and says why in its commit.
 */
import { describe, expect, it } from "vitest";
import type { Profile } from "../src/config.ts";
import { compilePolicy, type PolicySpec, type PolicyV1 } from "../src/policy.ts";
import { type SimulationReport, simulate, type World } from "./fixtures/policy-simulator.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * Two days of three sessions prompting in rotation, one prompt a minute at two units on average: about 5,760 units
 * of demand against about 6,000 of allowance. `provider-a` refills 300 units every five hours, `provider-b` holds
 * 1,500 a week with a reset after 36 hours and another client spending a tenth of a unit a turn, and `provider-c`
 * is the pay-per-token key behind them. Readings are five minutes old at worst.
 */
const WORLD: World = {
	members: [
		{ provider: "provider-a", id: "model-x", allowance: { capacity: 300, periodMs: 5 * HOUR, firstResetMs: 2 * HOUR } },
		{
			provider: "provider-b",
			id: "model-x",
			allowance: { capacity: 1_500, periodMs: 168 * HOUR, firstResetMs: 36 * HOUR, outsidePerTurn: 0.1 },
		},
		{ provider: "provider-c", id: "model-x" },
	],
	turns: 48 * 60,
	turnMs: MINUTE,
	sessions: 3,
	lagMs: 5 * MINUTE,
	cost: [1, 3],
	seed: 0x1873,
};

function specOf(policy: NonNullable<Profile["strategy"]> | PolicyV1): PolicySpec {
	return compilePolicy({
		id: "world",
		name: "World",
		chain: WORLD.members.map(({ provider, id }) => ({ provider, id })),
		...(typeof policy === "object" ? { policy } : { strategy: policy }),
	});
}

const POLICIES = {
	ordered: specOf("ordered"),
	balanced: specOf("balanced"),
	"remaining-balanced": specOf({ version: 1, kind: "remaining-balanced" }),
	"diversity-balanced": specOf({ version: 1, kind: "diversity-balanced" }),
};

/** Turns the report accounts for: answered, refused or stalled. */
function turnsOf(report: SimulationReport): number {
	return report.members.reduce((sum, member) => sum + member.dispatches + member.limitHits, report.stalled);
}

function limitHits(report: SimulationReport): number {
	return report.members.reduce((sum, member) => sum + member.limitHits, 0);
}

describe("the world simulator", () => {
	it.each(Object.entries(POLICIES))("is a pure function of the spec and the world: %s", (_name, spec) => {
		const world = structuredClone(WORLD);
		const first = simulate(spec, world);
		expect(simulate(spec, world)).toEqual(first);
		expect(world).toEqual(WORLD);
		expect(turnsOf(first)).toBe(WORLD.turns);
	});

	it.each(Object.entries(POLICIES))("refuses no turn on live telemetry: %s", (_name, spec) => {
		// A reading as fresh as the dispatch shows a spent allowance before the next turn can reach it.
		const report = simulate(spec, { ...WORLD, lagMs: 0 });
		expect(limitHits(report)).toBe(0);
		expect(report.stalled).toBe(0);
	});

	it("turns telemetry lag into refused turns on the subscription that ran out", () => {
		const live = simulate(POLICIES.ordered, { ...WORLD, lagMs: 0 });
		const lagging = simulate(POLICIES.ordered, { ...WORLD, lagMs: 15 * MINUTE });
		expect(limitHits(live)).toBe(0);
		expect(limitHits(lagging)).toBeGreaterThan(limitHits(simulate(POLICIES.ordered, WORLD)));
		expect(lagging.members.at(-1)?.limitHits).toBe(0);
	});

	it("stalls, and pays nothing per token, when no pay-per-token key stands behind the spent subscriptions", () => {
		const stranded = simulate(POLICIES.ordered, { ...WORLD, members: WORLD.members.slice(0, 2) });
		expect(stranded.payPerTokenShare).toBe(0);
		expect(stranded.stalled).toBeGreaterThan(0);
		expect(turnsOf(stranded)).toBe(WORLD.turns);
	});
});

/** A report by metric, each list in chain order. */
function byMetric(report: SimulationReport) {
	const { members, ...totals } = report;
	return {
		answered: members.map((member) => member.dispatches),
		limitHits: members.map((member) => member.limitHits),
		resets: members.map((member) => member.resets),
		unusedAtReset: members.map((member) => member.unusedAtReset),
		...totals,
	};
}

describe("baseline", () => {
	const world = { resets: [10, 1, 0], stalled: 0 };
	it.each([
		// Drains the first subscription, at the price of the most refused turns on it.
		["ordered", [1557, 1038, 270], [13, 2, 0], [0.0207, 0, 0], 0.0978, 46],
		["balanced", [1370, 1062, 435], [9, 4, 0], [0.1393, 0, 0], 0.1535, 136],
		// Blind to when an allowance expires: a quarter of the five-hour one lapses, and warm sessions move most.
		["remaining-balanced", [1204, 1187, 480], [6, 3, 0], [0.2513, 0, 0], 0.1689, 315],
		["diversity-balanced", [1360, 1054, 455], [9, 2, 0], [0.1537, 0, 0], 0.161, 145],
	] as const)("%s", (name, answered, limitHits, unusedAtReset, payPerTokenShare, warmSwitches) => {
		expect(byMetric(simulate(POLICIES[name], WORLD))).toEqual({
			answered,
			limitHits,
			unusedAtReset,
			payPerTokenShare,
			warmSwitches,
			...world,
		});
	});
});

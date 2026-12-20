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

/** `WORLD` with `provider-a`'s five-hour allowance rolling: each unit comes back five hours after it was spent. */
const ROLLING: World = {
	...WORLD,
	members: WORLD.members.map((member, index) =>
		index === 0 && member.allowance ? { ...member, allowance: { ...member.allowance, rolling: true } } : member,
	),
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

/**
 * The same rules at other substitution factors (`1 + switchMargin`): `diversity-balanced` defaults to 2 and
 * `remaining-balanced` to 1, so each is also measured at the factor the other rows use.
 */
const FACTORS = {
	"remaining-balanced x1.2": specOf({ version: 1, kind: "remaining-balanced", switchMargin: 0.2 }),
	"remaining-balanced x2": specOf({ version: 1, kind: "remaining-balanced", switchMargin: 1 }),
	"diversity-balanced x1.2": specOf({ version: 1, kind: "diversity-balanced", switchMargin: 0.2 }),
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

type Row = readonly [
	name: keyof typeof POLICIES | keyof typeof FACTORS,
	answered: readonly number[],
	limitHits: readonly number[],
	unusedAtReset: readonly number[],
	payPerTokenShare: number,
	warmSwitches: number,
	forcedSwitches: number,
];

function expectRow(world: World, [name, answered, limitHits, unusedAtReset, ...totals]: Row): void {
	const [payPerTokenShare, warmSwitches, forcedSwitches] = totals;
	expect(byMetric(simulate({ ...POLICIES, ...FACTORS }[name], world))).toEqual({
		answered,
		limitHits,
		unusedAtReset,
		payPerTokenShare,
		warmSwitches,
		forcedSwitches,
		resets: [10, 1, 0],
		stalled: 0,
	});
}

describe("baseline", () => {
	it.each<Row>([
		// Drains the first subscription, at the price of the most refused turns on it.
		["ordered", [1557, 1038, 270], [13, 2, 0], [0.0207, 0, 0], 0.0978, 46, 16],
		["balanced", [1370, 1062, 435], [9, 4, 0], [0.1393, 0, 0], 0.1535, 136, 4],
		// Blind to when an allowance expires: a quarter of the five-hour one lapses, and warm sessions move most.
		["remaining-balanced", [1204, 1187, 480], [6, 3, 0], [0.2513, 0, 0], 0.1689, 315, 6],
		// #1879: 145 warm switches before the one margin, 8 of them forced; 139 at factor 1.2, and 59 at the default 2.
		["diversity-balanced", [1278, 1069, 520], [13, 0, 0], [0.1993, 0, 0], 0.1821, 59, 7],
	])("%s", (...row) => expectRow(WORLD, row));

	// Every session here prompts every three minutes, so each is warm and its moves are the margin's: the
	// factor decides how many there are.
	it.each<Row>([
		["remaining-balanced x1.2", [1184, 1193, 495], [6, 2, 0], [0.264, 0, 0], 0.1734, 82, 7],
		["remaining-balanced x2", [1149, 1231, 490], [6, 4, 0], [0.2927, 0, 0], 0.172, 51, 6],
		["diversity-balanced x1.2", [1358, 1053, 460], [8, 1, 0], [0.1557, 0, 0], 0.1626, 139, 6],
	])("%s", (...row) => expectRow(WORLD, row));
});

describe("baseline with a rolling five-hour allowance beside the fixed weekly one", () => {
	it.each<Row>([
		// A rolling allowance never refills at once: it hovers near full, and lagging readings refuse far more turns.
		["ordered", [1521, 951, 299], [107, 2, 0], [0.0363, 0, 0], 0.1058, 64, 26],
		["balanced", [959, 1243, 591], [87, 0, 0], [0.389, 0, 0], 0.208, 154, 28],
		["remaining-balanced", [1130, 1218, 249], [281, 2, 0], [0.2787, 0, 0], 0.0934, 715, 68],
		// #1879: 154 warm switches before the one margin, 28 of them forced, with 87 refused turns (51 at factor 2).
		// A refused turn carries the session's warmth on, so the one margin refuses no more turns than that.
		["diversity-balanced", [900, 1297, 632], [51, 0, 0], [0.4233, 0, 0], 0.2226, 68, 20],
		["remaining-balanced x1.2", [1066, 1236, 446], [132, 0, 0], [0.3103, 0, 0], 0.1568, 244, 33],
		["remaining-balanced x2", [1036, 1293, 403], [148, 0, 0], [0.322, 0, 0], 0.1439, 121, 12],
		["diversity-balanced x1.2", [948, 1254, 591], [87, 0, 0], [0.3877, 0, 0], 0.208, 152, 28],
	])("%s", (...row) => expectRow(ROLLING, row));

	it("gives a rolling allowance its units back one period after each was spent", () => {
		// One session, ten units a turn against 100 an hour: ten turns fill it, and it refills a turn at a time.
		const allowance = { capacity: 100, periodMs: HOUR, firstResetMs: HOUR, rolling: true } as const;
		const world: World = {
			members: [{ provider: "provider-a", id: "model-x", allowance }],
			turns: 30,
			turnMs: 5 * MINUTE,
			sessions: 1,
			lagMs: 0,
			cost: [10, 10],
			seed: 1,
		};
		const filled = simulate(POLICIES.ordered, world);
		// Ten turns fill the hour; each later turn is answered only when a debit an hour old has come back, so the
		// two turns that stalled at 50 and 55 minutes stall two more an hour later.
		expect(filled.members[0]).toMatchObject({ dispatches: 26, limitHits: 0, resets: 2, unusedAtReset: 0.1 });
		expect(filled.stalled).toBe(4);
		// Usage on the books when the run starts comes back together, one period in.
		const full = {
			...world,
			members: [{ provider: "provider-a", id: "model-x", allowance: { ...allowance, used: 100 } }],
		};
		const started = simulate(POLICIES.ordered, full);
		expect(started.members[0]?.dispatches).toBe(16);
		expect(started.stalled).toBe(14);
	});
});

describe("a fan-out of fresh sessions at one instant", () => {
	// 120 new sessions, one prompt each, before any reading can change: 100%, 90% and 50% left, then a key.
	const allowance = { capacity: 1_000, periodMs: 168 * HOUR, firstResetMs: 168 * HOUR };
	const fanOut: World = {
		members: [
			{ provider: "provider-a", id: "model-x", allowance },
			{ provider: "provider-b", id: "model-x", allowance: { ...allowance, used: 100 } },
			{ provider: "provider-c", id: "model-x", allowance: { ...allowance, used: 500 } },
			{ provider: "provider-d", id: "model-x" },
		],
		turns: 120,
		turnMs: 0,
		sessions: 120,
		lagMs: HOUR,
		cost: [1, 1],
		seed: 1,
	};
	const answered = (spec: PolicySpec) => simulate(spec, fanOut).members.map((member) => member.dispatches);

	it("shares the band in proportion to headroom, and sends nothing outside it", () => {
		// At the default factor 2 the band is 1.0, 0.9 and 0.5; the unmeasured key is never in it.
		const wide = answered(POLICIES["diversity-balanced"]) as [number, number, number, number];
		expect(wide[3]).toBe(0);
		for (const [index, headroom] of [1.0, 0.9, 0.5].entries())
			expect(Math.abs((wide[index] as number) - (120 * headroom) / 2.4)).toBeLessThanOrEqual(1);
		// At 1.2 only 1.0 and 0.9 are within the factor of each other; 0.5 gets nothing, whatever heat the band carries.
		const [a, b, c, d] = answered(FACTORS["diversity-balanced x1.2"]) as [number, number, number, number];
		expect([c, d]).toEqual([0, 0]);
		expect(a + b).toBe(120);
		expect(Math.abs(a - (120 * 1.0) / 1.9)).toBeLessThanOrEqual(1);
		expect(Math.abs(b - (120 * 0.9) / 1.9)).toBeLessThanOrEqual(1);
	});

	it("herds on the best member under a metric without spread", () => {
		expect(answered(POLICIES.balanced)).toEqual([120, 0, 0, 0]);
		expect(answered(POLICIES["remaining-balanced"])).toEqual([120, 0, 0, 0]);
	});
});

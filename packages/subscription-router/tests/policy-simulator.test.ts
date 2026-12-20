/**
 * The world simulator (#1873) and the baseline it reports for each policy. The baseline rows are measurements, not
 * thresholds: a change that moves one replaces the row and says why in its commit. The README table under
 * "Defaults open to change" is the other end of every figure here.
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
 * is the pay-per-token key behind them. Readings are five minutes old at worst. Each session prompts every three
 * minutes, inside the warm span, so only its first prompt is not warm.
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

/** `world` with `provider-a`'s five-hour allowance rolling: each unit comes back five hours after it was spent. */
function rolling(world: World): World {
	return {
		...world,
		members: world.members.map((member, index) =>
			index === 0 && member.allowance ? { ...member, allowance: { ...member.allowance, rolling: true } } : member,
		),
	};
}

/** `world` with twelve sessions in the rotation: each prompts every twelve minutes, so no prompt is warm. */
function cold(world: World): World {
	return { ...world, sessions: 12 };
}

/**
 * `world` as tool loops and pauses: four sessions two minutes apart each, and after one prompt in four a session
 * falls silent for twelve minutes, past the warm span. About three prompts in four are warm.
 */
function paused(world: World): World {
	return { ...world, turns: 48 * 120, turnMs: MINUTE / 2, sessions: 4, idle: { oneIn: 4, ms: 12 * MINUTE } };
}

const WEEKLY = { capacity: 800, periodMs: 168 * HOUR, firstResetMs: 168 * HOUR };

/**
 * Thirty new sessions at one instant, every hour for two days, one prompt each at one or two units: about 2,160
 * units of demand. Two weekly subscriptions of 800 units (one 10% spent) carry it, beside one small enough for a
 * single fan-out to exhaust (20 units every five hours, half spent at the start) and a pay-per-token key.
 */
const FAN_OUT: World = {
	members: [
		{ provider: "provider-a", id: "model-x", allowance: WEEKLY },
		{ provider: "provider-b", id: "model-x", allowance: { ...WEEKLY, used: 80 } },
		{
			provider: "provider-c",
			id: "model-x",
			allowance: { capacity: 20, periodMs: 5 * HOUR, firstResetMs: 5 * HOUR, used: 10 },
		},
		{ provider: "provider-d", id: "model-x" },
	],
	turns: 48 * 30,
	turnMs: HOUR,
	sessions: 48 * 30,
	burst: 30,
	lagMs: 5 * MINUTE,
	cost: [1, 2],
	seed: 0x1873,
};

/** The measured worlds, and for each the member whose unused allowance its rows report. */
const WORLDS = {
	"steady, fixed": { world: WORLD, short: 0 },
	"steady, rolling": { world: rolling(WORLD), short: 0 },
	// The rule before a refused turn carried warmth on (#1879), for the regression it fixed.
	"steady, rolling, warmth from the last answer alone": {
		world: { ...rolling(WORLD), answerOnlyWarmth: true },
		short: 0,
	},
	// Each member's reading refreshes on its own turn, up to a whole lag apart.
	"staggered readings, rolling": { world: { ...rolling(WORLD), refreshJitterMs: 5 * MINUTE }, short: 0 },
	"idle gaps, fixed": { world: paused(WORLD), short: 0 },
	"idle gaps, rolling": { world: paused(rolling(WORLD)), short: 0 },
	"cold, fixed": { world: cold(WORLD), short: 0 },
	"cold, rolling": { world: cold(rolling(WORLD)), short: 0 },
	"repeated fan-out": { world: FAN_OUT, short: 2 },
} as const satisfies Record<string, { world: World; short: number }>;

type WorldName = keyof typeof WORLDS;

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

/** `diversity-balanced` at the substitution factor (`1 + switchMargin`) it had before its default became 2. */
const FACTORS = {
	"diversity-balanced x1.2": specOf({ version: 1, kind: "diversity-balanced", switchMargin: 0.2 }),
};

type PolicyName = keyof typeof POLICIES | keyof typeof FACTORS;

/** Turns the report accounts for: answered, refused, stalled or left empty. */
function turnsOf(report: SimulationReport): number {
	return report.members.reduce(
		(sum, member) => sum + member.dispatches + member.limitHits,
		report.stalled + report.idle,
	);
}

function limitHits(report: SimulationReport): number {
	return report.members.reduce((sum, member) => sum + member.limitHits, 0);
}

describe("the world simulator", () => {
	it.each(Object.entries(POLICIES))("is a pure function of the spec and the world: %s", (_name, spec) => {
		for (const { world: measured } of Object.values(WORLDS)) {
			const world = structuredClone(measured);
			const first = simulate(spec, world);
			expect(simulate(spec, world)).toEqual(first);
			expect(world).toEqual(measured);
			expect(turnsOf(first)).toBe(measured.turns);
		}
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

describe("the warm counters", () => {
	// One session prompting every three minutes. `provider-a` holds three units and its reading is fifteen minutes
	// old at worst, so it answers at 0, 3 and 6 minutes, refuses at 9 and 12 on the reading from the start, and at
	// 15 a new reading blocks it: the key answers, nine minutes after the session's last answer.
	const world: World = {
		members: [
			{
				provider: "provider-a",
				id: "model-x",
				allowance: { capacity: 3, periodMs: 168 * HOUR, firstResetMs: 168 * HOUR },
			},
			{ provider: "provider-b", id: "model-x" },
		],
		turns: 6,
		turnMs: 3 * MINUTE,
		sessions: 1,
		lagMs: 15 * MINUTE,
		cost: [1, 1],
		seed: 1,
	};
	const counters = ({ members, payPerTokenShare, stalled, idle, ...warm }: SimulationReport) => ({
		...warm,
		limitHits: members.map((member) => member.limitHits),
	});

	it("count a move after refused turns as warm by the router's `isWarm`, forced and post-refusal", () => {
		// No gap between responses reaches the warm span, so the refusals carried the warmth on.
		expect(counters(simulate(POLICIES.ordered, world))).toEqual({
			warmPrompts: 5,
			warmMoves: 1,
			forcedMoves: 1,
			postRefusalMoves: 1,
			limitHits: [2, 0],
		});
	});

	it("count that move as cold on the last answer alone", () => {
		expect(counters(simulate(POLICIES.ordered, { ...world, answerOnlyWarmth: true }))).toEqual({
			// The prompts at 12 and 15 minutes are six and nine minutes after the answer at 6.
			warmPrompts: 3,
			warmMoves: 0,
			forcedMoves: 0,
			postRefusalMoves: 0,
			limitHits: [2, 0],
		});
	});

	it("count a session that went a whole span without a response as cold, refused or not", () => {
		// The same prompts six minutes apart: answered at 0, 6 and 12, refused at 18 and 24 on a reading thirty
		// minutes old at worst, and moved at 30.
		const slow = simulate(POLICIES.ordered, { ...world, turnMs: 6 * MINUTE, lagMs: 30 * MINUTE });
		expect(counters(slow)).toEqual({
			warmPrompts: 0,
			warmMoves: 0,
			forcedMoves: 0,
			postRefusalMoves: 0,
			limitHits: [2, 0],
		});
		expect(slow.members.map((member) => member.dispatches)).toEqual([3, 1]);
	});
});

describe("the world's schedule", () => {
	const allowance = { capacity: 1_000, periodMs: HOUR, firstResetMs: HOUR };
	const world: World = {
		members: [{ provider: "provider-a", id: "model-x", allowance }],
		turns: 30,
		turnMs: MINUTE,
		sessions: 1,
		lagMs: 0,
		cost: [1, 1],
		seed: 1,
	};

	it("leaves a silent session's turns empty", () => {
		// A pause after every prompt: one prompt each ten minutes, each a whole warm span after the last.
		const silent = simulate(POLICIES.ordered, { ...world, idle: { oneIn: 1, ms: 10 * MINUTE } });
		expect(silent).toMatchObject({ idle: 27, warmPrompts: 0, stalled: 0 });
		expect(silent.members[0]?.dispatches).toBe(3);
		// Four minutes is inside the span: every prompt but the first is warm.
		const brief = simulate(POLICIES.ordered, { ...world, idle: { oneIn: 1, ms: 4 * MINUTE } });
		expect(brief).toMatchObject({ idle: 22, warmPrompts: 7 });
		expect(turnsOf(brief)).toBe(world.turns);
	});

	it("puts a burst of turns at one instant", () => {
		// Thirty turns an hour apart cross 29 resets; in bursts of ten they are three instants and cross two.
		expect(simulate(POLICIES.ordered, { ...world, turnMs: HOUR }).members[0]?.resets).toBe(29);
		const bursts = simulate(POLICIES.ordered, { ...world, turnMs: HOUR, burst: 10 });
		expect(bursts.members[0]).toMatchObject({ dispatches: 30, resets: 2 });
	});

	it("refreshes each member's reading at its own seeded offset", () => {
		// Ten units, one a minute for an hour, read once an hour: the reading from the start shows room for the
		// whole run, so every turn after the tenth is refused. An offset brings the second reading into the run:
		// taken after the tenth turn it shows the allowance spent and the turns left stall instead (seeds 1, 2 and
		// 4, at 51, 30 and 31 minutes); taken before (seed 3, at 2 minutes) it changes nothing.
		const members = [{ provider: "provider-a", id: "model-x", allowance: { ...allowance, capacity: 10 } }];
		const outcome = (jitter: Partial<World>, seed: number) => {
			const report = simulate(POLICIES.ordered, { ...world, members, turns: 60, lagMs: HOUR, ...jitter, seed });
			return [limitHits(report), report.stalled];
		};
		const seeds = [1, 2, 3, 4];
		expect(seeds.map((seed) => outcome({}, seed))).toEqual(seeds.map(() => [50, 0]));
		expect(seeds.map((seed) => outcome({ refreshJitterMs: 0 }, seed))).toEqual(seeds.map(() => [50, 0]));
		expect(seeds.map((seed) => outcome({ refreshJitterMs: HOUR }, seed))).toEqual([
			[41, 9],
			[20, 30],
			[50, 0],
			[21, 29],
		]);
	});
});

const SEEDS = 21;

const runs = new Map<string, SimulationReport[]>();

/** One policy's reports in one world, over `SEEDS` consecutive seeds from the world's own. Run once. */
function reportsOf(name: WorldName, policy: PolicyName): SimulationReport[] {
	const key = `${name}: ${policy}`;
	const { world } = WORLDS[name];
	const spec = { ...POLICIES, ...FACTORS }[policy];
	const reports =
		runs.get(key) ?? Array.from({ length: SEEDS }, (_, seed) => simulate(spec, { ...world, seed: world.seed + seed }));
	runs.set(key, reports);
	return reports;
}

/** One counter over the seeds as the README prints it: the least, the median and the most. */
function rangeOf(values: readonly number[], percent = false): string {
	const sorted = [...values].sort((a, b) => a - b);
	const range = [sorted[0] as number, sorted[(SEEDS - 1) / 2] as number, sorted[SEEDS - 1] as number];
	return percent ? `${range.map((share) => (share * 100).toFixed(1)).join(" / ")}%` : range.join(" / ");
}

/** The counters of a row in column order, each read from one report; the shares print as percentages. */
const COUNTERS = {
	warmMoves: (report: SimulationReport) => report.warmMoves,
	forcedMoves: (report: SimulationReport) => report.forcedMoves,
	postRefusalMoves: (report: SimulationReport) => report.postRefusalMoves,
	limitHits,
	payPerTokenShare: (report: SimulationReport) => report.payPerTokenShare,
	/** Of the world's short allowance: the five-hour one, or the fan-out's small one. */
	unusedAtReset: (report: SimulationReport, short: number) => report.members[short]?.unusedAtReset as number,
};

type Counter = keyof typeof COUNTERS;

function counterOf(name: WorldName, policy: PolicyName, counter: Counter): number[] {
	return reportsOf(name, policy).map((report) => COUNTERS[counter](report, WORLDS[name].short));
}

/**
 * Each row is the README row of the same world and policy, cell for cell: warm moves, of which forced, of which
 * post-refusal, limit hits, pay-per-token share and the short allowance unused at a reset, each as least / median
 * / most over the 21 seeds.
 */
const BASELINE: Record<WorldName, Partial<Record<PolicyName, string>>> = {
	"steady, fixed": {
		"diversity-balanced":
			"62 / 70 / 76 | 16 / 21 / 21 | 7 / 11 / 16 | 7 / 11 / 21 | 18.2 / 18.9 / 19.8% | 19.5 / 20.3 / 21.2%",
		"diversity-balanced x1.2":
			"98 / 135 / 148 | 13 / 14 / 18 | 1 / 8 / 13 | 1 / 9 / 16 | 16.3 / 17.1 / 17.8% | 14.8 / 15.8 / 16.9%",
		"remaining-balanced":
			"322 / 332 / 354 | 12 / 15 / 18 | 3 / 8 / 14 | 5 / 9 / 17 | 16.9 / 17.6 / 18.3% | 24.5 / 25.1 / 25.4%",
		balanced: "128 / 141 / 150 | 12 / 14 / 19 | 2 / 8 / 12 | 2 / 10 / 16 | 15.3 / 16.3 / 17.0% | 13.6 / 14.2 / 15.0%",
		ordered: "60 / 60 / 60 | 30 / 30 / 30 | 11 / 16 / 23 | 12 / 19 / 24 | 9.1 / 10.6 / 11.2% | 1.4 / 2.0 / 2.4%",
	},
	"steady, rolling": {
		"diversity-balanced":
			"77 / 90 / 99 | 28 / 33 / 37 | 15 / 20 / 31 | 33 / 51 / 70 | 21.8 / 23.1 / 24.1% | 42.0 / 42.4 / 42.7%",
		"diversity-balanced x1.2":
			"167 / 190 / 216 | 46 / 59 / 71 | 22 / 39 / 53 | 77 / 96 / 133 | 19.9 / 21.1 / 22.3% | 37.8 / 38.6 / 39.6%",
		"remaining-balanced":
			"732 / 796 / 848 | 105 / 128 / 150 | 67 / 99 / 110 | 268 / 294 / 335 | 8.7 / 9.6 / 10.7% | 27.5 / 28.0 / 28.6%",
		balanced:
			"175 / 197 / 228 | 48 / 59 / 71 | 30 / 41 / 54 | 80 / 101 / 140 | 19.4 / 20.9 / 21.6% | 37.7 / 38.7 / 39.3%",
		ordered: "94 / 106 / 148 | 50 / 55 / 77 | 26 / 33 / 43 | 97 / 130 / 156 | 9.7 / 11.2 / 12.1% | 3.0 / 3.6 / 3.8%",
	},
	"steady, rolling, warmth from the last answer alone": {
		"diversity-balanced":
			"53 / 68 / 73 | 9 / 17 / 21 | 0 / 0 / 0 | 35 / 60 / 76 | 21.6 / 22.6 / 24.0% | 42.0 / 42.4 / 42.6%",
		"diversity-balanced x1.2":
			"125 / 149 / 171 | 13 / 27 / 39 | 0 / 0 / 0 | 81 / 109 / 151 | 19.3 / 20.8 / 22.2% | 37.8 / 38.6 / 40.7%",
	},
	"staggered readings, rolling": {
		"diversity-balanced":
			"79 / 88 / 98 | 30 / 32 / 39 | 13 / 19 / 31 | 33 / 45 / 73 | 22.1 / 23.2 / 24.0% | 41.8 / 42.4 / 42.6%",
		"diversity-balanced x1.2":
			"175 / 189 / 232 | 49 / 57 / 77 | 29 / 39 / 50 | 64 / 102 / 176 | 18.4 / 20.8 / 22.8% | 38.1 / 38.6 / 40.6%",
		"remaining-balanced":
			"710 / 842 / 988 | 111 / 129 / 166 | 62 / 94 / 111 | 268 / 288 / 334 | 8.5 / 9.8 / 11.3% | 27.4 / 28.0 / 28.7%",
		balanced:
			"177 / 201 / 230 | 49 / 57 / 70 | 29 / 37 / 47 | 64 / 109 / 168 | 19.5 / 20.6 / 22.8% | 37.8 / 38.8 / 40.1%",
		ordered: "88 / 106 / 148 | 46 / 56 / 77 | 25 / 34 / 41 | 99 / 125 / 163 | 9.7 / 11.1 / 11.8% | 3.0 / 3.6 / 3.8%",
	},
	"idle gaps, fixed": {
		"diversity-balanced":
			"14 / 18 / 28 | 3 / 6 / 11 | 1 / 4 / 7 | 4 / 10 / 20 | 12.2 / 14.0 / 15.4% | 16.3 / 18.7 / 21.3%",
		"diversity-balanced x1.2":
			"33 / 47 / 57 | 4 / 6 / 14 | 0 / 4 / 9 | 3 / 10 / 19 | 11.6 / 13.2 / 14.9% | 14.9 / 17.4 / 20.3%",
		"remaining-balanced":
			"144 / 168 / 181 | 4 / 6 / 10 | 1 / 3 / 7 | 4 / 9 / 21 | 11.6 / 13.7 / 15.2% | 25.4 / 26.8 / 28.6%",
		balanced: "42 / 57 / 68 | 4 / 6 / 10 | 1 / 4 / 7 | 3 / 11 / 19 | 11.3 / 12.8 / 14.5% | 13.9 / 16.8 / 19.0%",
		ordered: "18 / 26 / 35 | 7 / 12 / 17 | 3 / 8 / 15 | 9 / 22 / 36 | 4.5 / 6.5 / 8.0% | 1.4 / 2.9 / 4.3%",
	},
	"idle gaps, rolling": {
		"diversity-balanced":
			"57 / 81 / 106 | 26 / 41 / 57 | 9 / 21 / 32 | 63 / 124 / 201 | 11.0 / 15.8 / 18.7% | 40.9 / 42.5 / 44.1%",
		"diversity-balanced x1.2":
			"82 / 113 / 147 | 22 / 41 / 66 | 8 / 22 / 41 | 73 / 139 / 203 | 12.2 / 15.2 / 18.9% | 39.0 / 41.2 / 43.3%",
		"remaining-balanced":
			"285 / 352 / 398 | 37 / 54 / 67 | 26 / 38 / 48 | 156 / 199 / 231 | 6.7 / 8.0 / 11.6% | 28.8 / 30.7 / 33.0%",
		balanced: "81 / 102 / 175 | 20 / 27 / 46 | 8 / 15 / 28 | 51 / 89 / 155 | 13.4 / 16.7 / 20.2% | 38.9 / 42.2 / 43.5%",
		ordered: "80 / 126 / 188 | 43 / 69 / 103 | 28 / 44 / 73 | 194 / 248 / 322 | 1.4 / 5.5 / 7.5% | 5.2 / 6.0 / 6.5%",
	},
	"cold, fixed": {
		"diversity-balanced": "0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 5 / 9 / 17 | 17.2 / 18.1 / 18.8% | 17.1 / 17.7 / 18.6%",
		"diversity-balanced x1.2":
			"0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 4 / 9 / 16 | 16.1 / 17.0 / 17.6% | 14.6 / 15.3 / 16.4%",
		"remaining-balanced": "0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 5 / 9 / 17 | 16.9 / 17.6 / 18.3% | 24.5 / 25.1 / 25.4%",
		balanced: "0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 2 / 9 / 16 | 15.5 / 16.3 / 17.1% | 13.2 / 14.2 / 14.9%",
		ordered: "0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 12 / 19 / 24 | 9.1 / 10.6 / 11.2% | 1.4 / 2.0 / 2.4%",
	},
	"cold, rolling": {
		"diversity-balanced":
			"0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 210 / 237 / 307 | 14.3 / 17.1 / 18.5% | 39.4 / 39.6 / 40.4%",
		"diversity-balanced x1.2":
			"0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 193 / 259 / 306 | 14.8 / 16.2 / 17.9% | 38.2 / 39.1 / 40.0%",
		"remaining-balanced":
			"0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 268 / 294 / 335 | 8.7 / 9.6 / 10.7% | 27.5 / 28.0 / 28.6%",
		balanced: "0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 83 / 143 / 171 | 19.0 / 19.9 / 21.4% | 37.7 / 38.8 / 39.2%",
		ordered: "0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 97 / 130 / 156 | 9.7 / 11.2 / 12.1% | 3.0 / 3.6 / 3.8%",
	},
	"repeated fan-out": {
		"diversity-balanced": "0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 95 / 117 / 133 | 13.3 / 13.7 / 15.7% | 0.0 / 0.6 / 1.7%",
		"diversity-balanced x1.2":
			"0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 132 / 154 / 168 | 9.1 / 11.6 / 13.5% | 0.0 / 0.0 / 0.0%",
		"remaining-balanced": "0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 155 / 171 / 195 | 7.0 / 11.3 / 12.0% | 5.6 / 5.6 / 5.6%",
		balanced: "0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 179 / 191 / 229 | 4.7 / 9.6 / 10.0% | 0.0 / 0.0 / 0.0%",
		ordered: "0 / 0 / 0 | 0 / 0 / 0 | 0 / 0 / 0 | 70 / 81 / 91 | 21.6 / 22.0 / 22.5% | 61.1 / 61.1 / 72.2%",
	},
};

describe.each(Object.entries(BASELINE))("baseline over 21 seeds: %s", (world, rows) => {
	const name = world as WorldName;
	it.each(Object.entries(rows) as [PolicyName, string][])("%s", (policy, row) => {
		const cells = (Object.keys(COUNTERS) as Counter[]).map((counter) =>
			rangeOf(counterOf(name, policy, counter), counter === "payPerTokenShare" || counter === "unusedAtReset"),
		);
		expect(cells.join(" | ")).toBe(row);
		expect(reportsOf(name, policy).every((report) => report.stalled === 0)).toBe(true);
	});
});

describe("what each world asks of the rule", () => {
	// Prompts routed, and those of them that were warm, under the default `diversity-balanced`.
	it.each<[WorldName, prompts: string, warmPrompts: string]>([
		["steady, fixed", "2880 / 2880 / 2880", "2877 / 2877 / 2877"],
		["steady, rolling", "2880 / 2880 / 2880", "2877 / 2877 / 2877"],
		["steady, rolling, warmth from the last answer alone", "2880 / 2880 / 2880", "2801 / 2817 / 2842"],
		["staggered readings, rolling", "2880 / 2880 / 2880", "2877 / 2877 / 2877"],
		["idle gaps, fixed", "2487 / 2564 / 2648", "1830 / 1920 / 2021"],
		["idle gaps, rolling", "2487 / 2564 / 2648", "1797 / 1897 / 2008"],
		["cold, fixed", "2880 / 2880 / 2880", "0 / 0 / 0"],
		["cold, rolling", "2880 / 2880 / 2880", "0 / 0 / 0"],
		["repeated fan-out", "1440 / 1440 / 1440", "0 / 0 / 0"],
	])("%s", (name, prompts, warmPrompts) => {
		const reports = reportsOf(name, "diversity-balanced");
		expect(rangeOf(reports.map((report) => WORLDS[name].world.turns - report.idle))).toBe(prompts);
		expect(rangeOf(reports.map((report) => report.warmPrompts))).toBe(warmPrompts);
	});
});

/**
 * One counter under one rule against another, seed by seed, as the README prints it: in how many of the 21 seeds
 * the first rule's figure is the higher and the lower one, then `apart` when the two ranges over the seeds share no
 * value and `overlap` when they do.
 */
function compare(first: readonly number[], second: readonly number[]): string {
	const differences = first.map((value, seed) => value - (second[seed] as number));
	const higher = differences.filter((difference) => difference > 0).length;
	const lower = differences.filter((difference) => difference < 0).length;
	if (higher + lower === 0) return "equal in all";
	const apart = Math.max(...first) < Math.min(...second) || Math.min(...first) > Math.max(...second);
	const seeds = [higher ? `higher in ${higher}` : "", lower ? `lower in ${lower}` : ""].filter(Boolean);
	return `${seeds.join(", ")}, ${apart ? "apart" : "overlap"}`;
}

describe("factor 2 against factor 1.2 under `diversity-balanced`", () => {
	// Factor 2's warm moves, limit hits, pay-per-token share and unused short allowance against factor 1.2's.
	it.each<[WorldName, string]>([
		[
			"steady, fixed",
			"lower in 21, apart | higher in 17, lower in 2, overlap | higher in 21, apart | higher in 21, apart",
		],
		["steady, rolling", "lower in 21, apart | lower in 21, apart | higher in 21, overlap | higher in 21, apart"],
		[
			"staggered readings, rolling",
			"lower in 21, apart | lower in 21, overlap | higher in 21, overlap | higher in 21, apart",
		],
		[
			"idle gaps, fixed",
			"lower in 21, apart | higher in 10, lower in 9, overlap | higher in 20, lower in 1, overlap | higher in 21, overlap",
		],
		[
			"idle gaps, rolling",
			"lower in 21, overlap | higher in 10, lower in 11, overlap | higher in 11, lower in 10, overlap | higher in 21, overlap",
		],
		["cold, fixed", "equal in all | higher in 12, lower in 8, overlap | higher in 21, overlap | higher in 21, apart"],
		[
			"cold, rolling",
			"equal in all | higher in 5, lower in 16, overlap | higher in 17, lower in 4, overlap | higher in 18, lower in 3, overlap",
		],
		["repeated fan-out", "equal in all | lower in 21, overlap | higher in 21, overlap | higher in 13, overlap"],
	])("%s", (name, row) => {
		const cells = (["warmMoves", "limitHits", "payPerTokenShare", "unusedAtReset"] as const).map((counter) =>
			compare(counterOf(name, "diversity-balanced", counter), counterOf(name, "diversity-balanced x1.2", counter)),
		);
		expect(cells.join(" | ")).toBe(row);
	});
});

describe("warmth from the last answer alone against warmth a refused turn carries on", () => {
	// Limit hits with the rolling allowance, the regression #1879 fixed: the last answer alone refuses more.
	it.each<[PolicyName, string]>([
		["diversity-balanced", "higher in 20, lower in 1, overlap"],
		["diversity-balanced x1.2", "higher in 18, lower in 2, overlap"],
	])("%s", (policy, limitHitsAgainst) => {
		const alone = counterOf("steady, rolling, warmth from the last answer alone", policy, "limitHits");
		expect(compare(alone, counterOf("steady, rolling", policy, "limitHits"))).toBe(limitHitsAgainst);
	});

	it("refuses as many turns either way in the world with the fixed allowance", () => {
		const fixed = { ...WORLD, answerOnlyWarmth: true } as const;
		for (const policy of ["diversity-balanced", "diversity-balanced x1.2"] as const) {
			const spec = { ...POLICIES, ...FACTORS }[policy];
			const alone = Array.from({ length: SEEDS }, (_, seed) => simulate(spec, { ...fixed, seed: fixed.seed + seed }));
			expect(rangeOf(alone.map(limitHits))).toBe(rangeOf(counterOf("steady, fixed", policy, "limitHits")));
		}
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
	const answered = (spec: PolicySpec, world = fanOut) =>
		simulate(spec, world).members.map((member) => member.dispatches);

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

	it("refuses the share of a member too small for it, which only the wider band sends", () => {
		// The third member has the same 50% left, of 20 units: the share is by percentage, not by what is there.
		const small = { ...allowance, capacity: 20, used: 10 };
		const world = {
			...fanOut,
			members: fanOut.members.map((member, index) => (index === 2 ? { ...member, allowance: small } : member)),
		};
		const refused = (spec: PolicySpec) => simulate(spec, world).members.map((member) => member.limitHits);
		// Factor 2 routes 25 of the 120 to it: ten are answered and fifteen refused.
		expect(answered(POLICIES["diversity-balanced"], world)).toEqual([50, 45, 10, 0]);
		expect(refused(POLICIES["diversity-balanced"])).toEqual([0, 0, 15, 0]);
		// Factor 1.2 keeps it outside the band and refuses nothing.
		expect(answered(FACTORS["diversity-balanced x1.2"], world)).toEqual([63, 57, 0, 0]);
		expect(refused(FACTORS["diversity-balanced x1.2"])).toEqual([0, 0, 0, 0]);
	});
});

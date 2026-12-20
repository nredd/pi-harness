/**
 * The hidden-limit provider and today's baseline against it (#1873): an unmeasured subscription is refused once in
 * every period, because nothing about the limit outlives the cooldown. #1877 lowers that number; nothing here
 * asserts learning.
 */
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { describe, expect, it } from "vitest";
import { parseAllowanceExhaustion } from "../src/failure.ts";
import { HIDDEN, HiddenLimit, type HiddenLimitOptions, hiddenLimitRouter, PAID } from "./fixtures/hidden-limit.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PERIOD = 5 * HOUR;
/** One fresh prompt every ten minutes: thirty per period. */
const CADENCE = 10 * MINUTE;
const TURNS_PER_PERIOD = PERIOD / CADENCE;

/** The refusal of a limit that is known to be full. */
function refused(limit: HiddenLimit, cost?: number): { refusal: string; resetAt: number } {
	const admission = limit.admit(cost);
	if (admission.ok) throw new Error("expected a refusal");
	return { refusal: admission.refusal, resetAt: admission.resetAt };
}

describe("HiddenLimit", () => {
	const start = Date.parse("2030-01-01T00:00:00Z");
	const make = (options: Partial<HiddenLimitOptions> = {}) => {
		const clock = new FakeClock(start);
		const limit = new HiddenLimit({
			unit: "requests",
			limit: 2,
			window: "fixed",
			periodMs: PERIOD,
			now: clock.now,
			...options,
		});
		return { clock, limit };
	};

	it("resets a fixed period whole, at the period's end", () => {
		const { clock, limit } = make();
		clock.advance(HOUR);
		expect([limit.admit(), limit.admit()]).toEqual([{ ok: true }, { ok: true }]);
		clock.advance(HOUR);
		expect(refused(limit)).toEqual({ refusal: "429: 5-hour quota exceeded, resets in 3h", resetAt: start + PERIOD });
		clock.advance(3 * HOUR - 1);
		expect(limit.admit().ok).toBe(false);
		clock.advance(1);
		expect([limit.admit().ok, limit.admit().ok, limit.admit().ok]).toEqual([true, true, false]);
	});

	it("frees a rolling period one aged-out request at a time", () => {
		const { clock, limit } = make({ window: "rolling" });
		clock.advance(HOUR);
		limit.admit();
		clock.advance(30 * MINUTE);
		limit.admit();
		clock.advance(MINUTE);
		expect(refused(limit)).toEqual({
			refusal: "429: 5-hour quota exceeded, resets in 4h 29m",
			resetAt: start + HOUR + PERIOD,
		});
		clock.advance(4 * HOUR + 29 * MINUTE);
		expect([limit.admit().ok, limit.admit().ok]).toEqual([true, false]);
	});

	it("counts tokens, refusing at or over the limit and letting the request before overshoot", () => {
		const { clock, limit } = make({ unit: "tokens", limit: 1_000, window: "rolling" });
		expect(limit.admit(600)).toEqual({ ok: true });
		clock.advance(MINUTE);
		expect(limit.admit(600)).toEqual({ ok: true });
		// 1,200 used: the first request ageing out leaves 600, under the limit again.
		expect(refused(limit, 1).resetAt).toBe(start + PERIOD);
		// A lowered limit needs the second gone too.
		limit.setLimit(500);
		expect(refused(limit, 1).resetAt).toBe(start + MINUTE + PERIOD);
		limit.setLimit(2_000);
		expect(limit.admit(1)).toEqual({ ok: true });
	});

	it.each([
		[HOUR, "1-hour quota exceeded, resets in 31m", 31 * MINUTE],
		[24 * HOUR, "daily quota exceeded, resets in 23h 31m", 23 * HOUR + 31 * MINUTE],
		[168 * HOUR, "weekly quota exceeded, resets in 167h 31m", 167 * HOUR + 31 * MINUTE],
		[720 * HOUR, "monthly quota exceeded, resets in 719h 31m", 719 * HOUR + 31 * MINUTE],
	])("words a %d ms period so the router's parser reads the refusal and its reset", (periodMs, body, wait) => {
		const { clock, limit } = make({ limit: 1, periodMs });
		limit.admit();
		// Half a minute short of the half hour: the stated wait rounds up, never down.
		clock.advance(29 * MINUTE + 30_000);
		const { refusal, resetAt } = refused(limit);
		expect(refusal).toBe(`429: ${body}`);
		expect(resetAt).toBe(start + periodMs);
		expect(parseAllowanceExhaustion(refusal, clock.now())).toEqual({ resetAt: clock.now() + wait });
		expect(clock.now() + wait - resetAt).toBe(30_000);
	});

	it("rejects a period it cannot name and a limit that admits nothing", () => {
		expect(() => make({ periodMs: 90 * MINUTE })).toThrow("whole number of hours");
		expect(() => make({ periodMs: 0 })).toThrow("whole number of hours");
		expect(() => make({ limit: 0 })).toThrow("positive and finite");
		expect(() => make().limit.setLimit(Number.POSITIVE_INFINITY)).toThrow("positive and finite");
	});
});

describe("an unmeasured subscription behind a hidden limit", () => {
	/** Run whole periods of fresh prompts and count, per period, the refusals and what the subscription answered. */
	async function run(
		h: Awaited<ReturnType<typeof hiddenLimitRouter>>,
		periods: number,
		tokens: number,
	): Promise<{ refusals: number[]; answered: number[] }> {
		const refusals: number[] = [];
		const answered: number[] = [];
		for (let period = 0; period < periods; period++) {
			let refusedHere = 0;
			let answeredHere = 0;
			for (let turn = 0; turn < TURNS_PER_PERIOD; turn++) {
				const { provider, refused: wasRefused } = await h.turn(tokens);
				// Only the hidden limit refuses, and the paid key takes over while it does.
				if (wasRefused) expect(provider).toBe(HIDDEN.provider);
				if (wasRefused) refusedHere++;
				else if (provider === HIDDEN.provider) answeredHere++;
				else expect(provider).toBe(PAID.provider);
				h.clock.advance(CADENCE);
			}
			refusals.push(refusedHere);
			answered.push(answeredHere);
		}
		return { refusals, answered };
	}

	/** Requests and billable tokens the ledger holds for the subscription. */
	function ledgered(h: Awaited<ReturnType<typeof hiddenLimitRouter>>): { requests: number; tokens: number } {
		const buckets = h.saved()?.groups[HIDDEN.provider]?.buckets ?? [];
		return {
			requests: buckets.reduce((sum, bucket) => sum + bucket.r, 0),
			tokens: buckets.reduce((sum, bucket) => sum + bucket.k, 0),
		};
	}

	it.each([
		// Twelve requests, then the thirteenth is refused.
		{ unit: "requests", window: "fixed", limit: 12, perPeriod: 12 },
		{ unit: "requests", window: "rolling", limit: 12, perPeriod: 12 },
		// 1,100 tokens a prompt: the eleventh overshoots 12,000 and the twelfth is refused.
		{ unit: "tokens", window: "fixed", limit: 12_000, perPeriod: 11 },
		{ unit: "tokens", window: "rolling", limit: 12_000, perPeriod: 11 },
	] as const)("is refused once in every period today: $unit, $window", async ({ unit, window, limit, perPeriod }) => {
		const h = await hiddenLimitRouter({ unit, window, limit, periodMs: PERIOD });
		const periods = 4;
		const { refusals, answered } = await run(h, periods, 1_100);
		// The baseline #1877 lowers: every period walks into the same limit again.
		expect(refusals).toEqual([1, 1, 1, 1]);
		expect(answered).toEqual(Array(periods).fill(perPeriod));
		// Exactly what the provider admitted reached the ledger, and no refused request did.
		expect(ledgered(h)).toEqual({ requests: periods * perPeriod, tokens: periods * perPeriod * 1_100 });
	});

	it("is refused once in every period after the limit drops mid-run", async () => {
		const h = await hiddenLimitRouter({ unit: "requests", window: "fixed", limit: 12, periodMs: PERIOD });
		const before = await run(h, 2, 1_100);
		h.hidden.setLimit(5);
		const after = await run(h, 2, 1_100);
		expect([before.refusals, after.refusals]).toEqual([
			[1, 1],
			[1, 1],
		]);
		expect([before.answered, after.answered]).toEqual([
			[12, 12],
			[5, 5],
		]);
	});
});

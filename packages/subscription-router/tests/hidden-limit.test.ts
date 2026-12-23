/**
 * The hidden-limit provider (#1873) and what the router learns from it (#1877): an unmeasured subscription is
 * refused once, and the usage it had sent by then is its limit from there on.
 *
 * Assumed, and untested against any real provider: only the refusal wording `parseAllowanceExhaustion` already
 * matches is recognised (the synthetic `429: <period> quota exceeded, resets in <wait>` here); a refusal arrives at
 * request start, so the refused request adds no usage; a fixed reset that falls inside a ledger minute is learned
 * low (never above the real limit) and a learned period is otherwise read as rolling; and with requests in flight together the overshoot is at most the in-flight count.
 */
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it, vi } from "vitest";
import { formatQuotaRow, parseUsageReply } from "../../../packages/preset/src/footer-quota.ts";
import { parseAllowanceExhaustion } from "../src/failure.ts";
import {
	HIDDEN,
	HiddenLimit,
	type HiddenLimitOptions,
	hiddenLimitPeer,
	hiddenLimitRouter,
	MEASURED,
	PAID,
	usageReply,
} from "./fixtures/hidden-limit.ts";
import { ledgerHeadroom } from "./fixtures/measured.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PERIOD = 5 * HOUR;
/** One fresh prompt every ten minutes: thirty per period. */
const CADENCE = 10 * MINUTE;
const TURNS_PER_PERIOD = PERIOD / CADENCE;
const DAY = 24 * HOUR;
type Harness = Awaited<ReturnType<typeof hiddenLimitRouter>>;

/** The preset footer's quota row for the router's usage reply, uncoloured. */
async function footerOf(h: Harness): Promise<string> {
	const state = parseUsageReply({ success: true, data: await h.usageReply() }, h.clock.now());
	if (!state) throw new Error("the footer did not read the usage reply");
	return formatQuotaRow(state, "full", (_color, text) => text, { now: h.clock.now(), timeZone: "UTC" });
}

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
		expect(parseAllowanceExhaustion(refusal, clock.now())).toEqual({ resetAt: clock.now() + wait, periodMs });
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
	async function run(h: Harness, periods: number, tokens: number): Promise<{ refusals: number[]; answered: number[] }> {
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
	function ledgered(h: Harness): { requests: number; tokens: number } {
		const buckets = h.saved()?.groups[HIDDEN.provider]?.buckets ?? [];
		return {
			requests: buckets.reduce((sum, bucket) => sum + bucket.r, 0),
			tokens: buckets.reduce((sum, bucket) => sum + bucket.k, 0),
		};
	}

	/** The subscription's learned levels, without the time they were learned. */
	function levels(h: Harness): { periodMs: number; requests: number; tokens: number }[] {
		return (h.saved()?.groups[HIDDEN.provider]?.levels ?? []).map(({ at: _at, ...level }) => level);
	}

	/** The `/router status` line of `provider`, without its name. */
	async function statusOf(h: Harness, provider: string): Promise<string | undefined> {
		return (await h.status()).find((line) => line.startsWith(`${provider}: `))?.slice(provider.length + 2);
	}

	it.each([
		// Twelve requests, then the thirteenth is refused: eleven had been sent before the last one admitted.
		{ unit: "requests", window: "fixed", limit: 12, first: 12, later: 11, level: { requests: 11, tokens: 12_100 } },
		{ unit: "requests", window: "rolling", limit: 12, first: 12, later: 11, level: { requests: 11, tokens: 12_100 } },
		// 1,100 tokens a prompt: the eleventh overshoots 12,000 and the twelfth is refused.
		{ unit: "tokens", window: "fixed", limit: 12_000, first: 11, later: 10, level: { requests: 10, tokens: 11_000 } },
		{ unit: "tokens", window: "rolling", limit: 12_000, first: 11, later: 10, level: { requests: 10, tokens: 11_000 } },
	] as const)("is refused once, then never while the level stands: $unit, $window", async (row) => {
		const { unit, window, limit, first, later, level } = row;
		const h = await hiddenLimitRouter({ unit, window, limit, periodMs: PERIOD });
		const periods = 4;
		const { refusals, answered } = await run(h, periods, 1_100);
		// Before #1877 every period walked into the limit again: [1, 1, 1, 1].
		expect(refusals).toEqual([1, 0, 0, 0]);
		// The price of the stricter rolling reading and of the request the level leaves out: one a period.
		expect(answered).toEqual([first, later, later, later]);
		expect(levels(h)).toEqual([{ periodMs: PERIOD, ...level }]);
		// Exactly what the provider admitted reached the ledger, and no refused request did.
		const admitted = first + (periods - 1) * later;
		expect(ledgered(h)).toEqual({ requests: admitted, tokens: admitted * 1_100 });
	});

	/**
	 * A fixed reset that falls inside a ledger minute, thirty seconds in: the three requests of the old period and
	 * the first of the new one share one bucket, so the bucket cannot say which side of the reset its usage is on.
	 * Counting it measured five against a limit of three, a level the provider refuses under.
	 */
	it.each([
		// The refusal comes four minutes on. Only the two requests in later minutes are known to be this period's.
		{
			name: "minutes after it",
			after: [30, 165, 225],
			refusedAt: 285,
			first: [{ requests: 1, tokens: 100 }],
			total: 1,
		},
		// The refusal comes in the same minute: nothing is known to be this period's, so nothing is learned from
		// it, and the next period's refusal is the one that teaches.
		{ name: "in the same minute", after: [30, 35, 40], refusedAt: 45, first: [], total: 2 },
	])("never learns above the limit from a fixed reset inside a ledger minute: refused $name", async (row) => {
		const LIMIT = 3;
		const SECOND = 1_000;
		const start = Date.parse("2030-01-01T00:00:00Z");
		const h = await hiddenLimitRouter({
			unit: "requests",
			window: "fixed",
			limit: LIMIT,
			periodMs: PERIOD,
			startsAt: start + 30 * SECOND,
		});
		const at = async (seconds: number) => {
			h.clock.advance(start + seconds * SECOND - h.clock.now());
			return h.turn(100);
		};
		// Three in the period that ends at 00:00:30, three in the one that starts there, and the refusal.
		for (const seconds of [0, 5, 10, ...row.after])
			expect(await at(seconds)).toEqual({ provider: HIDDEN.provider, refused: false });
		expect(await at(row.refusedAt)).toEqual({ provider: HIDDEN.provider, refused: true });
		expect(levels(h)).toEqual(row.first.map((level) => ({ periodMs: PERIOD, ...level })));

		// Four more periods of a prompt every ten minutes: the level never exceeds what the provider admits from.
		h.clock.advance(start + CADENCE - h.clock.now());
		let refusals = 1;
		for (let turn = 0; turn < 4 * TURNS_PER_PERIOD; turn++) {
			if ((await h.turn(100)).refused) refusals++;
			for (const level of levels(h)) expect(level.requests).toBeLessThan(LIMIT);
			h.clock.advance(CADENCE);
		}
		expect(refusals).toBe(row.total);
		expect(levels(h)).toHaveLength(1);
	});

	/**
	 * What a level costs when the work changes size. The limit is 12,000 tokens a day and never a request count. Day
	 * one sends 1,100-token prompts until the refusal; day three sends thirty 100-token prompts, 3,000 tokens in all.
	 * A refusal that does not say what ran out is learned in both units, so the ten requests of day one stand as a
	 * request limit too and the small prompts stop there. One that names tokens is learned in tokens alone.
	 */
	it.each([
		{
			wording: "names no unit",
			namesUnit: false,
			level: { requests: 10, tokens: 11_000 },
			status: "~100% of 24h (learned 1 Jan)",
			answered: 10,
			paid: 20,
			left: 11_000,
		},
		{
			wording: "names tokens",
			namesUnit: true,
			level: { requests: 0, tokens: 11_000 },
			status: "~27% of 24h (learned 1 Jan)",
			answered: 30,
			paid: 0,
			left: 9_000,
		},
	])("learns both units from a refusal that $wording, and pays for it in small prompts", async (row) => {
		const LIMIT = 12_000;
		const h = await hiddenLimitRouter({
			unit: "tokens",
			window: "fixed",
			limit: LIMIT,
			periodMs: DAY,
			namesUnit: row.namesUnit,
		});
		const prompts = async (count: number, tokens: number) => {
			const served = { answered: 0, paid: 0, refused: 0 };
			for (let turn = 0; turn < count; turn++) {
				const { provider, refused: wasRefused } = await h.turn(tokens);
				if (wasRefused) served.refused++;
				else if (provider === HIDDEN.provider) served.answered++;
				else served.paid++;
				h.clock.advance(DAY / count);
			}
			return served;
		};
		// Eleven answered (the eleventh overshoots), the twelfth refused, the rest of the day on the paid key.
		expect(await prompts(30, 1_100)).toEqual({ answered: 11, paid: 18, refused: 1 });
		expect(levels(h)).toEqual([{ periodMs: DAY, ...row.level }]);

		// A day later everything has aged out on both sides. The same number of prompts, a tenth of the size.
		h.clock.advance(DAY);
		expect(h.hidden.left()).toBe(LIMIT);
		expect(await prompts(30, 100)).toEqual({ answered: row.answered, paid: row.paid, refused: 0 });
		h.clock.advance(-1);
		expect(await statusOf(h, HIDDEN.provider)).toBe(row.status);
		// What the provider would still have admitted that day.
		expect(h.hidden.left()).toBe(row.left);
		expect(levels(h)).toEqual([{ periodMs: DAY, ...row.level }]);
	});

	it("is refused once more after the limit drops mid-run, then never", async () => {
		const h = await hiddenLimitRouter({ unit: "requests", window: "fixed", limit: 12, periodMs: PERIOD });
		const before = await run(h, 2, 1_100);
		h.hidden.setLimit(5);
		const after = await run(h, 3, 1_100);
		// Before #1877: [1, 1] and [1, 1, 1].
		expect([before.refusals, after.refusals]).toEqual([
			[1, 0],
			[1, 0, 0],
		]);
		expect([before.answered, after.answered]).toEqual([
			[12, 11],
			[5, 4, 4],
		]);
		// The refusal below the stored level replaced it.
		expect(levels(h)).toEqual([{ periodMs: PERIOD, requests: 4, tokens: 4_400 }]);
	});

	it("shows no window, percentage or limit before the first refusal, in status, explain and the usage reply", async () => {
		const h = await hiddenLimitRouter({ unit: "requests", window: "rolling", limit: 51, periodMs: DAY });
		expect(await statusOf(h, HIDDEN.provider)).toBe("limit not observed; 0 requests, 0 tokens in 30d");
		await h.turn(1_000);
		await h.turn(1_000);
		await h.answered(1_198_000);
		const status = await h.status();
		expect(status.slice(0, 4)).toEqual([
			"provider-a: limit not observed; 3 requests, 1.2M tokens in 30d",
			"router/hidden (balanced) -> provider-a/model-x",
			"  provider-a/model-x: fallback: usage missing",
			"  provider-b/model-x: fallback: usage missing",
		]);
		// Nothing else in status carries a figure for it: no percentage, no score, no window.
		const mentions = status.slice(1).filter((line) => line.includes(HIDDEN.provider));
		expect(mentions.join("\n").replaceAll(/^\S+Z router\/hidden /gm, "")).not.toMatch(/\d|%|score|limiting/);
		// The pay-per-token key behind it never learns and has no line.
		expect(await statusOf(h, PAID.provider)).toBeUndefined();
		const [row] = (await h.explain()).members;
		expect(row).toMatchObject({
			model: "provider-a/model-x",
			eligible: true,
			snapshot: { status: "missing" },
			windows: [],
			legacyScore: { kind: "fallback", reason: "usage missing" },
		});
		expect(await h.usageReply()).toEqual({ version: 2, snapshots: [], views: [] });
		expect(await footerOf(h)).toBe("");
		expect(h.saved()?.groups[HIDDEN.provider]).toEqual({
			buckets: [expect.objectContaining({ r: 3, k: 1_200_000 })],
			last: { requests: 1, tokens: 1_198_000 },
		});
	});

	it("ranks and blocks on the learned window, and says when it was learned", async () => {
		const h = await hiddenLimitRouter({ unit: "requests", window: "rolling", limit: 51, periodMs: DAY });
		const turns = async (count: number): Promise<number> => {
			let refusals = 0;
			for (let turn = 0; turn < count; turn++) {
				if ((await h.turn(1_000)).refused) refusals++;
				h.clock.advance(MINUTE);
			}
			return refusals;
		};
		// Fifty-one answered, the fifty-second refused: fifty had been sent before the last one admitted.
		expect(await turns(52)).toBe(1);
		expect(levels(h)).toEqual([{ periodMs: DAY, requests: 50, tokens: 50_000 }]);
		expect(await statusOf(h, HIDDEN.provider)).toBe("~100% of 24h (learned 1 Jan)");
		expect((await h.status()).slice(0, 6)).toEqual([
			"provider-a: ~100% of 24h (learned 1 Jan)",
			"active cooldowns:",
			"  provider-a: until 2030-01-02T00:00:00Z",
			"router/hidden (balanced) -> provider-b/model-x",
			"  provider-b/model-x: fallback: usage missing",
			"  provider-a/model-x: allowance exhausted",
		]);
		expect(await footerOf(h)).toBe("Quota left: provider-a day 0% (resets Jan 2 00:00; span inferred)");

		// A day and an hour later everything has aged out: the window is empty, and the level is still there.
		h.clock.advance(25 * HOUR);
		expect(await statusOf(h, HIDDEN.provider)).toBe("~0% of 24h (learned 1 Jan)");
		expect(await turns(31)).toBe(0);
		expect((await h.status()).slice(0, 4)).toEqual([
			"provider-a: ~62% of 24h (learned 1 Jan)",
			"router/hidden (balanced) -> provider-a/model-x",
			"  provider-a/model-x: ~score 0.380, limiting 24h (estimated)",
			"  provider-b/model-x: fallback: usage missing",
		]);
		const learnedAt = Date.parse("2030-01-01T00:51:00Z");
		const window = {
			name: "24h",
			kind: "rolling",
			durationMs: DAY,
			scope: "provider",
			usedPercent: 62,
			resetAt: Date.parse("2030-01-03T01:52:00Z"),
			spanSource: "inferred",
			basis: "inferred",
			learnedAt,
			quantity: { unit: "requests", used: 31, limit: 50, remaining: 19 },
		};
		const explained = await h.explain();
		expect(explained.chosen).toBe("provider-a/model-x");
		expect(explained.members[0]).toMatchObject({
			model: "provider-a/model-x",
			eligible: true,
			snapshot: { status: "available", ttlMs: 60_000 },
			windows: [{ name: "24h", scope: "provider", usedPercent: 62, remaining: 0.38, durationMs: DAY, active: true }],
			legacyScore: { kind: "measured", score: 0.38, window: "24h", basis: "inferred" },
		});
		expect(await h.usageReply()).toMatchObject({
			version: 2,
			views: [
				{
					provider: "provider-a",
					display: { full: "provider-a", compact: "provider-a" },
					snapshot: { windows: [window] },
				},
			],
		});

		expect(await footerOf(h)).toBe("Quota left: provider-a day 38% (resets Jan 3 01:52; span inferred)");

		// The next nineteen fill it; the router then stops sending, so the hidden limit never refuses again.
		expect(await turns(40)).toBe(0);
		expect(await statusOf(h, HIDDEN.provider)).toBe("~100% of 24h (learned 1 Jan)");
		expect((await h.status()).slice(1, 4)).toEqual([
			"router/hidden (balanced) -> provider-b/model-x",
			"  provider-b/model-x: fallback: usage missing",
			"  provider-a/model-x: 24h exhausted",
		]);
	});

	it("keeps the level when a success clears the clamp, and raises it only from a success above it", async () => {
		const h = await hiddenLimitRouter({ unit: "requests", window: "fixed", limit: 3, periodMs: PERIOD });
		for (let turn = 0; turn < 4; turn++) await h.turn(100);
		expect(h.saved()?.groups[HIDDEN.provider]).toMatchObject({
			clamp: { hasReset: true },
			levels: [{ periodMs: PERIOD, requests: 2, tokens: 200 }],
		});
		// A request that was in flight with the refused one answers: it started from the three already sent, above
		// the level, so it raises it, and it clears the clamp without touching the level otherwise.
		await h.answered(100);
		expect(h.saved()?.groups[HIDDEN.provider]?.clamp).toBeUndefined();
		expect(levels(h)).toEqual([{ periodMs: PERIOD, requests: 3, tokens: 300 }]);
		// A success never lowers a level, and after the reset it leaves it in place: this one started from nothing.
		h.clock.advance(PERIOD + MINUTE);
		await h.answered(100);
		expect(levels(h)).toEqual([{ periodMs: PERIOD, requests: 3, tokens: 300 }]);
	});

	it.each([
		["a per-minute limit", "429: rate limit exceeded, 100 requests per minute"],
		["a server error", "503: daily quota exceeded, resets in 6h"],
		["a model that is not on the plan", "429: limit: 0 requests per day, not available on the basic plan"],
	])("leaves the persisted state byte-identical on %s", async (_name, error) => {
		const h = await hiddenLimitRouter({ unit: "requests", window: "fixed", limit: 3, periodMs: PERIOD });
		for (let turn = 0; turn < 2; turn++) await h.turn(100);
		const before = JSON.stringify(h.saved());
		await h.failed(error);
		expect(JSON.stringify(h.saved())).toBe(before);
	});

	it("learns nothing from a wording that names no period length, and still clamps", async () => {
		const h = await hiddenLimitRouter({ unit: "requests", window: "fixed", limit: 3, periodMs: PERIOD });
		for (let turn = 0; turn < 3; turn++) await h.turn(100);
		await h.failed("429: session limit exceeded, resets in 45m");
		expect(h.saved()?.groups[HIDDEN.provider]).toMatchObject({ clamp: { hasReset: true } });
		expect(levels(h)).toEqual([]);
		expect(await statusOf(h, HIDDEN.provider)).toBe("limit not observed; 3 requests, 300 tokens in 30d");
	});

	/**
	 * Two refusals that overlap (requests in flight together) are held twice: by the ledger's clamp, which every
	 * process reads, and by this process's cooldown, which status and the route's verdict read. Both keep the later
	 * reset, so status never names an earlier time than the one the group is blocked until.
	 */
	it.each([
		["an earlier reset", "429: daily quota exceeded, resets in 1h"],
		["no reset", "429: daily quota exceeded"],
		["the same reset", "429: daily quota exceeded, resets in 6h"],
	])(
		"blocks until the later reset in status, the verdict and the ledger after a second refusal with %s",
		async (_name, second) => {
			const h = await hiddenLimitRouter({ unit: "requests", window: "fixed", limit: 3, periodMs: DAY });
			const until = h.clock.now() + 6 * HOUR;
			const held = async () => {
				const [member] = (await h.explain()).members as { filters: { name: string; result: object }[] }[];
				return {
					status: (await h.status()).filter((line) => line.startsWith("  provider-a: ")),
					verdicts: member?.filters.slice(1),
					clamp: h.saved()?.groups[HIDDEN.provider]?.clamp,
				};
			};
			const blocked = {
				status: ["  provider-a: until 2030-01-01T06:00:00Z"],
				verdicts: [
					{ name: "confirmed-quota", result: { outcome: "reject", reason: "allowance exhausted", recheckAt: until } },
					{ name: "cached-exhaustion", result: { outcome: "reject", reason: "allowance exhausted", recheckAt: until } },
				],
				clamp: { resetAt: until, hasReset: true },
			};
			await h.turn(100);
			await h.failed("429: daily quota exceeded, resets in 6h");
			expect(await held()).toEqual(blocked);
			await h.failed(second);
			expect(await held()).toEqual(blocked);
			// A later reset does move it, for all three alike.
			await h.failed("429: daily quota exceeded, resets in 9h");
			const later = until + 3 * HOUR;
			expect(await held()).toEqual({
				status: ["  provider-a: until 2030-01-01T09:00:00Z"],
				verdicts: blocked.verdicts.map((verdict) => ({ ...verdict, result: { ...verdict.result, recheckAt: later } })),
				clamp: { resetAt: later, hasReset: true },
			});
			// And one answer ends both.
			await h.answered(100);
			expect(await held()).toMatchObject({ status: [], verdicts: [{ result: { outcome: "pass" } }, {}] });
			expect(h.saved()?.groups[HIDDEN.provider]?.clamp).toBeUndefined();
		},
	);

	/**
	 * Two router processes on one ledger file and one hidden limit, the second one's clock ten minutes fast. Both
	 * route to the paid key after the first learns the level. The usage it counts ages out of the fast clock's day
	 * five minutes before the provider's period resets, and out of the slow one's five minutes after: the fast
	 * process re-checks early and is refused, and that one refusal blocks the slow process too. Counted at the
	 * provider, not at the ledger.
	 */
	it("costs one refusal between two processes whose clocks are ten minutes apart", async () => {
		const SKEW = 10 * MINUTE;
		const h = await hiddenLimitRouter({ unit: "requests", window: "fixed", limit: 3, periodMs: DAY });
		const fast = await hiddenLimitPeer(h, SKEW);
		const advance = (ms: number): void => {
			h.clock.advance(ms);
			fast.clock.advance(ms);
		};
		let refusals = 0;
		const turn = async (router: Harness) => {
			const outcome = await router.turn(100);
			if (outcome.refused) refusals++;
			return outcome.provider;
		};
		for (let admitted = 0; admitted < 3; admitted++) expect(await turn(h)).toBe(HIDDEN.provider);
		expect(await turn(h)).toBe(HIDDEN.provider);
		expect(refusals).toBe(1);
		// A present, full window in both processes, and both route to the paid key.
		for (const router of [h, fast]) {
			expect(await statusOf(router, HIDDEN.provider)).toBe("~100% of 24h (learned 1 Jan)");
			expect(await turn(router)).toBe(PAID.provider);
		}
		expect(refusals).toBe(1);

		// The provider's period ends in five minutes. The fast clock is past the day, the slow one is not.
		advance(DAY - SKEW / 2 - MINUTE);
		expect(await statusOf(h, HIDDEN.provider)).toBe("~100% of 24h (learned 1 Jan)");
		expect(await turn(h)).toBe(PAID.provider);
		expect(await turn(fast)).toBe(HIDDEN.provider);
		expect(refusals).toBe(2);
		// Its refusal blocks the slow process too, until the provider's reset it states.
		expect(await turn(h)).toBe(PAID.provider);
		expect(await turn(fast)).toBe(PAID.provider);
		expect(refusals).toBe(2);
		// The refusal's wait is read on the fast clock, so the block runs ten minutes past the reset: the safe side.
		advance(SKEW);
		expect(await turn(h)).toBe(PAID.provider);
		// After that both are admitted again, with no refusal of the slow process on the way.
		advance(SKEW);
		expect(await turn(h)).toBe(HIDDEN.provider);
		expect(await turn(fast)).toBe(HIDDEN.provider);
		expect(refusals).toBe(2);
	});

	it("learns nothing for a provider with declared windows: they stay the limit", async () => {
		const declared = {
			name: "5h",
			kind: "rolling",
			durationMinutes: 300,
			unit: "requests",
			scope: "provider",
			limits: 100,
		} as const;
		const h = await hiddenLimitRouter({ unit: "requests", window: "fixed", limit: 3, periodMs: PERIOD }, "balanced", {
			[HIDDEN.provider]: { windows: [declared] },
		});
		for (let turn = 0; turn < 4; turn++) await h.turn(100);
		const group = h.saved()?.groups[HIDDEN.provider];
		expect(group).toMatchObject({ clamp: { hasReset: true } });
		expect(group).not.toHaveProperty("levels");
		expect(group).not.toHaveProperty("last");
		expect(await statusOf(h, HIDDEN.provider)).toBeUndefined();
	});
});

/**
 * The re-check (#1878): a learned level blocks for the longer of seven days and its period after the refusal that
 * last confirmed it, then only ranks until the provider refuses again. One refused turn per span is the price.
 */
describe("a learned limit that is due for a re-check", () => {
	const WEEK = 7 * DAY;
	const START = Date.parse("2030-01-01T00:00:00Z");
	/** Whole days and the time of day since the start, e.g. `7d 08:40`. */
	const since = (at: number): string =>
		`${Math.floor((at - START) / DAY)}d ${new Date(at - START).toISOString().slice(11, 16)}`;

	/**
	 * One fresh prompt every `cadence` until the clock reaches `until`: when the hidden limit refused, and what the
	 * subscription answered in each day.
	 */
	async function runUntil(
		h: Harness,
		until: number,
		tokens = 1_000,
		cadence = CADENCE,
	): Promise<{ refusedAt: number[]; answered: number[] }> {
		const refusedAt: number[] = [];
		const answered: number[] = [];
		while (h.clock.now() < until) {
			const day = Math.floor((h.clock.now() - START) / DAY);
			answered[day] ??= 0;
			const { provider, refused: wasRefused } = await h.turn(tokens);
			if (wasRefused) refusedAt.push(h.clock.now());
			else if (provider === HIDDEN.provider) (answered[day] as number)++;
			h.clock.advance(cadence);
		}
		return { refusedAt, answered };
	}

	const levelOf = (h: Harness) => h.saved()?.groups[HIDDEN.provider]?.levels?.[0];
	const head = async (h: Harness): Promise<string[]> => (await h.status()).slice(0, 4);
	/** The learned window in the usage reply the footer polls. */
	async function replyWindow(h: Harness): Promise<Record<string, unknown> | undefined> {
		const reply = (await h.usageReply()) as { views: { snapshot: { windows: Record<string, unknown>[] } }[] };
		return reply.views[0]?.snapshot.windows[0];
	}

	/** Fifty a day behind the limit: fifty answered from midnight, the fifty-first refused at 08:20, level 49. */
	async function learned(strategy?: Parameters<typeof hiddenLimitRouter>[1]): Promise<Harness> {
		const h = await hiddenLimitRouter({ unit: "requests", window: "rolling", limit: 50, periodMs: DAY }, strategy);
		const { refusedAt } = await runUntil(h, START + DAY);
		expect(refusedAt.map(since)).toEqual(["0d 08:20"]);
		expect(levelOf(h)).toEqual({ periodMs: DAY, requests: 49, tokens: 49_000, at: START + 500 * MINUTE });
		return h;
	}
	const LEARNED_AT = START + 500 * MINUTE;

	it("blocks through the seventh day to the millisecond, then says it is re-checking and is tried", async () => {
		const h = await learned();
		// Seven days after the refusal, exactly: still inside the span.
		expect((await runUntil(h, LEARNED_AT + WEEK)).refusedAt).toEqual([]);
		expect(await head(h)).toEqual([
			"provider-a: ~100% of 24h (learned 1 Jan)",
			"router/hidden (balanced) -> provider-b/model-x",
			"  provider-b/model-x: fallback: usage missing",
			"  provider-a/model-x: 24h exhausted",
		]);
		expect(await footerOf(h)).toBe("Quota left: provider-a day 0% (resets Jan 9 00:10; span inferred)");
		expect(await replyWindow(h)).not.toHaveProperty("blocks");
		expect((await h.turn(1_000)).provider).toBe(PAID.provider);

		// One millisecond past it the same full window no longer blocks. It ranks at score 0, which still beats
		// a member with no usage reading at all, so the next prompt is the re-check.
		h.clock.advance(1);
		expect(await head(h)).toEqual([
			"provider-a: at least 49 requests/24h, re-checking",
			"router/hidden (balanced) -> provider-a/model-x",
			"  provider-a/model-x: ~score 0.000, limiting 24h (estimated)",
			"  provider-b/model-x: fallback: usage missing",
		]);
		const explained = await h.explain();
		expect(explained.chosen).toBe("provider-a/model-x");
		expect(explained.members[0]).toMatchObject({
			model: "provider-a/model-x",
			eligible: true,
			windows: [{ name: "24h", usedPercent: 100, remaining: 0, active: true }],
			legacyScore: { kind: "measured", score: 0, window: "24h", basis: "inferred" },
		});
		expect(await replyWindow(h)).toMatchObject({
			name: "24h",
			usedPercent: 100,
			blocks: false,
			learnedAt: LEARNED_AT,
			quantity: { unit: "requests", used: 49, limit: 49, remaining: 0 },
		});
		// The footer reads the same reply and shows what the level leaves: nothing, with no word on blocking.
		expect(await footerOf(h)).toBe("Quota left: provider-a day 0% (resets Jan 9 00:10; span inferred)");
		expect(await h.turn(1_000)).toEqual({ provider: HIDDEN.provider, refused: false });
	});

	it.each([
		["balanced"],
		["ordered"],
		[{ version: 1, kind: "remaining-balanced" }],
		[{ version: 1, kind: "diversity-balanced" }],
	] as const)(
		"is refused exactly once after day seven when the limit is unchanged, then not for seven days: %j",
		async (strategy) => {
			const h = await learned(strategy);
			const { refusedAt, answered } = await runUntil(h, START + 16 * DAY);
			// The fiftieth request of the day goes out at 08:30 and is answered; the next is the one refusal.
			expect(refusedAt.map(since)).toEqual(["7d 08:40", "14d 09:00"]);
			expect((refusedAt[1] as number) - (refusedAt[0] as number)).toBeGreaterThan(WEEK);
			// The refusal confirms the same level and dates it: blocking starts again.
			expect(levelOf(h)).toEqual({ periodMs: DAY, requests: 49, tokens: 49_000, at: refusedAt[1] });
			// Forty-nine a day while it blocks, and the one request more that each re-check sends.
			expect(answered.slice(1)).toEqual([49, 49, 49, 49, 49, 49, 50, 49, 49, 49, 49, 49, 49, 50, 49]);
		},
	);

	it("follows a raised limit: usage above the old level is answered and raises it", async () => {
		const h = await learned();
		await runUntil(h, START + 2 * DAY);
		h.hidden.setLimit(80);
		// Nothing tells the router. It keeps to 49 a day, with no refusal, until the span ends.
		const before = await runUntil(h, LEARNED_AT + WEEK + 1);
		expect(before.refusedAt).toEqual([]);
		expect(before.answered.slice(2, 7)).toEqual([49, 49, 49, 49, 49]);
		expect(levelOf(h)).toEqual({ periodMs: DAY, requests: 49, tokens: 49_000, at: LEARNED_AT });

		// Nine prompts into the re-check: each started above the level and raised it to where it started.
		const during = await runUntil(h, START + 7 * DAY + 10 * HOUR);
		expect(during).toEqual({ refusedAt: [], answered: [...Array(7), 9] });
		expect(await head(h)).toEqual([
			"provider-a: at least 57 requests/24h, re-checking",
			"router/hidden (balanced) -> provider-a/model-x",
			"  provider-a/model-x: ~score 0.000, limiting 24h (estimated)",
			"  provider-b/model-x: fallback: usage missing",
		]);
		expect(levelOf(h)).toEqual({ periodMs: DAY, requests: 57, tokens: 57_000, at: LEARNED_AT });

		// Eighty answered in that day, the eighty-first refused: the level ends one below the new limit.
		const after = await runUntil(h, START + 15 * DAY);
		expect(after.refusedAt.map(since)).toEqual(["7d 13:40", "14d 14:00"]);
		expect((before.answered[7] as number) + 9 + (after.answered[7] as number)).toBe(80);
		expect(levelOf(h)).toEqual({ periodMs: DAY, requests: 79, tokens: 79_000, at: after.refusedAt[1] });
		// And it blocks at the new level from then on: 79 in every rolling day.
		expect(after.answered.slice(9, 14)).toEqual([79, 79, 79, 79, 79]);
		expect((await head(h))[0]).toBe("provider-a: ~100% of 24h (learned 15 Jan)");
	});

	it.each([
		{ unit: "requests", window: "rolling", limit: 20 },
		{ unit: "requests", window: "fixed", limit: 20 },
		{ unit: "tokens", window: "rolling", limit: 20_000 },
		{ unit: "tokens", window: "fixed", limit: 20_000 },
	] as const)("is refused at most once in seven days over thirty days: $unit, $window", async (limit) => {
		const h = await hiddenLimitRouter({ ...limit, periodMs: DAY });
		const { refusedAt } = await runUntil(h, START + 30 * DAY, 1_100, 30 * MINUTE);
		const gaps = refusedAt.slice(1).map((at, index) => at - (refusedAt[index] as number));
		for (const gap of gaps) expect(gap).toBeGreaterThan(WEEK);
		// It does re-check: once in every span of seven days and the day it takes to fill the window again.
		expect(refusedAt).toHaveLength(5);
		for (const gap of gaps) expect(gap).toBeLessThanOrEqual(WEEK + DAY);
	});

	it("re-checks a thirty-day period after thirty days, not seven", async () => {
		const MONTH = 30 * DAY;
		const h = await hiddenLimitRouter({ unit: "requests", window: "rolling", limit: 20, periodMs: MONTH });
		// Four prompts a day: twenty answered in five days, the next refused.
		const first = await runUntil(h, START + 13 * DAY, 1_000, 6 * HOUR);
		expect(first.refusedAt.map(since)).toEqual(["5d 00:00"]);
		// Day thirteen is past seven days, and the level still blocks.
		expect((await h.status()).slice(0, 6)).toEqual([
			"provider-a: ~100% of 30d (learned 6 Jan)",
			"active cooldowns:",
			"  provider-a: until 2030-01-31T00:00:00Z",
			"router/hidden (balanced) -> provider-b/model-x",
			"  provider-b/model-x: fallback: usage missing",
			"  provider-a/model-x: allowance exhausted",
		]);
		// Through day thirty-five it blocks; the usage ages out from day thirty and is spent again unrefused.
		const second = await runUntil(h, START + 5 * DAY + MONTH + 1, 1_000, 6 * HOUR);
		expect(second.refusedAt).toEqual([]);
		expect((await head(h))[0]).toBe("provider-a: at least 19 requests/30d, re-checking");
		const third = await runUntil(h, START + 70 * DAY, 1_000, 6 * HOUR);
		// One refusal confirms it, and the next re-check is thirty days after that one.
		expect(third.refusedAt.map(since)).toEqual(["35d 12:00", "66d 00:00"]);
	});

	it("forgets the limit on /router reset: unknown again, no percentage, and nothing learned is stored", async () => {
		const h = await hiddenLimitRouter({ unit: "requests", window: "fixed", limit: 3, periodMs: PERIOD });
		for (let turn = 0; turn < 4; turn++) await h.turn(100);
		expect(h.saved()?.groups[HIDDEN.provider]).toMatchObject({
			clamp: { hasReset: true },
			levels: [{ periodMs: PERIOD, requests: 2, tokens: 200 }],
			last: { requests: 1, tokens: 100 },
		});
		expect(await h.reset()).toBe(
			"subscription-router: cleared LOCAL provider denials, cooldowns and learned limits; provider state unchanged",
		);
		// The usage is all that is left: no level, no last request, no clamp.
		expect(h.saved()?.groups[HIDDEN.provider]).toEqual({ buckets: [{ t: START, m: "model-x", r: 3, k: 300, u: 0 }] });
		expect(await head(h)).toEqual([
			"provider-a: limit not observed; 3 requests, 300 tokens in 30d",
			"router/hidden (balanced) -> provider-a/model-x",
			"  provider-a/model-x: fallback: usage missing",
			"  provider-b/model-x: fallback: usage missing",
		]);
		expect((await h.status()).join("\n")).not.toMatch(/%|learned|re-checking|cooldown/);
		expect((await h.explain()).members[0]).toMatchObject({
			model: "provider-a/model-x",
			eligible: true,
			snapshot: { status: "missing" },
			windows: [],
			legacyScore: { kind: "fallback", reason: "usage missing" },
		});
		expect(await h.usageReply()).toEqual({ version: 2, snapshots: [], views: [] });
		expect(await footerOf(h)).toBe("");
		// The provider's own state is unchanged: the next prompt is refused and the limit is learned again, this
		// time from all three requests, since no last request is known to leave out.
		expect(await h.turn(100)).toEqual({ provider: HIDDEN.provider, refused: true });
		expect(h.saved()?.groups[HIDDEN.provider]?.levels).toEqual([
			{ periodMs: PERIOD, requests: 3, tokens: 300, at: START },
		]);
	});

	it("shows no level stored before the provider got a collector, and still shows its clamp", async () => {
		const level = { periodMs: PERIOD, requests: 2, tokens: 200, at: START };
		const stored = (clamp?: { resetAt: number; hasReset: boolean }) => ({
			version: 1 as const,
			groups: {
				[HIDDEN.provider]: {
					buckets: [{ t: START, m: "model-x", r: 3, k: 300, u: 0 }],
					...(clamp ? { clamp } : {}),
					levels: [level],
				},
			},
		});
		const limit = { unit: "requests", window: "fixed", limit: 3, periodMs: PERIOD } as const;
		const collected = { [HIDDEN.provider]: { collector: { id: "anthropic" } } };
		// With no collector the stored level is the provider's full window.
		const learning = await hiddenLimitRouter(limit, "balanced", undefined, stored());
		expect((await learning.explain()).members[0]).toMatchObject({ eligible: false, windows: [{ name: "5h" }] });
		// With one, and before its first reading, the level is not the limit: no window, and the provider is tried.
		const h = await hiddenLimitRouter(limit, "balanced", collected, stored());
		expect((await h.explain()).members[0]).toMatchObject({
			eligible: true,
			snapshot: { status: "missing" },
			windows: [],
		});
		expect((await h.status()).join("\n")).not.toMatch(/learned|re-checking|limit not observed/);
		const clamped = await hiddenLimitRouter(
			limit,
			"balanced",
			collected,
			stored({ resetAt: START + HOUR, hasReset: true }),
		);
		expect((await clamped.explain()).members[0]).toMatchObject({
			eligible: false,
			windows: [{ name: "allowance", usedPercent: 100 }],
		});
	});
});

describe("the footer usage fixture", () => {
	it("rejects and unsubscribes when the router does not reply", async () => {
		vi.useFakeTimers();
		try {
			const { bus } = createRecordingPi();
			const result = expect(usageReply(bus)).rejects.toThrow("router did not answer router:rpc:usage");
			await vi.advanceTimersByTimeAsync(1_000);
			await result;
			expect(bus.subscribers.get("router:rpc:usage:reply:hidden") ?? []).toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("continuing diversity-balanced sessions behind a hidden limit", () => {
	const LIMIT = 3;
	/** A prompt every four minutes and fifty-nine seconds: inside the five-minute warm span of the last response. */
	const GAP = 5 * MINUTE - 1_000;
	const strategy = { version: 1, kind: "diversity-balanced" } as const;
	/** The hidden subscription behind a measured one that is full, and a paid key. Three requests per five hours. */
	const open = () =>
		hiddenLimitRouter(
			{ unit: "requests", window: "rolling", limit: LIMIT, periodMs: PERIOD },
			strategy,
			undefined,
			undefined,
			true,
		);
	/** The provider each of `count` prompts went to, taking `sessions` in turn, and the turns that were refused. */
	async function drive(h: Harness, count: number, sessions: readonly string[] = ["s"]) {
		const served: string[] = [];
		const refusals: number[] = [];
		for (let index = 0; index < count; index++) {
			h.usage.set(MEASURED.provider, 100);
			const turn = await h.turn(1_000, sessions[index % sessions.length]);
			served.push(turn.provider);
			if (turn.refused) refusals.push(index);
			h.clock.advance(GAP);
		}
		return { served, refusals };
	}

	it("learns a lower limit on one refusal in each period", async () => {
		const h = await hiddenLimitRouter(
			{ unit: "requests", limit: 7, window: "fixed", periodMs: PERIOD },
			strategy,
			undefined,
			undefined,
			true,
		);
		let previousLevel = Number.POSITIVE_INFINITY;
		for (const [period, limit] of [7, 3, 1].entries()) {
			if (period > 0) h.clock.advance(PERIOD);
			h.hidden.setLimit(limit);
			const { refusals, served } = await drive(h, 20, [`session-${period}`]);
			expect(refusals, `period ${period}: ${served.join(",")}`).toHaveLength(1);
			const level = h.saved()?.groups[HIDDEN.provider]?.levels?.[0]?.requests;
			expect(level).toBeDefined();
			// At limit 1 the refusal has no positive sample, so it only clamps and leaves the prior level intact.
			if (period === 1) expect(level as number).toBeLessThan(previousLevel);
			else expect(level as number).toBeLessThanOrEqual(previousLevel);
			previousLevel = level as number;
		}
	});

	it("stays on the hidden member through its refusal, then leaves once the learned window is full", async () => {
		const h = await open();
		const control = await open();
		ledgerHeadroom(HIDDEN.provider, 20);
		// Both worlds have the same readings, clock, answers and dispatch heat. Only the next request's session
		// history differs: a fresh session is placed on the cooler measured member, while the warm one is retained.
		for (const world of [h, control]) {
			world.usage.set(MEASURED.provider, 20);
			for (let index = 0; index < LIMIT; index++) {
				expect(await world.turn(1_000, "s")).toEqual({ provider: HIDDEN.provider, refused: false });
				world.clock.advance(MINUTE);
			}
			expect((await world.explain()).chosen).toBe(`${MEASURED.provider}/${MEASURED.id}`);
		}
		expect(await control.turn(1_000, "fresh")).toEqual({ provider: MEASURED.provider, refused: false });
		expect(await h.turn(1_000, "s")).toEqual({ provider: HIDDEN.provider, refused: true });
		h.usage.set(MEASURED.provider, 100);
		expect((await h.turn(1_000, "s")).provider).toBe(PAID.provider);
		// An in-flight answer clears the refusal clamp. The learned window alone still blocks the member.
		await h.answered(100);
		expect(h.saved()?.groups[HIDDEN.provider]?.clamp).toBeUndefined();
		expect((await h.status()).join("\n")).toContain("5h exhausted");
		expect((await h.turn(1_000, "s")).provider).toBe(PAID.provider);
	});

	it("is refused once over three periods, and probes the member as each learned window ages out", async () => {
		const h = await open();
		// Three periods of prompts, from one session and then two taking turns on the same ledger.
		const prompts = (3 * PERIOD) / GAP;
		const { served, refusals } = await drive(h, Math.ceil(prompts), ["s", "t"]);
		expect(refusals).toHaveLength(1);
		const toHidden = served.filter((provider) => provider === HIDDEN.provider).length;
		// The four before the limit was learned, then one prompt each time the learned window has aged out.
		expect(toHidden).toBe(LIMIT + 1 + 2);
		expect(served.filter((provider) => provider === MEASURED.provider)).toEqual([]);
	});
});

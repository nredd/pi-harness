/**
 * The hidden-limit provider (#1873) and what the router learns from it (#1877): an unmeasured subscription is
 * refused once, and the usage it had sent by then is its limit from there on.
 *
 * Assumed, and untested against any real provider: only the refusal wording `parseAllowanceExhaustion` already
 * matches is recognised (the synthetic `429: <period> quota exceeded, resets in <wait>` here); a refusal arrives at
 * request start, so the refused request adds no usage; every learned period is read as rolling, also against a
 * fixed-reset limit; and with requests in flight together the overshoot is at most the in-flight count.
 */
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { describe, expect, it } from "vitest";
import { formatQuotaRow, parseUsageReply } from "../../../packages/preset/src/footer-quota.ts";
import { parseAllowanceExhaustion } from "../src/failure.ts";
import { HIDDEN, HiddenLimit, type HiddenLimitOptions, hiddenLimitRouter, PAID } from "./fixtures/hidden-limit.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PERIOD = 5 * HOUR;
/** One fresh prompt every ten minutes: thirty per period. */
const CADENCE = 10 * MINUTE;
const TURNS_PER_PERIOD = PERIOD / CADENCE;
const DAY = 24 * HOUR;
type Harness = Awaited<ReturnType<typeof hiddenLimitRouter>>;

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

	/** The preset footer's quota row for the router's usage reply, uncoloured. */
	async function footerOf(h: Harness): Promise<string> {
		const state = parseUsageReply({ success: true, data: await h.usageReply() }, h.clock.now());
		if (!state) throw new Error("the footer did not read the usage reply");
		return formatQuotaRow(state, "full", (_color, text) => text, { now: h.clock.now(), timeZone: "UTC" });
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

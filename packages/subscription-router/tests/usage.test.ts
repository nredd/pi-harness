import { describe, expect, it, vi } from "vitest";
import { ProviderDenialLatch } from "../src/exhaustion.ts";
import type { ModelRef } from "../src/model-ref.ts";
import { type RouteEnv, Router } from "../src/router.ts";
import { STALE_GRACE_MS } from "../src/selection.ts";
import {
	isFreshReading,
	modelMatchesFamily,
	UsageService,
	type UsageSnapshot,
	type UsageTransport,
} from "../src/usage.ts";
import { scoreQuota as observedScore, selectCandidate } from "./fixtures/hand-stated.ts";

const T0 = 1_700_000_000_000;
const MINUTE = 60_000;
/** Observes freshness once, as a caller boundary does (`isFreshReading` falls back to wall time for standalone snapshots). */
const scoreQuota = (target: ModelRef, data: UsageSnapshot | undefined, now: number) =>
	observedScore(target, data, now, data ? isFreshReading(data, now) : false);
const FUTURE_RESET = "2023-11-15T00:00:00Z"; // ~1.5 days after T0
const FUTURE_RESET_MS = Date.parse(FUTURE_RESET);
const PAST_RESET = "2023-11-14T00:00:00Z"; // before T0
const SONNET = { provider: "anthropic", id: "claude-sonnet-5" };

type Reply = { body: unknown; status?: number; headers?: Record<string, string> };

/** Scripted transport: replies in order (last one repeats), controllable clock, recorded requests. */
function harness(replies: Reply[], token = "token", monotonicNow?: () => number) {
	const clock = { now: T0 };
	const requests: Array<{ url: string; headers: Record<string, string> }> = [];
	const tokens: string[] = [];
	const transport: UsageTransport = {
		fetch: async (url, init) => {
			const reply = replies[Math.min(requests.length, replies.length - 1)] ?? { body: {} };
			requests.push({ url, headers: init.headers as Record<string, string> });
			return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: reply.headers });
		},
		now: () => clock.now,
		monotonicNow: () => monotonicNow?.() ?? clock.now - T0,
		getAccessToken: async (_ctx, provider) => {
			tokens.push(provider);
			return token;
		},
	};
	return { service: new UsageService(transport), clock, requests, tokens };
}

const ctx = {} as never;

/** A `weekly_scoped` Anthropic `limits` entry; `percent` defaults to an exhausted 100. */
function scopedLimit({ percent = 100, scope }: { percent?: number; scope: unknown }) {
	return { kind: "weekly_scoped", percent, resets_at: FUTURE_RESET, scope };
}

function jwt(payload: unknown): string {
	return `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
}

describe("UsageService", () => {
	it("shares elapsed freshness with another module instance", async () => {
		let elapsed = 0;
		const { service, clock } = harness([{ body: { five_hour: { utilization: 10 } } }], "token", () => elapsed);
		const snapshot = await service.get(ctx, "anthropic");
		vi.resetModules();
		const other = await import("../src/usage.ts");
		clock.now += 10 * MINUTE;
		expect(other.isFreshReading(snapshot, clock.now)).toBe(true);
		snapshot.windows = [];
		snapshot.credits = { available: true, unlimited: true };
		expect(scoreQuota(SONNET, snapshot, clock.now)).toEqual({ kind: "measured", score: 1, window: "unlimited" });
		expect(observedScore(SONNET, snapshot, clock.now, false).kind).toBe("fallback");
		elapsed = 5 * MINUTE;
		expect(other.isFreshReading(snapshot, clock.now)).toBe(false);
	});

	it("returns a read that resolved after its elapsed budget as stale, never available", async () => {
		let elapsed = 0;
		const service = new UsageService({
			now: () => T0,
			monotonicNow: () => elapsed,
			getAccessToken: async () => "token",
			fetch: async () => {
				elapsed = 5 * MINUTE;
				return new Response(JSON.stringify({ five_hour: { utilization: 100 } }));
			},
		});
		const result = await service.get(ctx, "anthropic");
		expect(result.status).toBe("stale");
		expect(service.decisionFor(SONNET, result).block).toBe(false);
		expect(service.peek("anthropic")?.status).toBe("stale");
		expect(service.cachedSnapshots().map((entry) => entry.status)).toEqual(["stale"]);
	});

	it("returns a superseded caller's expired available result as stale", async () => {
		let elapsed = 0;
		let wall = T0;
		const pending: ((response: Response) => void)[] = [];
		const service = new UsageService({
			now: () => wall,
			monotonicNow: () => elapsed,
			getAccessToken: async () => "token",
			fetch: () => new Promise<Response>((resolve) => pending.push(resolve)),
		});
		const early = service.get(ctx, "anthropic", { force: true });
		await vi.waitFor(() => expect(pending).toHaveLength(1));
		wall = T0 + 1;
		const late = service.get(ctx, "anthropic", { fresh: true, notBefore: wall });
		await vi.waitFor(() => expect(pending).toHaveLength(2));
		const body = () => new Response(JSON.stringify({ five_hour: { utilization: 100 } }));
		pending[1]?.(body());
		await late;
		elapsed = 5 * MINUTE;
		pending[0]?.(body());
		expect((await early).status).toBe("stale");
	});

	it("does not reuse a cached reading from before a wall rollback to confirm a later failure", async () => {
		let elapsed = 0;
		const { service, clock, requests } = harness(
			[{ body: { five_hour: { utilization: 100 } } }],
			"token",
			() => elapsed,
		);
		await service.get(ctx, "anthropic");
		elapsed = 30_000;
		clock.now = T0 - 30_000; // wall stepped back a minute; the failure happened after the cached read
		const read = await service.get(ctx, "anthropic", { fresh: true, notBefore: clock.now });
		expect(requests).toHaveLength(2);
		expect(read.retrievedAt).toBe(clock.now);
	});

	it("keeps reusing a cached reading that followed the failure when the wall clock stayed consistent", async () => {
		let elapsed = 0;
		const { service, clock, requests } = harness(
			[{ body: { five_hour: { utilization: 100 } } }],
			"token",
			() => elapsed,
		);
		await service.get(ctx, "anthropic");
		elapsed = 30_000;
		clock.now = T0 + 30_000;
		await service.get(ctx, "anthropic", { fresh: true, notBefore: T0 });
		await service.get(ctx, "anthropic", { notBefore: T0 });
		expect(requests).toHaveLength(1);
		await service.get(ctx, "anthropic", { notBefore: T0 + 1 });
		expect(requests).toHaveLength(2);
	});

	it("does not join an in-flight read that began before a wall rollback to confirm a later failure", async () => {
		let elapsed = 0;
		let wall = T0;
		const pending: ((response: Response) => void)[] = [];
		const service = new UsageService({
			now: () => wall,
			monotonicNow: () => elapsed,
			getAccessToken: async () => "token",
			fetch: () => new Promise<Response>((resolve) => pending.push(resolve)),
		});
		const first = service.get(ctx, "anthropic");
		await vi.waitFor(() => expect(pending).toHaveLength(1));
		elapsed = 30_000;
		wall = T0 - 30_000;
		const second = service.get(ctx, "anthropic", { fresh: true, notBefore: wall });
		await vi.waitFor(() => expect(pending).toHaveLength(2));
		for (const resolve of pending) resolve(new Response(JSON.stringify({ five_hour: { utilization: 10 } })));
		await Promise.all([first, second]);
	});

	it("scores and ranks a shared snapshot identically in another module copy across a wall-only step", async () => {
		let elapsed = 0;
		const { service, clock } = harness([{ body: { five_hour: { utilization: 10 } } }], "token", () => elapsed);
		const snapshot = await service.get(ctx, "anthropic");
		snapshot.credits = { available: true, unlimited: true };
		vi.resetModules();
		const [usageB, handStatedB, policyB, _exhaustionB] = await Promise.all([
			import("../src/usage.ts"),
			import("./fixtures/hand-stated.ts"),
			import("../src/policy.ts"),
			import("../src/exhaustion.ts"),
		]);
		clock.now += 10 * MINUTE; // wall-only forward step
		const fresh = usageB.isFreshReading(snapshot, clock.now);
		expect(fresh).toBe(true);
		const profile = {
			id: "p",
			name: "p",
			chain: [SONNET],
			policy: { version: 1, kind: "remaining-balanced" },
		} as never;
		snapshot.windows = [];
		const row = handStatedB.evaluatePolicy(
			policyB.compilePolicy(profile),
			[{ ref: SONNET, index: 0, filters: [], snapshot, fresh }],
			clock.now,
			{ reason: "user" },
		).members[0];
		expect(row?.legacyScore).toEqual({ kind: "measured", score: 1, window: "unlimited" });
		expect(row?.metric).toEqual({ kind: "measured", value: 1, limiters: ["unlimited"] });
		expect(handStatedB.scoreQuota(SONNET, snapshot, clock.now, fresh)).toEqual({
			kind: "measured",
			score: 1,
			window: "unlimited",
		});
		elapsed = 5 * MINUTE;
		expect(usageB.isFreshReading(snapshot, clock.now)).toBe(false);
	});

	it("expires cached no-reset admission by elapsed time despite wall rollback", async () => {
		let elapsed = 0;
		const { service, clock } = harness([{ body: { five_hour: { utilization: 100 } } }], "token", () => elapsed);
		const snapshot = await service.get(ctx, "anthropic");
		expect(service.decisionFor(SONNET).block).toBe(true);
		expect(
			service.decisionFor(SONNET, { ...snapshot, windows: snapshot.windows.map((window) => ({ ...window })) }).block,
		).toBe(true);
		elapsed = 5 * MINUTE;
		clock.now = T0 - MINUTE;
		expect(service.decisionFor(SONNET).block).toBe(false);
		clock.now = T0 - 2 * MINUTE;
		expect(service.decisionFor(SONNET).block).toBe(false);
	});
	it("keeps a no-reset cached block until elapsed freshness expires despite wall jumps", async () => {
		let elapsed = 0;
		const { service, clock } = harness([{ body: { five_hour: { utilization: 100 } } }], "token", () => elapsed);
		await service.get(ctx, "anthropic");
		clock.now = T0 + 5 * MINUTE;
		expect(service.decisionFor(SONNET).block).toBe(true);
		elapsed = 5 * MINUTE;
		expect(service.decisionFor(SONNET).block).toBe(false);
		clock.now = T0;
		expect(service.decisionFor(SONNET).block).toBe(false);
	});

	it("refreshes an elapsed-expired reading after a rolled-back failure", async () => {
		let elapsed = 0;
		const { service, clock, requests } = harness(
			[{ body: { five_hour: { utilization: 100 } } }],
			"token",
			() => elapsed,
		);
		await service.get(ctx, "anthropic");
		elapsed = 5 * MINUTE;
		clock.now = T0 - MINUTE;
		expect(service.decisionFor(SONNET).block).toBe(false);
		const snapshot = await service.get(ctx, "anthropic", { fresh: true, notBefore: clock.now });
		expect(requests).toHaveLength(2);
		expect(service.decisionFor(SONNET, snapshot).block).toBe(true);
	});

	it("parses Anthropic's RFC 3339 resets_at and blocks exhausted included quota", async () => {
		const { service } = harness([
			{
				body: {
					five_hour: { utilization: 100.0, resets_at: FUTURE_RESET },
					seven_day: { utilization: 10, resets_at: "not a date" },
				},
			},
		]);
		const result = await service.get(ctx, "anthropic");
		expect(result.status).toBe("available");
		expect(result.windows.map((w) => w.resetAt)).toEqual([FUTURE_RESET_MS, undefined]);
		expect(service.decisionFor(SONNET)).toMatchObject({ block: true, window: "five_hour", resetAt: FUTURE_RESET_MS });
	});

	it("still accepts numeric reset times in seconds or milliseconds", async () => {
		const { service } = harness([
			{
				body: {
					five_hour: { utilization: 100, resets_at: 1_700_000_100 },
					seven_day: { utilization: 1, resets_at: 1_700_000_200_000 },
				},
			},
		]);
		const snapshot = await service.get(ctx, "anthropic");
		expect(snapshot.windows.map((w) => w.resetAt)).toEqual([1_700_000_100_000, 1_700_000_200_000]);
	});

	it("clamps over-limit utilization to 100 so it blocks, and drops negative values", async () => {
		const { service } = harness([{ body: { five_hour: { utilization: 101 }, seven_day: { utilization: -1 } } }]);
		const snapshot = await service.get(ctx, "anthropic");
		expect(snapshot.windows).toEqual([expect.objectContaining({ name: "five_hour", usedPercent: 100 })]);
		expect(service.decisionFor(SONNET).block).toBe(true);
	});

	it("peek keeps retrievedAt so a recently expired read still scores as measured", async () => {
		const { service, clock } = harness([{ body: { seven_day: { utilization: 10, resets_at: FUTURE_RESET } } }]);
		await service.get(ctx, "anthropic");
		clock.now = T0 + 6 * MINUTE;
		const stale = service.peek("anthropic");
		expect(stale).toMatchObject({ status: "stale", retrievedAt: T0 });
		expect(scoreQuota(SONNET, stale, clock.now)).toMatchObject({ kind: "measured", stale: 6 * MINUTE });
		clock.now = T0 + STALE_GRACE_MS + MINUTE;
		expect(scoreQuota(SONNET, service.peek("anthropic"), clock.now).kind).toBe("fallback");
	});

	describe("ordered chain [anthropic, codex] through real peek", () => {
		const CODEX = { provider: "openai-codex", id: "gpt-5.6-terra" };
		const anthropicBody = { seven_day: { utilization: 80 } };
		const codexBody = { rate_limit: { primary_window: { used_percent: 10 }, secondary_window: { used_percent: 20 } } };
		const pick = (service: UsageService, now: number) =>
			selectCandidate(
				[SONNET, CODEX].map((m) => scoreQuota(m, service.peek(m.provider), now)),
				"balanced",
			);

		it("both stale: the better-scored second entry wins, not chain[0]", async () => {
			const { service, clock } = harness([{ body: anthropicBody }, { body: codexBody }]);
			await service.get(ctx, "anthropic");
			await service.get(ctx, "openai-codex");
			clock.now = T0 + 6 * MINUTE;
			expect(service.peek("anthropic")?.status).toBe("stale");
			expect(service.peek("openai-codex")?.status).toBe("stale");
			expect(pick(service, clock.now)).toBe(1);
		});

		it("fresh first entry, only the second stale: the higher graced score wins", async () => {
			const { service, clock } = harness([{ body: codexBody }, { body: anthropicBody }]);
			await service.get(ctx, "openai-codex");
			clock.now = T0 + 6 * MINUTE;
			await service.get(ctx, "anthropic");
			expect(service.peek("anthropic")?.status).toBe("available");
			expect(service.peek("openai-codex")?.status).toBe("stale");
			expect(pick(service, clock.now)).toBe(1);
		});

		it("a stale entry past the grace window loses to the fresh one", async () => {
			const { service, clock } = harness([{ body: codexBody }, { body: anthropicBody }]);
			await service.get(ctx, "openai-codex");
			clock.now = T0 + STALE_GRACE_MS + MINUTE;
			await service.get(ctx, "anthropic");
			expect(pick(service, clock.now)).toBe(0);
		});
	});

	it("keeps blocking on stale data while a known reset is still ahead", async () => {
		const { service, clock } = harness([
			{ body: { five_hour: { utilization: 100, resets_at: FUTURE_RESET } } },
			{ body: "denied", status: 429 },
		]);
		await service.get(ctx, "anthropic");
		clock.now += 6 * MINUTE;
		const snapshot = await service.get(ctx, "anthropic");
		expect(snapshot.status).toBe("stale");
		const decision = service.decisionFor(SONNET);
		expect(decision.block).toBe(true);
	});

	it("fails open on stale data whose reset is past or unknown", async () => {
		// A past reset never blocks, fresh or stale; an unknown one blocks only while fresh.
		for (const [five_hour, blocksFresh] of [
			[{ utilization: 100, resets_at: PAST_RESET }, false],
			[{ utilization: 100 }, true],
		] as const) {
			const { service } = harness([{ body: { five_hour } }, { body: "denied", status: 429 }]);
			await service.get(ctx, "anthropic");
			expect(service.decisionFor(SONNET).block).toBe(blocksFresh);
			const refreshed = await service.get(ctx, "anthropic", { force: true });
			expect(refreshed.status).toBe("stale");
			expect(service.decisionFor(SONNET).block).toBe(false);
		}
	});

	it("backs off after a failure across plain, fresh and force reads, then resumes", async () => {
		const { service, clock, requests } = harness([
			{ body: "denied", status: 500 },
			{ body: "denied", status: 500 },
			{ body: { five_hour: { utilization: 10 } } },
		]);
		expect((await service.get(ctx, "anthropic")).status).toBe("error");
		expect(requests).toHaveLength(1);

		await service.get(ctx, "anthropic");
		await service.get(ctx, "anthropic", { fresh: true });
		const forced = await service.get(ctx, "anthropic", { force: true });
		expect(forced.message).toMatch(/Backing off after a failed usage request/);
		expect(requests).toHaveLength(1);

		clock.now += MINUTE + 1; // first backoff step is 1m
		await service.get(ctx, "anthropic", { fresh: true });
		expect(requests).toHaveLength(2);

		clock.now += MINUTE + 1; // second failure -> 2m step
		await service.get(ctx, "anthropic", { fresh: true });
		expect(requests).toHaveLength(2);
		clock.now += MINUTE;
		const recovered = await service.get(ctx, "anthropic", { fresh: true });
		expect(requests).toHaveLength(3);
		expect(recovered.status).toBe("available");
	});

	it("returns the cached snapshot as stale during backoff", async () => {
		const { service, clock, requests } = harness([
			{ body: { five_hour: { utilization: 10 } } },
			{ body: "denied", status: 503 },
		]);
		await service.get(ctx, "anthropic");
		clock.now += 5 * MINUTE;
		await service.get(ctx, "anthropic");
		clock.now += 10_000;
		const result = await service.get(ctx, "anthropic");
		expect(requests).toHaveLength(2);
		expect(result.status).toBe("stale");
		expect(result.windows[0]?.usedPercent).toBe(10);
	});

	it("honors Retry-After (seconds and HTTP-date) beyond the backoff step, capped at an hour", async () => {
		const seconds = harness([
			{ body: "slow down", status: 429, headers: { "Retry-After": "300" } },
			{ body: { five_hour: { utilization: 1 } } },
		]);
		await seconds.service.get(ctx, "anthropic");
		seconds.clock.now += 5 * MINUTE - 1;
		await seconds.service.get(ctx, "anthropic");
		expect(seconds.requests).toHaveLength(1);
		seconds.clock.now += 2;
		await seconds.service.get(ctx, "anthropic");
		expect(seconds.requests).toHaveLength(2);

		const date = harness([
			{ body: "slow down", status: 429, headers: { "Retry-After": new Date(T0 + 10 * 60 * MINUTE).toUTCString() } },
		]);
		await date.service.get(ctx, "anthropic");
		date.clock.now += 60 * MINUTE - 1;
		await date.service.get(ctx, "anthropic");
		expect(date.requests).toHaveLength(1);
		date.clock.now += 2;
		await date.service.get(ctx, "anthropic");
		expect(date.requests).toHaveLength(2);
	});

	it("serves fresh reads from a snapshot retrieved within the last minute", async () => {
		const { service, clock, requests } = harness([{ body: { five_hour: { utilization: 10 } } }]);
		await service.get(ctx, "anthropic");
		clock.now += MINUTE - 1;
		const reused = await Promise.all([1, 2, 3].map(() => service.get(ctx, "anthropic", { fresh: true })));
		expect(reused.every((r) => r.status === "available")).toBe(true);
		expect(requests).toHaveLength(1);
		clock.now += 2;
		await service.get(ctx, "anthropic", { fresh: true });
		expect(requests).toHaveLength(2);
	});

	it("never lets a read from before notBefore confirm, yet shares one read per failure", async () => {
		// Warm at 99%, exhausted 30s later: the confirming read must not be the warm one.
		const { service, clock, requests } = harness([
			{ body: { five_hour: { utilization: 99 } } },
			{ body: { five_hour: { utilization: 100, resets_at: "2023-11-14T23:00:00Z" } } },
		]);
		await service.get(ctx, "anthropic");
		clock.now += 30_000;
		const failedAt = clock.now;
		const confirms = await Promise.all(
			[1, 2, 3].map(() => service.get(ctx, "anthropic", { fresh: true, notBefore: failedAt })),
		);
		expect(requests).toHaveLength(2);
		expect(confirms.every((snapshot) => snapshot.retrievedAt >= failedAt)).toBe(true);
		expect(service.decisionFor({ provider: "anthropic", id: "claude-sonnet-5-5" }).block).toBe(true);
	});

	it("does not join an in-flight read that started before notBefore", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const clock = { now: T0 };
		let calls = 0;
		const service = new UsageService({
			fetch: async () => {
				calls += 1;
				if (calls === 1) await gate;
				return new Response(JSON.stringify({ five_hour: { utilization: calls === 1 ? 99 : 100 } }));
			},
			now: () => clock.now,
			getAccessToken: async () => "token",
		});
		const early = service.get(ctx, "anthropic", { fresh: true });
		clock.now += 1_000;
		const confirm = service.get(ctx, "anthropic", { fresh: true, notBefore: clock.now });
		const confirmed = await confirm;
		release();
		await early;
		expect(calls).toBe(2);
		expect(confirmed.retrievedAt).toBe(T0 + 1_000);
	});

	it("serves plain reads from cache for five minutes", async () => {
		const { service, clock, requests } = harness([{ body: { five_hour: { utilization: 10 } } }]);
		await service.get(ctx, "anthropic");
		clock.now = T0 + 4 * MINUTE + 59_000;
		await service.get(ctx, "anthropic");
		expect(requests).toHaveLength(1);
		clock.now = T0 + 5 * MINUTE + 1_000;
		await service.get(ctx, "anthropic");
		expect(requests).toHaveLength(2);
	});

	it("applies model-scoped windows only to their family token", async () => {
		const { service } = harness([{ body: { five_hour: { utilization: 1 }, seven_day_opus: { utilization: 100 } } }]);
		await service.get(ctx, "anthropic");
		const blocked = (id: string) => service.decisionFor({ provider: "anthropic", id }).block;
		for (const id of [
			"claude-opus-4-1-20250805",
			"claude-3-opus-20240229",
			"anthropic/claude-opus-4-1",
			"us.anthropic.claude-opus-4-1-v1:0",
			"CLAUDE-OPUS-4",
		]) {
			expect(blocked(id), id).toBe(true);
		}
		expect(blocked("claude-sonnet-4")).toBe(false);
		expect(blocked("claude-sonnet-5")).toBe(false);
	});

	it("gates Fable on its weekly_scoped limit from the live limits list", async () => {
		// Redacted shape of a live /api/oauth/usage reply (2026-11-04): no seven_day_fable key,
		// the Fable cap only appears as a model-scoped entry in `limits`.
		const scoped = (display_name: unknown, percent: unknown) => ({
			kind: "weekly_scoped",
			group: "weekly",
			percent,
			resets_at: FUTURE_RESET,
			scope: { model: { id: null, display_name }, surface: null },
			is_active: false,
		});
		const { service } = harness([
			{
				body: {
					five_hour: null,
					seven_day: { utilization: 40, resets_at: FUTURE_RESET },
					seven_day_opus: { utilization: 5 },
					seven_day_fable: null,
					limits: [
						{ kind: "weekly_all", group: "weekly", percent: 40, resets_at: FUTURE_RESET, scope: null },
						scoped("Fable", 100),
						scoped("Opus", 100),
						scoped("Claude Haiku", 100),
						scoped(null, 100),
						scoped("Sonnet", "n/a"),
						"junk",
					],
				},
			},
		]);
		const snapshot = await service.get(ctx, "anthropic");
		expect(snapshot.windows.map((w) => [w.name, w.usedPercent])).toEqual([
			["seven_day", 40],
			["seven_day_opus", 5],
			["seven_day_fable", 100],
		]);
		expect(snapshot.windows[2]).toMatchObject({
			scope: "model",
			families: ["fable"],
			resetAt: FUTURE_RESET_MS,
			durationMs: 604_800_000,
		});
		expect(service.decisionFor({ provider: "anthropic", id: "claude-fable-5-1" })).toMatchObject({
			block: true,
			window: "seven_day_fable",
			families: ["fable"],
		});
		expect(service.decisionFor({ provider: "anthropic", id: "claude-opus-5-5" }).block).toBe(false);
		expect(service.decisionFor({ provider: "anthropic", id: "claude-haiku-5-5" }).block).toBe(false);
	});

	it("skips surface-scoped weekly_scoped limits", async () => {
		const { service } = harness([
			{
				body: {
					seven_day: { utilization: 40, resets_at: FUTURE_RESET },
					limits: [
						scopedLimit({ scope: { model: { id: null, display_name: "Fable" }, surface: "web" } }),
						scopedLimit({ scope: { model: { id: null, display_name: "Fable" }, surface: { name: "web" } } }),
					],
				},
			},
		]);
		const snapshot = await service.get(ctx, "anthropic");
		expect(snapshot.windows.map((w) => w.name)).toEqual(["seven_day"]);
		expect(service.decisionFor({ provider: "anthropic", id: "claude-fable-5-1" }).block).toBe(false);
	});

	it("skips a model-id-scoped weekly_scoped limit with a null surface", async () => {
		const { service } = harness([
			{
				body: {
					seven_day: { utilization: 40, resets_at: FUTURE_RESET },
					limits: [scopedLimit({ scope: { model: { id: "claude-fable-5-1", display_name: "Fable" }, surface: null } })],
				},
			},
		]);
		const snapshot = await service.get(ctx, "anthropic");
		expect(snapshot.windows.map((w) => w.name)).toEqual(["seven_day"]);
		expect(service.decisionFor({ provider: "anthropic", id: "claude-fable-5-1" }).block).toBe(false);
	});

	it("uses a weekly_scoped limit with a null model id and no surface key", async () => {
		const { service } = harness([
			{
				body: {
					seven_day: { utilization: 40, resets_at: FUTURE_RESET },
					limits: [scopedLimit({ scope: { model: { id: null, display_name: "Fable" } } })],
				},
			},
		]);
		const snapshot = await service.get(ctx, "anthropic");
		expect(snapshot.windows.map((w) => [w.name, w.usedPercent])).toEqual([
			["seven_day", 40],
			["seven_day_fable", 100],
		]);
		expect(service.decisionFor({ provider: "anthropic", id: "claude-fable-5-1" }).block).toBe(true);
	});

	it("keeps an unscoped Fable limit after a surface-scoped one", async () => {
		const { service } = harness([
			{
				body: {
					seven_day: { utilization: 40, resets_at: FUTURE_RESET },
					limits: [
						scopedLimit({ scope: { model: { display_name: "Fable" }, surface: "web" } }),
						scopedLimit({ percent: 30, scope: { model: { display_name: "Fable" }, surface: null } }),
					],
				},
			},
		]);
		const snapshot = await service.get(ctx, "anthropic");
		expect(snapshot.windows.map((w) => [w.name, w.usedPercent])).toEqual([
			["seven_day", 40],
			["seven_day_fable", 30],
		]);
		expect(service.decisionFor({ provider: "anthropic", id: "claude-fable-5-1" }).block).toBe(false);
	});

	it("matches families as whole tokens", () => {
		expect(modelMatchesFamily("claude-sonnet-5", "sonnet")).toBe(true);
		expect(modelMatchesFamily("claude-sonnet-4", "opus")).toBe(false);
		expect(modelMatchesFamily("claude-magnopus-1", "opus")).toBe(false);
		expect(modelMatchesFamily("opus", "opus")).toBe(true);
	});

	it("reports API-key auth as unavailable without a network read", async () => {
		const { service, requests } = harness([{ body: {} }], "sk-ant-api03-PLAINKEY");
		const snapshot = await service.get(ctx, "anthropic");
		expect(snapshot).toMatchObject({
			status: "unavailable",
			message: "This credential has no subscription usage window (e.g. an API key).",
		});
		expect(requests).toHaveLength(0);
	});

	it("labels a weekly-only Codex primary window by its reported duration", async () => {
		const { service } = harness([
			{ body: { rate_limit: { primary_window: { used_percent: 38, limit_window_seconds: 604_800 } } } },
		]);
		const snapshot = await service.get(ctx, "openai-codex");
		expect(snapshot.windows).toEqual([
			{
				name: "7d",
				usedPercent: 38,
				resetAt: undefined,
				durationMs: 604_800_000,
				spanSource: "reported",
				scope: "provider",
			},
		]);
	});

	it("uses Codex window durations rather than primary and secondary positions", async () => {
		const { service } = harness([
			{
				body: {
					rate_limit: {
						primary_window: { used_percent: 38, limit_window_seconds: 604_800 },
						secondary_window: { used_percent: 10, limit_window_seconds: 18_000 },
					},
				},
			},
		]);
		expect((await service.get(ctx, "openai-codex")).windows.map((window) => window.name)).toEqual(["7d", "5h"]);
	});

	it("marks span provenance: reported seconds and Anthropic are reported, positional fallback is assumed", async () => {
		const spans = async (body: unknown, provider = "openai-codex") => {
			const { service } = harness([{ body }]);
			return (await service.get(ctx, provider)).windows.map((w) => [w.name, w.durationMs, w.spanSource]);
		};
		// Weekly-only primary with reported seconds: weekly is proven.
		expect(await spans({ rate_limit: { primary_window: { used_percent: 1, limit_window_seconds: 604_800 } } })).toEqual(
			[["7d", 604_800_000, "reported"]],
		);
		// Reported 5h-length window stays a reported 5h.
		expect(await spans({ rate_limit: { primary_window: { used_percent: 1, limit_window_seconds: 18_000 } } })).toEqual([
			["5h", 18_000_000, "reported"],
		]);
		// Absent seconds, absent secondary: identity is a guess, so it is `assumed`.
		expect(await spans({ rate_limit: { primary_window: { used_percent: 1 } } })).toEqual([
			["5h", 18_000_000, "assumed"],
		]);
		// Absent seconds on both: both positional guesses are assumed.
		expect(
			await spans({ rate_limit: { primary_window: { used_percent: 1 }, secondary_window: { used_percent: 2 } } }),
		).toEqual([
			["5h", 18_000_000, "assumed"],
			["7d", 604_800_000, "assumed"],
		]);
		// Zero or negative seconds are not a reported span.
		expect(await spans({ rate_limit: { primary_window: { used_percent: 1, limit_window_seconds: 0 } } })).toEqual([
			["5h", 18_000_000, "assumed"],
		]);
		// Anthropic's fixed windows are the provider contract.
		expect(await spans({ five_hour: { utilization: 1 }, seven_day: { utilization: 2 } }, "anthropic")).toEqual([
			["five_hour", 18_000_000, "reported"],
			["seven_day", 604_800_000, "reported"],
		]);
	});

	it("keeps unknown Codex durations explicit instead of mislabeling them", async () => {
		const { service } = harness([
			{ body: { rate_limit: { primary_window: { used_percent: 100, limit_window_seconds: 3600 } } } },
		]);
		expect((await service.get(ctx, "openai-codex")).windows[0]?.name).toBe("3600s");
		expect(service.decisionFor({ provider: "openai-codex", id: "gpt-5" }).block).toBe(true);
	});

	it("sends the Codex account id from the access token, and omits it when not decodable", async () => {
		const body = { rate_limit: { primary_window: { used_percent: 1 } } };
		const withId = harness([{ body }], jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" } }));
		await withId.service.get(ctx, "openai-codex");
		expect(withId.requests[0]?.headers["ChatGPT-Account-Id"]).toBe("acct-123");

		const opaque = harness([{ body }], "opaque-token");
		await opaque.service.get(ctx, "openai-codex");
		expect(opaque.requests[0]?.headers).not.toHaveProperty("ChatGPT-Account-Id");

		const malformed = harness([{ body }], "header.not-json.signature");
		await malformed.service.get(ctx, "openai-codex");
		expect(malformed.requests[0]?.headers).not.toHaveProperty("ChatGPT-Account-Id");
	});

	it("does not treat a paid Codex credit balance as included capacity", async () => {
		const { service } = harness([
			{
				body: {
					rate_limit: { primary_window: { used_percent: 100, reset_at: 1_700_000_100 } },
					credits: { has_credits: true, unlimited: false, balance: "12.00" },
				},
			},
		]);
		await service.get(ctx, "openai-codex");
		const decision = service.decisionFor({ provider: "openai-codex", id: "gpt-5.6-sol" });
		expect(decision.block).toBe(true);
	});

	it("blocks an exhausted Codex window even when credits.unlimited is true", async () => {
		const { service } = harness([
			{
				body: {
					rate_limit: { primary_window: { used_percent: 100 } },
					credits: { has_credits: true, unlimited: true },
				},
			},
		]);
		await service.get(ctx, "openai-codex");
		expect(service.decisionFor({ provider: "openai-codex", id: "gpt-5-codex" }).block).toBe(true);
	});

	it.each(["openrouter", "__proto__", "constructor", "toString"])(
		"does not resolve credentials for unknown collector %s",
		async (provider) => {
			const { service, requests, tokens } = harness([{ body: {} }]);
			expect((await service.get(ctx, provider)).status).toBe("unavailable");
			expect(requests).toHaveLength(0);
			expect(tokens).toHaveLength(0);
		},
	);

	it("renders prompt text in stable buckets", async () => {
		const render = async (utilization: number) => {
			const { service } = harness([
				{
					body: {
						five_hour: { utilization, resets_at: FUTURE_RESET },
						seven_day: { utilization: 100, resets_at: "2023-11-15T00:00:59Z" },
					},
				},
			]);
			const snapshot = await service.get(ctx, "anthropic");
			return service.formatForPrompt(snapshot);
		};
		expect(await render(31)).toBe(await render(44));
		expect(await render(31)).toBe("five_hour 25-50%; seven_day exhausted until 2023-11-15T00:00Z");
		expect(await render(10)).toMatch(/^five_hour <25%/);
		expect(await render(60)).toMatch(/^five_hour 50-75%/);
		expect(await render(99)).toMatch(/^five_hour 75-100%/);

		const { service } = harness([{ body: { five_hour: { utilization: 100 } } }]);
		const snapshot = await service.get(ctx, "anthropic");
		expect(service.formatForPrompt(snapshot)).toBe("five_hour exhausted, reset unknown");
		// Stale keeps last-known buckets so the prompt prefix survives a cache expiry.
		expect(service.formatForPrompt({ ...snapshot, status: "stale", message: "volatile detail" })).toBe(
			"five_hour exhausted, reset unknown",
		);
		expect(service.formatForPrompt({ ...snapshot, status: "stale", windows: [] })).toBe("usage stale");
		expect(service.formatForPrompt(undefined)).toBe("usage unavailable");
	});

	it("throttles manual refresh independently per provider", async () => {
		const fetch = vi.fn(
			async (url: string) =>
				new Response(
					JSON.stringify(
						url.includes("anthropic")
							? { five_hour: { utilization: 10 } }
							: { rate_limit: { primary_window: { used_percent: 20 } } },
					),
					{ status: 200 },
				),
		);
		const service = new UsageService({ fetch, now: () => T0, getAccessToken: async () => "token" });

		expect((await service.get(ctx, "anthropic", { force: true })).status).toBe("available");
		expect((await service.get(ctx, "openai-codex", { force: true })).status).toBe("available");
		expect((await service.get(ctx, "anthropic", { force: true })).message).toBe(
			"Manual refresh is limited to once per minute.",
		);
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	it("converts credential lookup failures into a safe error snapshot", async () => {
		const service = new UsageService({
			fetch: vi.fn(),
			now: () => T0,
			getAccessToken: async () => {
				throw new Error("secret auth backend detail");
			},
		});
		const snapshot = await service.get(ctx, "anthropic");
		expect(snapshot.status).toBe("error");
		expect(snapshot.message).toBe("OAuth credential lookup failed.");
	});

	it("uses the host defaults for the collector and credential lookup", async () => {
		const fetch = vi.fn(async () => new Response(JSON.stringify({ five_hour: { utilization: 42 } })));
		vi.stubGlobal("fetch", fetch);
		try {
			const getApiKeyForProvider = vi.fn(async () => "host-token");
			const service = new UsageService();
			const snapshot = await service.get({ modelRegistry: { getApiKeyForProvider } } as never, "anthropic");
			expect(snapshot).toMatchObject({ status: "available", windows: [{ usedPercent: 42 }] });
			expect(getApiKeyForProvider).toHaveBeenCalledWith("anthropic");
			expect(fetch).toHaveBeenCalledWith(
				"https://api.anthropic.com/api/oauth/usage",
				expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer host-token" }) }),
			);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("converts unexpected fetch failures into a safe error snapshot", async () => {
		const service = new UsageService({
			fetch: async () => {
				throw new Error("transport detail");
			},
			now: () => T0,
			getAccessToken: async () => "token",
		});
		expect(await service.get(ctx, "anthropic")).toMatchObject({
			status: "error",
			message: "Usage request failed.",
		});
	});

	it("bounds a stalled credential owner without implementing OAuth refresh itself", async () => {
		vi.useFakeTimers();
		try {
			const lookup = vi.fn(() => new Promise<string>(() => {}));
			const fetch = vi.fn();
			const service = new UsageService({ fetch, now: () => T0, getAccessToken: lookup });
			let result: Awaited<ReturnType<UsageService["get"]>> | undefined;
			const pending = service.get(ctx, "anthropic").then((snapshot) => {
				result = snapshot;
			});
			await vi.advanceTimersByTimeAsync(10_000);
			expect(result).toMatchObject({ status: "error", message: "OAuth credential lookup timed out." });
			await pending;
			expect(fetch).not.toHaveBeenCalled();
			await service.get(ctx, "anthropic");
			expect(lookup).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("reports caller cancellation separately from a request timeout", async () => {
		const controller = new AbortController();
		controller.abort();
		const fetch = vi.fn();
		const service = new UsageService({ fetch, now: () => T0, getAccessToken: async () => "token" });
		const snapshot = await service.get(ctx, "anthropic", { signal: controller.signal });
		expect(snapshot).toMatchObject({ status: "error", message: "Usage request was cancelled." });
		expect(fetch).not.toHaveBeenCalled();
	});

	it("deduplicates concurrent fresh reads per provider", async () => {
		let resolveFetch!: (response: Response) => void;
		const fetch = vi.fn(
			() =>
				new Promise<Response>((resolve) => {
					resolveFetch = resolve;
				}),
		);
		const service = new UsageService({ fetch, now: () => T0, getAccessToken: async () => "token" });

		const first = service.get(ctx, "anthropic", { fresh: true });
		const second = service.get(ctx, "anthropic", { fresh: true });
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
		resolveFetch(new Response(JSON.stringify({ five_hour: { utilization: 20 } }), { status: 200 }));

		const results = await Promise.all([first, second]);
		expect(results.map((result) => result.status)).toEqual(["available", "available"]);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("detaches a cancelled caller without aborting a shared refresh", async () => {
		let resolveFetch!: (response: Response) => void;
		let requestSignal: AbortSignal | undefined;
		const fetch = vi.fn((_url: string, init: RequestInit) => {
			requestSignal = init.signal as AbortSignal;
			return new Promise<Response>((resolve) => {
				resolveFetch = resolve;
			});
		});
		const service = new UsageService({ fetch, now: () => T0, getAccessToken: async () => "token" });
		const controller = new AbortController();

		const cancelled = service.get(ctx, "anthropic", { fresh: true, signal: controller.signal });
		const live = service.get(ctx, "anthropic", { fresh: true });
		await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
		controller.abort();

		expect((await cancelled).message).toBe("Usage request was cancelled.");
		expect(requestSignal?.aborted).toBe(false);
		resolveFetch(new Response(JSON.stringify({ five_hour: { utilization: 20 } }), { status: 200 }));
		expect((await live).status).toBe("available");
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	it("does not block on a known reset that has already passed, even on fresh data", async () => {
		const { service, clock } = harness([
			{ body: { five_hour: { utilization: 100, resets_at: new Date(T0 + 1000).toISOString() } } },
		]);
		await service.get(ctx, "anthropic");
		expect(service.decisionFor(SONNET).block).toBe(true);
		clock.now = T0 + 2 * MINUTE;
		expect(service.decisionFor(SONNET).block).toBe(false);
	});
});

describe("UsageService.decisionFor scope", () => {
	it("reports the exhausted window's scope and families so marks cover the right models", async () => {
		const { service } = harness([
			{ body: { five_hour: { utilization: 1 }, seven_day_sonnet: { utilization: 100, resets_at: FUTURE_RESET } } },
		]);
		await service.get(ctx, "anthropic");
		expect(service.decisionFor(SONNET)).toMatchObject({
			block: true,
			scope: "model",
			families: ["sonnet"],
			resetAt: FUTURE_RESET_MS,
		});
		expect(service.decisionFor({ provider: "anthropic", id: "claude-opus-5-5" }).block).toBe(false);
	});
});

// Characterization (#311): Anthropic plans without a 5h quota. These pin existing behavior.
describe("Anthropic snapshots without a 5h window", () => {
	const SEVEN_DAY = { utilization: 10, resets_at: FUTURE_RESET };

	it.each([
		["absent", {}],
		["null", { five_hour: null }],
		["null utilization", { five_hour: { utilization: null, resets_at: null } }],
	])("five_hour %s: only seven_day is kept, it never blocks, and the prompt omits 5h", async (_name, extra) => {
		const { service } = harness([{ body: { ...extra, seven_day: SEVEN_DAY } }]);
		const snapshot = await service.get(ctx, "anthropic");
		expect(snapshot.status).toBe("available");
		expect(snapshot.windows.map((window) => window.name)).toEqual(["seven_day"]);
		expect(service.decisionFor(SONNET)).toEqual({ block: false });
		expect(service.formatForPrompt(snapshot)).toBe("seven_day <25%");
		expect(scoreQuota(SONNET, snapshot, T0)).toMatchObject({ kind: "measured", window: "seven_day" });
	});

	it("keeps a reported idle 5h window (0% used, no reset) and scores it as idle", async () => {
		const { service } = harness([
			{ body: { five_hour: { utilization: 0, resets_at: null }, seven_day: { utilization: 50 } } },
		]);
		const snapshot = await service.get(ctx, "anthropic");
		expect(snapshot.windows[0]).toEqual({
			name: "five_hour",
			usedPercent: 0,
			resetAt: undefined,
			durationMs: 18_000_000,
			spanSource: "reported",
			scope: "provider",
			families: undefined,
		});
		// An idle window scores 1 (full quota over the whole span), so the 50%-used weekly limits.
		expect(scoreQuota(SONNET, snapshot, T0)).toMatchObject({ kind: "measured", window: "seven_day", score: 0.5 });
		expect(service.decisionFor(SONNET)).toEqual({ block: false });
	});

	it("still gates a family on its model window when 5h is absent", async () => {
		const { service } = harness([{ body: { seven_day: SEVEN_DAY, seven_day_opus: { utilization: 100 } } }]);
		await service.get(ctx, "anthropic");
		expect(service.decisionFor({ provider: "anthropic", id: "claude-opus-5" })).toMatchObject({
			block: true,
			window: "seven_day_opus",
			scope: "model",
		});
		expect(service.decisionFor(SONNET)).toEqual({ block: false });
	});

	it("keeps an Anthropic reset bounded on rollback using the default elapsed clock", async () => {
		let wall = T0;
		let elapsed = 0;
		const resetAt = T0 + 2 * MINUTE;
		const usage = new UsageService({
			fetch: async () => Response.json({ five_hour: { utilization: 100, resets_at: new Date(resetAt).toISOString() } }),
			now: () => wall,
			getAccessToken: async () => "synthetic",
		});
		const router = new Router(usage, new ProviderDenialLatch(), () => wall);
		const env: RouteEnv = { resolve: () => undefined };
		const ref = `${SONNET.provider}/${SONNET.id}`;
		const admit = () => router.admit(ref, new Map(), env);
		const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
		try {
			await usage.get(ctx, SONNET.provider);
			expect(admit()).toEqual({ ok: false, resetAt, wait: true });
			wall = T0 - 2 * MINUTE;
			elapsed = MINUTE;
			expect(admit()).toEqual({ ok: false, resetAt: T0 - MINUTE, wait: true });
			elapsed = 2 * MINUTE;
			expect(admit()).toEqual({ ok: true, resolvedModel: ref });
		} finally {
			clock.mockRestore();
		}
	});

	it("a fresh read replaces a stale cached exhausted 5h, so admission stops parking", async () => {
		const { service, clock, requests } = harness([
			{ body: { five_hour: { utilization: 100, resets_at: FUTURE_RESET }, seven_day: SEVEN_DAY } },
			{ body: "unavailable", status: 503 },
			{ body: { seven_day: SEVEN_DAY } },
		]);
		// End to end through the router: the same admission subagent dispatches go through.
		const router = new Router(service, new ProviderDenialLatch(), () => clock.now);
		// A physical ref never resolves chain entries or refreshes, so the env is inert.
		const env: RouteEnv = { resolve: () => undefined };
		const admit = () => router.admit(`${SONNET.provider}/${SONNET.id}`, new Map(), env);
		const parked = { ok: false, resetAt: FUTURE_RESET_MS, wait: true };
		await service.get(ctx, "anthropic");
		expect(service.decisionFor(SONNET)).toMatchObject({ block: true, window: "five_hour" });
		expect(admit()).toEqual(parked);
		clock.now += 6 * MINUTE;
		const stale = await service.get(ctx, "anthropic");
		// Failed refresh: the cached window survives and its future reset keeps blocking.
		expect(stale.status).toBe("stale");
		expect(stale.windows.map((window) => window.name)).toEqual(["five_hour", "seven_day"]);
		expect(service.decisionFor(SONNET)).toMatchObject({ block: true, window: "five_hour" });
		expect(router.blockedBy(SONNET)).toEqual({ reason: "five_hour exhausted", resetAt: FUTURE_RESET_MS });
		expect(admit()).toEqual(parked);
		clock.now += MINUTE + 1; // first backoff step
		const fresh = await service.get(ctx, "anthropic");
		expect(requests).toHaveLength(3);
		expect(fresh.status).toBe("available");
		expect(fresh.windows.map((window) => window.name)).toEqual(["seven_day"]);
		expect(service.peek("anthropic")?.windows.map((window) => window.name)).toEqual(["seven_day"]);
		expect(service.decisionFor(SONNET)).toEqual({ block: false });
		expect(router.blockedBy(SONNET)).toBeUndefined();
		expect(admit()).toEqual({ ok: true, resolvedModel: `${SONNET.provider}/${SONNET.id}` });
	});

	it("every Anthropic key null is an unsupported shape (error, then backoff)", async () => {
		const { service, clock, requests } = harness([
			{ body: { five_hour: null, seven_day: null, seven_day_opus: null, seven_day_sonnet: null } },
		]);
		const snapshot = await service.get(ctx, "anthropic");
		expect(snapshot).toMatchObject({
			status: "error",
			message: "Usage response had an unsupported shape.",
			windows: [],
		});
		clock.now += 10_000;
		expect((await service.get(ctx, "anthropic", { fresh: true })).message).toMatch(/Backing off/);
		expect(requests).toHaveLength(1);
		expect(service.decisionFor(SONNET)).toEqual({ block: false });
	});
});

describe("UsageService payload shapes", () => {
	it.each([
		["a non-object Anthropic body", "anthropic", "maintenance"],
		["a Codex body without rate_limit", "openai-codex", { credits: { has_credits: true } }],
		["a Codex body whose windows carry no used_percent", "openai-codex", { rate_limit: { primary_window: {} } }],
	])("treats %s as an unsupported shape", async (_label, provider, body) => {
		const { service } = harness([{ body }]);
		expect(await service.get(ctx, provider)).toMatchObject({
			status: "error",
			message: "Usage response had an unsupported shape.",
		});
	});

	it("skips a Codex window without used_percent and keeps the other", async () => {
		const { service } = harness([
			{ body: { rate_limit: { primary_window: { used_percent: "18" }, secondary_window: { used_percent: 37 } } } },
		]);
		const snapshot = await service.get(ctx, "openai-codex");
		expect(snapshot.windows.map(({ name, usedPercent }) => ({ name, usedPercent }))).toEqual([
			{ name: "7d", usedPercent: 37 },
		]);
	});

	it.each([
		["no chatgpt_account_id", {}],
		["an empty chatgpt_account_id", { chatgpt_account_id: "" }],
	])("omits the Codex account id when the token's auth claim has %s", async (_label, claim) => {
		const body = { rate_limit: { primary_window: { used_percent: 1 } } };
		const { service, requests } = harness([{ body }], jwt({ "https://api.openai.com/auth": claim }));
		await service.get(ctx, "openai-codex");
		expect(requests[0]?.headers).toEqual({ Authorization: `Bearer ${jwt({ "https://api.openai.com/auth": claim })}` });
	});

	it.each(["0", "soon", new Date(T0 - MINUTE).toUTCString()])(
		"falls back to the backoff step when Retry-After is %s",
		async (retryAfter) => {
			const { service, clock, requests } = harness([
				{ body: "slow down", status: 429, headers: { "Retry-After": retryAfter } },
				{ body: { five_hour: { utilization: 1 } } },
			]);
			await service.get(ctx, "anthropic");
			clock.now += MINUTE - 1;
			expect((await service.get(ctx, "anthropic")).message).toMatch(/Backing off/);
			expect(requests).toHaveLength(1);
			clock.now += 1;
			expect((await service.get(ctx, "anthropic")).status).toBe("available");
			expect(requests).toHaveLength(2);
		},
	);

	it("reports a transport AbortError that the request timeout did not cause as a cancellation", async () => {
		const service = new UsageService({
			fetch: async () => {
				throw new DOMException("The operation was aborted.", "AbortError");
			},
			now: () => T0,
			getAccessToken: async () => "token",
		});
		expect(await service.get(ctx, "anthropic")).toMatchObject({
			status: "error",
			message: "Usage request was cancelled.",
		});
	});

	it.each(["cached", "stale"] as const)("does not revive a %s reset after rollback", async (source) => {
		const HOUR = 60 * MINUTE;
		let wall = T0;
		let elapsed = 0;
		let fail = false;
		const resetAt = new Date(T0 + 2 * HOUR).toISOString();
		const service = new UsageService({
			fetch: async () =>
				fail
					? new Response(null, { status: 503 })
					: Response.json({ five_hour: { utilization: 100, resets_at: resetAt } }),
			now: () => wall,
			monotonicNow: () => elapsed,
			getAccessToken: async () => "token",
		});
		const router = new Router(service, new ProviderDenialLatch(), () => wall);
		const env: RouteEnv = { resolve: (entry) => ({ ...entry, api: "test" }) as never };
		const admit = () => router.admit(`${SONNET.provider}/${SONNET.id}`, new Map(), env);
		await service.get(ctx, SONNET.provider);
		if (source === "stale") {
			fail = true;
			expect((await service.get(ctx, SONNET.provider, { force: true })).status).toBe("stale");
		}
		expect(admit()).toEqual({ ok: false, resetAt: T0 + 2 * HOUR, wait: true });
		wall = T0 - HOUR;
		elapsed = HOUR / 2;
		expect(admit()).toEqual({ ok: false, resetAt: T0 + HOUR / 2, wait: true });
		elapsed = 2 * HOUR;
		expect(admit()).toEqual({ ok: true, resolvedModel: `${SONNET.provider}/${SONNET.id}` });
	});

	it("does not revive overlapping cached resets after rollback", async () => {
		const HOUR = 60 * MINUTE;
		let wall = T0;
		let elapsed = 0;
		const service = new UsageService({
			fetch: async () =>
				Response.json({
					five_hour: { utilization: 100, resets_at: new Date(T0 + 4 * HOUR).toISOString() },
					seven_day_sonnet: { utilization: 100, resets_at: new Date(T0 + 2 * HOUR).toISOString() },
				}),
			now: () => wall,
			monotonicNow: () => elapsed,
			getAccessToken: async () => "synthetic",
		});
		const router = new Router(service, new ProviderDenialLatch(), () => wall);
		const admit = () =>
			router.admit(`${SONNET.provider}/${SONNET.id}`, new Map(), {
				resolve: (entry) => ({ ...entry, api: "test" }) as never,
			});
		await service.get(ctx, SONNET.provider);
		wall = T0 + 3 * HOUR;
		expect(admit()).toEqual({ ok: false, resetAt: T0 + 4 * HOUR, wait: true });
		wall = T0;
		elapsed = HOUR;
		expect(admit()).toEqual({ ok: true, resolvedModel: `${SONNET.provider}/${SONNET.id}` });
	});
});

describe("UsageService.format", () => {
	const service = new UsageService({ fetch: vi.fn(), now: () => T0, getAccessToken: async () => "token" });

	it("says when usage was never checked", () => {
		expect(service.format(undefined)).toBe("usage unavailable (not checked)");
	});

	it("names a non-available status with its message, or not available without one", () => {
		const base = { provider: "anthropic", windows: [], retrievedAt: T0, expiresAt: T0 };
		expect(service.format({ ...base, status: "error", message: "Usage request failed." })).toBe(
			"usage error: Usage request failed.",
		);
		expect(service.format({ ...base, status: "unavailable" })).toBe("usage unavailable: not available");
	});

	it("renders each window's rounded use and a local reset time only when the reset is known", () => {
		const text = service.format({
			provider: "anthropic",
			status: "available",
			retrievedAt: T0,
			expiresAt: T0 + 5 * MINUTE,
			windows: [
				{
					name: "five_hour",
					usedPercent: 24.6,
					resetAt: FUTURE_RESET_MS,
					durationMs: 5 * 60 * MINUTE,
					scope: "provider",
				},
				{ name: "seven_day", usedPercent: 42.4, durationMs: 7 * 24 * 60 * MINUTE, scope: "provider" },
			],
		});
		expect(text).toBe(
			`five_hour 25% used, resets ${new Date(FUTURE_RESET_MS).toLocaleTimeString()}; seven_day 42% used`,
		);
	});
});

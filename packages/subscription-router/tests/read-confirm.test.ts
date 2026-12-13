/**
 * Read-confirmed marks on a retry with no requester (#1720). Plain modules and a fake usage transport only:
 * no Pi host, fork or stock runtime. The stock behavior this serves (route call order, `request.failed`) is NOT measured.
 */
import { describe, expect, it, vi } from "vitest";
import type { Profile, ProviderConfig } from "../src/config.ts";
import { confirmEvidence, FailureHistory, type UsageRead } from "../src/evidence.ts";
import { ExhaustionTracker } from "../src/exhaustion.ts";
import { markReadConfirmed, readOnlyRefresh } from "../src/read-confirm.ts";
import { type RouteEnv, Router } from "../src/router.ts";
import { UsageService } from "../src/usage.ts";

const T0 = 1_700_000_000_000;
const profile: Profile = {
	id: "owned",
	name: "Owned",
	chain: [
		{ provider: "anthropic", id: "sonnet" },
		{ provider: "openai-codex", id: "terra" },
	],
};
const model = (provider: string, id: string) => ({ provider, id, api: "test" }) as never;
const failed = (errorMessage: string, provider = "anthropic", id = "sonnet") => ({
	model: model(provider, id),
	message: { role: "assistant", content: [], stopReason: "error", errorMessage, timestamp: T0 } as never,
});

function setup(utilization: number, declarations: Record<string, ProviderConfig> = {}) {
	const fetch = vi.fn(
		async () =>
			new Response(JSON.stringify({ five_hour: { utilization, resets_at: new Date(T0 + 3_600_000).toISOString() } })),
	);
	const usage = new UsageService({ fetch, now: () => T0, getAccessToken: async () => "synthetic" });
	const tracker = new ExhaustionTracker(() => T0);
	const router = new Router(usage, tracker, () => T0);
	const read: UsageRead = {
		get: (provider, options) => usage.get({ modelRegistry: {} } as never, provider, options),
		decisionFor: (m, snapshot) => usage.decisionFor(m, snapshot),
	};
	const env: RouteEnv = { resolve: () => undefined, refresh: readOnlyRefresh(read, declarations) };
	return { fetch, tracker, router, env, read };
}

const mark = async (s: ReturnType<typeof setup>, request: Parameters<typeof markReadConfirmed>[2]) =>
	markReadConfirmed(s.router, profile, request, s.env);

describe("markReadConfirmed", () => {
	it("records a shared mark when a fresh read shows the failed model exhausted", async () => {
		const s = setup(100);
		await mark(s, { failed: failed("insufficient_quota") });
		expect(s.fetch).toHaveBeenCalledTimes(1);
		expect(s.tracker.active()).toMatchObject([{ provider: "anthropic" }]);
		expect(s.tracker.active()[0]).not.toHaveProperty("evidence");
	});

	it("records nothing when the read shows quota left, the error is not quota, or the model is not in the profile", async () => {
		const open = setup(10);
		await mark(open, { failed: failed("insufficient_quota") });
		expect(open.fetch).toHaveBeenCalledTimes(1);
		expect(open.tracker.active()).toEqual([]);
		for (const request of [
			{ failed: failed("overloaded_error") },
			{ failed: failed("insufficient_quota", "synthetic", "other") },
			{},
		]) {
			const s = setup(100);
			await mark(s, request);
			expect(s.fetch).not.toHaveBeenCalled();
			expect(s.tracker.active()).toEqual([]);
		}
	});

	it("never reads for a denied provider and records nothing after an abort", async () => {
		const denied = setup(100);
		denied.tracker.deny("anthropic");
		await mark(denied, { failed: failed("insufficient_quota") });
		expect(denied.fetch).not.toHaveBeenCalled();
		const aborted = setup(100);
		await mark(aborted, { failed: failed("insufficient_quota"), signal: AbortSignal.abort() });
		expect(aborted.tracker.active()).toEqual([]);
	});

	it("never throws: a failing read leaves the retry as it was", async () => {
		const s = setup(100);
		s.fetch.mockRejectedValue(new Error("synthetic outage"));
		await expect(mark(s, { failed: failed("insufficient_quota") })).resolves.toBeUndefined();
		expect(s.tracker.active()).toEqual([]);
		const thrower = { confirm: async () => Promise.reject(new Error("boom")) };
		await expect(
			markReadConfirmed(thrower as never, profile, { failed: failed("insufficient_quota") }, s.env),
		).resolves.toBeUndefined();
	});
});

describe("readOnlyRefresh", () => {
	it("never produces a failure-inferred decision, where the full chain would", async () => {
		const billing = failed("402: prepayment credits depleted", "google", "gemini");
		const declared: Record<string, ProviderConfig> = { google: { evidence: ["failure"] } };
		const read: UsageRead = {
			get: async () => {
				throw new Error("no usage source is read for an uncollected provider here");
			},
			decisionFor: () => {
				throw new Error("unreachable");
			},
		};
		const context = { model: billing.model, failedAt: T0, signal: undefined, message: billing.message };
		// Sanity: the declared failure-only chain would infer a block for this failure.
		const full = await confirmEvidence(read, new FailureHistory(), declared.google)(context);
		expect(full?.block).toBe(true);
		expect(full?.evidence).toBeDefined();
		// The read-only chain is forced to `read`: this provider has no usage source, so it abstains.
		const refresh = readOnlyRefresh({ ...read, get: async () => ({ unavailable: true }) as never }, declared);
		expect(await refresh(billing.model, undefined, T0, billing.message)).toBeUndefined();
	});

	it("keeps the provider's other declarations, such as the never-mark rules", async () => {
		const s = setup(100, { anthropic: { failure: { repeat: { count: 2, withinMinutes: 10 } } } });
		await mark(s, { failed: failed("403 permission denied: quota project") });
		expect(s.tracker.active()).toEqual([]);
	});
});

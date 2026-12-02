/** Confirmation identity follows the failed message, not its wall timestamp. */
import { expect, it } from "vitest";
import { FailureHistory } from "../src/evidence.ts";
import { type RouterUsage, routeEnv } from "../src/index.ts";
import { UsageService } from "../src/usage.ts";

const T0 = 1_700_000_000_000;
const ctx = {} as never;
const body = () => new Response(JSON.stringify({ five_hour: { utilization: 100 } }));

it("fails closed when injected usage cannot capture a failure boundary", async () => {
	const service = new UsageService({
		now: () => T0,
		getAccessToken: async () => "synthetic",
		fetch: async () => body(),
	});
	await service.get(ctx, "anthropic");
	const usage = {
		get: service.get.bind(service),
		peek: service.peek.bind(service),
		decisionFor: service.decisionFor.bind(service),
		observeResets: service.observeResets.bind(service),
		format: service.format.bind(service),
		formatForPrompt: service.formatForPrompt.bind(service),
	} satisfies RouterUsage;
	const env = routeEnv(ctx, usage, { declarations: {}, history: new FailureHistory() });
	const failed = { timestamp: T0 - 1, stopReason: "error" as const, errorMessage: "insufficient_quota" };
	expect(await env.refresh({ provider: "anthropic", id: "test" }, undefined, failed.timestamp, failed)).toBeUndefined();
});

it("preserves failure-only evidence without boundary support", async () => {
	const service = new UsageService({
		now: () => T0,
		getAccessToken: async () => "synthetic",
		fetch: async () => body(),
	});
	let reads = 0;
	const usage = {
		get: async (...args: Parameters<RouterUsage["get"]>) => {
			reads++;
			return service.get(...args);
		},
		peek: service.peek.bind(service),
		decisionFor: service.decisionFor.bind(service),
		observeResets: service.observeResets.bind(service),
		format: service.format.bind(service),
		formatForPrompt: service.formatForPrompt.bind(service),
	} satisfies RouterUsage;
	const env = routeEnv(ctx, usage, {
		declarations: { anthropic: { evidence: ["failure"] } },
		history: new FailureHistory(),
	});
	const failed = {
		timestamp: T0,
		stopReason: "error" as const,
		errorMessage: "429: retry in 120s",
	};
	expect((await env.refresh({ provider: "anthropic", id: "test" }, undefined, T0, failed))?.block).toBe(true);
	expect(reads).toBe(0);
	const fallback = routeEnv(ctx, usage, {
		declarations: { anthropic: { fallbackOnReadError: true } },
		history: new FailureHistory(),
	});
	expect((await fallback.refresh({ provider: "anthropic", id: "test" }, undefined, T0, failed))?.block).toBe(true);
	expect(reads).toBe(0);
});

it("shares a read during reentrant credential lookup", async () => {
	let calls = 0;
	let reentered = false;
	let nested: Promise<unknown> | undefined;
	const failed = { timestamp: T0, stopReason: "error" as const, errorMessage: "insufficient_quota" };
	const model = { provider: "anthropic", id: "test" };
	const service = new UsageService({
		now: () => T0,
		getAccessToken: async () => {
			if (!reentered) {
				reentered = true;
				nested = env.refresh(model, undefined, T0, failed);
			}
			return "synthetic";
		},
		fetch: async () => {
			calls++;
			return body();
		},
	});
	const env = routeEnv(ctx, service, { declarations: {}, history: new FailureHistory() });
	await env.refresh(model, undefined, T0, failed);
	await nested;
	expect(calls).toBe(1);
});

it("shares one boundary and read for repeated confirmations of the same failure", async () => {
	let calls = 0;
	const service = new UsageService({
		now: () => T0,
		getAccessToken: async () => "synthetic",
		fetch: async () => {
			calls++;
			return body();
		},
	});
	const env = routeEnv(ctx, service, { declarations: {}, history: new FailureHistory() });
	const failed = { timestamp: T0, stopReason: "error" as const, errorMessage: "insufficient_quota" };
	const model = { provider: "anthropic", id: "test" };
	const result = await Promise.all([
		env.refresh(model, undefined, T0, failed),
		env.refresh(model, undefined, T0, failed),
	]);
	expect(result.map((decision) => decision?.block)).toEqual([true, true]);
	expect(calls).toBe(1);
	await env.refresh(model, undefined, T0, { ...failed });
	expect(calls).toBe(2);
	await env.refresh(model, undefined, T0);
	expect(calls).toBe(3);
});

import assert from "node:assert/strict";
import { test } from "vitest";
import { BraveRateLimitCoordinator, parseBraveRateLimitHeaders, parseRetryAfterMs } from "../src/brave-rate-limit.ts";

test("policy entries without a window and malformed buckets are tolerated", () => {
	const headers = new Headers({
		"x-ratelimit-limit": "1, abc, 3",
		"x-ratelimit-policy": "nonsense, 1;w=1, 3;w=5",
		"x-ratelimit-remaining": "0, 0, 1",
		"x-ratelimit-reset": "1, 1, 2",
	});
	assert.deepEqual(parseBraveRateLimitHeaders(headers), [
		{ limit: 1, windowSeconds: null, remaining: 0, resetSeconds: 1 },
		{ limit: 3, windowSeconds: 5, remaining: 1, resetSeconds: 2 },
	]);
});

test("Retry-After accepts seconds, dates and rejects garbage", () => {
	assert.equal(parseRetryAfterMs(new Headers({ "retry-after": "2" })), 2000);
	assert.equal(parseRetryAfterMs(new Headers({ "retry-after": "soon" }), 0), null);
	assert.equal(parseRetryAfterMs(new Headers({ "retry-after": new Date(5000).toUTCString() }), 1000), 4000);
	assert.equal(parseRetryAfterMs(new Headers()), null);
});

test("the default sleep is interrupted by an abort signal", async () => {
	const limiter = new BraveRateLimitCoordinator({ safetyMarginMs: 0 });
	const controller = new AbortController();
	setTimeout(() => controller.abort(), 10);
	await assert.rejects(limiter.waitForRetry(5000, controller.signal), /Aborted/);
});

test("the default sleep waits out a short cooldown and rejects pre-aborted signals", async () => {
	const limiter = new BraveRateLimitCoordinator({ safetyMarginMs: 0 });
	await limiter.waitForRetry(5);
	const controller = new AbortController();
	controller.abort();
	limiter.recordRetryDelay(5000);
	await assert.rejects(limiter.waitForRecordedCooldown(controller.signal), /Aborted/);
});

test("run rejects for a pre-aborted signal and while queued behind a cooldown", async () => {
	const limiter = new BraveRateLimitCoordinator({ safetyMarginMs: 0 });
	const pre = new AbortController();
	pre.abort();
	await assert.rejects(
		limiter.run(async () => 1, pre.signal),
		/Aborted/,
	);
	limiter.recordRetryDelay(5000);
	const controller = new AbortController();
	const pending = limiter.run(async () => 1, controller.signal);
	controller.abort();
	await assert.rejects(pending, /Aborted/);
});

import { expect, it } from "vitest";
import { isProviderDenied, parseAllowanceExhaustion } from "../src/failure.ts";

const DENIED = "Service is disabled for this credential.";
const body = (message: string, details: unknown[] = []) =>
	JSON.stringify({ error: { code: 403, message, ...(details.length ? { details } : {}) } });
const rpc = (type: string, fields: Record<string, unknown>) => ({
	"@type": `type.googleapis.com/google.rpc.${type}`,
	...fields,
});

it.each([
	[body(DENIED), true],
	[body(DENIED, [rpc("ErrorInfo", { reason: "SERVICE_DISABLED" })]), true],
	[body(DENIED, [rpc("ErrorInfo", { reason: "UNAVAILABLE" })]), false],
	[body(DENIED, [rpc("RetryInfo", { retryDelay: "30s" })]), false],
	[body(DENIED, [rpc("QuotaFailure", { violations: [] })]), true],
	// A body cut mid-message is incomplete, so it never latches a denial.
	[`403: {"error":{"code":403,"message":"${DENIED}`, false],
	[`403: {"error":{"code":403,"message":"${DENIED}"`, false],
	[`403: {"error":{"details":[{"@type":"x"}],"code":403,"message":"${DENIED}`, false],
	['403: {"error":{"details":]', false],
	['403: {"error":true false}', false],
	['403: {"error":"opaque"}', false],
	["403: {oops", false],
	[`403: ${DENIED}`, true],
	[`403: {"error":{}} trailing`, false],
	[undefined, false],
	["", false],
])("isProviderDenied(%j) is %s", (text, denied) => {
	expect(isProviderDenied(text)).toBe(denied);
});

const NOW = Date.parse("2030-01-01T00:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Synthetic wordings only: what real providers say when a quota runs out is untested, and a refusal worded any
 * other way is not recognised at all. The period and the unit come from the wording `parseAllowanceExhaustion`
 * already matched; nothing is recognised for its period or its unit alone.
 */
it.each([
	["429: monthly quota exceeded, resets in 6h", { resetAt: NOW + 6 * HOUR, periodMs: 30 * DAY }],
	["429: You have reached your monthly usage limit.", { periodMs: 30 * DAY }],
	["429: limit of 500 requests per month", { periodMs: 30 * DAY, unit: "requests" }],
	["429: weekly usage limit reached, resets in 3d", { resetAt: NOW + 3 * DAY, periodMs: 7 * DAY }],
	["429: limit of 9000 tokens per week", { periodMs: 7 * DAY, unit: "tokens" }],
	["429: daily quota exceeded, resets in 6h", { resetAt: NOW + 6 * HOUR, periodMs: DAY }],
	["429: You have reached today's limit.", { periodMs: DAY }],
	["429: allowance per day used up", { periodMs: DAY }],
	// The unit is read only where the matched wording names tokens or requests, in any case.
	["429: Tokens Per Day used up, resets in 6h", { resetAt: NOW + 6 * HOUR, periodMs: DAY, unit: "tokens" }],
	["429: usage per month exceeded for requests", { periodMs: 30 * DAY }],
	["429: You have reached your daily limit of 500 requests per day.", { periodMs: DAY }],
	["429: 5-hour quota exceeded, resets in 2h", { resetAt: NOW + 2 * HOUR, periodMs: 5 * HOUR }],
	["429: 12 hours allowance exhausted", { periodMs: 12 * HOUR }],
	["429: You have reached your 3-hour limit.", { periodMs: 3 * HOUR }],
	["429: five-hour limit reached", { periodMs: 5 * HOUR }],
	// A period of no stated length teaches no limit: the reset alone is kept.
	["429: session limit exceeded, resets in 45m", { resetAt: NOW + 45 * 60_000 }],
	["429: You have reached your session limit for the weekly plan.", {}],
	["429: 0-hour quota exceeded", {}],
	// A reset that cannot be right is dropped; the period still stands.
	["429: daily quota exceeded, resets in 99d", { periodMs: DAY }],
])("parseAllowanceExhaustion(%j) reads the reset, the period and the unit", (text, parsed) => {
	expect(parseAllowanceExhaustion(text, NOW)).toEqual(parsed);
});

it.each([
	"429: rate limit exceeded, 100 requests per minute",
	"429: daily quota exceeded; tokens per minute limit reached",
	"429: limit: 0 requests per day",
	"503: daily quota exceeded, resets in 6h",
	"429: too many requests",
])("parseAllowanceExhaustion(%j) is no quota refusal", (text) => {
	expect(parseAllowanceExhaustion(text, NOW)).toBeUndefined();
});

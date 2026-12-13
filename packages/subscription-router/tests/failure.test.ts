import { expect, it } from "vitest";
import { isProviderDenied } from "../src/failure.ts";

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

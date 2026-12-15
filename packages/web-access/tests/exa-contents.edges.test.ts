import assert from "node:assert/strict";
import { test, vi } from "vitest";

vi.mock("node:dns/promises", async (original) => ({
	...(await original<typeof import("node:dns/promises")>()),
	lookup: async () => [{ address: "192.0.2.10", family: 4 }],
}));

import { freshImport, stubFetch, withConfig } from "./fixtures/harness.ts";

const url = "https://docs.example/page";
const key = "synthetic-exa-key";
const lookup = async () => [{ address: "192.0.2.10", family: 4 }];

async function load(apiKey?: string) {
	withConfig({ exaApiKey: apiKey }, { EXA_API_KEY: undefined });
	return freshImport<typeof import("../src/exa.ts")>("exa.ts");
}

test("requires an Exa key before doing any I/O", async () => {
	const { extractWithExa } = await load();
	const calls = stubFetch(Response.json({ results: [] }));
	await assert.rejects(extractWithExa(url), /requires exaApiKey/);
	assert.deepEqual(calls, []);
});

test("rejects malformed envelopes, preserves remote status and redacts credentials", async () => {
	const { extractWithExa } = await load(key);
	for (const [reply, expected] of [
		[new Response(key, { status: 503 }), /Exa contents error 503: \[redacted\]/i],
		[Response.json(null), /unexpected response shape/],
		[Response.json({ results: [], statuses: [null, { status: "ok" }, { status: "error" }] }), /unknown error/],
		[
			Response.json({ results: [], statuses: [{ status: "error", error: { tag: "not-found", httpStatusCode: 404 } }] }),
			/not-found \(HTTP 404\)/,
		],
	] as const) {
		stubFetch(reply);
		await assert.rejects(extractWithExa(url, undefined, { lookup }), expected);
	}
});

test("maps page text and optional metadata", async () => {
	const { extractWithExa } = await load(key);
	for (const results of [[], [{ text: null }], [{ text: "  " }]]) {
		stubFetch(Response.json({ results, statuses: [] }));
		assert.equal(await extractWithExa(url), null);
	}
	stubFetch(Response.json({ results: [{ text: " content " }] }));
	assert.deepEqual(await extractWithExa(url, new AbortController().signal, { lookup }), {
		url,
		title: "",
		content: "content",
		error: null,
	});
});

test("distinguishes caller abort, deadline and a non-Error transport failure", async () => {
	const { extractWithExa } = await load(key);
	const caller = new AbortController();
	stubFetch(() => {
		caller.abort();
		throw caller.signal.reason;
	});
	await assert.rejects(extractWithExa(url, caller.signal, { lookup }), /Aborted/);
	stubFetch(() => {
		throw `connection closed: ${key}`;
	});
	await assert.rejects(
		extractWithExa(url, undefined, { lookup }),
		(error: Error) => error.message.includes("connection closed") && !error.message.includes(key),
	);
	const deadline = new AbortController();
	vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
	stubFetch(() => {
		deadline.abort();
		throw deadline.signal.reason;
	});
	await assert.rejects(extractWithExa(url, undefined, { lookup, timeoutMs: 1250 }), /timed out after 1s/);
});

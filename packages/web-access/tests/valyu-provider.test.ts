import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineProviderContract } from "./fixtures/provider-contract.ts";

defineProviderContract({
	file: "valyu.ts",
	search: "searchWithValyu",
	available: "isValyuAvailable",
	configKey: "valyuApiKey",
	envKey: "VALYU_API_KEY",
	ok: { success: true, results: [] },
	missingKey: /Valyu API key not found/,
	httpError: /Valyu API error 401: denied .* token/,
	invalidJson: /Valyu API returned invalid JSON/,
});

async function search(body: unknown, options: Record<string, unknown> = {}) {
	withConfig({}, { VALYU_API_KEY: "key-abc-123" });
	const { searchWithValyu } = await freshImport("valyu.ts");
	const calls = stubFetch(json(body));
	return { result: await searchWithValyu("topic", options), request: () => JSON.parse(calls[0].init?.body as string) };
}

const ok = (...results: unknown[]) => ({ success: true, results });

test("the request carries domain filters and a recency start date", async () => {
	const plain = await search(ok());
	assert.deepEqual(Object.keys(plain.request()).sort(), ["max_num_results", "query"]);
	const filtered = await search(ok(), { domainFilter: ["keep.test", "-drop.test", "keep.test", "  ", ""] });
	assert.deepEqual(filtered.request().included_sources, ["keep.test"]);
	assert.deepEqual(filtered.request().excluded_sources, ["drop.test"]);
	assert.equal("excluded_sources" in (await search(ok(), { domainFilter: ["keep.test"] })).request(), false);
	assert.equal("included_sources" in (await search(ok(), { domainFilter: ["-drop.test"] })).request(), false);
	assert.deepEqual(Object.keys((await search(ok(), { domainFilter: [] })).request()).sort(), [
		"max_num_results",
		"query",
	]);
	for (const recency of ["day", "week", "month", "year"]) {
		assert.match((await search(ok(), { recencyFilter: recency })).request().start_date, /^\d{4}-\d{2}-\d{2}$/);
	}
	assert.equal("start_date" in (await search(ok(), { recencyFilter: "decade" as never })).request(), false);
});

test("results flatten whitespace, prefer content over description and optionally return inline content", async () => {
	const body = ok(
		{ url: " https://a.test/1 ", title: " A ", content: "body  text", description: "desc" },
		{ url: "https://b.test/2", description: "only description" },
		{ url: "https://c.test/3", title: 5, content: 7, description: 9 },
		{ url: "" },
		null,
		"scalar",
	);
	const plain = await search(body);
	assert.deepEqual(
		plain.result.results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["A", "https://a.test/1", "body text"],
			["Source 2", "https://b.test/2", "only description"],
			["Source 3", "https://c.test/3", ""],
		],
	);
	assert.equal(plain.result.inlineContent, undefined);
	const withContent = await search(body, { includeContent: true });
	assert.deepEqual(withContent.result.inlineContent, [
		{ url: "https://a.test/1", title: "A", content: "body text", error: null },
	]);
	assert.equal(
		(await search(ok({ url: "https://x.test", content: "" }), { includeContent: true })).result.inlineContent,
		undefined,
	);
	const many = ok(...Array.from({ length: 6 }, (_, i) => ({ url: `https://x.test/${i}` })));
	assert.equal((await search(many, { numResults: 2 })).result.results.length, 2);
});

test("malformed envelopes are rejected", async () => {
	for (const [body, pattern] of [
		["scalar", /expected an object envelope/],
		[[1], /expected an object envelope/],
		[{ success: false }, /expected success true/],
		[{ success: true }, /expected results array/],
	] as const) {
		await assert.rejects(search(body), pattern);
	}
});

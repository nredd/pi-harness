import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineProviderContract } from "./fixtures/provider-contract.ts";

defineProviderContract({
	file: "serper.ts",
	search: "searchWithSerper",
	available: "isSerperAvailable",
	configKey: "serperApiKey",
	envKey: "SERPER_API_KEY",
	ok: { organic: [] },
	missingKey: /Serper API key not found/,
	httpError: /Serper API error 401: denied .* token/,
	invalidJson: /Serper API returned invalid JSON/,
});

async function search(body: unknown, options: Record<string, unknown> = {}) {
	withConfig({}, { SERPER_API_KEY: "k" });
	const { searchWithSerper } = await freshImport("serper.ts");
	const calls = stubFetch(json(body));
	return { result: await searchWithSerper("topic", options), request: () => JSON.parse(calls[0].init?.body as string) };
}

test("results map titles, links and snippets and skip unusable entries", async () => {
	const { result } = await search({
		organic: [
			{ title: " A ", link: "https://a.test/1", snippet: "sa" },
			{ link: "https://b.test/2", title: "  " },
			null,
			"scalar",
			{ link: 3 },
			{ link: "" },
			{ title: "D", link: "https://d.test/4", snippet: 9 },
		],
	});
	assert.deepEqual(
		result.results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["A", "https://a.test/1", "sa"],
			["Source 2", "https://b.test/2", ""],
			["D", "https://d.test/4", ""],
		],
	);
});

test("the result limit and domain filters shape the request and the page", async () => {
	const many = { organic: Array.from({ length: 30 }, (_, i) => ({ link: `https://x.test/${i}` })) };
	const plain = await search(many, { numResults: 3 });
	assert.equal(plain.result.results.length, 3);
	assert.equal(plain.request().num, 3);
	assert.equal((await search(many, { numResults: 3, domainFilter: ["x.test"] })).request().num, 8);
	const body = {
		organic: [
			{ link: "https://docs.keep.test/a" },
			{ link: "https://keep.test/b" },
			{ link: "https://drop.test/c" },
			{ link: "https://ads.keep.test/d" },
			{ link: "not a url" },
		],
	};
	const one = await search(body, {
		domainFilter: ["keep.test", "-ads.keep.test", "keep.test", ""],
		recencyFilter: "week",
	});
	assert.equal(one.request().q, "topic site:keep.test -site:ads.keep.test");
	assert.equal(one.request().tbs, "qdr:w");
	assert.deepEqual(
		one.result.results.map((r: any) => r.url),
		["https://docs.keep.test/a", "https://keep.test/b"],
	);
	const two = await search(body, { domainFilter: ["keep.test", "drop.test"] });
	assert.equal(two.request().q, "topic (site:keep.test OR site:drop.test)");
	assert.equal("tbs" in two.request(), false);
	assert.equal((await search(body, { domainFilter: ["-drop.test"] })).result.results.length, 3);
});

test("malformed bodies are rejected", async () => {
	for (const [body, pattern] of [
		["scalar", /expected an object envelope/],
		[[1], /expected an object envelope/],
		[{ organic: "nope" }, /expected organic array/],
	] as const) {
		await assert.rejects(search(body), pattern);
	}
});

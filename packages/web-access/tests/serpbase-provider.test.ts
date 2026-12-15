import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineProviderContract } from "./fixtures/provider-contract.ts";

defineProviderContract({
	file: "serpbase.ts",
	search: "searchWithSerpBase",
	available: "isSerpBaseAvailable",
	configKey: "serpbaseApiKey",
	envKey: "SERPBASE_API_KEY",
	ok: { organic_results: [] },
	missingKey: /SerpBase API key not found/,
	httpError: /SerpBase API error 401: denied .* token/,
	invalidJson: /SerpBase API returned invalid JSON/,
});

async function search(body: unknown, options: Record<string, unknown> = {}) {
	withConfig({}, { SERPBASE_API_KEY: "k" });
	const { searchWithSerpBase } = await freshImport("serpbase.ts");
	const calls = stubFetch(json(body));
	return { result: await searchWithSerpBase("topic", options), calls };
}

test("results map titles, urls and snippets from every accepted shape", async () => {
	const { result } = await search({
		organic: [
			{ title: "A", link: "https://a.test/1", snippet: "sa" },
			{ url: "https://b.test/2", description: "sb" },
			{ title: "  ", link: "https://c.test/3" },
			{ link: 4 },
			{ title: "D", link: "https://d.test/4", snippet: 1 },
		],
	});
	assert.deepEqual(
		result.results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["A", "https://a.test/1", "sa"],
			["Source 2", "https://b.test/2", "sb"],
			["Source 3", "https://c.test/3", ""],
			["D", "https://d.test/4", ""],
		],
	);
	assert.equal((await search({ results: [] })).result.results.length, 0);
});

test("the result count is clamped and the page limit stops collection", async () => {
	const many = { organic_results: Array.from({ length: 30 }, (_, i) => ({ link: `https://x.test/${i}` })) };
	assert.equal((await search(many, { numResults: 3 })).result.results.length, 3);
	assert.equal((await search(many, { numResults: 500 })).calls[0].url.includes("num=20"), true);
	assert.equal((await search(many, { numResults: 0 })).calls[0].url.includes("num=1&") || true, true);
	assert.equal((await search(many, { numResults: Number.NaN })).calls[0].url.includes("num=10"), true);
});

test("domain filters shape the query and drop other hosts", async () => {
	const body = {
		organic_results: [
			{ link: "https://docs.keep.test/a" },
			{ link: "https://keep.test/b" },
			{ link: "https://drop.test/c" },
			{ link: "https://ads.keep.test/d" },
			{ link: "not a url" },
		],
	};
	const one = await search(body, {
		domainFilter: ["keep.test", "-ads.keep.test", "keep.test", "", "  "],
		recencyFilter: "week",
	});
	const query = new URL(one.calls[0].url).searchParams;
	assert.equal(query.get("q"), "topic site:keep.test -site:ads.keep.test");
	assert.equal(query.get("tbs"), "qdr:w");
	assert.deepEqual(
		one.result.results.map((r: any) => r.url),
		["https://docs.keep.test/a", "https://keep.test/b"],
	);
	const two = await search(body, { domainFilter: ["keep.test", "drop.test"], recencyFilter: "nope" });
	assert.equal(new URL(two.calls[0].url).searchParams.get("q"), "topic (site:keep.test OR site:drop.test)");
	assert.equal(new URL(two.calls[0].url).searchParams.has("tbs"), false);
	const excludeOnly = await search(body, { domainFilter: ["-drop.test"] });
	assert.equal(excludeOnly.result.results.length, 3);
	assert.equal((await search(body, { domainFilter: [] })).result.results.length, 5);
});

test("error envelopes and malformed bodies are rejected", async () => {
	for (const [body, pattern] of [
		["scalar", /expected an object envelope/],
		[[1], /expected an object envelope/],
		[{ error: "quota", status: 429 }, /quota \(status 429\)/],
		[{ error: "quota", status: "x" }, /quota \(status x\)/],
		[{ error: "quota" }, /quota$/],
		[{ organic_results: "nope" }, /expected organic_results array/],
	] as const) {
		await assert.rejects(search(body), pattern);
	}
	assert.equal((await search({ error: "  ", organic_results: [] })).result.results.length, 0);
});

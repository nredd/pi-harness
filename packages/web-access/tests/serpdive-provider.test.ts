import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineProviderContract } from "./fixtures/provider-contract.ts";

defineProviderContract({
	file: "serpdive.ts",
	search: "searchWithSerpdive",
	available: "isSerpdiveAvailable",
	configKey: "serpdiveApiKey",
	envKey: "SERPDIVE_API_KEY",
	ok: { results: [] },
	missingKey: /SERPdive API key not found/,
	httpError: /SERPdive API error 401: denied .* token/,
	invalidJson: /SERPdive API returned invalid JSON/,
	lenientConfig: true,
});

async function search(
	body: unknown,
	options: Record<string, unknown> = {},
	env: Record<string, string | undefined> = {},
	config: unknown = {},
) {
	withConfig(config, { SERPDIVE_API_KEY: "k", ...env });
	const { searchWithSerpdive } = await freshImport("serpdive.ts");
	const calls = stubFetch(json(body));
	const result = await searchWithSerpdive("topic", options);
	return { result, body: JSON.parse(calls[0].init?.body as string) };
}

test("the model comes from the environment, then config, and unknown values fall back to the free tier", async () => {
	assert.equal((await search({}, {}, {}, {})).body.model, "krill");
	assert.equal((await search({}, {}, { SERPDIVE_MODEL: " MAKO " })).body.model, "mako");
	assert.equal((await search({}, {}, {}, { serpdiveModel: "moby" })).body.model, "moby");
	assert.equal((await search({}, {}, { SERPDIVE_MODEL: "unknown" })).body.model, "krill");
	assert.equal((await search({}, {}, {}, { serpdiveModel: 5 })).body.model, "krill");
	assert.equal((await search({}, {}, { SERPDIVE_MODEL: undefined }, { serpdiveModel: "mako" })).body.model, "mako");
	const synthesized = await search({}, {}, { SERPDIVE_MODEL: "mako" });
	assert.equal(synthesized.body.answer, true);
	assert.equal("answer" in (await search({})).body, false);
});

test("the request caps results at ten and folds recency into the question", async () => {
	const capped = await search({}, { numResults: 20, recencyFilter: "week" });
	assert.equal(capped.body.max_results, 10);
	assert.equal(capped.body.query, "topic past week");
	assert.equal((await search({}, { recencyFilter: "decade" as never })).body.query, "topic");
	assert.equal((await search({}, { recencyFilter: "day" })).body.query, "topic past 24 hours");
	assert.equal((await search({}, { recencyFilter: "month" })).body.query, "topic past month");
	assert.equal((await search({}, { recencyFilter: "year" })).body.query, "topic past year");
});

test("results map titles and flatten snippets, and the answer is synthesized when the API gives none", async () => {
	const { result } = await search({
		results: [
			{ url: "https://a.test/1", title: "A", content: "line one\n  line   two" },
			{ url: "https://b.test/2", content: 7 },
			{ title: "no url" },
			null,
		],
	});
	assert.deepEqual(
		result.results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["A", "https://a.test/1", "line one line two"],
			["Source 2", "https://b.test/2", ""],
		],
	);
	assert.equal(result.answer, "line one line two\nSource: A (https://a.test/1)\n\nSource: Source 2 (https://b.test/2)");
	assert.equal((await search({ answer: "  ", results: [] })).result.answer, "");
	assert.equal((await search({ answer: "From the API", results: [] })).result.answer, "From the API");
	assert.deepEqual((await search({ results: "nope" })).result.results, []);
});

test("domain filters narrow the page of results", async () => {
	const body = {
		results: [
			{ url: "https://docs.keep.test/a", content: "x" },
			{ url: "https://drop.test/b", content: "y" },
			{ url: "https://ads.keep.test/c", content: "z" },
			{ url: "not a url" },
		],
	};
	const both = await search(body, { domainFilter: ["keep.test", "-ads.keep.test", "keep.test", ""] });
	assert.deepEqual(
		both.result.results.map((r: any) => r.url),
		["https://docs.keep.test/a"],
	);
	const excludeOnly = await search(body, { domainFilter: ["-drop.test"] });
	assert.equal(excludeOnly.result.results.length, 2);
});

test("includeContent returns the matching inline content", async () => {
	const body = {
		results: [
			{ url: "https://a.test/1", title: "A", content: "text" },
			{ url: "https://b.test/2", content: "   " },
			{ url: "https://c.test/3", content: 4 },
			{ url: "https://drop.test/4", content: "filtered" },
			null,
		],
	};
	const withContent = await search(body, { includeContent: true, domainFilter: ["-drop.test"] });
	assert.deepEqual(withContent.result.inlineContent, [
		{ url: "https://a.test/1", title: "A", content: "text", error: null },
	]);
	assert.equal((await search(body)).result.inlineContent, undefined);
	assert.equal(
		(await search({ results: [{ url: "https://x.test", content: " " }] }, { includeContent: true })).result
			.inlineContent,
		undefined,
	);
	assert.equal((await search({ results: "nope" }, { includeContent: true })).result.inlineContent, undefined);
	const untitled = await search({ results: [{ url: "https://t.test", content: "c" }] }, { includeContent: true });
	assert.equal(untitled.result.inlineContent?.[0].title, "");
});

test("collection stops at the requested result count", async () => {
	const results = Array.from({ length: 5 }, (_, i) => ({ url: `https://x.test/${i}`, content: "c" }));
	assert.equal((await search({ results }, { numResults: 2 })).result.results.length, 2);
});

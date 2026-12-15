import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineProviderContract } from "./fixtures/provider-contract.ts";

const okBody = { data: { webPages: { value: [] } } };

defineProviderContract({
	file: "bocha.ts",
	search: "searchWithBocha",
	available: "isBochaAvailable",
	configKey: "bochaApiKey",
	envKey: "BOCHA_API_KEY",
	ok: okBody,
	missingKey: /Bocha API key not found/,
	httpError: /Bocha API error 401: denied .* token/,
	invalidJson: /Bocha API returned invalid JSON/,
});

async function search(body: unknown, options: Record<string, unknown> = {}, key = "test-key-abc") {
	withConfig({}, { BOCHA_API_KEY: key });
	const { searchWithBocha } = await freshImport("bocha.ts");
	const calls = stubFetch(json(body));
	return { result: await searchWithBocha("topic", options), request: () => JSON.parse(calls[0].init?.body as string) };
}

const page = (...value: unknown[]) => ({ data: { webPages: { value } } });

test("the request maps recency to a freshness window and clamps the count", async () => {
	for (const [recency, freshness] of [
		["day", "oneDay"],
		["week", "oneWeek"],
		["month", "oneMonth"],
		["year", "oneYear"],
		[undefined, "noLimit"],
	] as const) {
		assert.equal((await search(okBody, { recencyFilter: recency })).request().freshness, freshness);
	}
	assert.equal((await search(okBody)).request().count, 8);
	assert.equal((await search(okBody, { numResults: 99 })).request().count, 20);
	assert.equal((await search(okBody, { numResults: 0 })).request().count, 1);
	assert.equal((await search(okBody, { numResults: Number.NaN })).request().count, 8);
});

test("results map titles, urls and summaries from every accepted field", async () => {
	const { result } = await search(
		page(
			{ name: "A", url: "https://a.test/1", summary: " sum " },
			{ link: "https://b.test/2", snippet: "snip" },
			{ href: "https://c.test/3", title: "C", description: "desc" },
			{ url: "https://d.test/4", content: "body" },
			{ url: "https://e.test/5" },
			{ title: "no url" },
			[],
			null,
			"scalar",
		),
	);
	assert.deepEqual(
		result.results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["A", "https://a.test/1", "sum"],
			["https://b.test/2", "https://b.test/2", "snip"],
			["C", "https://c.test/3", "desc"],
			["https://d.test/4", "https://d.test/4", "body"],
			["https://e.test/5", "https://e.test/5", ""],
		],
	);
});

test("domain filters and the count limit apply to the parsed results", async () => {
	const items = [
		{ url: "https://docs.keep.test/a" },
		{ url: "https://drop.test/b" },
		{ url: "https://ads.keep.test/c" },
		{ url: "not a url" },
	];
	const filtered = await search(page(...items), { domainFilter: ["keep.test", "-ads.keep.test", "keep.test", ""] });
	assert.deepEqual(
		filtered.result.results.map((r: any) => r.url),
		["https://docs.keep.test/a"],
	);
	assert.equal((await search(page(...items), { domainFilter: ["-drop.test"] })).result.results.length, 2);
	assert.equal((await search(page(...items), { numResults: 1 })).result.results.length, 1);
});

test("malformed envelopes are rejected and a leaked key is redacted from the message", async () => {
	for (const [body, pattern] of [
		["scalar", /expected an object envelope/],
		[[1], /expected an object envelope/],
		[{ code: 500, msg: " busy " }, /code 500: busy/],
		[{ code: "429" }, /code 429: unknown error/],
		[{ code: 200 }, /missing data\.webPages\.value array/],
		[{ data: [] }, /missing data\.webPages\.value array/],
		[{ data: { webPages: [] } }, /missing data\.webPages\.value array/],
		[{ data: { webPages: { value: "no" } } }, /missing data\.webPages\.value array/],
	] as const) {
		await assert.rejects(search(body), pattern);
	}
	await assert.rejects(
		search({ code: 500, msg: "bad secret-key-123" }, {}, "secret-key-123"),
		(error: Error) =>
			/code 500: bad /.test(error.message) && !error.message.includes("secret-key-123") && error.name === "Error",
	);
});

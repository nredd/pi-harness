import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineProviderContract } from "./fixtures/provider-contract.ts";

const KEY = "secret-key-123";
const ok = { Result: { WebResults: [] } };

defineProviderContract({
	file: "searchinfinity.ts",
	search: "searchWithSearchinfinity",
	available: "isSearchinfinityAvailable",
	configKey: "searchinfinityApiKey",
	envKey: "SEARCHINFINITY_API_KEY",
	ok,
	missingKey: /Searchinfinity API key not found/,
	httpError: /Searchinfinity Search API error 401: denied .* token/,
	invalidJson: /Searchinfinity Search API returned invalid JSON/,
});

async function load(key = KEY) {
	withConfig({}, { SEARCHINFINITY_API_KEY: key });
	return freshImport("searchinfinity.ts");
}

const found = (...WebResults: unknown[]) => ({ Result: { WebResults } });

test("the request carries at most five sites per list, recency and the result count", async () => {
	const mod = await load();
	const calls = stubFetch(json(ok));
	const body = (index: number) => JSON.parse(calls[index].init?.body as string);
	await mod.searchWithSearchinfinity("topic");
	assert.deepEqual(Object.keys(body(0)).sort(), ["Count", "Query"]);
	const many = ["a", "b", "c", "d", "e", "f", "a"].map((name) => `${name}.test`);
	await mod.searchWithSearchinfinity("topic", {
		domainFilter: [...many, "-x.test", "-y.test", ""],
		recencyFilter: "week",
	});
	assert.equal(body(1).Filter.Sites, "a.test|b.test|c.test|d.test|e.test");
	assert.equal(body(1).Filter.BlockHosts, "x.test|y.test");
	assert.equal(body(1).TimeRange, "OneWeek");
	for (const [recency, range] of [
		["day", "OneDay"],
		["month", "OneMonth"],
		["year", "OneYear"],
	]) {
		await mod.searchWithSearchinfinity("topic", { recencyFilter: recency });
		assert.equal(body(calls.length - 1).TimeRange, range);
	}
	await mod.searchWithSearchinfinity("topic", {
		recencyFilter: "decade" as never,
		signal: new AbortController().signal,
	});
	assert.equal("TimeRange" in body(calls.length - 1), false);
	await mod.searchWithSearchinfinity("topic", { domainFilter: ["-x.test"] });
	assert.equal("Sites" in body(calls.length - 1).Filter, false);
});

test("results prefer summaries over snippets and drop unusable entries", async () => {
	const mod = await load();
	stubFetch(
		json(
			found(
				{ Url: " https://a.test/1 ", Title: "  ", Summary: " sum  mary ", Snippet: "snip" },
				{ Url: "https://b.test/2", Title: " B ", Snippet: " a  b " },
				{ Url: "https://c.test/3", Summary: 4, Snippet: 5, Title: 6 },
				{ Url: " " },
				{ Url: 7 },
				null,
			),
		),
	);
	const { results } = await mod.searchWithSearchinfinity("q");
	assert.deepEqual(
		results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["https://a.test/1", "https://a.test/1", "sum mary"],
			["B", "https://b.test/2", "a b"],
			["https://c.test/3", "https://c.test/3", ""],
		],
	);
	stubFetch(json({}));
	await assert.rejects(mod.searchWithSearchinfinity("q"), /unexpected response shape/);
});

test("business errors map their codes to HTTP-like statuses", async () => {
	const mod = await load();
	for (const [error, pattern] of [
		[{ CodeN: 700901, Message: "bad key" }, /error 401: bad key \(code 700901 unknown\)/],
		[{ Code: "invalid_api_key" }, /error 401: unknown error \(code invalid_api_key\)/],
		[{ CodeN: 700429, Code: "x" }, /error 429/],
		[{ Code: "700429" }, /error 429/],
		[{ CodeN: 10400, Code: "c" }, /error 400/],
		[{ Code: "10400" }, /error 400/],
		[{ CodeN: 10500, Code: "c" }, /error 500/],
		[{ Code: "10500" }, /error 500/],
		[{ CodeN: 10403, Message: "Quota exhausted" }, /error 429: Quota exhausted/],
		[{ Code: "10403", Message: "forbidden" }, /error 403: forbidden/],
		[{ Code: "weird", Message: "other" }, /error unknown: other \(code weird\)/],
		[{ Message: "only message" }, /error unknown: only message \(code unknown\)/],
		[{ Code: 5, Message: 6 }, /error unknown: unknown error \(code unknown\)/],
	] as const) {
		stubFetch(json({ ResponseMetadata: { Error: error }, Result: { WebResults: [] } }));
		if (pattern) await assert.rejects(mod.searchWithSearchinfinity("q"), pattern);
		else assert.deepEqual((await mod.searchWithSearchinfinity("q")).results, []);
	}
	stubFetch(json({ ResponseMetadata: { Error: {} }, Result: { WebResults: [] } }));
	assert.deepEqual((await mod.searchWithSearchinfinity("q")).results, []);
});

test("outer failures are redacted, including a short key echoed by the JSON parser", async () => {
	const mod = await load();
	stubFetch(new Response(`denied ${KEY}`, { status: 500 }));
	await assert.rejects(
		mod.searchWithSearchinfinity("q"),
		(error: Error) => /error 500/.test(error.message) && !error.message.includes(KEY),
	);
	const controller = new AbortController();
	stubFetch(() => {
		controller.abort();
		throw new DOMException("aborted", "AbortError");
	});
	await assert.rejects(
		mod.searchWithSearchinfinity("q", { signal: controller.signal }),
		(error: Error) => error.name === "AbortError",
	);
	const short = await load("abc");
	stubFetch(new Response("abc not json", { status: 200 }));
	await assert.rejects(
		short.searchWithSearchinfinity("q"),
		(error: Error) => /invalid JSON/.test(error.message) && !error.message.includes("abc"),
	);
	stubFetch(json({ ResponseMetadata: { Error: { Message: "abc rejected" } } }));
	await assert.rejects(short.searchWithSearchinfinity("q"), (error: Error) => !error.message.includes("abc"));
});

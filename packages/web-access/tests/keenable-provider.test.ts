import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineClassifiedTransportContract } from "./fixtures/provider-contract.ts";

defineClassifiedTransportContract({
	file: "keenable.ts",
	search: "searchWithKeenable",
	available: "isKeenableAvailable",
	configKey: "keenableApiKey",
	envKey: "KEENABLE_API_KEY",
	ok: { results: [] },
	timedOut: /Keenable request timed out after 30s/,
});

async function search(body: unknown, options: Record<string, unknown> = {}, key?: string) {
	withConfig({}, { KEENABLE_API_KEY: key });
	const { searchWithKeenable } = await freshImport("keenable.ts");
	const calls = stubFetch(json(body));
	return {
		result: await searchWithKeenable("topic", options),
		request: () => JSON.parse(calls[0].init?.body as string),
		calls,
	};
}

test("the provider is always available and bad config fails the search", async () => {
	withConfig(undefined);
	const bare = await freshImport("keenable.ts");
	assert.equal(bare.isKeenableAvailable(), true);
	stubFetch(json({ results: [] }));
	assert.deepEqual((await bare.searchWithKeenable("q")).results, []);
	withConfig("{nope");
	await assert.rejects(
		(await freshImport("keenable.ts")).searchWithKeenable("q"),
		/Failed to parse .*web-search\.json/,
	);
	withConfig("[1]");
	await assert.rejects((await freshImport("keenable.ts")).searchWithKeenable("q"), /expected a JSON object/);
});

test("a keyless search uses the public endpoint and a keyed one sends the key", async () => {
	const keyless = await search({ results: [] });
	assert.match(keyless.calls[0].url, /public/);
	assert.equal(new Headers(keyless.calls[0].init?.headers).has("x-api-key"), false);
	const keyed = await search({ results: [] }, {}, "k-1");
	assert.doesNotMatch(keyed.calls[0].url, /public/);
	assert.equal(new Headers(keyed.calls[0].init?.headers).get("x-api-key"), "k-1");
});

test("HTTP errors carry the status, the redacted body and a keyless rate-limit hint", async () => {
	withConfig({}, { KEENABLE_API_KEY: "secret-key-123" });
	const { searchWithKeenable } = await freshImport("keenable.ts");
	stubFetch(new Response("denied secret-key-123", { status: 401 }));
	await assert.rejects(
		searchWithKeenable("q"),
		(error: Error) => /Keenable error 401: denied /.test(error.message) && !error.message.includes("secret-key-123"),
	);
	stubFetch(new Response("slow down", { status: 429 }));
	await assert.rejects(searchWithKeenable("q"), /Keenable error 429: slow down$/);
	withConfig({}, {});
	const keyless = await freshImport("keenable.ts");
	stubFetch(new Response("slow down", { status: 429 }));
	await assert.rejects(keyless.searchWithKeenable("q"), /keyless rate limit/);
	stubFetch(new Response("{", { status: 200 }));
	await assert.rejects(keyless.searchWithKeenable("q"), /Keenable returned invalid JSON/);
});

test("malformed bodies are rejected", async () => {
	for (const [body, pattern] of [
		["scalar", /expected an object envelope/],
		[[1], /expected an object envelope/],
		[{ results: "nope" }, /expected results array/],
	] as const) {
		await assert.rejects(search(body), pattern);
	}
});

test("the request carries site, recency and exclusion clauses", async () => {
	assert.deepEqual(Object.keys((await search({ results: [] })).request()).sort(), [
		"max_results",
		"query",
		"snippet_max_length",
	]);
	const one = await search({ results: [] }, { domainFilter: ["keep.test"], recencyFilter: "week", numResults: 4 });
	assert.equal(one.request().site, "keep.test");
	assert.equal(one.request().query, "topic");
	assert.equal(one.request().max_results, 4);
	assert.match(one.request().published_after, /^\d{4}-\d{2}-\d{2}$/);
	const many = await search(
		{ results: [] },
		{ domainFilter: ["a.test", "b.test", "-c.test", "a.test", ""], numResults: 20 },
	);
	assert.equal(many.request().query, "topic (site:a.test OR site:b.test) -site:c.test");
	assert.equal("site" in many.request(), false);
	assert.equal(many.request().max_results, many.request().max_results);
	const excludeOnly = await search({ results: [] }, { domainFilter: ["-c.test"], numResults: 2 });
	assert.equal(excludeOnly.request().query, "topic -site:c.test");
	assert.equal(excludeOnly.request().max_results, 7);
});

test("results are normalized, filtered, de-duplicated and truncated", async () => {
	const long = "x".repeat(2000);
	const { result } = await search(
		{
			results: [
				{ title: " A ", url: "https://a.test/1", snippet: " line  one\n two ", description: "unused" },
				{ url: "https://a.test/1" },
				{ url: "https://b.test/2", description: "fallback text" },
				{ url: "https://c.test/3", snippet: long },
				{ url: "ftp://files.test/x" },
				{ url: "not a url" },
				{ url: "" },
				{ url: 5 },
				null,
				"scalar",
				{ url: "https://drop.test/4" },
				{ url: "https://e.test/5", snippet: 3, description: 4 },
			],
		},
		{ domainFilter: ["-drop.test"] },
	);
	assert.deepEqual(
		result.results.map((r: any) => [r.title, r.url]),
		[
			["A", "https://a.test/1"],
			["Source 2", "https://b.test/2"],
			["Source 3", "https://c.test/3"],
			["Source 4", "https://e.test/5"],
		],
	);
	assert.equal(result.results[0].snippet, "line one two");
	assert.equal(result.results[1].snippet, "fallback text");
	assert.ok(result.results[2].snippet.length < 2000);
	assert.equal(result.results[3].snippet, "");
	const include = await search(
		{ results: [{ url: "https://keep.test/a" }, { url: "https://other.test/b" }] },
		{ domainFilter: ["keep.test", "x.test"] },
	);
	assert.equal(include.result.results.length, 1);
	const limited = await search(
		{ results: Array.from({ length: 6 }, (_, i) => ({ url: `https://x.test/${i}` })) },
		{ numResults: 2 },
	);
	assert.equal(limited.result.results.length, 2);
});

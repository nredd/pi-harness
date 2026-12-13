import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineProviderContract } from "./fixtures/provider-contract.ts";

defineProviderContract({
	file: "brave.ts",
	search: "searchWithBrave",
	available: "isBraveAvailable",
	configKey: "braveApiKey",
	envKey: "BRAVE_API_KEY",
	ok: { web: { results: [] } },
	missingKey: /Brave Search API key not found/,
	lenientConfig: true,
	httpError: /Brave Search API error 401: denied .* token/,
});

async function search(body: unknown, options: Record<string, unknown> = {}) {
	withConfig({}, { BRAVE_API_KEY: "key-abc-123" });
	const { searchWithBrave } = await freshImport("brave.ts");
	const calls = stubFetch(json(body));
	return { result: await searchWithBrave("topic", options), params: () => new URL(calls[0].url).searchParams };
}

const web = (...results: unknown[]) => ({ web: { results } });

test("the request maps recency to a freshness code and widens the page for domain filters", async () => {
	const plain = await search(web(), { numResults: 4 });
	assert.equal(plain.params().get("count"), "4");
	assert.equal(plain.params().has("freshness"), false);
	for (const [recency, code] of [
		["day", "pd"],
		["week", "pw"],
		["month", "pm"],
		["year", "py"],
	]) {
		assert.equal((await search(web(), { recencyFilter: recency })).params().get("freshness"), code);
	}
	assert.equal((await search(web(), { recencyFilter: "decade" as never })).params().has("freshness"), false);
	const filtered = await search(web(), { domainFilter: ["a.test", "b.test", "-c.test", "a.test", ""], numResults: 4 });
	assert.equal(filtered.params().get("count"), "20");
	assert.equal(filtered.params().get("q"), "topic site:a.test OR site:b.test NOT site:c.test");
	assert.equal((await search(web(), { domainFilter: ["a.test"] })).params().get("q"), "topic site:a.test");
});

test("results strip markup, decode entities and apply domain filters", async () => {
	const { result } = await search(
		web(
			{
				title: "<strong>Rust</strong> &amp; &#169; &#xA9; &lt;b&gt; &unknown; &#x110000; &#xD800;",
				url: "https://docs.keep.test/1",
				description: "<b>fast</b>&nbsp;&mdash;&bull;",
			},
			{ url: "https://keep.test/2" },
			{ title: "Dropped", url: "https://drop.test/3" },
			{ title: "Bad", url: "not a url" },
			{ title: "No url" },
			{ title: "Third", url: "https://keep.test/4", description: "text" },
		),
		{ domainFilter: ["keep.test", "-ads.keep.test"], numResults: 3 },
	);
	assert.deepEqual(
		result.results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["Rust & © © <b> &unknown; &#x110000; &#xD800;", "https://docs.keep.test/1", "fast —•"],
			["https://keep.test/2", "https://keep.test/2", ""],
			["Third", "https://keep.test/4", "text"],
		],
	);
	assert.equal(
		result.answer,
		"fast —•\nSource: Rust & © © <b> &unknown; &#x110000; &#xD800; (https://docs.keep.test/1)\n\nSource: https://keep.test/2 (https://keep.test/2)\n\ntext\nSource: Third (https://keep.test/4)",
	);
	const excluded = await search(web({ url: "https://ads.keep.test/1" }, { url: "https://other.test/2" }), {
		domainFilter: ["-ads.keep.test"],
	});
	assert.deepEqual(
		excluded.result.results.map((r: any) => r.url),
		["https://other.test/2"],
	);
	const missing = await search({}, {});
	assert.deepEqual(missing.result.results, []);
	const noResults = await search({ web: {} }, {});
	assert.deepEqual(noResults.result.results, []);
});

test("a rate-limited response is retried once, then returned", async () => {
	withConfig({}, { BRAVE_API_KEY: "key-abc-123" });
	const { searchWithBrave } = await freshImport("brave.ts");
	const limited = () => new Response("slow", { status: 429, headers: { "retry-after": "0" } });
	const calls = stubFetch(limited, () => json(web({ title: "T", url: "https://a.test/1" })));
	assert.equal((await searchWithBrave("q")).results.length, 1);
	assert.equal(calls.length, 2);
	const twice = stubFetch(limited);
	await assert.rejects(searchWithBrave("q"), /Brave Search API error 429/);
	assert.equal(twice.length, 2);
});

test("a body that cannot be cancelled does not stop the retry", async () => {
	withConfig({}, { BRAVE_API_KEY: "key-abc-123" });
	const { searchWithBrave } = await freshImport("brave.ts");
	const stubborn = () => {
		const response = new Response("slow", { status: 429, headers: { "retry-after": "0" } });
		Object.defineProperty(response, "body", { value: { cancel: () => Promise.reject(new Error("locked")) } });
		return response;
	};
	stubFetch(stubborn, () => json(web()));
	assert.deepEqual((await searchWithBrave("q")).results, []);
});

test("a rate-limited response without a retry delay is returned immediately", async () => {
	withConfig({}, { BRAVE_API_KEY: "key-abc-123" });
	const { searchWithBrave } = await freshImport("brave.ts");
	const calls = stubFetch(new Response("slow", { status: 429 }));
	await assert.rejects(searchWithBrave("q"), /Brave Search API error 429/);
	assert.equal(calls.length, 1);
});

import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineClassifiedTransportContract, defineProviderContract } from "./fixtures/provider-contract.ts";

const contract = {
	file: "ceramic.ts",
	search: "searchWithCeramic",
	available: "isCeramicAvailable",
	configKey: "ceramicApiKey",
	envKey: "CERAMIC_API_KEY",
	ok: { result: { results: [] } },
	missingKey: /Ceramic API key not found/,
	httpError: /Ceramic error 401: denied .* token/,
	invalidJson: /Ceramic returned invalid JSON/,
	customTransport: true,
	timedOut: /Ceramic request timed out after 30s/,
};
defineProviderContract(contract);
defineClassifiedTransportContract(contract);

async function search(body: unknown, options: Record<string, unknown> = {}) {
	withConfig({}, { CERAMIC_API_KEY: "k" });
	const { searchWithCeramic } = await freshImport("ceramic.ts");
	const calls = stubFetch(json(body));
	return {
		result: await searchWithCeramic("topic", options),
		request: () => JSON.parse(calls[0].init?.body as string),
	};
}

test("API errors show the readable title and detail, and fall back to the raw body", async () => {
	withConfig({}, { CERAMIC_API_KEY: "secret-key-123" });
	const { searchWithCeramic } = await freshImport("ceramic.ts");
	stubFetch(new Response(JSON.stringify({ title: "Quota", detail: "exceeded secret-key-123" }), { status: 429 }));
	await assert.rejects(
		searchWithCeramic("q"),
		(error: Error) =>
			/Ceramic error 429: Quota: exceeded /.test(error.message) && !error.message.includes("secret-key-123"),
	);
	stubFetch(new Response(JSON.stringify({ title: " ", detail: "" }), { status: 500 }));
	await assert.rejects(searchWithCeramic("q"), /Ceramic error 500: \{"title":" ","detail":""\}/);
	stubFetch(new Response("plain failure", { status: 502 }));
	await assert.rejects(searchWithCeramic("q"), /Ceramic error 502: plain failure/);
});

test("malformed bodies are rejected", async () => {
	for (const [body, pattern] of [
		["scalar", /expected an object envelope/],
		[[1], /expected an object envelope/],
		[{}, /expected result object/],
		[{ result: [] }, /expected result object/],
		[{ result: { results: "nope" } }, /expected result\.results array/],
	] as const) {
		await assert.rejects(search(body), pattern);
	}
});

test("the request adds site clauses and headroom for filters", async () => {
	const plain = await search({ result: { results: [] } }, { numResults: 4 });
	assert.deepEqual(plain.request(), {
		query: "topic",
		maxResults: 4,
		maxDescriptionLength: plain.request().maxDescriptionLength,
	});
	const one = await search(
		{ result: { results: [] } },
		{ domainFilter: ["keep.test", "-drop.test", "keep.test", ""], numResults: 4 },
	);
	assert.equal(one.request().query, "topic site:keep.test");
	assert.equal(one.request().maxResults, 9);
	const many = await search({ result: { results: [] } }, { domainFilter: ["a.test", "b.test"] });
	assert.equal(many.request().query, "topic (site:a.test OR site:b.test)");
	const excludeOnly = await search({ result: { results: [] } }, { domainFilter: ["-drop.test"] });
	assert.equal(excludeOnly.request().query, "topic");
});

test("results are normalized, filtered, de-duplicated and truncated", async () => {
	const { result } = await search(
		{
			result: {
				results: [
					{ title: " A ", url: "https://a.test/1", description: " line  one\n two " },
					{ url: "https://a.test/1" },
					{ url: "https://c.test/3", description: "x".repeat(5000) },
					{ url: "ftp://files.test/x" },
					{ url: "not a url" },
					{ url: "" },
					{ url: 5 },
					null,
					"scalar",
					{ url: "https://drop.test/4" },
					{ url: "https://e.test/5", description: 3 },
				],
			},
		},
		{ domainFilter: ["-drop.test"] },
	);
	assert.deepEqual(
		result.results.map((r: any) => [r.title, r.url]),
		[
			["A", "https://a.test/1"],
			["Source 2", "https://c.test/3"],
			["Source 3", "https://e.test/5"],
		],
	);
	assert.equal(result.results[0].snippet, "line one two");
	assert.ok(result.results[1].snippet.length < 5000);
	assert.equal(result.results[2].snippet, "");
	const include = await search(
		{ result: { results: [{ url: "https://keep.test/a" }, { url: "https://other.test/b" }] } },
		{ domainFilter: ["keep.test", "x.test"] },
	);
	assert.equal(include.result.results.length, 1);
	const limited = await search(
		{ result: { results: Array.from({ length: 6 }, (_, i) => ({ url: `https://x.test/${i}` })) } },
		{ numResults: 2 },
	);
	assert.equal(limited.result.results.length, 2);
});

import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineClassifiedTransportContract, defineProviderContract } from "./fixtures/provider-contract.ts";

const contract = {
	file: "you.ts",
	search: "searchWithYou",
	available: "isYouAvailable",
	configKey: "youApiKey",
	envKey: "YDC_API_KEY",
	ok: { results: { web: [] } },
	missingKey: /You\.com API key not found/,
	httpError: /You\.com error 401: denied .* token/,
	invalidJson: /You\.com returned invalid JSON/,
	customTransport: true,
	timedOut: /You\.com request timed out after \d+s/,
};
defineProviderContract(contract);
defineClassifiedTransportContract(contract);

async function search(body: unknown, options: Record<string, unknown> = {}) {
	withConfig({}, { YDC_API_KEY: "key-abc-123" });
	const { searchWithYou } = await freshImport("you.ts");
	const calls = stubFetch(json(body));
	return { result: await searchWithYou("topic", options), request: () => JSON.parse(calls[0].init?.body as string) };
}

const web = (...items: unknown[]) => ({ results: { web: items } });

test("the request carries freshness and include/exclude domains", async () => {
	assert.deepEqual(Object.keys((await search(web())).request()).sort(), ["count", "query"]);
	const filtered = await search(web(), {
		recencyFilter: "week",
		domainFilter: ["keep.test", "-drop.test", "keep.test", ""],
	});
	assert.equal(filtered.request().freshness, "week");
	assert.deepEqual(filtered.request().include_domains, ["keep.test"]);
	assert.deepEqual(filtered.request().exclude_domains, ["drop.test"]);
	assert.equal("include_domains" in (await search(web(), { domainFilter: ["-drop.test"] })).request(), false);
});

test("results prefer descriptions, fall back to the first snippet and drop unusable entries", async () => {
	const { result } = await search(
		web(
			{ url: "https://a.test/1", title: " A ", description: "desc", snippets: ["unused"] },
			{ url: "https://b.test/2", description: "  ", snippets: ["from snippets"] },
			{ url: "https://c.test/3", snippets: [4] },
			{ url: "https://d.test/4", snippets: "no" },
			{ url: "ftp://files.test/5" },
			{ url: "not a url" },
			{ url: "" },
			{ url: 6 },
			null,
			"scalar",
		),
	);
	assert.deepEqual(
		result.results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["A", "https://a.test/1", "desc"],
			["Source 2", "https://b.test/2", "from snippets"],
			["Source 3", "https://c.test/3", ""],
			["Source 4", "https://d.test/4", ""],
		],
	);
	const many = web(...Array.from({ length: 6 }, (_, i) => ({ url: `https://x.test/${i}` })));
	assert.equal((await search(many, { numResults: 2 })).result.results.length, 2);
});

test("malformed bodies are rejected", async () => {
	for (const body of ["scalar", null, {}, { results: "no" }, { results: {} }, { results: { web: "no" } }]) {
		await assert.rejects(search(body), /expected results\.web array/);
	}
});

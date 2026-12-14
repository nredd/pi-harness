import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, stubFetch, withConfig } from "./fixtures/harness.ts";

const base = "https://router.example/v1";
const key = "synthetic-key";

async function load(config: unknown) {
	withConfig(config, {
		NINEROUTER_API_KEY: undefined,
		NINEROUTER_BASE_URL: undefined,
		NINEROUTER_SEARCH_PROVIDER: undefined,
	});
	return freshImport<typeof import("../src/ninerouter.ts")>("ninerouter.ts");
}

test("is unavailable when there is no config file", async () => {
	assert.equal((await load(undefined)).isNineRouterAvailable(), false);
});

test("rejects invalid configuration without echoing the file contents", async () => {
	for (const config of ["{", null, true, []]) {
		const router = await load(config);
		assert.throws(router.isNineRouterAvailable, /Invalid config .*expected a JSON object/);
	}
	const router = await load({ ninerouterBaseUrl: base, ninerouterProvider: 1 });
	await assert.rejects(router.searchWithNineRouter("query"), /ninerouterProvider .* must be a string/);
});

test("normalizes result URLs, filters and fallback fields", async () => {
	const router = await load({ ninerouterBaseUrl: base });
	const calls = stubFetch(
		Response.json({
			answer: "  ",
			results: [
				null,
				{},
				{ url: "ftp://first.example/file" },
				{ url: "https://outside.example/" },
				{ url: "https://sub.first.example/kept", title: 42, snippet: 7 },
				{ url: "https://first.example/extra" },
			],
		}),
	);
	const result = await router.searchWithNineRouter("query", {
		numResults: 1,
		domainFilter: ["-", "first.example"],
		recencyFilter: "month",
		signal: new AbortController().signal,
	});
	assert.deepEqual(result.results, [{ title: "Source 1", url: "https://sub.first.example/kept", snippet: "" }]);
	assert.match(result.answer, /Source 1/);
	assert.deepEqual(JSON.parse(String(calls[0].init?.body)), {
		provider: "serper",
		query: "query",
		max_results: 1,
		time_range: "month",
		domain_filter: ["first.example"],
	});
});

test("distinguishes invalid envelopes, broken JSON and transport failures", async () => {
	const router = await load({ ninerouterBaseUrl: base, ninerouterApiKey: key });
	stubFetch(Response.json(null));
	await assert.rejects(router.searchWithNineRouter("query"), /expected results array/);
	stubFetch(new Response("{"));
	await assert.rejects(router.searchWithNineRouter("query"), /returned invalid JSON/);
	const failure = new TypeError("connection closed");
	stubFetch(() => {
		const reply = new Response();
		reply.json = async () => {
			throw failure;
		};
		return reply;
	});
	await assert.rejects(router.searchWithNineRouter("query"), (error) => error === failure);
	stubFetch(() => {
		throw `network unavailable ${key}`;
	});
	await assert.rejects(
		router.searchWithNineRouter("query"),
		(error: Error) => error.message.includes("network unavailable") && !error.message.includes(key),
	);
});

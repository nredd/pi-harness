import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, stubFetch, withConfig } from "./fixtures/harness.ts";

const credentials = { cloudflareAccountId: "synthetic-account", cloudflareApiKey: "synthetic-key" };

async function load(config: unknown) {
	withConfig(config, {
		CLOUDFLARE_ACCOUNT_ID: undefined,
		CLOUDFLARE_API_KEY: undefined,
		CLOUDFLARE_GATEWAY_ID: undefined,
		CLOUDFLARE_SEARCH_PROVIDER: undefined,
	});
	return freshImport<typeof import("../src/cloudflare-search.ts")>("cloudflare-search.ts");
}

test("config rejects malformed JSON and non-string settings and accepts empty optional fields", async () => {
	assert.equal((await load(undefined)).isCloudflareSearchAvailable(), false);
	for (const cfg of ["{", null, 42, []]) {
		const provider = await load(cfg);
		assert.throws(provider.isCloudflareSearchAvailable, /expected a JSON object/);
	}
	for (const account of [null, "", " \t "]) {
		const provider = await load({ cloudflareAccountId: account });
		assert.equal(provider.isCloudflareSearchAvailable(), false);
	}
	const provider = await load({ cloudflareAccountId: 42 });
	assert.throws(provider.isCloudflareSearchAvailable, /cloudflareAccountId .* must be a string/);
});

test("filters returned URLs and combines normalized include domains for Ceramic", async () => {
	const provider = await load(credentials);
	const url = "https://docs.first.example/kept";
	const calls = stubFetch(
		Response.json({
			items: [
				null,
				42,
				{},
				{ url: "bad" },
				{ url: "ftp://first.example/" },
				{ url: "https://other.example/" },
				{ url, title: 4 },
				{ url },
			],
		}),
	);
	const result = await provider.searchWithCloudflare("query", {
		domainFilter: ["-", "first.example", "FIRST.EXAMPLE", "second.example"],
		signal: new AbortController().signal,
	});
	assert.deepEqual(result.results, [{ title: url, url, snippet: "" }]);
	assert.equal(JSON.parse(String(calls[0].init?.body)).query, "query (site:first.example OR site:second.example)");
	await assert.rejects(provider.searchWithCloudflare("x".repeat(1025)), /1025 characters; Cloudflare/);
});

test("keeps top-level items ahead of a nested envelope and limits results", async () => {
	const provider = await load(credentials);
	const url = "https://example.test/top";
	stubFetch(Response.json({ result: { items: [{ url }] } }));
	assert.equal((await provider.searchWithCloudflare("query")).results[0].url, url);
	stubFetch(Response.json({ items: [{ url }, { url: "https://example.test/next" }], result: { items: [] } }));
	assert.deepEqual((await provider.searchWithCloudflare("query", { numResults: 1 })).results, [
		{ title: url, url, snippet: "" },
	]);
});

test("maps Cloudflare error envelopes and keeps transport failures recognizable", async () => {
	const provider = await load(credentials);
	for (const [body, expected] of [
		["plain error", /400: plain error/],
		["[]", /400: \[\]/],
		[
			JSON.stringify({ error: { code: "gateway_unknown", message: " Request refused " } }),
			/400: gateway_unknown: Request refused/,
		],
		[JSON.stringify({ error: { code: "gateway_unknown" } }), /400: gateway_unknown/],
		[
			JSON.stringify({ error: { code: "web_search_gateway_not_configured" } }),
			/create the AI Gateway or set cloudflareGatewayId/,
		],
		[
			JSON.stringify({
				errors: [null, { message: "problem" }],
				error: [{ message: "second" }],
				messages: [null, {}, { message: "third", path: [] }, { message: "fourth", path: ["query", "bad"] }],
			}),
			/problem; second; third; query.bad: fourth/,
		],
		[JSON.stringify({ message: "error without issues" }), /error without issues/],
		["{}", /400: \{\}/],
	] as const) {
		stubFetch(new Response(body, { status: 400 }));
		await assert.rejects(provider.searchWithCloudflare("query"), expected);
	}
	stubFetch(new Response("{"));
	await assert.rejects(provider.searchWithCloudflare("query"), /invalid JSON/);
	stubFetch(Response.json(null));
	await assert.rejects(provider.searchWithCloudflare("query"), /expected items array/);
	stubFetch(() => {
		throw new DOMException("deadline", "TimeoutError");
	});
	await assert.rejects(provider.searchWithCloudflare("query"), /Cloudflare Web Search request timed out/);
	const failure = new TypeError("connection closed");
	stubFetch(() => {
		const reply = new Response();
		reply.json = async () => {
			throw failure;
		};
		return reply;
	});
	await assert.rejects(provider.searchWithCloudflare("query"), (error) => error === failure);
	stubFetch(() => {
		throw "transport failure synthetic-key";
	});
	await assert.rejects(
		provider.searchWithCloudflare("query"),
		(error: Error) => error.message.includes("transport failure") && !error.message.includes("synthetic-key"),
	);
});

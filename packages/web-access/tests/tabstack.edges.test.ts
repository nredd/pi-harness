import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, stubFetch, withConfig } from "./fixtures/harness.ts";
import { testProviderConfiguration } from "./fixtures/provider-configuration.ts";

testProviderConfiguration({
	file: "tabstack",
	available: "isTabstackAvailable",
	search: "searchWithTabstack",
	env: "TABSTACK_API_KEY",
});

async function load() {
	withConfig({ tabstackApiKey: "synthetic-key" }, { TABSTACK_API_KEY: undefined });
	return freshImport<typeof import("../src/tabstack.ts")>("tabstack.ts");
}

function event(name: string, data: unknown): Response {
	return new Response(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
}

test("research handles malformed and optional citation records", async () => {
	const { searchWithTabstack: search } = await load();
	stubFetch(event("complete", { report: "ok" }));
	assert.deepEqual(await search("query"), { answer: "ok", results: [] });
	const url = "https://example.test/source";
	stubFetch(
		event("complete", {
			report: "ok",
			metadata: { citedPages: [null, {}, { url: " " }, { url, claims: [null, "", " claim "] }] },
		}),
	);
	assert.deepEqual((await search("query")).results, [{ title: url, url, snippet: "claim" }]);
	stubFetch(event("error", {}));
	await assert.rejects(search("query"), /unknown error/);
	stubFetch(event("error", { message: "synthetic-key rejected" }));
	await assert.rejects(
		search("query"),
		(error: Error) => error.message.includes("rejected") && !error.message.includes("synthetic-key"),
	);
	stubFetch(event("complete", "invalid"));
	await assert.rejects(search("query"), /no complete event with a report/);
});

test("extract handles invalid JSON, empty pages and missing titles", async () => {
	const { extractWithTabstack: extract } = await load();
	const url = "https://example.test/page";
	stubFetch(new Response("{"));
	await assert.rejects(extract(url), /invalid JSON/);
	for (const body of [null, 42, { content: false }]) {
		stubFetch(Response.json(body));
		await assert.rejects(extract(url), /unexpected response shape/);
	}
	stubFetch(Response.json({ content: " page " }));
	assert.deepEqual(await extract(url, undefined, { timeoutMs: 1000 }), {
		url,
		title: "",
		content: "page",
		error: null,
	});
	stubFetch(Response.json({ content: " " }));
	assert.equal(await extract(url, undefined, { timeoutMs: Infinity }), null);
	const caller = new AbortController();
	stubFetch(() => {
		caller.abort();
		throw caller.signal.reason;
	});
	await assert.rejects(extract(url, caller.signal), { name: "AbortError" });
});

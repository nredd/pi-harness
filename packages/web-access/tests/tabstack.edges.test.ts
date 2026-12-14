import assert from "node:assert/strict";
import { test, vi } from "vitest";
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
	const cancelled = new AbortController();
	stubFetch(() => {
		cancelled.abort();
		throw cancelled.signal.reason;
	});
	await assert.rejects(search("query", { signal: cancelled.signal }), { name: "AbortError" });
	stubFetch(event("complete", "invalid"));
	await assert.rejects(search("query"), /no complete event with a report/);
});

test("redacts errors thrown by the transport and by an extract response", async () => {
	const { extractWithTabstack: extract } = await load();
	const url = "https://example.test/page";
	stubFetch(() => {
		throw "transport rejected synthetic-key";
	});
	await assert.rejects(extract(url), /transport rejected \[redacted\]/i);
	// JSON parser diagnostics vary by runtime, so make the body carry the key in a named read error.
	stubFetch(() => {
		const response = new Response();
		response.text = async () => {
			throw new TypeError("reading synthetic-key failed");
		};
		return response;
	});
	await assert.rejects(extract(url), { name: "TypeError", message: /reading \[redacted\] failed/i });
});

test("extract redacts credentials from malformed response diagnostics", async () => {
	const { extractWithTabstack: extract } = await load();
	const parse = JSON.parse;
	const malformed = "malformed extraction fixture";
	using _parse = vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
		if (text === malformed) throw new SyntaxError("unexpected synthetic-key");
		return parse(text, reviver);
	});
	stubFetch(new Response(malformed));
	await assert.rejects(extract("https://example.test/page"), /invalid JSON: unexpected \[redacted\]/i);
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

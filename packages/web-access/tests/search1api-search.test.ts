import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineProviderContract } from "./fixtures/provider-contract.ts";

const KEY = "secret-key-123";

defineProviderContract({
	file: "search1api.ts",
	search: "searchWithSearch1API",
	available: "isSearch1APIAvailable",
	configKey: "search1apiApiKey",
	envKey: "SEARCH1API_KEY",
	ok: { results: [] },
	missingKey: /Search1API key not found/,
	httpError: /Search1API Search API error 401: denied .* token/,
	invalidJson: /Search1API Search API returned invalid JSON/,
});

async function load() {
	withConfig({}, { SEARCH1API_KEY: KEY });
	return freshImport("search1api.ts");
}

test("search requests carry crawl count, site filters and recency", async () => {
	const mod = await load();
	const calls = stubFetch(json({ results: [] }));
	const body = (index: number) => JSON.parse(calls[index].init?.body as string);
	await mod.searchWithSearch1API("topic");
	assert.equal(body(0).crawl_results, 0);
	assert.equal("include_sites" in body(0), false);
	await mod.searchWithSearch1API("topic", {
		includeContent: true,
		numResults: 4,
		recencyFilter: "week",
		domainFilter: ["keep.test", "-drop.test", "keep.test", ""],
	});
	assert.equal(body(1).crawl_results, 4);
	assert.deepEqual(body(1).include_sites, ["keep.test"]);
	assert.deepEqual(body(1).exclude_sites, ["drop.test"]);
	assert.equal(body(1).time_range, "week");
});

test("results are trimmed and unusable entries dropped; inline content needs text", async () => {
	const mod = await load();
	const body = {
		results: [
			{ link: " https://a.test/1 ", title: "  ", snippet: " a  b ", content: "page" },
			{ link: "https://b.test/2", title: " B ", snippet: 4, content: " " },
			{ link: "https://c.test/3", content: 7 },
			{ link: " " },
			{ link: 4 },
			null,
			{ link: "https://d.test/4", title: 3, content: "text" },
		],
	};
	stubFetch(json(body));
	const plain = await mod.searchWithSearch1API("q");
	assert.deepEqual(
		plain.results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["https://a.test/1", "https://a.test/1", "a b"],
			["B", "https://b.test/2", ""],
			["https://c.test/3", "https://c.test/3", ""],
			["https://d.test/4", "https://d.test/4", ""],
		],
	);
	assert.equal(plain.inlineContent, undefined);
	const rich = await mod.searchWithSearch1API("q", { includeContent: true });
	assert.deepEqual(
		rich.inlineContent.map((c: any) => [c.url, c.title, c.content]),
		[
			["https://a.test/1", "", "page"],
			["https://d.test/4", "", "text"],
		],
	);
	stubFetch(json({ results: [{ link: "https://x.test", content: " " }] }));
	assert.equal((await mod.searchWithSearch1API("q", { includeContent: true })).inlineContent, undefined);
	stubFetch(json({}));
	await assert.rejects(mod.searchWithSearch1API("q"), /unexpected response shape/);
});

test("outer failures are redacted and the caller's abort is not logged as an error", async () => {
	const mod = await load();
	stubFetch(json({ results: "no" }));
	await assert.rejects(
		mod.searchWithSearch1API("q", { signal: new AbortController().signal }),
		/unexpected response shape/,
	);
	stubFetch(new Response(`denied ${KEY}`, { status: 500 }));
	await assert.rejects(
		mod.searchWithSearch1API("q"),
		(error: Error) => !error.message.includes(KEY) && /Search API error 500/.test(error.message),
	);
	// A short key can appear in the parser's own snippet of the body, so the outer catch redacts it too.
	withConfig({}, { SEARCH1API_KEY: "abc" });
	const short = await freshImport("search1api.ts");
	stubFetch(new Response("abc not json", { status: 200 }));
	await assert.rejects(
		short.searchWithSearch1API("q"),
		(error: Error) => /returned invalid JSON/.test(error.message) && !error.message.includes("abc"),
	);
	stubFetch(new Response("abc not json", { status: 200 }));
	await assert.rejects(
		short.extractWithSearch1API("https://p.test/page"),
		(error: Error) => /returned invalid JSON/.test(error.message) && !error.message.includes("abc"),
	);
});

test("extract returns trimmed content, null when empty and rejects bad shapes", async () => {
	const mod = await load();
	const url = "https://p.test/page";
	const calls = stubFetch(json({ results: { title: " T ", content: " body " } }));
	assert.deepEqual(await mod.extractWithSearch1API(url, new AbortController().signal, { timeoutMs: 5000 }), {
		url,
		title: "T",
		content: "body",
		error: null,
	});
	assert.deepEqual(JSON.parse(calls[0].init?.body as string), { url });
	stubFetch(json({ results: { title: 3, content: "x" } }));
	assert.equal((await mod.extractWithSearch1API(url, undefined, { timeoutMs: Number.NaN }))?.title, "");
	stubFetch(json({ results: { content: "  " } }));
	assert.equal(await mod.extractWithSearch1API(url), null);
	stubFetch(json({ results: { content: 4 } }));
	assert.equal(await mod.extractWithSearch1API(url), null);
	for (const body of [{}, { results: "no" }, { results: null }]) {
		stubFetch(json(body));
		await assert.rejects(mod.extractWithSearch1API(url), /Crawl API returned an unexpected response shape/);
	}
});

test("extract failures are redacted and aborts are classified", async () => {
	const mod = await load();
	const url = "https://p.test/page";
	stubFetch(new Response(`denied ${KEY}`, { status: 500 }));
	await assert.rejects(
		mod.extractWithSearch1API(url),
		(error: Error) => /Crawl API error 500/.test(error.message) && !error.message.includes(KEY),
	);
	stubFetch(new DOMException(`aborted ${KEY}`, "AbortError"));
	await assert.rejects(
		mod.extractWithSearch1API(url),
		(error: Error) => error.name === "AbortError" && !error.message.includes(KEY),
	);
	const plain = new Error("socket hang up");
	stubFetch(plain);
	await assert.rejects(mod.extractWithSearch1API(url), (error) => error === plain);
	stubFetch(new Response(`${KEY} bad`, { status: 200 }));
	await assert.rejects(
		mod.extractWithSearch1API(url),
		(error: Error) => /Crawl API returned invalid JSON/.test(error.message) && !error.message.includes(KEY),
	);
});

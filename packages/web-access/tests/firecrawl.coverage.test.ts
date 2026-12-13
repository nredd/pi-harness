import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/firecrawl.ts");
const KEY = "synthetic-firecrawl-credential";
const BASE = "http://127.0.0.1:3002";
const lookup = async () => [{ address: "93.184.216.34", family: 4 as const }];

async function load(config?: unknown, env: Record<string, string | undefined> = {}): Promise<Mod> {
	withConfig(config, { FIRECRAWL_BASE_URL: BASE, FIRECRAWL_API_KEY: undefined, ...env });
	return await freshImport<Mod>("firecrawl.ts");
}

const ok = (data: unknown) => json({ success: true, data });

test("config file failures and cache clearing", async () => {
	for (const [content, pattern] of [
		["{ nope", /Failed to parse/],
		["[]", /expected a JSON object/],
	] as const) {
		const dir = withConfig(undefined, { FIRECRAWL_BASE_URL: undefined });
		writeFileSync(join(dir, "web-search.json"), content);
		const mod = await freshImport<Mod>("firecrawl.ts");
		expect(() => mod.isFirecrawlAvailable()).toThrow(pattern);
	}
	const dir = withConfig(undefined, { FIRECRAWL_BASE_URL: undefined });
	writeFileSync(join(dir, "web-search.json"), "{}");
	const mod = await freshImport<Mod>("firecrawl.ts");
	assert.equal(mod.isFirecrawlAvailable(), false);
	writeFileSync(join(dir, "web-search.json"), JSON.stringify({ firecrawlBaseUrl: BASE }));
	assert.equal(mod.isFirecrawlAvailable(), false);
	mod.clearFirecrawlConfigCache();
	assert.equal(mod.isFirecrawlAvailable(), true);
});

test("base URL validation", async () => {
	for (const [value, pattern] of [
		["not a url", /expected an HTTP or HTTPS URL/],
		["ftp://x.example", /expected an HTTP or HTTPS URL/],
		["http://user:pw@x.example", /credentials are not allowed/],
	] as const) {
		const mod = await load(undefined, { FIRECRAWL_BASE_URL: value });
		expect(() => mod.isFirecrawlAvailable()).toThrow(pattern);
	}
	const blank = await load({ firecrawlBaseUrl: `${BASE}/x/?q#h` }, { FIRECRAWL_BASE_URL: "  " });
	assert.equal(blank.isFirecrawlAvailable(), true);
	const none = await load(undefined, { FIRECRAWL_BASE_URL: undefined });
	await expect(none.searchWithFirecrawl("q")).rejects.toThrow(/base URL not configured/);
});

test("API version and fresh-scrape settings are validated", async () => {
	for (const [config, env, pattern] of [
		[{ firecrawlApiVersion: 2 }, {}, /must be a string/],
		[{ firecrawlApiVersion: "v9" }, {}, /Unsupported Firecrawl API version "v9"/],
		[{ firecrawlFreshScrape: "yes" }, {}, /firecrawlFreshScrape .* must be a boolean/],
		[{ firecrawlPdfMaxPages: 0 }, {}, /must be a positive integer/],
		[{ firecrawlPdfMaxPages: 3, firecrawlApiVersion: "v1" }, {}, /requires Firecrawl API v2/],
	] as const) {
		const mod = await load(config, env);
		stubFetch(ok({ markdown: "x" }));
		await expect(mod.extractWithFirecrawl("https://example.com/", undefined, { lookup })).rejects.toThrow(pattern);
	}
	for (const [config, env] of [
		[{ firecrawlApiVersion: " " }, {}],
		[{ firecrawlApiVersion: null, firecrawlFreshScrape: null }, {}],
		[{ firecrawlFreshScrape: true }, {}],
		[{}, { FIRECRAWL_FRESH_SCRAPE: "TRUE" }],
		[{}, { FIRECRAWL_FRESH_SCRAPE: "0" }],
	] as const) {
		const mod = await load(config, env);
		const calls = stubFetch(ok({ markdown: "x" }));
		await mod.extractWithFirecrawl("https://example.com/", undefined, { lookup });
		const body = JSON.parse(String(calls[0].init?.body));
		const fresh =
			"FIRECRAWL_FRESH_SCRAPE" in env ? env.FIRECRAWL_FRESH_SCRAPE === "TRUE" : config.firecrawlFreshScrape === true;
		assert.equal(body.lockdown === true, !fresh);
	}
});

test("search builds filters and maps results", async () => {
	const mod = await load({ firecrawlApiVersion: "v2", firecrawlPdfMaxPages: 2, firecrawlFreshScrape: true });
	let body: Record<string, unknown> = {};
	stubFetch((_url, init) => {
		body = JSON.parse(String(init?.body));
		return ok({
			web: [
				null,
				[],
				{ url: "not a url" },
				{ url: "https://other.example/x" },
				{ metadata: { sourceURL: "https://a.example/1", title: "Meta", description: "d" }, markdown: "# body" },
				{ url: "https://a.example/1" },
				{
					url: "https://sub.a.example/2",
					description: "snip",
					markdown: "pdf",
					metadata: { numPages: 1, totalPages: 3 },
				},
				{ url: "https://a.example/3" },
			],
		});
	});
	for (const recencyFilter of ["day", "week", "month", "year", undefined] as const) {
		const result = await mod.searchWithFirecrawl("q", {
			includeContent: true,
			numResults: 2,
			domainFilter: ["!!", "a.example", "a.example"],
			recencyFilter,
		});
		assert.equal(
			body.tbs,
			recencyFilter ? { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" }[recencyFilter] : undefined,
		);
		assert.deepEqual(
			result.results.map((entry) => [entry.title, entry.snippet]),
			[
				["Meta", "d"],
				["https://sub.a.example/2", "snip"],
			],
		);
		assert.match(result.inlineContent?.[1].content ?? "", /Truncated: Only first 1 of 3 PDF pages/);
	}
	assert.equal((body.scrapeOptions as Record<string, unknown>).lockdown, undefined);
	stubFetch((_url, init) => {
		body = JSON.parse(String(init?.body));
		return ok([{ url: "https://x.example/" }]);
	});
	await mod.searchWithFirecrawl("q", { domainFilter: ["-x.example"] });
	assert.deepEqual(body.excludeDomains, ["x.example"]);
	assert.equal(body.includeDomains, undefined);
	const noOptions = await load();
	stubFetch(ok({ web: [{ url: "https://y.example/" }] }));
	assert.equal((await noOptions.searchWithFirecrawl("q")).results.length, 1);
});

test("search and scrape reject malformed payloads", async () => {
	const mod = await load();
	for (const data of [null, 5, { web: "x" }]) {
		stubFetch(ok(data));
		await expect(mod.searchWithFirecrawl("q")).rejects.toThrow(/unexpected web result shape/);
	}
	for (const data of [null, []]) {
		stubFetch(ok(data));
		await expect(mod.extractWithFirecrawl("https://example.com/", undefined, { lookup })).rejects.toThrow(
			/unexpected data shape/,
		);
	}
	stubFetch(ok({ markdown: 5 }));
	await expect(mod.extractWithFirecrawl("https://example.com/", undefined, { lookup })).rejects.toThrow(
		/unexpected shape/,
	);
	stubFetch(ok({ markdown: "  " }));
	assert.equal(await mod.extractWithFirecrawl("https://example.com/", undefined, { lookup }), null);
	stubFetch(ok({ markdown: "x", title: " Own ", metadata: { title: " " } }));
	assert.equal((await mod.extractWithFirecrawl("https://example.com/", undefined, { lookup }))?.title, "Own");
	stubFetch(ok({ markdown: "x", metadata: { title: " Meta " } }));
	assert.equal((await mod.extractWithFirecrawl("https://example.com/", undefined, { lookup }))?.title, "Meta");
	stubFetch(ok({ markdown: "x" }));
	assert.equal((await mod.extractWithFirecrawl("https://example.com/", undefined, { lookup }))?.title, "");
});

test("transport and envelope failures", async () => {
	const mod = await load({}, { FIRECRAWL_API_KEY: KEY });
	const search = (signal?: AbortSignal) => mod.searchWithFirecrawl("q", { signal });
	stubFetch(new Response(`denied ${KEY}`, { status: 401 }));
	await expect(search(new AbortController().signal)).rejects.toThrow(/search error 401: denied \[redacted\]/);
	stubFetch(new Response("not json", { status: 200 }));
	await expect(search()).rejects.toThrow(/search returned invalid JSON/);
	for (const body of [null, []]) {
		stubFetch(json(body));
		await expect(search()).rejects.toThrow(/unexpected response shape/);
	}
	stubFetch(json({ success: false, error: `bad ${KEY}` }));
	await expect(search()).rejects.toThrow(/unsuccessful: bad \[redacted\]/);
	stubFetch(json({ success: false, error: " " }));
	await expect(search()).rejects.toThrow(/unsuccessful: unknown error/);
	stubFetch(json({ success: false }));
	await expect(search()).rejects.toThrow(/unsuccessful: unknown error/);
	stubFetch(json({ success: "yes" }));
	await expect(search()).rejects.toThrow(/unexpected response shape/);
	stubFetch(() => {
		throw new Error("This operation was aborted");
	});
	await expect(search()).rejects.toThrow(/aborted/);
	stubFetch(() => {
		throw "plain";
	});
	await expect(search()).rejects.toBe("plain");
	const body = new ReadableStream({
		pull(controller) {
			controller.error(new Error("stream broke"));
		},
	});
	stubFetch(new Response(body, { status: 500 }));
	await expect(search()).rejects.toThrow(/search error 500: $/);
});

test("API redirects: missing Location, same-origin hops, cross-origin hops and the hop cap", async () => {
	const mod = await load({}, { FIRECRAWL_BASE_URL: "https://fc.example", FIRECRAWL_API_KEY: KEY });
	const opts = { lookup };
	stubFetch(new Response("", { status: 302 }));
	await expect(mod.extractWithFirecrawl("https://example.com/", undefined, opts)).rejects.toThrow(/error 302/);
	const auth: (string | null)[] = [];
	let hop = 0;
	stubFetch((_url, init) => {
		auth.push(new Headers(init?.headers).get("authorization"));
		hop++;
		if (hop === 1) return new Response("", { status: 307, headers: { location: "/v2/other" } });
		if (hop === 2) return new Response("", { status: 307, headers: { location: "https://elsewhere.example/v2/x" } });
		return ok({ markdown: "done" });
	});
	assert.equal((await mod.extractWithFirecrawl("https://example.com/", undefined, opts))?.content, "done");
	assert.deepEqual(auth, [`Bearer ${KEY}`, `Bearer ${KEY}`, null]);
	let count = 0;
	stubFetch(() => new Response("", { status: 307, headers: { location: `/v2/hop${count++}` } }));
	await expect(mod.extractWithFirecrawl("https://example.com/", undefined, opts)).rejects.toThrow(/Too many redirects/);
});

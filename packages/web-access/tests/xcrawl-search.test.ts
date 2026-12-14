import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineProviderContract } from "./fixtures/provider-contract.ts";

const ok = { search_metadata: { status: "completed" }, organic_results: [] };

defineProviderContract({
	file: "xcrawl.ts",
	search: "searchWithXCrawl",
	available: "isXcrawlAvailable",
	configKey: "xcrawlApiKey",
	envKey: "XCRAWL_API_KEY",
	ok,
	missingKey: /XCrawl search requires an API key/,
	customTransport: true,
});

async function search(body: unknown, options: Record<string, unknown> = {}) {
	withConfig({}, { XCRAWL_API_KEY: "key-abc-123" });
	const { searchWithXCrawl } = await freshImport("xcrawl.ts");
	stubFetch(json(body));
	return searchWithXCrawl("topic", options);
}

const rows = (...organic_results: unknown[]) => ({ search_metadata: { status: "completed" }, organic_results });

test("transport failures are classified as abort, timeout, redacted or passed through", async () => {
	withConfig({}, { XCRAWL_API_KEY: "secret-key-123" });
	const { searchWithXCrawl } = await freshImport("xcrawl.ts");
	const plain = new Error("socket hang up");
	stubFetch(plain);
	await assert.rejects(searchWithXCrawl("q"), (error) => error === plain);
	stubFetch(new Error("leaked secret-key-123"));
	await assert.rejects(
		searchWithXCrawl("q"),
		(error: Error) => !error.message.includes("secret-key-123") && error.name === "Error",
	);
	stubFetch(() => {
		throw "text secret-key-123";
	});
	await assert.rejects(
		searchWithXCrawl("q"),
		(error: Error) => error instanceof Error && !error.message.includes("secret-key-123"),
	);
	const custom = Object.assign(new Error("leaked secret-key-123"), { name: "CustomError" });
	stubFetch(custom);
	await assert.rejects(
		searchWithXCrawl("q"),
		(error: Error) => error.name === "CustomError" && !error.message.includes("secret-key-123"),
	);
	const controller = new AbortController();
	stubFetch(() => {
		controller.abort();
		throw new DOMException("aborted", "AbortError");
	});
	await assert.rejects(searchWithXCrawl("q", { signal: controller.signal }), /^Error: Aborted$/);
	stubFetch(new DOMException("timed out", "TimeoutError"));
	await assert.rejects(searchWithXCrawl("q"), /XCrawl search request timed out after 30s|timed out after \d+s/);
	vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
	stubFetch(new Error("generic"));
	await assert.rejects(searchWithXCrawl("q"), /timed out after/);
});

test("HTTP errors prefer the API's message, then its error, then the raw body", async () => {
	withConfig({}, { XCRAWL_API_KEY: "secret-key-123" });
	const { searchWithXCrawl } = await freshImport("xcrawl.ts");
	stubFetch(new Response(JSON.stringify({ message: "quota secret-key-123" }), { status: 429 }));
	await assert.rejects(
		searchWithXCrawl("q"),
		(error: Error) =>
			/XCrawl API error \(429\): quota /.test(error.message) && !error.message.includes("secret-key-123"),
	);
	stubFetch(new Response(JSON.stringify({ error: "bad request" }), { status: 400 }));
	await assert.rejects(searchWithXCrawl("q"), /XCrawl API error \(400\): bad request/);
	stubFetch(new Response(JSON.stringify({ other: 1 }), { status: 500 }));
	await assert.rejects(searchWithXCrawl("q"), /XCrawl API error \(500\): \{"other":1\}/);
	stubFetch(new Response("plain text", { status: 502 }));
	await assert.rejects(searchWithXCrawl("q"), /XCrawl API error \(502\): plain text/);
});

test("a body that is not JSON is an invalid response", async () => {
	withConfig({}, { XCRAWL_API_KEY: "key-abc-123" });
	const { searchWithXCrawl } = await freshImport("xcrawl.ts");
	stubFetch(new Response("not json", { status: 200 }));
	await assert.rejects(searchWithXCrawl("q"), /response body is not valid JSON/);
	stubFetch(() => {
		throw "unused";
	});
});

test("malformed envelopes are rejected with the offending field", async () => {
	for (const [body, pattern] of [
		["scalar", /expected an object envelope/],
		[[1], /expected an object envelope/],
		[{}, /expected search_metadata object/],
		[{ search_metadata: [] }, /expected search_metadata object/],
		[{ search_metadata: { status: "failed" } }, /status "completed", got "failed"/],
		[{ search_metadata: {} }, /expected organic_results array/],
		[rows(null), /organic_results\[0\] object/],
		[rows([]), /organic_results\[0\] object/],
		[rows({ link: " " }), /link to be a non-empty string/],
		[rows({ link: 3 }), /link to be a non-empty string/],
		[rows({ link: "https://a.test", title: 3 }), /title to be a string or null/],
		[rows({ link: "https://a.test", snippet: 3 }), /snippet to be a string or null/],
	] as const) {
		await assert.rejects(search(body), pattern);
	}
});

test("results resolve relative links, fall back to the url as title and keep snippets", async () => {
	const result = await search(
		rows(
			{ link: " https://a.test/1 ", title: "A", snippet: "sa" },
			{ link: "/goto?url=https%3A%2F%2Fb.test", title: null, snippet: null },
			{ link: "https://c.test/3", title: "   " },
			{ link: "http://[bad" },
			{ link: "//[bad" },
		),
	);
	assert.deepEqual(
		result.results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["A", "https://a.test/1", "sa"],
			[
				"https://run.xcrawl.com/goto?url=https%3A%2F%2Fb.test",
				"https://run.xcrawl.com/goto?url=https%3A%2F%2Fb.test",
				"",
			],
			["https://c.test/3", "https://c.test/3", ""],
			["http://[bad", "http://[bad", ""],
			["//[bad", "//[bad", ""],
		],
	);
});

test("the domain filter and result count apply locally", async () => {
	const body = rows(
		{ link: "https://docs.keep.test/a" },
		{ link: "https://drop.test/b" },
		{ link: "https://ads.keep.test/c" },
		{ link: "/relative" },
		{ link: "https://other.test/d" },
	);
	assert.deepEqual(
		(await search(body, { domainFilter: ["keep.test", "-ads.keep.test", ""] })).results.map((r: any) => r.url),
		["https://docs.keep.test/a"],
	);
	assert.equal((await search(rows({ link: "http://[bad" }), { domainFilter: ["keep.test"] })).results.length, 0);
	assert.equal((await search(body, { domainFilter: ["-drop.test"] })).results.length, 4);
	assert.equal((await search(body, { domainFilter: ["", "  "] })).results.length, 5);
	assert.equal((await search(body, { numResults: 2 })).results.length, 2);
});

import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineProviderContract } from "./fixtures/provider-contract.ts";

const KEY = "secret-key-123";

defineProviderContract({
	file: "jina-search.ts",
	search: "searchWithJina",
	available: "isJinaSearchAvailable",
	configKey: "jinaApiKey",
	envKey: "JINA_API_KEY",
	ok: { code: 200, data: [] },
	missingKey: /Jina Search API key not found/,
	httpError: /Jina Search API error 401: denied .* token/,
	customTransport: true,
});

async function load() {
	withConfig({}, { JINA_API_KEY: KEY });
	return freshImport("jina-search.ts");
}

const item = (n: number, extra: Record<string, unknown> = {}) => ({
	url: `https://p.test/${n}`,
	title: `T${n}`,
	description: `d${n}`,
	...extra,
});

test("the request url and headers carry exclusions, recency, sites and the content mode", async () => {
	const mod = await load();
	const calls = stubFetch(json([]));
	await mod.searchWithJina("topic");
	assert.equal(new Headers(calls[0].init?.headers).get("x-respond-with"), "no-content");
	await mod.searchWithJina("  topic  ", {
		includeContent: true,
		recencyFilter: "week",
		numResults: 3,
		domainFilter: ["keep.test", "https://also.test/x", "-drop.test", "keep.test", "-", "not a domain", ".bad.", ""],
	});
	const url = new URL(calls[1].url);
	assert.equal(decodeURIComponent(url.pathname.slice(1)), "topic -site:drop.test published in the past week");
	assert.deepEqual(url.searchParams.getAll("site"), ["keep.test", "also.test"]);
	assert.equal(url.searchParams.get("count"), "3");
	assert.equal(new Headers(calls[1].init?.headers).get("x-respond-with"), "content");
	assert.equal(
		await mod
			.searchWithJina("q", { domainFilter: ["host:8080.example.com/path", "[bad"] })
			.then((r: any) => r.results.length),
		0,
	);
});

test("results are de-duplicated, filtered and carry inline content only on request", async () => {
	const mod = await load();
	const body = [
		item(1, { content: " page " }),
		item(1),
		item(2, { title: "  ", description: " a  b ", content: " " }),
		item(3, { description: 5, content: 7 }),
		{ url: "https://drop.test/4" },
		{ url: "not a url" },
		{ url: "" },
		{ url: 9 },
		null,
		"scalar",
	];
	stubFetch(json(body));
	const plain = await mod.searchWithJina("q", { domainFilter: ["-drop.test"] });
	assert.deepEqual(
		plain.results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["T1", "https://p.test/1", "d1"],
			["Source 2", "https://p.test/2", "a b"],
			["T3", "https://p.test/3", ""],
		],
	);
	assert.equal(plain.inlineContent, undefined);
	const rich = await mod.searchWithJina("q", { includeContent: true, domainFilter: ["-drop.test"] });
	assert.deepEqual(
		rich.inlineContent.map((c: any) => c.content),
		["page"],
	);
	const included = await mod.searchWithJina("q", { domainFilter: ["p.test"] });
	assert.equal(included.results.length, 3);
	stubFetch(json({ code: 200, data: [item(1), item(2), item(3)] }));
	assert.equal((await mod.searchWithJina("q", { numResults: 2 })).results.length, 2);
	assert.equal((await mod.searchWithJina("q", { domainFilter: ["other.test"] })).results.length, 0);
});

test("envelope and shape errors are explicit", async () => {
	const mod = await load();
	for (const [body, pattern] of [
		["scalar", /expected an object or array/],
		[null, /expected an object or array/],
		[{ code: 500 }, /Jina Search API error 500: response envelope reported failure/],
		[{ code: "x" }, /expected data array/],
		[{ code: 200, data: "no" }, /expected data array/],
	] as const) {
		stubFetch(json(body));
		await assert.rejects(mod.searchWithJina("q"), pattern);
	}
});

test("a non-JSON body is invalid and other body errors are classified", async () => {
	const mod = await load();
	stubFetch(new Response("not json", { status: 200 }));
	await assert.rejects(mod.searchWithJina("q"), /^Error: Jina Search API returned invalid JSON$/);
	stubFetch(() => Object.assign(new Response("{}"), { json: () => Promise.reject(new Error(`stream died ${KEY}`)) }));
	await assert.rejects(
		mod.searchWithJina("q"),
		(error: Error) => /stream died/.test(error.message) && !error.message.includes(KEY),
	);
});

test("transport failures are redacted and a fired deadline becomes a 408", async () => {
	const mod = await load();
	const plain = new Error("socket hang up");
	stubFetch(plain);
	await assert.rejects(mod.searchWithJina("q"), (error) => error === plain);
	stubFetch(new Error(`leaked ${KEY}`));
	await assert.rejects(
		mod.searchWithJina("q"),
		(error: Error) => !error.message.includes(KEY) && error.name === "Error",
	);
	stubFetch(() => {
		throw `text ${KEY}`;
	});
	await assert.rejects(
		mod.searchWithJina("q"),
		(error: Error) => error instanceof Error && !error.message.includes(KEY),
	);
	stubFetch(() => {
		throw "plain text";
	});
	await assert.rejects(mod.searchWithJina("q"), (error) => error === "plain text");
	stubFetch(new DOMException(`aborted ${KEY}`, "AbortError"));
	await assert.rejects(
		mod.searchWithJina("q"),
		(error: Error) => error.name === "AbortError" && !error.message.includes(KEY),
	);
	const controller = new AbortController();
	controller.abort();
	stubFetch(new DOMException("aborted", "AbortError"));
	await assert.rejects(
		mod.searchWithJina("q", { signal: controller.signal }),
		(error: Error) => error.name === "AbortError",
	);
	vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
	stubFetch(new Error("generic"));
	await assert.rejects(mod.searchWithJina("q"), /Jina Search API error 408: request timed out/);
	stubFetch(() => Object.assign(new Response("x", { status: 500 }), { text: () => Promise.reject(new Error("body")) }));
	await assert.rejects(mod.searchWithJina("q"), /408/);
});

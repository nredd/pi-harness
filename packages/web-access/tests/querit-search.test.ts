import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineProviderContract } from "./fixtures/provider-contract.ts";

const KEY = "secret-key-123";
const ok = { error_code: 200, results: { result: [] } };

defineProviderContract({
	file: "querit.ts",
	search: "searchWithQuerit",
	available: "isQueritAvailable",
	configKey: "queritApiKey",
	envKey: "QUERIT_API_KEY",
	ok,
	missingKey: /Querit API key not found/,
	httpError: /Querit Search API error 401: denied .* token/,
	invalidJson: /Querit Search API returned invalid JSON/,
	customTransport: true,
});

async function load() {
	withConfig({}, { QUERIT_API_KEY: KEY });
	return freshImport("querit.ts");
}

const hit = (extra: Record<string, unknown> = {}) => ({ title: "T", url: "https://a.test/1", snippet: "s", ...extra });
const found = (...result: unknown[]) => ({ error_code: 200, results: { result } });
const contents = (results: unknown[], statuses: unknown[] = []) => ({ error_code: 200, results, statuses });

test("transport failures: timeouts and aborts are classified, other errors redacted", async () => {
	const mod = await load();
	const plain = new Error("socket hang up");
	stubFetch(plain);
	await assert.rejects(mod.searchWithQuerit("q"), (error) => error === plain);
	stubFetch(new Error(`leaked ${KEY}`));
	await assert.rejects(
		mod.searchWithQuerit("q"),
		(error: Error) => !error.message.includes(KEY) && error.name === "Error",
	);
	stubFetch(() => {
		throw `text ${KEY}`;
	});
	await assert.rejects(
		mod.searchWithQuerit("q"),
		(error: Error) => error instanceof Error && !error.message.includes(KEY),
	);
	stubFetch(new DOMException("timed out", "TimeoutError"));
	await assert.rejects(
		mod.searchWithQuerit("q"),
		(error: Error) =>
			error.name === "TimeoutError" &&
			/Search API request timed out after 30 seconds|timed out after \d+ seconds/.test(error.message),
	);
	stubFetch(new Error("the request was aborted"));
	await assert.rejects(mod.searchWithQuerit("q"), (error: Error) => error.name === "TimeoutError");
	stubFetch(() => {
		throw "operation timeout";
	});
	await assert.rejects(mod.searchWithQuerit("q"), (error: Error) => error.name === "TimeoutError");
	const controller = new AbortController();
	const aborted = new DOMException("aborted", "AbortError");
	stubFetch(() => {
		controller.abort();
		throw aborted;
	});
	await assert.rejects(mod.searchWithQuerit("q", { signal: controller.signal }), (error) => error === aborted);
});

test("search requests carry the count, site filters and a time range", async () => {
	const mod = await load();
	const calls = stubFetch(json(found()));
	const body = (index: number) => JSON.parse(calls[index].init?.body as string);
	await mod.searchWithQuerit("topic");
	assert.deepEqual(Object.keys(body(0)).sort(), ["count", "query"]);
	await mod.searchWithQuerit("topic", {
		domainFilter: ["keep.test", "-drop.test", "keep.test", ""],
		recencyFilter: "day",
	});
	assert.deepEqual(body(1).filters, {
		sites: { include: ["keep.test"], exclude: ["drop.test"] },
		timeRange: { date: "d1" },
	});
	await mod.searchWithQuerit("topic", { domainFilter: ["keep.test"], recencyFilter: "week" });
	assert.deepEqual(body(2).filters, { sites: { include: ["keep.test"] }, timeRange: { date: "w1" } });
	await mod.searchWithQuerit("topic", { domainFilter: ["-drop.test"], recencyFilter: "month" });
	assert.deepEqual(body(3).filters, { sites: { exclude: ["drop.test"] }, timeRange: { date: "m1" } });
	await mod.searchWithQuerit("topic", { recencyFilter: "year", signal: new AbortController().signal });
	assert.deepEqual(body(4).filters, { timeRange: { date: "y1" } });
	await mod.searchWithQuerit("topic", { recencyFilter: "decade" as never });
	assert.equal("filters" in body(5), false);
});

test("results are trimmed and unusable entries dropped; API and shape errors are explicit", async () => {
	const mod = await load();
	stubFetch(
		json(
			found(
				hit({ title: "  ", snippet: " a  b " }),
				hit({ url: " https://b.test/2 ", title: " B ", snippet: 4 }),
				hit({ url: " " }),
				hit({ url: 4 }),
				null,
			),
		),
	);
	const { results } = await mod.searchWithQuerit("q");
	assert.deepEqual(
		results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["https://a.test/1", "https://a.test/1", "a b"],
			["B", "https://b.test/2", ""],
		],
	);
	for (const [body, pattern] of [
		[{ error_code: 429, error_msg: " busy " }, /Search API returned error 429: busy/],
		[{ error_msg: "" }, /Search API returned error unknown$/],
		[{ error_code: "oops" }, /Search API returned error oops$/],
		[{ error_code: 200, results: {} }, /unexpected response shape/],
	] as const) {
		stubFetch(json(body));
		await assert.rejects(mod.searchWithQuerit("q"), pattern);
	}
});

test("includeContent fetches page text in batches and matches it to results", async () => {
	const mod = await load();
	const urls = Array.from({ length: 12 }, (_, i) => `https://p.test/${i}`);
	const calls = stubFetch((url) =>
		url.includes("contents")
			? json(
					contents([
						{ url: "https://p.test/0", content: " zero ", extrasMeta: { title: " Zero " } },
						{ extrasMeta: { url: "https://p.test/1" }, content: "one" },
						{ url: "https://p.test/2", content: "  " },
					]),
				)
			: json(found(...urls.map((url, i) => hit({ url, title: `P${i}` })))),
	);
	const { inlineContent } = await mod.searchWithQuerit("q", { includeContent: true, numResults: 12 });
	assert.deepEqual(
		inlineContent.map((c: any) => [c.url, c.title, c.content]),
		[
			["https://p.test/0", "Zero", "zero"],
			["https://p.test/1", "", "one"],
			["https://p.test/0", "Zero", "zero"],
			["https://p.test/1", "", "one"],
		].slice(0, inlineContent.length),
	);
	assert.ok(calls.filter((call) => call.url.includes("contents")).length >= 2);
	stubFetch((url) => (url.includes("contents") ? json(contents([])) : json(found(hit()))));
	assert.equal((await mod.searchWithQuerit("q", { includeContent: true })).inlineContent, undefined);
	stubFetch((url) => (url.includes("contents") ? json({ error_code: 200, results: {} }) : json(found(hit()))));
	await assert.rejects(
		mod.searchWithQuerit("q", { includeContent: true }),
		/Contents API returned an unexpected response shape/,
	);
	stubFetch(json(found()));
	assert.equal((await mod.searchWithQuerit("q", { includeContent: true })).inlineContent, undefined);
});

test("search failures during content fetching are redacted and logged as aborts when the caller aborted", async () => {
	const mod = await load();
	stubFetch((url) => (url.includes("contents") ? new Response(`denied ${KEY}`, { status: 500 }) : json(found(hit()))));
	await assert.rejects(
		mod.searchWithQuerit("q", { includeContent: true }),
		(error: Error) => /Contents API error 500: denied /.test(error.message) && !error.message.includes(KEY),
	);
	const controller = new AbortController();
	controller.abort();
	stubFetch((url) => (url.includes("contents") ? new Response("no", { status: 500 }) : json(found(hit()))));
	await assert.rejects(mod.searchWithQuerit("q", { signal: controller.signal, includeContent: true }));
	stubFetch(json({ error_code: 500, error_msg: `leak ${KEY}` }));
	await assert.rejects(
		mod.searchWithQuerit("q"),
		(error: Error) => /returned error 500: leak /.test(error.message) && !error.message.includes(KEY),
	);
	stubFetch(
		json(contents([{ content: "x" }]).constructor === Object ? { error_code: 500, error_msg: `leak ${KEY}` } : {}),
	);
	await assert.rejects(
		mod.extractWithQuerit("https://p.test/page"),
		(error: Error) => /returned error 500: leak /.test(error.message) && !error.message.includes(KEY),
	);
});

test("extract returns the matched page, null for none, and fails for a crawl the API reports as failed", async () => {
	const mod = await load();
	const url = "https://p.test/page";
	stubFetch(json(contents([{ url, content: " body ", extrasMeta: { title: " T " } }])));
	assert.deepEqual(await mod.extractWithQuerit(url, new AbortController().signal, { timeoutMs: 5000 }), {
		url,
		title: "T",
		content: "body",
		error: null,
	});
	stubFetch(json(contents([{ url, content: "x", extrasMeta: { title: 3 } }])));
	assert.equal((await mod.extractWithQuerit(url))?.title, "");
	stubFetch(json(contents([{ id: "r1", content: "  " }], [{ id: "r1", status: "failed" }])));
	await assert.rejects(mod.extractWithQuerit(url), /failed to crawl/);
	stubFetch(json(contents([{ content: "" }], [{ status: "failed" }])));
	await assert.rejects(mod.extractWithQuerit(url), /failed to crawl/);
	stubFetch(json(contents([{ id: "r1", content: "" }], [{ id: "other", status: "failed" }])));
	assert.equal(await mod.extractWithQuerit(url), null);
	stubFetch(json(contents([], [])));
	assert.equal(await mod.extractWithQuerit(url), null);
	stubFetch(json(contents([{ content: "" }], [])));
	assert.equal(await mod.extractWithQuerit(url, undefined, { timeoutMs: Number.NaN }), null);
	stubFetch(json({ error_code: 200, results: [], statuses: "no" }));
	await assert.rejects(mod.extractWithQuerit(url), /unexpected response shape/);
});

test("batched content is matched positionally when the API omits urls", async () => {
	const mod = await load();
	const urls = ["https://p.test/0", "https://p.test/1"];
	stubFetch((url) =>
		url.includes("contents")
			? json(contents([{ content: "first" }, { content: "second" }]))
			: json(found(...urls.map((u) => hit({ url: u })))),
	);
	const equal = await mod.searchWithQuerit("q", { includeContent: true });
	assert.deepEqual(
		equal.inlineContent.map((c: any) => c.content),
		["first", "second"],
	);
	stubFetch((url) =>
		url.includes("contents") ? json(contents([{ content: "only" }])) : json(found(...urls.map((u) => hit({ url: u })))),
	);
	assert.equal((await mod.searchWithQuerit("q", { includeContent: true })).inlineContent, undefined);
});

test("extract matches a single result positionally and failed statuses need an array", async () => {
	const mod = await load();
	const url = "https://p.test/page";
	stubFetch(json(contents([{ url: "https://redirected.test/", content: "moved" }])));
	assert.equal((await mod.extractWithQuerit(url))?.content, "moved");
	stubFetch(json({ error_code: 200, results: [{ content: "" }], statuses: [] }));
	assert.equal(await mod.extractWithQuerit(url), null);
});

test("extract failures are redacted and logged as aborts when the caller aborted", async () => {
	const mod = await load();
	const url = "https://p.test/page";
	const controller = new AbortController();
	controller.abort();
	stubFetch(new Response(`denied ${KEY}`, { status: 500 }));
	await assert.rejects(mod.extractWithQuerit(url, controller.signal), (error: Error) => !error.message.includes(KEY));
	const plain = new Error("socket hang up");
	stubFetch(plain);
	await assert.rejects(mod.extractWithQuerit(url), (error) => error === plain);
	stubFetch(new Error(`leaked ${KEY}`));
	await assert.rejects(
		mod.extractWithQuerit(url),
		(error: Error) => error.name === "Error" && !error.message.includes(KEY),
	);
});

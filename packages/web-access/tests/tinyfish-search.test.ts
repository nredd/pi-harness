import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineProviderContract } from "./fixtures/provider-contract.ts";

const KEY = "secret-key-123";

defineProviderContract({
	file: "tinyfish.ts",
	search: "searchWithTinyFish",
	available: "isTinyFishAvailable",
	configKey: "tinyfishApiKey",
	envKey: "TINYFISH_API_KEY",
	ok: { results: [] },
	missingKey: /TinyFish API key not found/,
	httpError: /TinyFish Search API error 401: denied .* token/,
	invalidJson: /TinyFish Search API returned invalid JSON/,
	lenientConfig: true,
});

async function load(key = KEY) {
	withConfig({}, { TINYFISH_API_KEY: key });
	return freshImport("tinyfish.ts");
}

const hit = (n: number, extra: Record<string, unknown> = {}) => ({
	url: `https://p.test/${n}`,
	title: `P${n}`,
	snippet: "s",
	...extra,
});
const page = (from: number, count: number) => ({ results: Array.from({ length: count }, (_, i) => hit(from + i)) });

test("the search url carries domain filters, recency and the page number", async () => {
	const mod = await load();
	const calls = stubFetch(json({ results: [] }));
	await mod.searchWithTinyFish("topic");
	assert.equal(new URL(calls[0].url).searchParams.has("include_domains"), false);
	await mod.searchWithTinyFish("topic", {
		domainFilter: ["keep.test", "-drop.test", "keep.test", ""],
		recencyFilter: "week",
	});
	const params = new URL(calls[1].url).searchParams;
	assert.equal(params.get("include_domains"), "keep.test");
	assert.equal(params.get("exclude_domains"), "drop.test");
	assert.equal(params.get("recency_minutes"), "10080");
	for (const [recency, minutes] of [
		["day", "1440"],
		["month", "43200"],
		["year", "525600"],
	]) {
		await mod.searchWithTinyFish("topic", { recencyFilter: recency });
		assert.equal(new URL(calls.at(-1)?.url as string).searchParams.get("recency_minutes"), minutes);
	}
});

test("a request for more than ten results reads a second page and de-duplicates", async () => {
	const mod = await load();
	const calls = stubFetch(json(page(0, 10)), json({ results: [hit(9), ...page(10, 3).results] }));
	const { results } = await mod.searchWithTinyFish("q", { numResults: 12 });
	assert.equal(calls.length, 2);
	assert.equal(new URL(calls[1].url).searchParams.get("page"), "1");
	assert.equal(results.length, 12);
	stubFetch(json(page(0, 3)));
	assert.equal((await mod.searchWithTinyFish("q", { numResults: 12 })).results.length, 3);
	stubFetch(json(page(0, 10)));
	assert.equal((await mod.searchWithTinyFish("q", { numResults: 20 })).results.length, 10);
	stubFetch(json({ results: [hit(1), hit(1), hit(2), hit(3)] }));
	assert.equal((await mod.searchWithTinyFish("q", { numResults: 2 })).results.length, 2);
});

test("results are trimmed and unusable entries dropped", async () => {
	const mod = await load();
	stubFetch(
		json({
			results: [
				{ url: " https://a.test/1 ", title: "  ", snippet: " a  b " },
				{ url: "https://b.test/2", title: " B ", snippet: 3 },
				{ url: " " },
				{ url: 4 },
				null,
			],
		}),
	);
	const { results } = await mod.searchWithTinyFish("q");
	assert.deepEqual(
		results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["https://a.test/1", "https://a.test/1", "a b"],
			["B", "https://b.test/2", ""],
		],
	);
	stubFetch(json({}));
	await assert.rejects(mod.searchWithTinyFish("q"), /Search API returned an unexpected response shape/);
});

test("includeContent fetches text for the results in batches", async () => {
	const mod = await load();
	const bodies: any[] = [];
	stubFetch((url, init) => {
		if (url.includes("fetch")) {
			const body = JSON.parse(init?.body as string);
			bodies.push(body);
			return json({
				results: [
					{ url: body.urls[0], title: " T ", text: " body " },
					{ final_url: body.urls[1], text: { nested: true } },
					{ url: body.urls[2], text: 5 },
					{ url: body.urls[3], text: "  " },
				],
				errors: [],
			});
		}
		return json(page(0, 10));
	});
	const { inlineContent } = await mod.searchWithTinyFish("q", { includeContent: true, numResults: 10 });
	assert.ok(bodies.length >= 1);
	assert.equal(inlineContent[0].content, "body");
	assert.equal(inlineContent[0].title, "T");
	assert.match(inlineContent[1].content, /"nested": true/);
	assert.equal(inlineContent[1].title, "");
	stubFetch((url) => (url.includes("fetch") ? json({ results: [], errors: [] }) : json(page(0, 2))));
	assert.equal((await mod.searchWithTinyFish("q", { includeContent: true })).inlineContent, undefined);
	stubFetch((url) => (url.includes("fetch") ? json({ results: [] }) : json(page(0, 2))));
	await assert.rejects(
		mod.searchWithTinyFish("q", { includeContent: true }),
		/Fetch API returned an unexpected response shape/,
	);
	stubFetch(json(page(0, 0)));
	assert.equal((await mod.searchWithTinyFish("q", { includeContent: true })).inlineContent, undefined);
});

test("outer search failures are redacted, even when only the parser's snippet leaks a short key", async () => {
	const mod = await load();
	stubFetch(new Response(`denied ${KEY}`, { status: 500 }));
	await assert.rejects(
		mod.searchWithTinyFish("q"),
		(error: Error) => /Search API error 500/.test(error.message) && !error.message.includes(KEY),
	);
	const controller = new AbortController();
	stubFetch(() => {
		controller.abort();
		throw new DOMException("aborted", "AbortError");
	});
	await assert.rejects(
		mod.searchWithTinyFish("q", { signal: controller.signal }),
		(error: Error) => error.name === "AbortError",
	);
	const short = await load("abc");
	stubFetch(new Response("abc not json", { status: 200 }));
	await assert.rejects(
		short.searchWithTinyFish("q"),
		(error: Error) => /invalid JSON/.test(error.message) && !error.message.includes("abc"),
	);
	stubFetch(new Response("abc not json", { status: 200 }));
	await assert.rejects(
		short.extractWithTinyFish("https://p.test/page"),
		(error: Error) => /invalid JSON/.test(error.message) && !error.message.includes("abc"),
	);
});

test("extract returns the matching page, reports fetch errors and null for nothing", async () => {
	const mod = await load();
	const url = "https://p.test/page";
	const calls = stubFetch(json({ results: [{ url, title: " T ", text: " body " }], errors: [] }));
	assert.deepEqual(
		await mod.extractWithTinyFish(url, new AbortController().signal, { timeoutMs: 5000, prompt: "  find x  " }),
		{ url, title: "T", content: "body", error: null },
	);
	assert.deepEqual(JSON.parse(calls[0].init?.body as string).purpose, "find x");
	const bare = stubFetch(json({ results: [{ url, text: "x" }], errors: [] }));
	await mod.extractWithTinyFish(url, undefined, { timeoutMs: Number.NaN, prompt: " " });
	assert.equal("purpose" in JSON.parse(bare[0].init?.body as string), false);
	mod.clearTinyFishConfigCache();
	stubFetch(json({ results: [{ title: 3, text: "other page" }], errors: [] }));
	assert.equal((await mod.extractWithTinyFish(url))?.title, "");
	stubFetch(json({ results: [], errors: [{ url, error: "blocked", status: 403 }] }));
	await assert.rejects(mod.extractWithTinyFish(url), /TinyFish Fetch failed for .*: blocked \(HTTP 403\)/);
	stubFetch(json({ results: [], errors: [{ url: "https://other.test", error: "", status: "x" }] }));
	await assert.rejects(mod.extractWithTinyFish(url), /unknown error$/);
	stubFetch(json({ results: [], errors: [] }));
	assert.equal(await mod.extractWithTinyFish(url), null);
	stubFetch(json({ results: [{ url, text: "" }], errors: [] }));
	assert.equal(await mod.extractWithTinyFish(url), null);
	stubFetch(json({ results: [] }));
	await assert.rejects(mod.extractWithTinyFish(url), /unexpected response shape/);
});

test("extract failures are redacted and aborts are classified", async () => {
	const mod = await load();
	const url = "https://p.test/page";
	stubFetch(new Response(`denied ${KEY}`, { status: 500 }));
	await assert.rejects(
		mod.extractWithTinyFish(url),
		(error: Error) => /Fetch API error 500/.test(error.message) && !error.message.includes(KEY),
	);
	stubFetch(new DOMException(`aborted ${KEY}`, "AbortError"));
	await assert.rejects(
		mod.extractWithTinyFish(url),
		(error: Error) => error.name === "AbortError" && !error.message.includes(KEY),
	);
	const plain = new Error("socket hang up");
	stubFetch(plain);
	await assert.rejects(mod.extractWithTinyFish(url), (error) => error === plain);
});

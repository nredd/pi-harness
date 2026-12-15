import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, stubFetch, withConfig } from "./fixtures/harness.ts";

const html = (body: string, status = 200) =>
	new Response(`<html><body>${body}</body></html>`, { status, headers: { "content-type": "text/html" } });
const hit = (href: string | null, title: string, snippet = "", cls = "result") =>
	`<div class="${cls}">${href === null ? "" : `<a class="result__a" href="${href}">${title}</a>`}${snippet ? `<div class="result__snippet">${snippet}</div>` : ""}</div>`;
const redirect = (target: string) => `//duckduckgo.com/l/?uddg=${encodeURIComponent(target)}`;

async function load() {
	withConfig({});
	return freshImport("duckduckgo.ts");
}

test("the provider is always available", async () => {
	assert.equal((await load()).isDuckDuckGoAvailable(), true);
});

test("results decode redirect links, skip ads and unusable entries, and honor the limit", async () => {
	const mod = await load();
	const calls = stubFetch(
		html(
			[
				hit(redirect("https://a.test/1"), " A ", " first "),
				hit(redirect("https://ad.test/x"), "Ad", "ad", "result result--ad"),
				hit("https://b.test/2", "B"),
				hit(redirect("ftp://c.test/3"), "Not http"),
				hit("http://[bad", "Bad href"),
				hit("", "Blank href"),
				hit(redirect("https://d.test/4"), ""),
				hit(null, "No anchor"),
				hit(redirect("https://e.test/5"), "E", "last"),
			].join(""),
		),
	);
	const { results, answer } = await mod.searchWithDuckDuckGo("topic", { numResults: 3 });
	assert.deepEqual(
		results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["A", "https://a.test/1", "first"],
			["B", "https://b.test/2", ""],
			["E", "https://e.test/5", "last"],
		],
	);
	assert.equal(
		answer,
		"first\nSource: A (https://a.test/1)\n\nSource: B (https://b.test/2)\n\nlast\nSource: E (https://e.test/5)",
	);
	assert.equal(new URL(calls[0].url).searchParams.get("q"), "topic");
	await (await load()).searchWithDuckDuckGo("topic", { signal: new AbortController().signal });
});

test("domain filters keep allowed hosts and drop blocked ones", async () => {
	const mod = await load();
	const page = [
		hit("https://docs.keep.test/1", "Keep"),
		hit("https://drop.test/2", "Drop"),
		hit("https://ads.keep.test/3", "Blocked"),
	].join("");
	stubFetch(html(page));
	const filtered = await mod.searchWithDuckDuckGo("q", {
		domainFilter: ["keep.test", "-ads.keep.test", "keep.test", ""],
	});
	assert.deepEqual(
		filtered.results.map((r: any) => r.title),
		["Keep"],
	);
	assert.equal((await (await load()).searchWithDuckDuckGo("q", { domainFilter: ["-drop.test"] })).results.length, 2);
	assert.equal((await (await load()).searchWithDuckDuckGo("q", { domainFilter: [] })).results.length, 3);
});

test("failures are reported and logged by kind", async () => {
	let mod = await load();
	stubFetch(new Response("down", { status: 503 }));
	await assert.rejects(mod.searchWithDuckDuckGo("q"), /DuckDuckGo search error 503: down/);
	mod = await load();
	stubFetch(html("<div class='anomaly-modal__box'></div>"));
	await assert.rejects(mod.searchWithDuckDuckGo("q"), /bot check \(HTTP 200, rate limited\)/);
	mod = await load();
	stubFetch(html(hit("https://a.test/1", "A"), 202));
	await assert.rejects(mod.searchWithDuckDuckGo("q"), /bot check \(HTTP 202/);
	mod = await load();
	stubFetch(html("<p>unexpected markup</p>"));
	await assert.rejects(mod.searchWithDuckDuckGo("q"), /no parseable results/);
	mod = await load();
	stubFetch(html("<div class='no-results__message'>none</div>"));
	assert.deepEqual((await mod.searchWithDuckDuckGo("q")).results, []);
	mod = await load();
	stubFetch(new DOMException("The operation was aborted", "AbortError"));
	await assert.rejects(mod.searchWithDuckDuckGo("q"), (error: Error) => error.name === "AbortError");
	mod = await load();
	stubFetch(() => {
		throw "text failure";
	});
	await assert.rejects(mod.searchWithDuckDuckGo("q"), (error) => error === "text failure");
});

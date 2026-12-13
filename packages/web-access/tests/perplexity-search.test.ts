import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineProviderContract } from "./fixtures/provider-contract.ts";

const KEY = "secret-key-123";

defineProviderContract({
	file: "perplexity.ts",
	search: "searchWithPerplexity",
	available: "isPerplexityAvailable",
	configKey: "perplexityApiKey",
	envKey: "PERPLEXITY_API_KEY",
	ok: { results: [] },
	missingKey: /Perplexity API key not found/,
	httpError: /Perplexity API error 401: denied .* token/,
	invalidJson: /Perplexity API returned invalid JSON/,
	lenientConfig: true,
});

async function load() {
	withConfig({}, { PERPLEXITY_API_KEY: KEY });
	return freshImport("perplexity.ts");
}

test("the request clamps the count and carries recency and only valid domains", async () => {
	const mod = await load();
	const calls = stubFetch(json({ results: [] }));
	const body = (index: number) => JSON.parse(calls[index].init?.body as string);
	await mod.searchWithPerplexity("q");
	assert.equal(body(0).max_results, 5);
	assert.equal("search_recency_filter" in body(0), false);
	assert.equal("search_domain_filter" in body(0), false);
	await mod.searchWithPerplexity("q", {
		numResults: 99,
		recencyFilter: "week",
		domainFilter: ["keep.test", "-drop.test", "not a domain", "x"],
	});
	assert.equal(body(1).max_results, 20);
	assert.equal(body(1).search_recency_filter, "week");
	assert.deepEqual(body(1).search_domain_filter, ["keep.test", "-drop.test"]);
	await mod.searchWithPerplexity("q", { numResults: 0, domainFilter: ["bad", "-"] });
	assert.equal(body(2).max_results, 1);
	assert.equal("search_domain_filter" in body(2), false);
	await mod.searchWithPerplexity("q", { numResults: Number.NaN, domainFilter: [] });
	assert.equal(body(3).max_results, 5);
});

test("results are trimmed, numbered when untitled and limited", async () => {
	const mod = await load();
	stubFetch(
		json({
			results: [
				null,
				"scalar",
				{ url: "", title: "no url" },
				{ url: 5 },
				{ url: "https://a.test/1", title: " A ", snippet: " sa " },
				{ url: "https://b.test/2", title: "  ", snippet: 3 },
				{ url: "https://c.test/3" },
			],
		}),
	);
	const { results } = await mod.searchWithPerplexity("q", { numResults: 2 });
	assert.deepEqual(
		results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["A", "https://a.test/1", "sa"],
			["Source 2", "https://b.test/2", ""],
		],
	);
	stubFetch(json({ results: "no" }));
	assert.deepEqual((await mod.searchWithPerplexity("q")).results, []);
});

test("askPerplexity returns the first message content or an empty string", async () => {
	const mod = await load();
	const calls = stubFetch(
		json({ choices: [{ message: { content: "prose" } }] }),
		json({ choices: [{ message: { content: 4 } }] }),
		json({}),
	);
	assert.equal(await mod.askPerplexity("why?"), "prose");
	assert.equal(JSON.parse(calls[0].init?.body as string).model, "sonar");
	assert.equal(await mod.askPerplexity("why?", { signal: new AbortController().signal }), "");
	assert.equal(await mod.askPerplexity("why?"), "");
});

test("transport failures are redacted, and a fired deadline becomes a 408", async () => {
	const mod = await load();
	const plain = new Error("socket hang up");
	stubFetch(plain);
	await assert.rejects(mod.searchWithPerplexity("q"), (error) => error === plain);
	stubFetch(new Error(`leaked ${KEY}`));
	await assert.rejects(
		mod.searchWithPerplexity("q"),
		(error: Error) => !error.message.includes(KEY) && error.name === "Error",
	);
	stubFetch(new DOMException(`aborted ${KEY}`, "AbortError"));
	await assert.rejects(
		mod.searchWithPerplexity("q"),
		(error: Error) => error.name === "AbortError" && !error.message.includes(KEY),
	);
	stubFetch(() => {
		throw `text ${KEY}`;
	});
	await assert.rejects(
		mod.searchWithPerplexity("q"),
		(error: Error) => error instanceof Error && !error.message.includes(KEY),
	);
	vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
	stubFetch(new Error("generic"));
	await assert.rejects(mod.searchWithPerplexity("q"), /Perplexity API error 408: request timed out/);
	stubFetch(() => new Response(new ReadableStream({ start: (c) => c.error(new Error("body")) }), { status: 500 }));
	await assert.rejects(mod.searchWithPerplexity("q"), /Perplexity API error 408/);
	stubFetch(() => Object.assign(new Response("{}"), { json: async () => Promise.reject(new Error("late")) }));
	await assert.rejects(mod.searchWithPerplexity("q"), /Perplexity API error 408/);
});

test("a failing error body and a non-Error JSON failure are reported as-is", async () => {
	const mod = await load();
	const broken = new Response(null, { status: 500 });
	Object.defineProperty(broken, "text", { value: () => Promise.reject(new Error("unreadable")) });
	stubFetch(() => broken);
	await assert.rejects(mod.searchWithPerplexity("q"), /unreadable/);
	stubFetch(() => Object.assign(new Response("{}"), { json: () => Promise.reject("not an error") }));
	await assert.rejects(mod.searchWithPerplexity("q"), /Perplexity API returned invalid JSON: not an error/);
});

test("requests beyond the rate limit are refused until the window passes", async () => {
	const mod = await load();
	stubFetch(json({ results: [] }));
	vi.useFakeTimers({ toFake: ["Date"] });
	try {
		let refused: Error | undefined;
		for (let i = 0; i < 200 && !refused; i++) {
			await mod.searchWithPerplexity("q").catch((error: Error) => {
				refused = error;
			});
		}
		assert.match(refused?.message ?? "", /Rate limited\. Try again in \d+s/);
		vi.setSystemTime(Date.now() + 3_600_000);
		await mod.searchWithPerplexity("q");
	} finally {
		vi.useRealTimers();
	}
});

import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineProviderContract } from "./fixtures/provider-contract.ts";

defineProviderContract({
	file: "tavily.ts",
	search: "searchWithTavily",
	available: "isTavilyAvailable",
	configKey: "tavilyApiKey",
	envKey: "TAVILY_API_KEY",
	ok: { results: [] },
	missingKey: /Tavily API key not found/,
	httpError: /Tavily API error 401: denied .* token/,
	invalidJson: /Tavily API returned invalid JSON/,
	lenientConfig: true,
});

async function search(
	body: unknown,
	options: Record<string, unknown> = {},
	env: Record<string, string | undefined> = {},
) {
	withConfig({}, { TAVILY_API_KEY: "key-abc-123", ...env });
	const { searchWithTavily } = await freshImport("tavily.ts");
	const calls = stubFetch(json(body));
	return { result: await searchWithTavily("topic", options), request: () => JSON.parse(calls[0].init?.body as string) };
}

test("the request carries recency, domains and the raw-content mode", async () => {
	const plain = await search({});
	assert.equal(plain.request().include_raw_content, false);
	assert.equal("time_range" in plain.request(), false);
	const rich = await search(
		{},
		{ includeContent: true, recencyFilter: "week", domainFilter: ["keep.test", "-drop.test", "keep.test", ""] },
	);
	assert.equal(rich.request().include_raw_content, "markdown");
	assert.equal(rich.request().time_range, "week");
	assert.deepEqual(rich.request().include_domains, ["keep.test"]);
	assert.deepEqual(rich.request().exclude_domains, ["drop.test"]);
	assert.equal("exclude_domains" in (await search({}, { domainFilter: ["keep.test"] })).request(), false);
	assert.equal("include_domains" in (await search({}, { domainFilter: ["-drop.test"] })).request(), false);
	assert.equal("include_domains" in (await search({}, { domainFilter: [] })).request(), false);
});

test("results flatten whitespace, number untitled sources and optionally return raw content", async () => {
	const body = {
		answer: "short answer",
		results: [
			{ url: "https://a.test/1", title: "A", content: "line  one\n two", raw_content: "# page" },
			{ url: "https://b.test/2", content: 4, raw_content: "   " },
			{ url: "https://c.test/3", raw_content: 7 },
			{ title: "no url", raw_content: "x" },
			null,
		],
	};
	const plain = await search(body, { numResults: 3 });
	assert.equal(plain.result.answer, "short answer");
	assert.deepEqual(
		plain.result.results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["A", "https://a.test/1", "line one two"],
			["Source 2", "https://b.test/2", ""],
			["Source 3", "https://c.test/3", ""],
		],
	);
	assert.equal(plain.result.inlineContent, undefined);
	const withContent = await search(body, { includeContent: true });
	assert.deepEqual(withContent.result.inlineContent, [
		{ url: "https://a.test/1", title: "A", content: "# page", error: null },
	]);
	assert.equal(
		(await search({ results: [{ url: "https://b.test", raw_content: " " }] }, { includeContent: true })).result
			.inlineContent,
		undefined,
	);
	const untitled = await search(
		{ results: [{ url: "https://u.test", raw_content: "body" }] },
		{ includeContent: true },
	);
	assert.equal(untitled.result.inlineContent?.[0].title, "");
	assert.deepEqual((await search({ answer: 3, results: "no" }, { includeContent: true })).result, {
		answer: "",
		results: [],
	});
	assert.equal(
		(await search({ results: [{ url: "https://a.test/1" }, { url: "https://a.test/2" }] }, { numResults: 1 })).result
			.results.length,
		1,
	);
});

test("activity is logged for caller aborts, HTTP statuses and other failures", async () => {
	withConfig({}, { TAVILY_API_KEY: "secret-key-123" });
	const { searchWithTavily } = await freshImport("tavily.ts");
	const controller = new AbortController();
	stubFetch(() => {
		controller.abort();
		throw new DOMException("aborted", "AbortError");
	});
	await assert.rejects(
		searchWithTavily("q", { signal: controller.signal }),
		(error: Error) => error.name === "AbortError",
	);
	stubFetch(new DOMException("aborted", "AbortError"));
	await assert.rejects(searchWithTavily("q"), (error: Error) => error.name === "AbortError");
	stubFetch(new Response("nope", { status: 500 }));
	await assert.rejects(searchWithTavily("q"), /Tavily API error 500/);
	stubFetch(new Error("socket hang up"));
	await assert.rejects(searchWithTavily("q"), /socket hang up/);
	stubFetch(new Error("leaked secret-key-123"));
	await assert.rejects(searchWithTavily("q"), (error: Error) => !error.message.includes("secret-key-123"));
});

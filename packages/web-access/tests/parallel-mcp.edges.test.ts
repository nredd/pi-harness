import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";

type Mcp = typeof import("../src/parallel-mcp.ts");
const KEY = "synthetic-parallel-key";

async function mcp(env: Record<string, string | undefined> = {}) {
	withConfig(undefined, { PARALLEL_API_KEY: undefined, ...env });
	return freshImport<Mcp>("parallel-mcp.ts");
}

const rpc = (result: unknown) => json({ jsonrpc: "2.0", id: 1, result });
const structured = (results: unknown[]) => rpc({ structuredContent: { results } });
const textResult = (text: string) => rpc({ content: [{ type: "text", text }] });

test("Parallel MCP is always available", async () => {
	assert.equal((await mcp()).isParallelMcpAvailable(), true);
});

test("Parallel MCP sends the key when present and builds site and recency terms", async () => {
	const keyed = await mcp({ PARALLEL_API_KEY: KEY });
	let calls = stubFetch(structured([]));
	await keyed.searchWithParallelMcp("q", {
		domainFilter: ["", "bad domain!", "a.example", "-b.example", "http://c.example/x", "-:80", "no_tld"],
		recencyFilter: "day",
	});
	assert.equal(new Headers(calls[0]?.init?.headers).get("authorization"), `Bearer ${KEY}`);
	const args = JSON.parse(String(calls[0]?.init?.body)).params.arguments;
	assert.equal(args.search_queries[0], "q site:a.example -site:b.example site:c.example past 24 hours");

	const anonymous = await mcp();
	calls = stubFetch(structured([]));
	await anonymous.searchWithParallelMcp("q");
	assert.equal(new Headers(calls[0]?.init?.headers).has("authorization"), false);
});

test("Parallel MCP maps search results, filters domains and inline content", async () => {
	const s = await mcp();
	stubFetch(
		structured([
			null,
			{ title: "no url" },
			{ url: "https://a.example/1", title: "A", excerpts: [" one  two ", "", 5] },
			{ url: "https://b.example/2", excerpts: [] },
			{ url: "https://x.other/3", excerpts: ["off"] },
			{ url: "not a url", excerpts: ["bad"] },
			{ url: "https://sub.a.example/4", excerpts: ["sub"] },
		]),
	);
	const out = await s.searchWithParallelMcp("q", {
		domainFilter: ["a.example", "b.example", "-sub.a.example"],
		includeContent: true,
		numResults: 10,
	});
	assert.deepEqual(
		out.results.map((r) => [r.title, r.snippet]),
		[
			["A", "one two"],
			["Source 2", ""],
		],
	);
	assert.equal(out.answer, "one  two\nSource: A (https://a.example/1)");
	assert.equal(out.inlineContent?.length, 1);

	stubFetch(structured([{ url: "https://a.example/", excerpts: [] }]));
	assert.equal((await s.searchWithParallelMcp("q", { includeContent: true })).inlineContent, undefined);
	stubFetch(structured([{ url: "https://a.example/", title: "T", excerpts: ["x"] }]));
	assert.equal((await s.searchWithParallelMcp("q", { includeContent: true })).inlineContent?.[0]?.title, "T");
	stubFetch(structured([{ url: "https://a.example/", excerpts: ["x"] }]));
	assert.equal((await s.searchWithParallelMcp("q", { includeContent: true })).inlineContent?.[0]?.title, "");
});

test("Parallel MCP parses text payloads and odd payload shapes", async () => {
	const s = await mcp();
	stubFetch(
		textResult(
			[
				"Title: First",
				"URL: https://a.example/1",
				"Text: body one",
				"---",
				"Title: Without url",
				"Text: ignored",
				"Title: Plain",
				"URL: https://b.example/2",
				"",
			].join("\n"),
		),
	);
	const out = await s.searchWithParallelMcp("q");
	assert.deepEqual(
		out.results.map((r) => [r.title, r.url, r.snippet]),
		[
			["First", "https://a.example/1", "body one"],
			["Plain", "https://b.example/2", ""],
		],
	);
	stubFetch(textResult("URL: https://c.example/3\nText: untitled"));
	assert.equal((await s.searchWithParallelMcp("q")).results[0]?.title, "Source 1");
	for (const payload of ["null", "5", '{"results": "nope"}', "{}"]) {
		stubFetch(textResult(payload));
		assert.deepEqual((await s.searchWithParallelMcp("q")).results, [], payload);
	}
});

test("Parallel MCP reads SSE bodies and rejects malformed envelopes", async () => {
	const s = await mcp();
	const payload = JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		result: { structuredContent: { results: [{ url: "https://a.example/" }] } },
	});
	stubFetch(new Response(`event: message\ndata: \ndata: not json\ndata: {"unrelated":true}\ndata: ${payload}\n\n`));
	assert.equal((await s.searchWithParallelMcp("q")).results.length, 1);
	stubFetch(new Response("totally not json"));
	await assert.rejects(s.searchWithParallelMcp("q"), /invalid JSON-RPC content/);
	stubFetch(new Response(""));
	await assert.rejects(s.searchWithParallelMcp("q"), /invalid JSON-RPC content/);
	stubFetch(rpc({ content: [] }));
	await assert.rejects(s.searchWithParallelMcp("q"), /empty content/);
	stubFetch(rpc({ content: [{ type: "text", text: "   " }] }));
	await assert.rejects(s.searchWithParallelMcp("q"), /empty content/);
});

test("Parallel MCP maps HTTP and RPC errors, redacting the key", async () => {
	const keyed = await mcp({ PARALLEL_API_KEY: KEY });
	stubFetch(new Response(`slow down ${KEY}`, { status: 429 }));
	await assert.rejects(
		keyed.searchWithParallelMcp("q"),
		(e: Error) => /rate limit reached \(429\)/.test(e.message) && !e.message.includes(KEY),
	);
	stubFetch(new Response(`boom ${KEY}`, { status: 500 }));
	await assert.rejects(
		keyed.searchWithParallelMcp("q"),
		(e: Error) => /error 500: boom/.test(e.message) && !e.message.includes(KEY),
	);
	stubFetch(json({ error: { code: -32000, message: `bad ${KEY}` } }));
	await assert.rejects(
		keyed.searchWithParallelMcp("q"),
		(e: Error) => /error -32000: bad/.test(e.message) && !e.message.includes(KEY),
	);
	stubFetch(json({ error: {} }));
	await assert.rejects(keyed.searchWithParallelMcp("q"), /MCP error: Unknown error/);
	stubFetch(rpc({ isError: true, content: [{ type: "text", text: `tool said ${KEY}` }] }));
	await assert.rejects(
		keyed.searchWithParallelMcp("q"),
		(e: Error) => /tool said/.test(e.message) && !e.message.includes(KEY),
	);
	stubFetch(rpc({ isError: true }));
	await assert.rejects(keyed.searchWithParallelMcp("q"), /returned an error/);

	const anonymous = await mcp();
	stubFetch(new Response("slow", { status: 429 }));
	await assert.rejects(anonymous.searchWithParallelMcp("q"), /rate limit reached/);
	stubFetch(json({ error: { message: "plain" } }));
	await assert.rejects(anonymous.searchWithParallelMcp("q"), /error: plain/);
	stubFetch(json({ error: {} }));
	await assert.rejects(anonymous.searchWithParallelMcp("q"), /Unknown error/);
	stubFetch(rpc({ isError: true, content: [{ type: "text", text: "anon failure" }] }));
	await assert.rejects(anonymous.searchWithParallelMcp("q"), /anon failure/);
});

test("Parallel MCP transport failures keep their type unless they leak the key", async () => {
	const keyed = await mcp({ PARALLEL_API_KEY: KEY });
	stubFetch(new TypeError("plain network failure"));
	await assert.rejects(keyed.searchWithParallelMcp("q"), TypeError);
	stubFetch(new TypeError(`leaks ${KEY}`));
	await assert.rejects(
		keyed.searchWithParallelMcp("q"),
		(e: Error) => !e.message.includes(KEY) && e.constructor === Error,
	);
	const anonymous = await mcp();
	stubFetch(new DOMException("aborted", "AbortError"));
	await assert.rejects(anonymous.searchWithParallelMcp("q", { signal: new AbortController().signal }), /aborted/);
	stubFetch(() => {
		throw "string failure";
	});
	await assert.rejects(anonymous.searchWithParallelMcp("q"));
	stubFetch(new Error("other failure"));
	await assert.rejects(anonymous.searchWithParallelMcp("q"), /other failure/);
});

test("Parallel MCP extract prefers full content, matches by URL and tolerates misses", async () => {
	const s = await mcp();
	const url = "https://a.example/page";
	let calls = stubFetch(
		structured([
			{ url: "https://other.example/", full_content: "other" },
			{ url, title: "T", full_content: " full " },
		]),
	);
	assert.deepEqual(await s.extractWithParallelMcp(url, undefined, { prompt: ` ${"p".repeat(300)} ` }), {
		url,
		title: "T",
		content: "full",
		error: null,
	});
	assert.equal(JSON.parse(String(calls[0]?.init?.body)).params.arguments.objective.length, 200);

	calls = stubFetch(structured([{ url: "https://other.example/", excerpts: ["e1", "e2"] }]));
	const fallback = await s.extractWithParallelMcp(url);
	assert.equal(fallback?.content, "e1\n\ne2");
	assert.equal(fallback?.title, "");
	assert.equal("objective" in JSON.parse(String(calls[0]?.init?.body)).params.arguments, false);

	stubFetch(structured([]));
	assert.equal(await s.extractWithParallelMcp(url), null);
	stubFetch(structured([{ url, full_content: 5 }]));
	assert.equal(await s.extractWithParallelMcp(url), null);

	stubFetch(new Response("down", { status: 500 }));
	await assert.rejects(s.extractWithParallelMcp(url), /error 500/);
	stubFetch(new DOMException("aborted", "AbortError"));
	await assert.rejects(s.extractWithParallelMcp(url), /aborted/);
});

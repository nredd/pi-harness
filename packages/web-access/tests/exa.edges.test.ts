import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/exa.ts");
const KEY = "synthetic-exa-credential";

async function load(env: Record<string, string | undefined> = {}, config?: unknown): Promise<Mod> {
	withConfig(config, { EXA_API_KEY: undefined, ...env });
	return await freshImport<Mod>("exa.ts");
}

const rpc = (result: unknown) => json({ jsonrpc: "2.0", id: 1, result });
const textResult = (text: string) => rpc({ content: [{ type: "text", text }] });
const block = (title: string, url: string, body: string) => `Title: ${title}\nURL: ${url}\n${body}\n---\n`;

test("an unparsable config file is reported by path", async () => {
	const dir = withConfig(undefined, { EXA_API_KEY: undefined });
	writeFileSync(join(dir, "web-search.json"), "{ nope");
	const mod = await freshImport<Mod>("exa.ts");
	expect(() => mod.hasExaApiKey()).toThrow(/Failed to parse/);
});

test("the API path builds filters, handles odd result lists and redacts failures", async () => {
	const mod = await load({ EXA_API_KEY: KEY });
	assert.equal(mod.hasExaApiKey(), true);
	let body: Record<string, unknown> = {};
	stubFetch((_url, init) => {
		body = JSON.parse(String(init?.body));
		return json({
			results: [
				{ title: "A", url: "https://a.example/", highlights: ["h1", 3, "  ", "h2"], text: "ignored" },
				{ url: "https://b.example/", text: " body text " },
				{ title: "no content", url: "https://c.example/" },
				{ title: "no url" },
				null,
				{ url: "file:///x", text: "local" },
				{ url: "not a url", text: "bad" },
			],
		});
	});
	const result = await mod.searchWithExa("q", {
		includeContent: true,
		domainFilter: ["-x.example", "  "],
		recencyFilter: "decade" as never,
		category: "news",
		signal: new AbortController().signal,
	});
	assert.deepEqual(body.excludeDomains, ["x.example"]);
	assert.equal(body.includeDomains, undefined);
	assert.equal(result?.results.length, 5);
	assert.match(result?.answer ?? "", /h1 h2\nSource: A/);
	assert.deepEqual(
		result?.inlineContent?.map((entry) => [entry.title, entry.content]),
		[
			["A", "ignored"],
			["b.example", " body text "],
			["Source 6", "local"],
			["Source 7", "bad"],
		],
	);
	stubFetch(json({}));
	assert.deepEqual(await mod.searchWithExa("q"), { answer: "", results: [] });
	stubFetch(json({ results: [] }));
	assert.deepEqual(await mod.searchWithExa("q", { includeContent: true }), { answer: "", results: [] });
});

test("API failures are redacted, and aborts are not errors", async () => {
	const mod = await load({ EXA_API_KEY: KEY });
	stubFetch(new Response(`denied ${KEY}`, { status: 403 }));
	await expect(mod.searchWithExa("q")).rejects.toThrow(/Exa API error 403: denied \[redacted\]/);
	stubFetch(() => {
		throw `string ${KEY}`;
	});
	await expect(mod.searchWithExa("q")).rejects.toThrow("string [redacted]");
	stubFetch(() => {
		throw "plain";
	});
	await expect(mod.searchWithExa("q")).rejects.toBe("plain");
	stubFetch(() => {
		throw new Error("This operation was aborted");
	});
	await expect(mod.searchWithExa("q")).rejects.toThrow(/aborted/);
	stubFetch(() => {
		throw new Error(`aborted ${KEY}`);
	});
	await expect(mod.searchWithExa("q")).rejects.toThrow("aborted [redacted]");
});

test("MCP transport errors: rate limits, malformed envelopes and RPC errors", async () => {
	const mod = await load();
	stubFetch(new Response("slow down", { status: 429 }));
	await expect(mod.callExaMcp("web_search_exa", {}, new AbortController().signal)).rejects.toThrow(
		/rate limit reached \(429\)/,
	);
	stubFetch(new Response('data:   \ndata: {"jsonrpc":"2.0"}\ndata: null\ndata: not json\n', { status: 200 }));
	await expect(mod.callExaMcp("t", {})).rejects.toThrow(/empty response/);
	stubFetch(new Response('{"jsonrpc":"2.0"}', { status: 200 }));
	await expect(mod.callExaMcp("t", {})).rejects.toThrow(/empty response/);
	stubFetch(new Response("not json at all", { status: 200 }));
	await expect(mod.callExaMcp("t", {})).rejects.toThrow(/empty response/);
	stubFetch(json({ error: {} }));
	await expect(mod.callExaMcp("t", {})).rejects.toThrow("Exa MCP error: Unknown error");
	stubFetch(json({ error: { code: -32000, message: "boom" } }));
	await expect(mod.callExaMcp("t", {})).rejects.toThrow("Exa MCP error -32000: boom");
	stubFetch(rpc({ isError: true, content: [{ type: "image" }, { type: "text", text: " tool failed " }] }));
	await expect(mod.callExaMcp("t", {})).rejects.toThrow("tool failed");
	stubFetch(rpc({ isError: true, content: [{ type: "text", text: "  " }] }));
	await expect(mod.callExaMcp("t", {})).rejects.toThrow("Exa MCP returned an error");
	stubFetch(rpc({ isError: true }));
	await expect(mod.callExaMcp("t", {})).rejects.toThrow("Exa MCP returned an error");
	stubFetch(rpc({ content: [{ type: "text", text: "  " }] }));
	await expect(mod.callExaMcp("t", {})).rejects.toThrow(/empty content/);
	stubFetch(
		new Response(`event: message\ndata: ${JSON.stringify({ result: { content: [{ type: "text", text: "ok" }] } })}\n`, {
			status: 200,
		}),
	);
	assert.equal(await mod.callExaMcp("t", {}), "ok");
});

test("MCP text results are parsed from Text and Highlights sections", async () => {
	const mod = await load();
	const text =
		block("One", "https://one.example/", "Text: first body") +
		block("Two", "https://two.example/", "Highlights:\nsecond body") +
		block("Three", "https://three.example/", "no sections") +
		"Title: No url\nText: skipped\n";
	stubFetch(textResult(text));
	const result = await mod.searchWithExa("q", { includeContent: true });
	assert.deepEqual(
		result?.inlineContent?.map((entry) => [entry.title, entry.content]),
		[
			["One", "first body"],
			["Two", "second body"],
		],
	);
	assert.match(result?.answer ?? "", /first body\nSource: One/);
	assert.equal(result?.results.length, 3);
	const bare = block("Bare", "https://bare.example/", "");
	stubFetch(textResult(`Title: x\n${bare}`));
	assert.equal((await mod.searchWithExa("q"))?.answer, "");
});

test("a valid config file is read once and JSON MCP results can carry content", async () => {
	const mod = await load({}, { exaApiKey: KEY });
	assert.equal(mod.hasExaApiKey(), true);
	assert.equal(mod.isExaAvailable(), true);
	const keyless = await load();
	stubFetch(textResult(JSON.stringify({ results: [{ title: "J", url: "https://j.example/", text: "json body" }] })));
	const result = await keyless.searchWithExa("q", { includeContent: true, domainFilter: ["j.example"] });
	assert.deepEqual(result?.inlineContent, [
		{ url: "https://j.example/", title: "J", content: "json body", error: null },
	]);
	const withKey = await load({ EXA_API_KEY: KEY });
	let body: Record<string, unknown> = {};
	stubFetch((_url, init) => {
		body = JSON.parse(String(init?.body));
		return json({ results: [] });
	});
	await withKey.searchWithExa("q", { domainFilter: ["j.example"] });
	assert.deepEqual(body.includeDomains, ["j.example"]);
	assert.equal(body.excludeDomains, undefined);
});

test("MCP distinguishes unreadable results from an empty response", async () => {
	const mod = await load();
	stubFetch(textResult("no titles here"));
	await assert.rejects(mod.searchWithExa("q"), /no parseable results/);
	stubFetch(textResult(JSON.stringify({ results: "nope" })));
	await assert.rejects(mod.searchWithExa("q", { category: "news" }), /no parseable results/);
	stubFetch(textResult(JSON.stringify({ results: [] })));
	assert.deepEqual((await mod.searchWithExa("q", { category: "news" }))?.results, []);
});

test("filtered MCP searches fall back to the basic tool with the filters in the query", async () => {
	const mod = await load();
	const queries: string[] = [];
	for (const recencyFilter of ["day", "week", "month", "year"] as const) {
		const calls: string[] = [];
		stubFetch((url, init) => {
			calls.push(url);
			if (url.includes("advanced")) return new Response("nope", { status: 500 });
			queries.push(JSON.parse(String(init?.body)).params.arguments.query);
			return textResult(block("T", "https://t.example/", "Text: body"));
		});
		const result = await mod.searchWithExa("q", {
			recencyFilter,
			domainFilter: ["a.example", "-b.example"],
			category: "news",
		});
		assert.equal(result?.results.length, 1);
		assert.equal(calls.length, 2);
	}
	assert.match(queries[0], /^q site:a\.example -site:b\.example past 24 hours news$/);
	assert.match(queries[1], /past week/);
	assert.match(queries[2], new RegExp(String(new Date().getFullYear())));
	assert.match(queries[3], new RegExp(`${new Date().getFullYear()} news$`));
});

test("filtered MCP searches rethrow aborts and report non-Error failures", async () => {
	const mod = await load();
	stubFetch(() => {
		throw new Error("This operation was aborted");
	});
	await expect(mod.searchWithExa("q", { recencyFilter: "day" })).rejects.toThrow(/aborted/);
	stubFetch(() => {
		throw "plain";
	});
	await expect(mod.searchWithExa("q", { recencyFilter: "day" })).rejects.toBe("plain");
	stubFetch(() => {
		throw "plain basic";
	});
	await expect(mod.searchWithExa("q")).rejects.toBe("plain basic");
	stubFetch(() => {
		throw new Error("aborted basic");
	});
	await expect(mod.searchWithExa("q")).rejects.toThrow("aborted basic");
});

import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { createWebFetchTool, createWebSearchTool, readBodyCapped } from "../src/web-tools.js";

afterEach(() => vi.unstubAllGlobals());

const BING = `<h2><a href="https://example.test/a">Result <b>A</b></a></h2><h2><a href="https://example.test/b">B</a></h2>`;

async function run(tool: ReturnType<typeof createWebSearchTool>, params: unknown) {
	const result = await tool.execute("id", params as never, undefined, undefined, undefined as never);
	return { text: (result.content[0] as { text: string }).text, details: result.details as Record<string, unknown> };
}

test("web_search lists parsed results and clamps the requested count", async () => {
	const fetched: string[] = [];
	vi.stubGlobal("fetch", async (url: string) => {
		fetched.push(url);
		return new Response(BING, { status: 200 });
	});
	const found = await run(createWebSearchTool(), { query: "a b", count: 1 });
	assert.match(found.text, /^1\. Result A\n {3}https:\/\/example\.test\/a$/);
	assert.equal(fetched[0], "https://www.bing.com/search?q=a%20b");
	assert.equal((await run(createWebSearchTool(), { query: "x", count: 0 })).text.split("\n").length, 2);
	assert.equal((await run(createWebSearchTool(), { query: "x", count: 99 })).text.split("\n").length, 4);
	assert.equal((await run(createWebSearchTool(), { query: "x" })).text.split("\n").length, 4);
});

test("web_search reports an empty parse and a failed request", async () => {
	vi.stubGlobal("fetch", async () => new Response("<html></html>", { status: 503 }));
	assert.match((await run(createWebSearchTool(), { query: "x" })).text, /No results parsed \(HTTP 503\)/);
	vi.stubGlobal("fetch", async () => {
		throw new Error("offline");
	});
	assert.equal((await run(createWebSearchTool(), { query: "x" })).text, "web_search failed: offline");
	vi.stubGlobal("fetch", async () => {
		throw "plain";
	});
	assert.equal((await run(createWebSearchTool(), { query: "x" })).text, "web_search failed: plain");
});

test("web_fetch strips the page to readable text and truncates it", async () => {
	vi.stubGlobal("fetch", async () => new Response("<p>Hello &amp; <b>world</b></p>".repeat(50), { status: 200 }));
	const page = await run(createWebFetchTool(40), { url: "https://example.test/page" });
	assert.match(page.text, /^HTTP 200 https:\/\/example\.test\/page\n\nHello & world/);
	assert.ok(page.text.length < 90);
	assert.deepEqual(page.details, { status: 200, url: "https://example.test/page" });
});

test("web_fetch reports a failed request, including a non-Error rejection", async () => {
	vi.stubGlobal("fetch", async () => {
		throw new Error("refused");
	});
	assert.equal((await run(createWebFetchTool(), { url: "u" })).text, "web_fetch failed for u: refused");
	vi.stubGlobal("fetch", async () => {
		throw "plain";
	});
	assert.equal((await run(createWebFetchTool(), { url: "u" })).text, "web_fetch failed for u: plain");
});

test("readBodyCapped reads a bodyless response and caps an oversized stream", async () => {
	assert.equal(await readBodyCapped({ body: null, text: async () => "no stream" } as unknown as Response), "no stream");
	const chunk = new Uint8Array(1024 * 1024).fill(97);
	let pulls = 0;
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			pulls++;
			controller.enqueue(chunk);
		},
	});
	const body = await readBodyCapped(new Response(stream));
	assert.equal(body.length, 2 * 1024 * 1024);
	assert.ok(pulls <= 4);
});

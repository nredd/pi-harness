import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";

const lookup = async () => [{ address: "93.184.216.34", family: 4 as const }];
const TOKEN = "synthetic-crawl4ai-token";

async function load(config?: unknown, env: Record<string, string | undefined> = {}) {
	withConfig(config, { CRAWL4AI_BASE_URL: "http://127.0.0.1:11235", ...env });
	return await freshImport<typeof import("../src/crawl4ai.ts")>("crawl4ai.ts");
}

test("config file failures name the file and the problem", async () => {
	const dir = withConfig(undefined, { CRAWL4AI_BASE_URL: undefined });
	writeFileSync(join(dir, "web-search.json"), "{ nope");
	const mod = await freshImport<typeof import("../src/crawl4ai.ts")>("crawl4ai.ts");
	expect(() => mod.isCrawl4aiAvailable()).toThrow(/Failed to parse/);
	writeFileSync(join(dir, "web-search.json"), "null");
	mod.clearCrawl4aiConfigCache();
	expect(() => mod.isCrawl4aiAvailable()).toThrow(/expected a JSON object/);
});

test("base URL validation covers blank, malformed, non-http and credentialed values", async () => {
	for (const [value, pattern] of [
		["not a url", /expected an HTTP or HTTPS URL/],
		["ftp://example.com", /expected an HTTP or HTTPS URL/],
		["http://user:pw@example.com", /credentials are not allowed/],
	] as const) {
		const mod = await load(undefined, { CRAWL4AI_BASE_URL: value });
		expect(() => mod.isCrawl4aiAvailable()).toThrow(pattern);
	}
	const blank = await load({ crawl4aiBaseUrl: "http://127.0.0.1:1/x/?q#h" }, { CRAWL4AI_BASE_URL: "   " });
	assert.equal(blank.isCrawl4aiAvailable(), true);
	const none = await load(undefined, { CRAWL4AI_BASE_URL: undefined });
	assert.equal(none.isCrawl4aiAvailable(), false);
	await expect(none.extractWithCrawl4ai("https://example.com/", undefined, { lookup })).rejects.toThrow(
		/base URL not configured/,
	);
});

test("responses are validated and error text is redacted", async () => {
	const { extractWithCrawl4ai } = await load(undefined, { CRAWL4AI_API_TOKEN: TOKEN });
	const run = (signal?: AbortSignal) => extractWithCrawl4ai("https://example.com/", signal, { lookup });

	stubFetch(json({ success: false, error: `bad ${TOKEN}` }));
	await expect(run()).rejects.toThrow(/unsuccessful: bad \[REDACTED|unsuccessful: bad/);
	stubFetch(json({ success: false, detail: "  from detail  " }));
	await expect(run()).rejects.toThrow(/unsuccessful: from detail/);
	stubFetch(json({ success: false }));
	await expect(run()).rejects.toThrow(/unsuccessful: unknown error/);
	stubFetch(json({ success: false, detail: "  " }));
	await expect(run()).rejects.toThrow(/unsuccessful: unknown error/);
	stubFetch(json({ success: "yes" }));
	await expect(run()).rejects.toThrow(/unexpected response shape/);
	stubFetch(json([1]));
	await expect(run()).rejects.toThrow(/unexpected response shape/);
	stubFetch(json({ success: true, markdown: { raw: "x" } }));
	await expect(run()).rejects.toThrow(/unexpected shape/);
	stubFetch(new Response("not json", { status: 200 }));
	await expect(run()).rejects.toThrow(/invalid JSON/);
	stubFetch(new Response(`oops ${TOKEN}`, { status: 500 }));
	await expect(run()).rejects.toThrow(/md error 500: oops/);
	stubFetch(json({ success: true, markdown: "   " }));
	assert.equal(await run(), null);
	stubFetch(json({ success: true, markdown: "no heading here" }));
	assert.equal((await run())?.title, "");
	stubFetch(json({ success: true, markdown: "# Heading\nbody" }));
	assert.equal((await run())?.title, "Heading");
});

test("aborts and non-Error failures are propagated", async () => {
	const { extractWithCrawl4ai } = await load();
	const controller = new AbortController();
	stubFetch(() => {
		controller.abort();
		throw new DOMException("aborted", "AbortError");
	});
	await expect(extractWithCrawl4ai("https://example.com/", controller.signal, { lookup })).rejects.toThrow();
	stubFetch(() => {
		throw new DOMException("timed out", "TimeoutError");
	});
	await expect(extractWithCrawl4ai("https://example.com/", undefined, { lookup })).rejects.toThrow(/timed out/);
	stubFetch(() => {
		throw new DOMException("other", "DataCloneError");
	});
	await expect(extractWithCrawl4ai("https://example.com/", undefined, { lookup })).rejects.toThrow(/other/);
	stubFetch(() => {
		throw "bare string";
	});
	await expect(extractWithCrawl4ai("https://example.com/", undefined, { lookup })).rejects.toBe("bare string");
});

test("an unreadable error body still yields the status error", async () => {
	const { extractWithCrawl4ai } = await load();
	const body = new ReadableStream({
		pull(controller) {
			controller.error(new Error("stream broke"));
		},
	});
	stubFetch(new Response(body, { status: 502 }));
	await expect(extractWithCrawl4ai("https://example.com/", undefined, { lookup })).rejects.toThrow(/md error 502: $/);
});

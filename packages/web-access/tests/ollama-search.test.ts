import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineProviderContract } from "./fixtures/provider-contract.ts";

const KEY = "secret-key-123";
const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
const options = { lookup, ssrf: { allowRanges: [], trustEnvProxy: false } };

defineProviderContract({
	file: "ollama.ts",
	search: "searchWithOllama",
	available: "isOllamaAvailable",
	configKey: "ollamaApiKey",
	envKey: "OLLAMA_API_KEY",
	ok: { results: [] },
	missingKey: /Ollama API key not found/,
	httpError: /Ollama API error 401: denied .* token/,
	invalidJson: /Ollama API returned invalid JSON/,
});

async function load() {
	withConfig({}, { OLLAMA_API_KEY: KEY });
	return freshImport("ollama.ts");
}

const row = (n: number, extra: Record<string, unknown> = {}) => ({
	title: `T${n}`,
	url: `https://p.test/${n}`,
	content: `c${n}`,
	...extra,
});

test("search maps results, clamps the count and optionally returns content", async () => {
	const mod = await load();
	const calls = stubFetch(json({ results: [row(1), row(2, { content: "  " }), row(3)] }));
	const plain = await mod.searchWithOllama("q", { numResults: 2 });
	assert.deepEqual(
		plain.results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["T1", "https://p.test/1", "c1"],
			["T2", "https://p.test/2", "  "],
		],
	);
	assert.equal(plain.inlineContent, undefined);
	assert.equal(JSON.parse(calls[0].init?.body as string).max_results, 2);
	const rich = await mod.searchWithOllama("q", { includeContent: true, numResults: 3 });
	assert.deepEqual(
		rich.inlineContent.map((c: any) => c.content),
		["c1", "c3"],
	);
	for (const [value, expected] of [
		[undefined, 5],
		[0, 1],
		[99, 10],
		[Number.NaN, 5],
	] as const) {
		await mod.searchWithOllama("q", { numResults: value });
		assert.equal(JSON.parse(calls.at(-1)?.init?.body as string).max_results, expected);
	}
	stubFetch(json({ results: [row(1, { content: " " })] }));
	assert.equal((await mod.searchWithOllama("q", { includeContent: true })).inlineContent, undefined);
});

test("malformed search bodies are rejected with the offending field", async () => {
	const mod = await load();
	for (const [body, pattern] of [
		["scalar", /expected an object envelope/],
		[[1], /expected an object envelope/],
		[{ results: "no" }, /expected results array/],
		[{ results: [null] }, /expected results\[0\] object/],
		[{ results: [[]] }, /expected results\[0\] object/],
		[{ results: [row(1, { title: 1 })] }, /results\[0\]\.title string/],
		[{ results: [row(1, { url: "" })] }, /results\[0\]\.url non-empty string/],
		[{ results: [row(1, { url: 3 })] }, /results\[0\]\.url non-empty string/],
		[{ results: [row(1, { content: 1 })] }, /results\[0\]\.content string/],
	] as const) {
		stubFetch(json(body));
		await assert.rejects(mod.searchWithOllama("q"), pattern);
	}
});

test("search transport failures are redacted and aborts keep their name", async () => {
	const mod = await load();
	const plain = new Error("socket hang up");
	stubFetch(plain);
	await assert.rejects(mod.searchWithOllama("q"), (error) => error === plain);
	stubFetch(new DOMException(`aborted ${KEY}`, "AbortError"));
	await assert.rejects(
		mod.searchWithOllama("q", { signal: new AbortController().signal }),
		(error: Error) => error.name === "AbortError" && !error.message.includes(KEY),
	);
});

test("extract returns the page, null for empty content and rejects bad bodies", async () => {
	const mod = await load();
	const url = "https://page.test/a";
	const calls = stubFetch(json({ title: "T", content: " body ", links: [] }));
	assert.deepEqual(await mod.extractWithOllama(url, new AbortController().signal, { ...options, timeoutMs: 500 }), {
		url,
		title: "T",
		content: "body",
		error: null,
	});
	assert.equal(JSON.parse(calls[0].init?.body as string).url, url);
	stubFetch(json({ title: "T", content: "  " }));
	assert.equal(await mod.extractWithOllama(url, undefined, options), null);
	for (const [body, pattern] of [
		["scalar", /expected fetch object envelope/],
		[[1], /expected fetch object envelope/],
		[{ content: "x" }, /expected title string/],
		[{ title: "t" }, /expected content string/],
	] as const) {
		stubFetch(json(body));
		await assert.rejects(mod.extractWithOllama(url, undefined, options), pattern);
	}
	stubFetch(new Response(`denied ${KEY}`, { status: 500 }));
	await assert.rejects(
		mod.extractWithOllama(url, undefined, options),
		(error: Error) => /Ollama Web Fetch error 500/.test(error.message) && !error.message.includes(KEY),
	);
	stubFetch(new Response("{", { status: 200 }));
	await assert.rejects(mod.extractWithOllama(url, undefined, options), /Ollama Web Fetch returned invalid JSON/);
});

test("extract transport failures are redacted and redirects drop credentials across origins", async () => {
	const mod = await load();
	const url = "https://page.test/a";
	const plain = new Error("socket hang up");
	stubFetch(plain);
	await assert.rejects(mod.extractWithOllama(url, undefined, options), (error) => error === plain);
	stubFetch(new DOMException(`aborted ${KEY}`, "AbortError"));
	await assert.rejects(
		mod.extractWithOllama(url, undefined, options),
		(error: Error) => error.name === "AbortError" && !error.message.includes(KEY),
	);
	stubFetch(new Error(`leaked ${KEY}`));
	await assert.rejects(mod.extractWithOllama(url, undefined, options), (error: Error) => !error.message.includes(KEY));
	stubFetch(() => {
		throw `text ${KEY}`;
	});
	await assert.rejects(
		mod.extractWithOllama(url, undefined, options),
		(error: Error) => error instanceof Error && !error.message.includes(KEY),
	);
	stubFetch(json({ title: "T", content: "signal only" }));
	assert.equal((await mod.extractWithOllama(url, new AbortController().signal, options))?.content, "signal only");
	const redirect = (location: string) => new Response(null, { status: 307, headers: { location } });
	const calls = stubFetch(
		redirect("https://ollama.com/api/v2/web_fetch"),
		redirect("https://elsewhere.test/x"),
		json({ title: "T", content: "moved" }),
	);
	assert.equal((await mod.extractWithOllama(url, undefined, options))?.content, "moved");
	assert.equal(new Headers(calls[1].init?.headers).get("authorization"), `Bearer ${KEY}`);
	assert.equal(new Headers(calls[2].init?.headers).get("authorization"), null);
	stubFetch(json({ title: "T", content: "direct" }));
	assert.equal((await mod.extractWithOllama("https://93.184.216.34/a"))?.content, "direct");
	assert.equal(mod.isOllamaFetchAvailable(), true);
	await assert.rejects(mod.extractWithOllama("http://127.0.0.1/secret"));
});

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/deepseek.ts");
const KEY = "synthetic-deepseek-credential";
const PAGE = "https://93.184.216.34/page";

async function load(config?: unknown, env: Record<string, string | undefined> = {}): Promise<Mod> {
	withConfig(config, { DEEPSEEK_API_KEY: KEY, ...env });
	return await freshImport<Mod>("deepseek.ts");
}

test("config handling: no file, unparsable and non-object files", async () => {
	assert.equal((await load()).isDeepSeekAvailable(), true);
	for (const [content, pattern] of [
		["{ nope", /Failed to parse/],
		["[]", /expected a JSON object/],
	] as const) {
		const dir = withConfig(undefined, { DEEPSEEK_API_KEY: undefined });
		writeFileSync(join(dir, "web-search.json"), content);
		const mod = await freshImport<Mod>("deepseek.ts");
		expect(() => mod.isDeepSeekAvailable()).toThrow(pattern);
	}
});

test("search queries skip invalid and duplicate domains", async () => {
	const mod = await load();
	let body: { query: string } | undefined;
	stubFetch((_url, init) => {
		body = JSON.parse(String(init?.body));
		return json({ results: [] });
	});
	await mod.searchWithDeepSeek("q", { domainFilter: ["!!", "a.example", "a.example", "-b.example", "-b.example"] });
	assert.equal(body?.query, "q site:a.example -site:b.example");
});

test("search results are filtered, deduplicated, bounded and carry optional content", async () => {
	const mod = await load();
	stubFetch(
		json({
			results: [
				null,
				{ title: 7, url: 5 },
				{ url: "not a url" },
				{ url: "ftp://example.com/x" },
				{ url: "https://one.example/", title: 3, summary: " sum ", content: 9 },
				{ url: "https://one.example/", title: "dup" },
				{ url: "https://two.example/", title: "Two", snippet: "snip", content: " body " },
				{ url: "https://three.example/", title: "Three" },
			],
		}),
	);
	const result = await mod.searchWithDeepSeek("q", { includeContent: true, numResults: 2 });
	assert.deepEqual(
		result.results.map((entry) => [entry.title, entry.snippet]),
		[
			["Source 1", "sum"],
			["Two", "snip"],
		],
	);
	assert.deepEqual(result.inlineContent, [
		{ url: "https://two.example/", title: "Two", content: "body", error: null },
	]);
});

test("search failures: odd envelopes, error bodies, bad JSON, timeouts, aborts and redaction", async () => {
	const mod = await load();
	for (const body of [null, [], { results: "x" }]) {
		stubFetch(json(body));
		await expect(mod.searchWithDeepSeek("q")).rejects.toThrow(/expected a results array/);
	}
	stubFetch(json({ results: [{ title: "x" }] }));
	await expect(mod.searchWithDeepSeek("q")).rejects.toThrow(/no result had an http\(s\) URL/);
	stubFetch(json({ error: { message: ` bad ${KEY} ` } }, 400));
	await expect(mod.searchWithDeepSeek("q")).rejects.toThrow(/DeepSeek error 400: bad \[redacted\]/);
	stubFetch(new Response("plain failure body", { status: 500 }));
	await expect(mod.searchWithDeepSeek("q")).rejects.toThrow(/error 500: plain failure body/);
	stubFetch(json({ error: {} }, 500));
	await expect(mod.searchWithDeepSeek("q")).rejects.toThrow(/error 500: \{"error":\{\}\}/);
	stubFetch(new Response("not json", { status: 200 }));
	await expect(mod.searchWithDeepSeek("q", { signal: new AbortController().signal })).rejects.toThrow(
		/returned invalid JSON/,
	);
	const timedOut = new ReadableStream({
		pull(controller) {
			controller.error(new DOMException("slow", "TimeoutError"));
		},
	});
	stubFetch(new Response(timedOut, { status: 200 }));
	await expect(mod.searchWithDeepSeek("q")).rejects.toThrow(/request timed out after 30s|timed out after/);
	stubFetch(() => {
		throw new DOMException("slow", "TimeoutError");
	});
	await expect(mod.searchWithDeepSeek("q")).rejects.toThrow(/timed out after/);
	const controller = new AbortController();
	controller.abort();
	stubFetch(() => {
		throw new Error("late");
	});
	await expect(mod.searchWithDeepSeek("q", { signal: controller.signal })).rejects.toThrow("Aborted");
	stubFetch(() => {
		throw `string failure ${KEY}`;
	});
	await expect(mod.searchWithDeepSeek("q")).rejects.toThrow(/string failure \[redacted\]/);
	stubFetch(() => {
		throw new TypeError(`typed ${KEY}`);
	});
	await expect(mod.searchWithDeepSeek("q")).rejects.toMatchObject({ name: "TypeError" });
	stubFetch(() => {
		throw "plain";
	});
	await expect(mod.searchWithDeepSeek("q")).rejects.toThrow("plain");
});

test("fetch extraction normalizes Markdown and rejects error shells", async () => {
	const mod = await load();
	const page = (body: unknown) => stubFetch(json(body));
	page({ title: " T ", content: "a\\.b \\![x](y) and \\!bang" });
	assert.deepEqual(await mod.extractWithDeepSeek(PAGE), {
		url: PAGE,
		title: "T",
		content: "a.b \\![x](y) and !bang",
		error: null,
	});
	page({ title: 5, content: 6 });
	assert.equal(await mod.extractWithDeepSeek(PAGE), null);
	page({ title: "x", content: "# 404 Not Found\n\nsmall" });
	assert.equal(await mod.extractWithDeepSeek(PAGE), null);
	page({ title: "404 Not Found", content: "page not found" });
	assert.equal(await mod.extractWithDeepSeek(PAGE), null);
	page({ title: "Real", content: "# Welcome\n\nA real page." });
	assert.equal((await mod.extractWithDeepSeek(PAGE))?.title, "Real");
});

test("fetch extraction failures", async () => {
	const mod = await load();
	const lookup = async () => [{ address: "93.184.216.34", family: 4 as const }];
	stubFetch(new Response("bad body", { status: 500 }));
	await expect(mod.extractWithDeepSeek(PAGE, undefined, { lookup })).rejects.toThrow(/Fetch error 500: bad body/);
	stubFetch(new Response("not json", { status: 200 }));
	await expect(mod.extractWithDeepSeek(PAGE, new AbortController().signal, { lookup })).rejects.toThrow(
		/Fetch returned invalid JSON/,
	);
	const timedOut = new ReadableStream({
		pull(controller) {
			controller.error(new DOMException("slow", "TimeoutError"));
		},
	});
	stubFetch(new Response(timedOut, { status: 200 }));
	await expect(mod.extractWithDeepSeek(PAGE, undefined, { lookup, timeoutMs: 5000 })).rejects.toThrow(
		/Fetch request timed out after 5s/,
	);
	for (const body of [null, []]) {
		stubFetch(json(body));
		await expect(mod.extractWithDeepSeek(PAGE)).rejects.toThrow(/unexpected response shape/);
	}
	const controller = new AbortController();
	controller.abort();
	stubFetch(() => {
		throw new Error("late");
	});
	await expect(mod.extractWithDeepSeek(PAGE, controller.signal)).rejects.toThrow("Aborted");
	stubFetch(() => {
		throw new TypeError(`typed ${KEY}`);
	});
	await expect(mod.extractWithDeepSeek(PAGE)).rejects.toMatchObject({ name: "TypeError", message: "typed [redacted]" });
	stubFetch(() => {
		throw `string ${KEY}`;
	});
	await expect(mod.extractWithDeepSeek(PAGE)).rejects.toThrow("string [redacted]");
	stubFetch(() => {
		throw "plain";
	});
	await expect(mod.extractWithDeepSeek(PAGE)).rejects.toBe("plain");
});

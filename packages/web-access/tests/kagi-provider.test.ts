import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";

const lookup = async () => [{ address: "93.184.216.34", family: 4 }];

test("config handling: absent, malformed, non-object and cached", async () => {
	withConfig(undefined);
	const absent = await freshImport("kagi.ts");
	assert.equal(absent.isKagiAvailable(), false);
	assert.equal(absent.isKagiExtractAvailable(), false);

	withConfig("{nope");
	const malformed = await freshImport("kagi.ts");
	assert.throws(() => malformed.isKagiAvailable(), /Failed to parse .*web-search\.json/);

	withConfig("[1]");
	const array = await freshImport("kagi.ts");
	assert.throws(() => array.isKagiAvailable(), /expected a JSON object/);

	const dir = withConfig({ kagiApiKey: "cfg-key" });
	const ok = await freshImport("kagi.ts");
	assert.equal(ok.isKagiAvailable(), true);
	// A second call reads the cached config, not the file.
	await import("node:fs").then((fs) => fs.rmSync(`${dir}/web-search.json`));
	assert.equal(ok.isKagiAvailable(), true);
});

test("a missing key explains where to set it", async () => {
	withConfig({});
	const { searchWithKagi } = await freshImport("kagi.ts");
	await assert.rejects(searchWithKagi("q"), /Kagi API key not found/);
});

test("search maps nested results, inline content and the result limit", async () => {
	withConfig({}, { KAGI_API_KEY: "k-1" });
	const { searchWithKagi } = await freshImport("kagi.ts");
	const calls = stubFetch(
		json({
			data: {
				search: [
					[{ url: "https://a.test/1", title: "A", snippet: "sa", markdown: "# body" }],
					{ href: "https://b.test/2", name: "B", description: "sb" },
					{ link: "https://c.test/3" },
					{ title: "no url" },
					"scalar",
					null,
				],
			},
		}),
		json({ data: [{ url: "https://d.test/4", content: "text only" }] }),
	);
	const full = await searchWithKagi("q", { numResults: 2, includeContent: true, signal: new AbortController().signal });
	assert.deepEqual(
		full.results.map((r: any) => r.url),
		["https://a.test/1", "https://b.test/2"],
	);
	assert.equal(full.inlineContent.length, 1);
	assert.equal(JSON.parse(calls[0].init?.body as string).query, "q");
	const bare = await searchWithKagi("q");
	assert.equal(bare.results[0].title, "https://d.test/4");
	assert.equal(bare.inlineContent, undefined);
	const noInline = await searchWithKagi("q", { includeContent: true });
	assert.equal(noInline.inlineContent?.length, 1);
});

test("search with includeContent omits inline content that is not in the returned results", async () => {
	withConfig({}, { KAGI_API_KEY: "k-1" });
	const { searchWithKagi } = await freshImport("kagi.ts");
	stubFetch(json({ data: [{ url: "https://a.test/1", title: "A" }] }));
	const result = await searchWithKagi("q", { includeContent: true });
	assert.equal(result.inlineContent, undefined);
});

test("search rejects malformed or error envelopes", async () => {
	withConfig({}, { KAGI_API_KEY: "k-1" });
	const { searchWithKagi } = await freshImport("kagi.ts");
	for (const [body, pattern] of [
		[[1], /expected an object envelope/],
		["text", /expected an object envelope/],
		[
			{ errors: [{ message: "boom" }, { msg: "m" }, { code: "c" }, { odd: 1 }, 7, null] },
			/boom; m; c; \{"odd":1\}; 7; null/,
		],
		[{ error: [] }, null],
		[{ error: "not-an-array", data: [] }, null],
	] as const) {
		stubFetch(json(body));
		if (pattern) await assert.rejects(searchWithKagi("q"), pattern);
		else assert.deepEqual((await searchWithKagi("q")).results, []);
	}
});

test("search surfaces HTTP errors with the credential redacted", async () => {
	withConfig({}, { KAGI_API_KEY: "secret-key-123" });
	const { searchWithKagi } = await freshImport("kagi.ts");
	stubFetch(new Response("bad secret-key-123 token", { status: 401 }));
	await assert.rejects(searchWithKagi("q"), (error: Error) => {
		assert.match(error.message, /Kagi API error 401: bad .* token/);
		assert.doesNotMatch(error.message, /secret-key-123/);
		return true;
	});
});

test("search reports invalid JSON bodies", async () => {
	withConfig({}, { KAGI_API_KEY: "k-1" });
	const { searchWithKagi } = await freshImport("kagi.ts");
	stubFetch(new Response("not json", { status: 200 }));
	await assert.rejects(searchWithKagi("q"), /Kagi API returned invalid JSON/);
});

test("search transport failures are rethrown, redacted and classified", async () => {
	withConfig({}, { KAGI_API_KEY: "secret-key-123" });
	const { searchWithKagi } = await freshImport("kagi.ts");
	const plain = new Error("socket hang up");
	stubFetch(plain);
	await assert.rejects(searchWithKagi("q"), (error) => error === plain);
	stubFetch(new Error("leaked secret-key-123 here"));
	await assert.rejects(
		searchWithKagi("q"),
		(error: Error) => !error.message.includes("secret-key-123") && error.name === "Error",
	);
	stubFetch(new DOMException("The operation was aborted: secret-key-123", "AbortError"));
	await assert.rejects(searchWithKagi("q"), (error: Error) => error.name === "AbortError");
});

test("search treats a non-Error rejection as text", async () => {
	withConfig({}, { KAGI_API_KEY: "secret-key-123" });
	const { searchWithKagi } = await freshImport("kagi.ts");
	stubFetch(() => {
		throw "string secret-key-123";
	});
	await assert.rejects(
		searchWithKagi("q"),
		(error: Error) => error instanceof Error && !error.message.includes("secret-key-123") && error.name === "Error",
	);
});

test("extract returns the first page with content and falls back to the requested url", async () => {
	withConfig({}, { KAGI_API_KEY: "k-1" });
	const { extractWithKagi } = await freshImport("kagi.ts");
	const calls = stubFetch(
		json({
			data: [null, [1], { url: "https://x.test" }, { href: "https://real.test/p", name: "Real", markdown: "body" }],
		}),
		json({ data: { content: "only content" } }),
		json({ content: "envelope level", title: "T" }),
		json({ data: [] }),
		json({ data: [{ text: "t" }], extra: 1 }),
	);
	const options = { lookup, ssrf: { allowRanges: [], trustEnvProxy: false } };
	const first = await extractWithKagi("https://page.test/a", new AbortController().signal, options);
	assert.equal(first?.url, "https://real.test/p");
	assert.equal(first?.title, "Real");
	const second = await extractWithKagi("https://page.test/b", undefined, { ...options, timeoutMs: 500 });
	assert.equal(second?.url, "https://page.test/b");
	assert.equal(second?.title, "https://page.test/b");
	const third = await extractWithKagi("https://page.test/c", undefined, options);
	assert.equal(third?.title, "T");
	assert.equal(await extractWithKagi("https://page.test/d", undefined, options), null);
	assert.equal((await extractWithKagi("https://page.test/e", undefined, options))?.content, "t");
	assert.equal(JSON.parse(calls[0].init?.body as string).pages[0].url, "https://page.test/a");
});

test("extract rejects bad envelopes, HTTP errors and invalid JSON", async () => {
	withConfig({}, { KAGI_API_KEY: "secret-key-123" });
	const { extractWithKagi } = await freshImport("kagi.ts");
	const options = { lookup, ssrf: { allowRanges: [], trustEnvProxy: false } };
	stubFetch(json("scalar"));
	await assert.rejects(extractWithKagi("https://page.test/a", undefined, options), /expected extract object envelope/);
	stubFetch(json({ errors: [{ message: "denied" }] }));
	await assert.rejects(extractWithKagi("https://page.test/a", undefined, options), /denied/);
	stubFetch(new Response("no secret-key-123", { status: 500 }));
	await assert.rejects(
		extractWithKagi("https://page.test/a", undefined, options),
		(error: Error) => /Kagi Extract API error 500/.test(error.message) && !error.message.includes("secret-key-123"),
	);
	stubFetch(new Response("{", { status: 200 }));
	await assert.rejects(
		extractWithKagi("https://page.test/a", undefined, options),
		/Kagi Extract API returned invalid JSON/,
	);
});

test("extract transport failures are classified like search failures", async () => {
	withConfig({}, { KAGI_API_KEY: "secret-key-123" });
	const { extractWithKagi } = await freshImport("kagi.ts");
	const options = { lookup, ssrf: { allowRanges: [], trustEnvProxy: false } };
	const plain = new Error("reset");
	stubFetch(plain);
	await assert.rejects(extractWithKagi("https://page.test/a", undefined, options), (error) => error === plain);
	stubFetch(new Error("leak secret-key-123"));
	await assert.rejects(
		extractWithKagi("https://page.test/a", undefined, options),
		(error: Error) => !error.message.includes("secret-key-123"),
	);
	stubFetch(new DOMException("aborted secret-key-123", "AbortError"));
	await assert.rejects(
		extractWithKagi("https://page.test/a", undefined, options),
		(error: Error) => error.name === "AbortError",
	);
	stubFetch(() => {
		throw "text secret-key-123";
	});
	await assert.rejects(
		extractWithKagi("https://page.test/a", undefined, options),
		(error: Error) => error instanceof Error,
	);
});

test("extract validates the target before spending a request", async () => {
	withConfig({ ssrf: { allowRanges: [] } }, { KAGI_API_KEY: "k-1" });
	const { extractWithKagi } = await freshImport("kagi.ts");
	const calls = stubFetch(json({ data: [] }));
	await assert.rejects(extractWithKagi("http://127.0.0.1/secret"));
	assert.equal(calls.length, 0);
});

test("extract keeps credentials on same-origin redirects only", async () => {
	withConfig({}, { KAGI_API_KEY: "k-1" });
	const { extractWithKagi } = await freshImport("kagi.ts");
	const options = { lookup, ssrf: { allowRanges: [], trustEnvProxy: false } };
	const redirect = (location: string) => new Response(null, { status: 307, headers: { location } });
	const calls = stubFetch(
		redirect("https://kagi.com/api/v2/extract"),
		redirect("https://elsewhere.test/extract"),
		json({ data: [{ content: "moved" }] }),
	);
	const result = await extractWithKagi("https://page.test/a", undefined, options);
	assert.equal(result?.content, "moved");
	assert.equal(new Headers(calls[1].init?.headers).get("authorization"), "Bearer k-1");
	assert.equal(new Headers(calls[2].init?.headers).get("authorization"), null);
});

test("extract works for an IP literal without a custom resolver or SSRF override", async () => {
	withConfig({}, { KAGI_API_KEY: "k-1" });
	const { extractWithKagi } = await freshImport("kagi.ts");
	stubFetch(json({ data: [{ content: "direct" }] }));
	assert.equal((await extractWithKagi("https://93.184.216.34/a"))?.content, "direct");
});

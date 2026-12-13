import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";

type Xai = typeof import("../src/xai-search.ts");
const KEY = "synthetic-xai-key";

async function xai(config?: unknown, env: Record<string, string | undefined> = {}) {
	withConfig(config, { XAI_API_KEY: undefined, ...env });
	return freshImport<Xai>("xai-search.ts");
}

function ctx(resolved: unknown, found = true) {
	return {
		modelRegistry: {
			find: () => (found ? { provider: "xai", id: "m" } : undefined),
			getApiKeyAndHeaders: async () => resolved,
		},
	} as never;
}

const message = (text: unknown, annotations?: unknown) => ({
	type: "message",
	content: [{ type: "output_text", text, ...(annotations === undefined ? {} : { annotations }) }],
});

test("xAI works without a config file and rejects malformed config", async () => {
	const none = await xai();
	assert.equal(await none.isXaiSearchAvailable(), false);
	await assert.rejects(none.searchWithXai("q"), /xAI search unavailable/);
	await assert.rejects((await xai("{nope")).searchWithXai("q"), /Failed to parse/);
	await assert.rejects(
		(await xai({ xaiResponsesUrl: 5 })).searchWithXai("q"),
		/xaiResponsesUrl .* must be an absolute http\(s\) URL/,
	);
	assert.equal(await (await xai({ xaiResponsesUrl: 5 })).isXaiSearchAvailable(), false);
});

test("xAI skips unusable Pi sign-ins and falls back to configured keys", async () => {
	const s = await xai({ xaiApiKey: KEY });
	for (const resolved of [{ ok: false }, { ok: true }, { ok: true, apiKey: "" }]) {
		assert.equal((await s.resolveXaiAuth(ctx(resolved)))?.apiKey, KEY);
	}
	assert.equal((await s.resolveXaiAuth(ctx({ ok: true }, false)))?.apiKey, KEY);
	const signedIn = await s.resolveXaiAuth(ctx({ ok: true, apiKey: "pi-key" }));
	assert.deepEqual(signedIn?.headers, {});
	assert.equal(signedIn?.apiKey, "pi-key");
	// A custom endpoint never uses Pi's sign-in.
	const custom = await xai({ xaiApiKey: KEY, xaiResponsesUrl: "http://gateway.test/v1/responses" });
	assert.equal((await custom.resolveXaiAuth(ctx({ ok: true, apiKey: "pi-key" })))?.apiKey, KEY);
	assert.equal(await custom.isXaiSearchAvailable(ctx({ ok: true, apiKey: "pi-key" })), true);
	assert.equal(await s.isXaiSearchAvailable(ctx({ ok: true, apiKey: "pi-key" })), true);
	const empty = await xai();
	assert.equal(await empty.resolveXaiAuth(), undefined);
	assert.equal(await empty.isXaiSearchAvailable(ctx({ ok: false })), false);
	await assert.rejects(
		(await xai({ xaiResponsesUrl: "http://gateway.test/x" })).searchWithXai("q"),
		/xaiResponsesUrl is set, so Pi's xAI sign-in is not used/,
	);
});

test("xAI request headers drop null values and keep Pi-provided ones", async () => {
	const s = await xai();
	const calls = stubFetch(json({ output: [message("ans")] }));
	await s.searchWithXai("q", {}, ctx({ ok: true, apiKey: "pi", headers: { "X-A": "1", "X-Null": null } }));
	const headers = new Headers(calls[0]?.init?.headers);
	assert.equal(headers.get("x-a"), "1");
	assert.equal(headers.has("x-null"), false);
});

test("xAI extracts answers and sources from every response shape", async () => {
	const s = await xai({ xaiApiKey: KEY });
	const long = "w".repeat(400);
	stubFetch(
		json({
			output: [
				null,
				{ type: "reasoning" },
				{ type: "message", content: "not an array" },
				{ type: "message", content: [null, 5, { text: "   " }, { type: "output_text" }] },
				{
					type: "message",
					content: [
						null,
						{
							text: `${long} see [link](http://x) here`,
							annotations: [
								null,
								5,
								{ type: "other" },
								{ type: "url_citation", url: "https://a.example/1", title: "A", start_index: 0, end_index: 5 },
								{ type: "url_citation", url: "https://b.example/2", start_index: "x" },
								{ type: "url_citation", url: "  " },
							],
						},
						{ annotations: [{ type: "url_citation", url: "https://c.example/3", start_index: 0, end_index: 1 }] },
						{ text: "no annotation list" },
					],
				},
				null,
				{ type: "message" },
				{
					type: "web_search_call",
					action: {
						sources: [
							{ url: "https://d.example/4", title: "D" },
							"https://e.example/5",
							7,
							{ source_website_url: "https://f.example/6", caption: "F" },
						],
					},
					sources: "bad",
					results: [{ url: "https://a.example/1" }],
				},
				{ type: "x_search_call", action: "string-action", sources: [{ url: "https://g.example/7" }] },
			],
			citations: ["https://h.example/8", { url: "https://i.example/9" }],
		}),
	);
	const out = await s.searchWithXai("q", { numResults: 100 });
	assert.deepEqual(
		out.results.map((r) => r.url),
		[
			"https://a.example/1",
			"https://b.example/2",
			"https://c.example/3",
			"https://d.example/4",
			"https://e.example/5",
			"https://f.example/6",
			"https://g.example/7",
			"https://h.example/8",
			"https://i.example/9",
		],
	);
	assert.match(out.results[0]?.snippet ?? "", /^w+/);
	assert.equal(out.results[1]?.snippet, "");
	assert.ok(out.answer.includes("see [link](http://x) here"));
});

test("xAI truncates long annotation snippets and builds prompts for every tool and filter", async () => {
	const s = await xai({ xaiApiKey: KEY, xaiSearchTools: ["web_search", "x_search"], xaiSearchTimeoutMs: 5000 });
	const text = "z".repeat(1000);
	const calls = stubFetch(
		json({
			output: [message(text, [{ type: "url_citation", url: "https://a.example/", start_index: 400, end_index: 700 }])],
		}),
	);
	const out = await s.searchWithXai("q", {
		recencyFilter: "month",
		numResults: 3.7,
		domainFilter: ["", "a.example", "a.example", "-b.example"],
	});
	assert.equal(out.results[0]?.snippet.length, 300);
	assert.ok(out.results[0]?.snippet.endsWith("..."));
	const input = JSON.parse(String(calls[0]?.init?.body)).input as string;
	assert.match(input, /Search the web and X/);
	assert.match(input, /past month/);
	assert.match(input, /around 3 distinct/);
	assert.match(input, /Only use sources from: a\.example\./);
	assert.match(input, /Do not use sources from: b\.example\./);

	const xOnly = await xai({ xaiApiKey: KEY, xaiSearchTools: ["x_search"] });
	const xCalls = stubFetch(json({ output: [message("a")] }));
	await xOnly.searchWithXai("q", { numResults: -1 });
	assert.match(JSON.parse(String(xCalls[0]?.init?.body)).input, /^Search X and answer/);
});

test("xAI reports API failures, invalid JSON, empty output and redacts credentials", async () => {
	const s = await xai({ xaiApiKey: KEY });
	stubFetch(new Response(`bad ${KEY}`, { status: 500 }));
	await assert.rejects(
		s.searchWithXai("q"),
		(e: Error) => /xAI API error 500/.test(e.message) && !e.message.includes(KEY),
	);
	stubFetch(new Response("{nope"));
	await assert.rejects(s.searchWithXai("q"), /invalid JSON/);
	stubFetch(
		() =>
			({
				ok: true,
				status: 200,
				json: async () => {
					throw "weird";
				},
			}) as unknown as Response,
	);
	await assert.rejects(s.searchWithXai("q"), /invalid JSON: weird/);
	stubFetch(json({ output: "nope" }));
	await assert.rejects(s.searchWithXai("q"), /returned no answer or sources/);
	stubFetch(new DOMException("aborted", "AbortError"));
	await assert.rejects(s.searchWithXai("q", { signal: new AbortController().signal }), /aborted/);
	stubFetch(Object.assign(new TypeError(`fail ${KEY}`), { name: "Custom" }));
	await assert.rejects(s.searchWithXai("q"), (e: Error) => !e.message.includes(KEY) && e.name === "Custom");
	stubFetch(() => {
		throw `raw ${KEY}`;
	});
	await assert.rejects(s.searchWithXai("q"), (e: Error) => !e.message.includes(KEY) && e.name === "Error");
	stubFetch(() => {
		throw "plain";
	});
	await assert.rejects(s.searchWithXai("q"));
});

test("xAI validates its remaining config knobs", async () => {
	for (const [config, pattern] of [
		[{ xaiApiKey: KEY, xaiSearchModel: " " }, /xaiSearchModel/],
		[{ xaiApiKey: KEY, xaiSearchTimeoutMs: -1 }, /xaiSearchTimeoutMs/],
		[{ xaiApiKey: KEY, xaiSearchTools: [] }, /non-empty array/],
		[{ xaiApiKey: KEY, xaiSearchTools: ["bogus"] }, /may only contain/],
		[{ xaiApiKey: KEY, xaiSearchTools: ["x_search", "x_search"] }, /duplicates/],
		[{ xaiApiKey: KEY, xaiResponsesUrl: "ftp://x.test" }, /must use http or https/],
		[{ xaiApiKey: KEY, xaiResponsesUrl: "not a url" }, /absolute http\(s\) URL/],
		[{ xaiApiKey: KEY, xaiResponsesUrl: "  " }, /absolute http\(s\) URL/],
	] as const) {
		await assert.rejects((await xai(config)).searchWithXai("q"), pattern);
	}
	const s = await xai({ xaiApiKey: KEY, xaiSearchModel: " grok-x ", xaiSearchTimeoutMs: 10 ** 9 });
	assert.equal((await s.resolveXaiAuth())?.model, "grok-x");
});

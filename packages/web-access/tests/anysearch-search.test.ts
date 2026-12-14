import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineProviderContract } from "./fixtures/provider-contract.ts";

const ok = { code: 0, data: { results: [], metadata: {} } };

defineProviderContract({
	file: "anysearch.ts",
	search: "searchWithAnySearch",
	available: "isAnySearchAvailable",
	configKey: "anysearchApiKey",
	envKey: "ANYSEARCH_API_KEY",
	ok,
	httpError: /AnySearch API error 401: denied .* token/,
	invalidJson: /AnySearch API returned invalid JSON/,
	keyless: true,
});

const row = (extra: Record<string, unknown> = {}) => ({ title: "T", url: "https://a.test/1", snippet: "s", ...extra });

async function search(body: unknown, options: Record<string, unknown> = {}, key?: string) {
	withConfig({}, { ANYSEARCH_API_KEY: key });
	const { searchWithAnySearch, isAnySearchAvailable } = await freshImport("anysearch.ts");
	assert.equal(isAnySearchAvailable(), true);
	const calls = stubFetch(json(body));
	return { result: await searchWithAnySearch("topic", options), calls };
}

const envelope = (...results: unknown[]) => ({ code: 0, data: { results, metadata: {} } });

test("a key is sent only when one is configured", async () => {
	const keyless = await search(ok);
	assert.equal(new Headers(keyless.calls[0].init?.headers).has("authorization"), false);
	const keyed = await search(ok, {}, "key-abc-123");
	assert.equal(new Headers(keyed.calls[0].init?.headers).get("authorization"), "Bearer key-abc-123");
});

test("results map title, url and snippet and optionally inline content", async () => {
	const body = envelope(
		row({ content: "page text" }),
		row({ url: "https://b.test/2", content: null }),
		row({ url: "https://c.test/3", content: "" }),
		row({ url: "https://d.test/4" }),
	);
	const plain = await search(body, { numResults: 3 });
	assert.equal(plain.result.results.length, 3);
	assert.equal(plain.result.inlineContent, undefined);
	const withContent = await search(body, { includeContent: true, numResults: 3 });
	assert.deepEqual(withContent.result.inlineContent, [
		{ url: "https://a.test/1", title: "T", content: "page text", error: null },
	]);
	assert.equal((await search(envelope(row()), { includeContent: true })).result.inlineContent, undefined);
});

test("malformed envelopes are rejected with the offending field", async () => {
	for (const [body, pattern] of [
		["scalar", /expected an object envelope/],
		[[1], /expected an object envelope/],
		[{ code: 1 }, /expected code 0/],
		[{ code: 0 }, /expected data object/],
		[{ code: 0, data: [] }, /expected data object/],
		[{ code: 0, data: { results: "no" } }, /expected data\.results array/],
		[{ code: 0, data: { results: [] } }, /expected data\.metadata object/],
		[{ code: 0, data: { results: [], metadata: [] } }, /expected data\.metadata object/],
		[envelope(null), /expected data\.results\[0\] object/],
		[envelope([]), /expected data\.results\[0\] object/],
		[envelope(row({ title: 1 })), /results\[0\]\.title string/],
		[envelope(row({ url: 1 })), /results\[0\]\.url string/],
		[envelope(row({ snippet: 1 })), /results\[0\]\.snippet string/],
		[envelope(row({ content: 1 })), /results\[0\]\.content string/],
		[envelope(row({ url: "" })), /results\[0\]\.url to be non-empty/],
	] as const) {
		await assert.rejects(search(body), pattern);
	}
});

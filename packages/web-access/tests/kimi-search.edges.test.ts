import assert from "node:assert/strict";
import { test } from "vitest";
import { isKimiSearchAvailable, searchWithKimi } from "../src/kimi-search.ts";
import { json, stubFetch } from "./fixtures/harness.ts";

const KEY = "synthetic-kimi-key";

function ctx(auth: unknown, provider = "kimi-coding") {
	return {
		modelRegistry: {
			getAll: () => [
				{ provider: "other", id: "x" },
				{ provider, id: "m" },
			],
			getApiKeyAndHeaders: async () => auth,
		},
	} as never;
}

const hit = (url: string, extra: Record<string, unknown> = {}) => ({ url, title: "T", snippet: "S", ...extra });

test("Kimi availability needs a context and skips unusable registry entries", async () => {
	assert.equal(await isKimiSearchAvailable(), false);
	assert.equal(await isKimiSearchAvailable(ctx({ ok: false })), false);
	assert.equal(
		await isKimiSearchAvailable(ctx({ ok: true, apiKey: "", headers: { Authorization: "Bearer " } })),
		false,
	);
	assert.equal(await isKimiSearchAvailable(ctx({ ok: true, headers: { Authorization: 5, "X-Other": "v" } })), false);
	assert.equal(await isKimiSearchAvailable(ctx({ ok: true })), false);
	assert.equal(await isKimiSearchAvailable(ctx({ ok: true, headers: { authorization: `Bearer ${KEY}` } })), true);
});

test("Kimi filters, skips malformed items and reports invalid envelopes", async () => {
	const auth = ctx({ ok: true, apiKey: KEY, headers: { "X-Null": null, "X-Keep": "v" } });
	const calls = stubFetch(
		json({
			search_results: [
				null,
				"text",
				{ title: "no url" },
				hit("   "),
				hit("not a url"),
				hit("ftp://a.example/x"),
				hit("https://other.test/z"),
				hit("https://blocked.a.example/b"),
				hit("https://a.example/ok", { title: "  ", snippet: 5 }),
			],
		}),
	);
	const out = await searchWithKimi("q", { domainFilter: ["a.example", "-blocked.a.example", "", "a.example"] }, auth);
	assert.deepEqual(out.results, [{ title: "https://a.example/ok", url: "https://a.example/ok", snippet: "" }]);
	const headers = new Headers(calls[0]?.init?.headers);
	assert.equal(headers.get("x-keep"), "v");
	assert.equal(headers.has("x-null"), false);

	for (const body of [null, "x", { search_results: "no" }, {}]) {
		stubFetch(json(body));
		await assert.rejects(searchWithKimi("q", {}, auth), /search_results must be an array/);
	}
});

test("Kimi works without options and reports non-Error JSON failures", async () => {
	const auth = ctx({ ok: true, apiKey: KEY });
	stubFetch(json({ search_results: [hit("https://a.example/")] }));
	assert.equal((await searchWithKimi("q", undefined, auth)).results.length, 1);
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
	await assert.rejects(searchWithKimi("q", {}, auth), /invalid JSON: weird/);
});

test("Kimi classifies aborts and redacts credentials from failures", async () => {
	const auth = ctx({ ok: true, apiKey: KEY });
	const controller = new AbortController();
	stubFetch(() => {
		controller.abort();
		throw new Error("request aborted");
	});
	await assert.rejects(searchWithKimi("q", { signal: controller.signal }, auth), /aborted/);

	stubFetch(new DOMException("This operation was aborted", "AbortError"));
	await assert.rejects(searchWithKimi("q", {}, auth), /aborted/);

	stubFetch(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
	await assert.rejects(searchWithKimi("q", {}, auth), /timed out$/);

	const leaky = Object.assign(new TypeError(`connect failed for ${KEY}`), { name: "CustomName" });
	stubFetch(leaky);
	await assert.rejects(searchWithKimi("q", {}, auth), (error: Error) => {
		assert.equal(error.message.includes(KEY), false);
		assert.equal(error.name, "CustomName");
		return true;
	});

	stubFetch(() => {
		throw `raw ${KEY}`;
	});
	await assert.rejects(searchWithKimi("q", {}, auth), (error: Error) => {
		assert.equal(error.message.includes(KEY), false);
		assert.equal(error.name, "Error");
		return true;
	});

	stubFetch(() => {
		throw "plain string";
	});
	await assert.rejects(searchWithKimi("q", {}, auth));
});

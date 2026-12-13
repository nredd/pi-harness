import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";
import { defineProviderContract } from "./fixtures/provider-contract.ts";

defineProviderContract({
	file: "serply.ts",
	search: "searchWithSerply",
	available: "isSerplyAvailable",
	configKey: "serplyApiKey",
	envKey: "SERPLY_API_KEY",
	ok: { results: [] },
	missingKey: /Serply API key not found/,
	httpError: /Serply error 401: denied .* token/,
	invalidJson: /Serply returned invalid JSON/,
	customTransport: true,
});

async function search(body: unknown, options: Record<string, unknown> = {}) {
	withConfig({}, { SERPLY_API_KEY: "k" });
	const { searchWithSerply } = await freshImport("serply.ts");
	const calls = stubFetch(json(body));
	return { result: await searchWithSerply("topic", options), calls };
}

test("results map titles, links and descriptions and skip unusable entries", async () => {
	const { result } = await search({
		results: [
			{ title: " A ", link: "https://a.test/1", description: "sa" },
			{ link: "https://b.test/2", title: "  " },
			null,
			"scalar",
			{ link: 3 },
			{ link: "" },
			{ title: "D", link: "https://d.test/4", description: 9 },
		],
	});
	assert.deepEqual(
		result.results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["A", "https://a.test/1", "sa"],
			["Source 2", "https://b.test/2", ""],
			["D", "https://d.test/4", ""],
		],
	);
});

test("the result limit stops collection and domain filters widen the request", async () => {
	const many = { results: Array.from({ length: 30 }, (_, i) => ({ link: `https://x.test/${i}` })) };
	const plain = await search(many, { numResults: 3 });
	assert.equal(plain.result.results.length, 3);
	assert.equal(new URL(plain.calls[0].url).searchParams.get("num"), "3");
	const filtered = await search(many, { numResults: 3, domainFilter: ["x.test"] });
	assert.equal(new URL(filtered.calls[0].url).searchParams.get("num"), "8");
});

test("domain filters and recency shape the query and drop other hosts", async () => {
	const body = {
		results: [
			{ link: "https://docs.keep.test/a" },
			{ link: "https://keep.test/b" },
			{ link: "https://drop.test/c" },
			{ link: "https://ads.keep.test/d" },
			{ link: "not a url" },
		],
	};
	const one = await search(body, {
		domainFilter: ["keep.test", "-ads.keep.test", "keep.test", ""],
		recencyFilter: "week",
	});
	const query = new URL(one.calls[0].url).searchParams;
	assert.equal(query.get("q"), "topic site:keep.test -site:ads.keep.test");
	assert.equal(query.get("tbs"), "qdr:w");
	assert.deepEqual(
		one.result.results.map((r: any) => r.url),
		["https://docs.keep.test/a", "https://keep.test/b"],
	);
	const two = await search(body, { domainFilter: ["keep.test", "drop.test"] });
	assert.equal(new URL(two.calls[0].url).searchParams.get("q"), "topic (site:keep.test OR site:drop.test)");
	assert.equal((await search(body, { domainFilter: ["-drop.test"] })).result.results.length, 3);
});

test("error envelopes and malformed bodies are rejected", async () => {
	for (const [body, pattern] of [
		["scalar", /expected an object envelope/],
		[[1], /expected an object envelope/],
		[{ detail: " quota " }, /Serply returned invalid response: quota$/],
		[{ results: "nope" }, /expected results array/],
	] as const) {
		await assert.rejects(search(body), pattern);
	}
	assert.equal((await search({ detail: "  ", results: [] })).result.results.length, 0);
});

test("transport failures are rethrown, redacted and attributed to the caller or the timeout", async () => {
	withConfig({}, { SERPLY_API_KEY: "secret-key-123" });
	const { searchWithSerply } = await freshImport("serply.ts");
	const plain = new Error("socket hang up");
	stubFetch(plain);
	await assert.rejects(searchWithSerply("q"), (error) => error === plain);
	stubFetch(new Error("leaked secret-key-123 here"));
	await assert.rejects(
		searchWithSerply("q"),
		(error: Error) => !error.message.includes("secret-key-123") && error.name === "Error",
	);
	stubFetch(() => {
		throw "text secret-key-123";
	});
	await assert.rejects(
		searchWithSerply("q"),
		(error: Error) => error instanceof Error && !error.message.includes("secret-key-123"),
	);
	const controller = new AbortController();
	stubFetch(() => {
		controller.abort();
		throw new DOMException("aborted", "AbortError");
	});
	await assert.rejects(searchWithSerply("q", { signal: controller.signal }), /^Error: Aborted$/);
	stubFetch(new DOMException("timed out", "TimeoutError"));
	await assert.rejects(searchWithSerply("q"), /Serply request timed out after 60s/);
	stubFetch(
		() =>
			({
				ok: true,
				status: 200,
				json: async () => {
					throw new DOMException("body timed out", "TimeoutError");
				},
			}) as unknown as Response,
	);
	await assert.rejects(searchWithSerply("q"), /Serply request timed out/);
});

test("a provider timeout that already fired is reported as a timeout", async () => {
	withConfig({}, { SERPLY_API_KEY: "k" });
	const { searchWithSerply } = await freshImport("serply.ts");
	vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
	stubFetch(new Error("generic"));
	await assert.rejects(searchWithSerply("q"), /Serply request timed out/);
});

test("only http(s) links survive and urls are normalized", async () => {
	const { result } = await search({
		results: [{ link: "ftp://files.test/a" }, { link: "https://ok.test" }, { link: "javascript:alert(1)" }],
	});
	assert.deepEqual(
		result.results.map((r: any) => r.url),
		["https://ok.test/"],
	);
});

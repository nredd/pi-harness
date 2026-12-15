import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";

type SearXNG = typeof import("../src/searxng.ts");
const BASE = "http://127.0.0.1:8888";

async function searxng(config?: unknown, env: Record<string, string | undefined> = {}) {
	withConfig(config, { SEARXNG_BASE_URL: undefined, ...env });
	return freshImport<SearXNG>("searxng.ts");
}

test("SearXNG config problems are reported or treated as unavailable", async () => {
	assert.equal((await searxng()).isSearXNGAvailable(), false);
	const broken = await searxng("{nope");
	assert.throws(() => broken.isSearXNGAvailable(), /Failed to parse .*web-search\.json/);
	for (const value of ["   ", "ftp://x.test", "http://user:pw@x.test", "not a url", 5]) {
		const s = await searxng({ searxngBaseUrl: value });
		assert.equal(s.isSearXNGAvailable(), false, String(value));
		await assert.rejects(s.searchWithSearXNG("q"), /base URL is invalid or missing/);
	}
	assert.equal((await searxng(undefined, { SEARXNG_BASE_URL: "" })).isSearXNGAvailable(), false);
	assert.equal((await searxng(undefined, { SEARXNG_BASE_URL: `${BASE}/` })).isSearXNGAvailable(), true);
});

test("SearXNG builds site filters, time range, headers and maps results", async () => {
	const s = await searxng({
		searxngBaseUrl: `${BASE}/sub/`,
		searxngHeaders: {
			"X-Token": "t",
			accept: "text/plain",
			"bad name": "x",
			"X-Num": 5,
			"X-Bad": "line\nbreak",
			"": "e",
		},
	});
	const calls = stubFetch(
		json({
			answers: ["  direct answer ", "", 5],
			results: [
				{ title: "Bad", url: "not a url" },
				{ title: "Other", url: "https://other.test/4" },
				{ title: "", url: "https://a.example/1", content: "one" },
				{ title: "Two", url: "https://b.example/2" },
				{ title: "Skipped", url: "https://blocked.example/3" },
				{ title: "NoUrl" },
			],
		}),
	);
	const out = await s.searchWithSearXNG("q", {
		domainFilter: ["", "a.example", "b.example", "a.example", "-blocked.example"],
		recencyFilter: "week",
		numResults: 2,
	});
	const url = new URL(calls[0]?.url ?? "");
	assert.equal(url.pathname, "/sub/search");
	assert.equal(url.searchParams.get("q"), "q site:a.example OR site:b.example -site:blocked.example");
	assert.equal(url.searchParams.get("time_range"), "week");
	const headers = new Headers(calls[0]?.init?.headers);
	assert.equal(headers.get("x-token"), "t");
	assert.equal(headers.get("accept"), "text/plain");
	assert.deepEqual(
		out.results.map((r) => r.title),
		["https://a.example/1", "Two"],
	);
	assert.match(
		out.answer,
		/^direct answer\n\none\nSource: https:\/\/a\.example\/1 \(https:\/\/a\.example\/1\)\n\nSource: Two/,
	);
});

test("SearXNG single-domain filter and absent results", async () => {
	const s = await searxng({ searxngBaseUrl: BASE });
	const calls = stubFetch(json({}));
	const out = await s.searchWithSearXNG("q", { domainFilter: ["x.example"] });
	assert.equal(new URL(calls[0]?.url ?? "").searchParams.get("q"), "q site:x.example");
	assert.deepEqual(out, { answer: "", results: [] });
});

test("SearXNG surfaces HTTP errors, invalid JSON and aborts", async () => {
	const s = await searxng({ searxngBaseUrl: BASE });
	stubFetch(new Response("upstream says no", { status: 503 }));
	await assert.rejects(s.searchWithSearXNG("q"), /SearXNG search error 503: upstream says no/);
	stubFetch(new Response("{not json", { status: 200 }));
	await assert.rejects(s.searchWithSearXNG("q"), /SearXNG returned invalid JSON/);
	const controller = new AbortController();
	stubFetch(() => {
		controller.abort();
		throw new DOMException("aborted by caller", "AbortError");
	});
	await assert.rejects(s.searchWithSearXNG("q", { signal: controller.signal }), /abort/i);
	stubFetch(() => {
		throw "plain failure";
	});
	await assert.rejects(s.searchWithSearXNG("q"));
	stubFetch(
		() =>
			({
				ok: true,
				status: 200,
				headers: new Headers(),
				json: async () => {
					throw "not an Error";
				},
			}) as unknown as Response,
	);
	await assert.rejects(s.searchWithSearXNG("q"), /invalid JSON: not an Error/);
});

test("SearXNG strips custom headers when a redirect leaves the origin", async () => {
	const s = await searxng({ searxngBaseUrl: BASE, searxngHeaders: { "X-Token": "t" } });
	const calls = stubFetch(
		new Response(null, { status: 302, headers: { location: "/search2?x=1" } }),
		new Response(null, { status: 302, headers: { location: "http://93.184.216.34/elsewhere" } }),
		json({ results: [] }),
	);
	await s.searchWithSearXNG("q");
	assert.equal(new Headers(calls[1]?.init?.headers).get("x-token"), "t");
	assert.equal(new Headers(calls[2]?.init?.headers).get("x-token"), null);
});

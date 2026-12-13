import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/degoog.ts");
const BASE = "http://93.184.216.34:8080";
const SECRET = "synthetic-degoog-secret";

async function load(config?: unknown, env: Record<string, string | undefined> = {}): Promise<Mod> {
	withConfig(config, { DEGOOG_URL: BASE, ...env });
	return await freshImport<Mod>("degoog.ts");
}

test("config handling: public default, bad files, and unusable base URLs", async () => {
	assert.equal((await load(undefined, { DEGOOG_URL: undefined })).isDegoogAvailable(), true);
	for (const [content, pattern] of [
		["{ nope", /Failed to parse/],
		["[]", /expected a JSON object/],
	] as const) {
		const dir = withConfig(undefined, { DEGOOG_URL: undefined });
		writeFileSync(join(dir, "web-search.json"), content);
		const mod = await freshImport<Mod>("degoog.ts");
		expect(() => mod.isDegoogAvailable()).toThrow(pattern);
	}
	for (const value of ["", "   ", "ftp://x.example", "http://user:pw@x.example", "not a url"]) {
		const mod = await load(undefined, { DEGOOG_URL: value });
		assert.equal(mod.isDegoogAvailable(), false, value);
		await expect(mod.searchWithDegoog("q")).rejects.toThrow(/base URL is invalid or missing/);
	}
	const fromConfig = await load({ degoogBaseUrl: 5 }, { DEGOOG_URL: undefined });
	assert.equal(fromConfig.isDegoogAvailable(), false);
});

test("engines, headers and domain filters are normalized into the request", async () => {
	const mod = await load({
		degoogEngines: ["bing", " bing ", 3, ""],
		degoogHeaders: { accept: "text/plain", "bad name": "x", "X-Num": 5, "X-Bad": "a\nb", "X-Proxy": ` ${SECRET} ` },
		degoogApiKey: "plain-key",
	});
	let request: { body: Record<string, unknown>; headers: Headers } | undefined;
	stubFetch((_url, init) => {
		request = { body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) };
		return json({ results: [] });
	});
	await mod.searchWithDegoog("q", { domainFilter: ["!!", "a.example", "a.example", "-b.example", "c.example"] });
	assert.equal(request?.body.query, "q (site:a.example OR site:c.example) -site:b.example");
	assert.deepEqual(request?.body.engines, ["bing"]);
	assert.equal(request?.headers.get("accept"), "text/plain");
	assert.equal(request?.headers.get("x-proxy"), SECRET);
	assert.equal(request?.headers.get("authorization"), "Bearer plain-key");
	const bare = await load({ degoogEngines: "bing", degoogHeaders: [] });
	stubFetch((_url, init) => {
		request = { body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) };
		return json({ results: [] });
	});
	await bare.searchWithDegoog("q");
	assert.equal(request?.body.engines, undefined);
});

test("results are filtered by URL, domain and duplication, with title and snippet fallbacks", async () => {
	const mod = await load();
	stubFetch(
		json({
			results: [
				null,
				{ url: "  " },
				{ url: "not a url" },
				{ url: "ftp://a.example/x" },
				{ url: "https://other.example/x", title: "Other" },
				{ url: "https://sub.a.example/p", content: " fallback ", title: 4 },
				{ url: "https://sub.a.example/p", title: "dup" },
				{ url: "https://blocked.a.example/p" },
			],
		}),
	);
	const result = await mod.searchWithDegoog("q", { domainFilter: ["a.example", "-blocked.a.example"] });
	assert.deepEqual(result.results, [
		{ title: "https://sub.a.example/p", url: "https://sub.a.example/p", snippet: "fallback" },
	]);
	stubFetch(json({ results: [{ url: "https://x.example/1" }, { url: "https://x.example/2" }] }));
	assert.equal((await mod.searchWithDegoog("q", { numResults: 1 })).results.length, 1);
});

test("same-origin redirects keep the request headers", async () => {
	const mod = await load({ degoogApiKey: "plain-key" });
	const seen: (string | null)[] = [];
	stubFetch((url, init) => {
		seen.push(new Headers(init?.headers).get("authorization"));
		if (url.endsWith("/api/search")) return new Response(null, { status: 307, headers: { location: "/api/search2" } });
		return json({ results: [] });
	});
	await mod.searchWithDegoog("q");
	assert.deepEqual(seen, ["Bearer plain-key", "Bearer plain-key"]);
});

test("failures: status codes, bad envelopes, timeouts, aborts and redaction", async () => {
	const mod = await load({ degoogApiKey: SECRET });
	stubFetch(new Response(`denied ${SECRET}`, { status: 401 }));
	await expect(mod.searchWithDegoog("q")).rejects.toThrow(
		/search error 401: this instance protects search routes.*denied \[redacted\]/,
	);
	stubFetch(new Response("down", { status: 503 }));
	await expect(mod.searchWithDegoog("q")).rejects.toThrow(/search error 503: down/);
	for (const body of [null, []]) {
		stubFetch(json(body));
		await expect(mod.searchWithDegoog("q")).rejects.toThrow(/expected an object envelope/);
	}
	stubFetch(json({ results: {} }));
	await expect(mod.searchWithDegoog("q")).rejects.toThrow(/expected a results array/);
	stubFetch(new Response("not json", { status: 200 }));
	await expect(mod.searchWithDegoog("q")).rejects.toThrow(/returned invalid JSON/);
	const timedOut = new ReadableStream({
		pull(controller) {
			controller.error(new DOMException("slow", "TimeoutError"));
		},
	});
	stubFetch(new Response(timedOut, { status: 200 }));
	await expect(mod.searchWithDegoog("q")).rejects.toThrow(/request timed out after 30s|timed out after/);
	const controller = new AbortController();
	controller.abort();
	stubFetch(() => {
		throw new Error("late");
	});
	await expect(mod.searchWithDegoog("q", { signal: controller.signal })).rejects.toThrow("Aborted");
	stubFetch(() => {
		throw `string ${SECRET}`;
	});
	await expect(mod.searchWithDegoog("q", { signal: new AbortController().signal })).rejects.toThrow(
		"string [redacted]",
	);
	stubFetch(() => {
		throw new TypeError(`typed ${SECRET}`);
	});
	await expect(mod.searchWithDegoog("q")).rejects.toMatchObject({ name: "TypeError", message: "typed [redacted]" });
	stubFetch(() => {
		throw "plain";
	});
	await expect(mod.searchWithDegoog("q")).rejects.toThrow("plain");
});

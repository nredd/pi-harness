import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";

type Parallel = typeof import("../src/parallel.ts");
const KEY = "synthetic-parallel-key";

async function parallel(config?: unknown, env: Record<string, string | undefined> = {}) {
	withConfig(config, { PARALLEL_API_KEY: undefined, ...env });
	return freshImport<Parallel>("parallel.ts");
}

const long = (text: string) => text.repeat(Math.ceil(600 / text.length));

test("Parallel config parse failures and cache clearing", async () => {
	const broken = await parallel("{nope");
	await assert.rejects(broken.resolveParallelApiKey(), /Failed to parse .*web-search\.json/);
	const ok = await parallel({ parallelApiKey: KEY });
	assert.equal(await ok.resolveParallelApiKey(), KEY);
	ok.clearParallelConfigCache();
	assert.equal(await ok.resolveParallelApiKey(), KEY);
});

test("Parallel resolves credential-source keys and rejects placeholders", async () => {
	const fromEnv = await parallel({ parallelApiKey: "$PARALLEL_SRC" }, { PARALLEL_SRC: KEY });
	assert.equal(await fromEnv.resolveParallelApiKey(), KEY);
	assert.equal(fromEnv.hasParallelApiKey(), true);
	const placeholder = await parallel({ parallelApiKey: "$PARALLEL_SRC" }, { PARALLEL_SRC: "changeme" });
	assert.equal(await placeholder.resolveParallelApiKey(), null);
	await assert.rejects(placeholder.searchWithParallel("q"), /Parallel API key not found/);
	const command = await parallel({ parallelApiKey: "!printf synthetic-command-key" });
	assert.equal(await command.resolveParallelApiKey(), "synthetic-command-key");
	assert.equal(command.isParallelAvailable(), true);
	assert.equal((await parallel({ parallelApiKey: "your-key" })).hasParallelApiKey(), false);
	assert.equal((await parallel(undefined, { PARALLEL_API_KEY: KEY })).hasParallelApiKey(), true);
});

test("Parallel search builds the request body and maps results", async () => {
	const s = await parallel({ parallelApiKey: KEY });
	const calls = stubFetch(
		json({
			results: [
				null,
				{ title: "no url" },
				{ url: "https://a.example/1", title: "A", excerpts: [" first \n excerpt ", "", 5, "second"] },
				{ url: "https://b.example/2", excerpts: "not an array" },
				{ url: "https://c.example/3", excerpts: [] },
			],
		}),
	);
	const out = await s.searchWithParallel("q", {
		numResults: 3,
		recencyFilter: "week",
		domainFilter: ["", "a.example", "a.example", "-b.example"],
		includeContent: true,
	});
	const body = JSON.parse(String(calls[0]?.init?.body));
	assert.deepEqual(body.advanced_settings.source_policy.include_domains, ["a.example"]);
	assert.deepEqual(body.advanced_settings.source_policy.exclude_domains, ["b.example"]);
	assert.match(body.advanced_settings.source_policy.after_date, /^\d{4}-\d{2}-\d{2}$/);
	assert.deepEqual(
		out.results.map((r) => [r.title, r.snippet]),
		[
			["A", "first excerpt"],
			["Source 4", ""],
			["Source 5", ""],
		],
	);
	assert.equal(out.answer, " first \n excerpt  second\nSource: A (https://a.example/1)");
	assert.equal(out.inlineContent?.length, 1);

	stubFetch(json({ results: [{ url: "https://a.example/1", excerpts: ["x"] }] }));
	assert.equal(
		(await s.searchWithParallel("q", { includeContent: true, domainFilter: ["-only.example"] })).inlineContent?.length,
		1,
	);
	stubFetch(json({ results: [{ url: "https://a.example/1" }] }));
	assert.equal((await s.searchWithParallel("q", { includeContent: true })).inlineContent, undefined);
	stubFetch(json({ results: "nope" }));
	assert.deepEqual(await s.searchWithParallel("q", { includeContent: true }), { answer: "", results: [] });
	stubFetch(json({}));
	assert.deepEqual(await s.searchWithParallel("q"), { answer: "", results: [] });
});

test("Parallel search filters: include-only domains and unknown recency labels", async () => {
	const s = await parallel({ parallelApiKey: KEY });
	const calls = stubFetch(json({ results: [] }));
	await s.searchWithParallel("q", { domainFilter: ["a.example"], recencyFilter: "decade" as never });
	const policy = JSON.parse(String(calls[0]?.init?.body)).advanced_settings.source_policy;
	assert.deepEqual(policy.include_domains, ["a.example"]);
	assert.equal("exclude_domains" in policy, false);
	assert.equal(policy.after_date, new Date().toISOString().slice(0, 10));
});

test("Parallel search works without options", async () => {
	const s = await parallel({ parallelApiKey: KEY });
	stubFetch(json({ results: [] }));
	assert.deepEqual(await s.searchWithParallel("q"), { answer: "", results: [] });
	// An empty query has no objective, so the request is labelled by its first search query.
	stubFetch(json({ results: [] }));
	assert.deepEqual(await s.searchWithParallel(""), { answer: "", results: [] });
});

test("Parallel extract maps content, retries with full content and handles URL errors", async () => {
	const s = await parallel({ parallelApiKey: KEY });
	const url = "https://a.example/page";
	// Useful content on the first try, with a prompt as the objective.
	let calls = stubFetch(json({ results: [{ url, title: " Page ", excerpts: [long("body ")] }] }));
	const first = await s.extractWithParallel(url, undefined, { prompt: " find it " });
	assert.equal(first?.title, "Page");
	assert.equal(JSON.parse(String(calls[0]?.init?.body)).objective, "find it");

	// Too little content: retry asks for full content and takes the matched result.
	calls = stubFetch(
		json({
			results: [
				{ url: "https://other.example/", title: 5, excerpts: ["short"] },
				{ url, excerpts: ["short"] },
			],
		}),
		json({ results: [{ url, full_content: long("full ") }] }),
	);
	const retried = await s.extractWithParallel(url);
	assert.equal(retried?.title, "");
	assert.deepEqual(JSON.parse(String(calls[1]?.init?.body)).advanced_settings, { full_content: true });

	// Short even after the retry, or enough content that mapping still failed: no result.
	stubFetch(json({ results: [{ url, excerpts: ["short"] }] }));
	assert.equal(await s.extractWithParallel(url), null);
	stubFetch(json({ results: [{ title: "no url", full_content: long("z") }] }));
	assert.equal(await s.extractWithParallel(url), null);
	stubFetch(json({ results: "nope" }));
	assert.equal(await s.extractWithParallel(url), null);
	stubFetch(json({ results: [{ url, full_content: long("z") }, { url: "https://x.example/" }] }));
	assert.ok(await s.extractWithParallel(url));
	stubFetch(json({ results: [{ url: "https://other.example/", full_content: long("z") }] }));
	assert.equal((await s.extractWithParallel(url))?.url, "https://other.example/");

	// Per-URL errors, as strings or objects, mean no content and no retry.
	for (const errors of [[url], [{ url }], [null, 5, { url: "https://x.example/" }], "nope"]) {
		stubFetch(json({ results: [{ url, excerpts: ["short"] }], errors }));
		const result = await s.extractWithParallel(url);
		assert.equal(result, null, JSON.stringify(errors));
	}
});

test("Parallel API failures are reported without leaking the key", async () => {
	const s = await parallel({ parallelApiKey: KEY });
	stubFetch(new Response(`denied ${KEY}`, { status: 401 }));
	await assert.rejects(
		s.searchWithParallel("q"),
		(e: Error) => /Parallel API error 401: denied/.test(e.message) && !e.message.includes(KEY),
	);
	stubFetch(new Response("{nope"));
	await assert.rejects(s.searchWithParallel("q"), /invalid JSON/);
	stubFetch(
		() =>
			({
				ok: true,
				status: 200,
				json: async () => {
					throw "odd";
				},
			}) as unknown as Response,
	);
	await assert.rejects(s.searchWithParallel("q"), /invalid JSON: odd/);
	stubFetch(new DOMException("aborted", "AbortError"));
	await assert.rejects(s.searchWithParallel("q", { signal: new AbortController().signal }), /aborted/);
	stubFetch(Object.assign(new TypeError(`fail ${KEY}`), { name: "Named" }));
	await assert.rejects(s.searchWithParallel("q"), (e: Error) => !e.message.includes(KEY) && e.name === "Named");
	stubFetch(() => {
		throw `raw ${KEY}`;
	});
	await assert.rejects(s.searchWithParallel("q"), (e: Error) => !e.message.includes(KEY) && e.name === "Error");
	stubFetch(() => {
		throw "plain";
	});
	await assert.rejects(s.searchWithParallel("q"));
});

test("Parallel activity labelling covers objective-less requests", async () => {
	const s = await parallel({ parallelApiKey: KEY });
	// extract without a prompt has no objective and goes through the urls branch
	stubFetch(json({ results: [{ url: "https://a.example/", full_content: long("x") }] }));
	assert.ok(await s.extractWithParallel("https://a.example/"));
});

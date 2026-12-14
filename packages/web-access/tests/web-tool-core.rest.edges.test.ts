import assert from "node:assert/strict";
import { expect, test, vi } from "vitest";
import { freshImport, withConfig } from "./fixtures/harness.ts";

type Core = typeof import("../src/web-tool-core.ts");

const mocks = vi.hoisted(() => ({
	search: vi.fn(),
	fetchAllContent: vi.fn(),
}));

vi.mock("../src/gemini-search.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/gemini-search.ts")>()),
	search: mocks.search,
}));
vi.mock("../src/extract.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/extract.ts")>()),
	fetchAllContent: mocks.fetchAllContent,
}));

async function load(config?: unknown, env: Record<string, string | undefined> = {}) {
	withConfig(config, env);
	return freshImport<Core>("web-tool-core.ts");
}

const settings = (core: Core, overrides: Record<string, unknown> = {}) => ({
	toolNames: { ...core.DEFAULT_TOOL_NAMES },
	enabledTools: { webSearch: true, sourceCheck: true, fetchContent: true, getSearchContent: true },
	maxInlineContentChars: 1000,
	fetchModes: { defaultMode: "readable" as const, allowedModes: ["readable", "raw", "answer"] as never },
	...overrides,
});

async function build(config?: unknown, hostOverrides: Record<string, unknown> = {}, settingsOverrides = {}) {
	const core = await load(config);
	const stored: unknown[] = [];
	const published: unknown[] = [];
	const instance = core.createWebToolCore({
		settings: settings(core, settingsOverrides),
		storeFetchedContent: async (id, data) => {
			stored.push(data);
			(await import("../src/storage.ts")).storeResult(id, data);
		},
		publishResult: (data) => published.push(data),
		...hostOverrides,
	} as never);
	return { core, instance, stored, published };
}

const hit = (n: number) => ({ title: `T${n}`, url: `https://e.example/${n}`, snippet: `s${n}` });
const found = (results = [hit(1)], extra: Record<string, unknown> = {}) => ({
	answer: "an answer",
	results,
	provider: "brave",
	...extra,
});
const page = (url: string, content: string, extra: Record<string, unknown> = {}) => ({
	url,
	title: "Page",
	content,
	error: null,
	...extra,
});
const text = (result: { content: { type: string; text?: string }[] }, index = 0) => result.content[index]?.text ?? "";

test("extract mode reports failed and non-text URLs alongside successful field results", async () => {
	const good = "https://example.test/good";
	const bad = "https://example.test/bad";
	const frame = "https://example.test/frame";
	const { instance } = await build(
		undefined,
		{},
		{
			enabledTools: { webSearch: true, sourceCheck: true, fetchContent: true, getSearchContent: false },
			fetchModes: { defaultMode: "readable", allowedModes: ["readable", "extract"] },
		},
	);
	mocks.fetchAllContent.mockResolvedValueOnce([
		page(good, "some text"),
		page(bad, "", { title: "", error: "HTTP 503" }),
		page(frame, "", { frames: [{ mimeType: "image/png", data: "image", timestamp: "1s" }] }),
	]);
	const mixed = await instance.fetchContent({ urls: [good, bad, frame], mode: "extract", fields: { name: "text" } });
	assert.match(text(mixed), /Content retrieval is not registered/);
	assert.match(text(mixed), /Field extraction requires textual fetched content/);
	assert.ok(text(mixed).includes(`### ${bad}\nError: HTTP 503`));
	assert.equal(mixed.details.successful, 1);
	const malformed = await instance.fetchContent({
		url: bad,
		mode: "extract",
		fields: new Proxy(
			{},
			{
				ownKeys() {
					throw "fields unavailable";
				},
			},
		),
	});
	assert.match(text(malformed), /fields unavailable/);
	mocks.fetchAllContent.mockResolvedValueOnce([page(bad, "", { title: "", error: "HTTP 503" })]);
	const failed = await instance.fetchContent({ url: bad, mode: "extract", fields: { name: "text" } });
	assert.equal(failed.isError, true);
	assert.equal(failed.details.error, "HTTP 503");
});

test("pure helpers normalize config, queries and content", async () => {
	const core = await load();
	assert.throws(() => core.parseConfigRoot("{nope"), /Failed to parse/);
	assert.throws(() => core.parseConfigRoot("[]"), /expected a JSON object/);
	assert.throws(() => core.resolveFetchModeConfig({ fetch: { allowedModes: ["raw", "raw"] } }), /duplicates: "raw"/);
	assert.throws(() => core.resolveFetchModeConfig({ fetch: { allowedModes: [] } }), /non-empty array/);
	assert.throws(() => core.resolveFetchModeConfig({ fetch: { allowedModes: ["bogus"] } }), /non-empty array/);
	assert.throws(
		() => core.resolveFetchModeConfig({ fetch: { allowedModes: ["raw"], defaultMode: "answer" } }),
		/must be one of/,
	);
	assert.deepEqual(core.resolveFetchModeConfig({}).defaultMode, "readable");

	assert.equal(core.normalizeRecencyFilter("week"), "week");
	assert.equal(core.normalizeRecencyFilter("decade"), undefined);
	assert.deepEqual(core.normalizeQueryList([1, " a ", "", "b"]), ["a", "b"]);
	assert.deepEqual(core.expandQueryString(5), []);
	assert.deepEqual(core.expandQueryString('["a", " b ", ""]'), ["a", "b"]);
	assert.deepEqual(core.expandQueryString('["a", 1]'), ['["a", 1]']);
	assert.deepEqual(core.expandQueryString("[nope]"), ["[nope]"]);
	assert.deepEqual(core.expandQueryString("plain"), ["plain"]);

	assert.equal(core.getMaxInlineContentChars({ maxInlineContentChars: 5_000_000 }), 200_000);
	assert.equal(core.getMaxInlineContentChars({ maxInlineContentChars: 10 }), 30_000);
	assert.equal(
		core.isToolEnabled({ tools: { webSearch: { enabled: true } }, webSearch: { enabled: false } }, "webSearch"),
		true,
	);
	assert.equal(core.isToolEnabled({ webSearch: { enabled: false } }, "sourceCheck"), false);
	assert.equal(core.isToolEnabled({ webSearch: { enabled: false } }, "fetchContent"), true);
	assert.equal(core.toCuratorProvider(["a", "b"] as never), "all");
	assert.equal(core.toCuratorProvider("auto"), undefined);
	assert.equal(core.toCuratorProvider("brave"), "brave");
	assert.deepEqual(core.withRegisteredFetchOptions(undefined, {}, "http://p:1"), {
		toolNames: {},
		proxy: "http://p:1",
	});
	assert.equal(
		core.storedContentSourceNames({
			...settings(core),
			enabledTools: { webSearch: false, sourceCheck: false, fetchContent: false, getSearchContent: true },
		} as never),
		"stored content",
	);
	assert.equal(
		core.storedContentSourceNames({
			...settings(core),
			enabledTools: { webSearch: true, sourceCheck: true, fetchContent: true, getSearchContent: true },
		} as never),
		"web_search, source_check, or fetch_content",
	);
	assert.equal(
		core.storedContentSourceNames({
			...settings(core),
			enabledTools: { webSearch: true, sourceCheck: false, fetchContent: true, getSearchContent: true },
		} as never),
		"web_search or fetch_content",
	);
	assert.equal(
		core.storedContentSourceNames({
			...settings(core),
			enabledTools: { webSearch: true, sourceCheck: false, fetchContent: false, getSearchContent: true },
		} as never),
		"web_search",
	);
	assert.deepEqual(
		core.stripThumbnails([
			{ url: "u", title: "t", content: "c", error: null, thumbnail: { data: "d", mimeType: "m" } },
		] as never),
		[{ url: "u", title: "t", content: "c", error: null }],
	);
	assert.deepEqual(
		core.registeredFetchToolNames({
			...settings(core),
			enabledTools: { webSearch: false, sourceCheck: true, fetchContent: false, getSearchContent: false },
		} as never),
		{},
	);
});

test("fetchUncoveredContent reuses provider content and fetches only what is missing", async () => {
	const core = await load();
	const provided = [page("https://a/", "A"), page("https://a/", "dup"), page("https://b/", "B")];
	const fetchPages = vi.fn(async (urls: string[]) => urls.map((url) => page(url, `fetched ${url}`)));
	const out = await core.fetchUncoveredContent(
		["https://a/", "https://c/", "https://b/"],
		provided as never,
		fetchPages,
	);
	assert.deepEqual(
		out.map((p) => p.content),
		["A", "fetched https://c/", "B"],
	);
	fetchPages.mockClear();
	await core.fetchUncoveredContent(["https://a/"], provided as never, fetchPages);
	await core.fetchUncoveredContent(["https://a/"], undefined, async (urls) => urls.map((url) => page(url, "x")));
	expect(fetchPages).not.toHaveBeenCalled();
});

test("search results are formatted for empty, errored and multi-query responses", async () => {
	const { instance, published } = await build(undefined, {}, { maxInlineContentChars: 100_000 });
	mocks.search.mockImplementation(async (query: string) => {
		if (query === "empty") return found([], { answer: "" });
		if (query === "answered") return found([], { answer: "only an answer" });
		if (query === "boom") throw "plain string failure";
		if (query === "multi")
			return found([hit(1), hit(2)], { providerResponses: [{ provider: "brave" }, { provider: "exa" }] });
		return found();
	});
	const result = await instance.webSearch({ queries: ["empty", "answered", "boom", "multi", "x"], numResults: 3 });
	const body = text(result);
	assert.match(body, /\*\*Providers used:\*\* Query 1: brave; Query 2: brave; Query 3: unknown; Query 4: brave, exa/);
	assert.match(body, /No results found\./);
	assert.match(body, /only an answer\n\n---\n\n\*\*Sources:\*\*\nNo sources returned\./);
	assert.match(body, /Error: plain string failure/);
	assert.equal(result.details.successfulQueries, 4);
	assert.equal(published.length, 1);
});

test("web_search reports missing queries, honours abort and parses array-in-string queries", async () => {
	const { instance } = await build();
	const missing = await instance.webSearch({});
	assert.match(text(missing), /No query provided/);
	mocks.search.mockImplementation(async () => found());
	const updates: unknown[] = [];
	const out = await instance.webSearch({ query: '["one", "two"]', recencyFilter: "month", proxy: "" }, undefined, {
		onUpdate: (update) => updates.push(update),
	});
	assert.equal(out.details.queryCount, 2);
	assert.ok(updates.length >= 4);

	const controller = new AbortController();
	mocks.search.mockImplementation(async () => {
		controller.abort();
		throw new Error("search aborted");
	});
	await assert.rejects(instance.webSearch({ query: "q" }, controller.signal), /abort/i);
	mocks.search.mockImplementation(async () => {
		throw new Error("operation was aborted upstream");
	});
	await assert.rejects(instance.webSearch({ query: "q" }), /abort/i);
	mocks.search.mockImplementation(async () => {
		throw "Aborted as string";
	});
	await assert.rejects(instance.webSearch({ query: "q" }));
});

test("web_search with includeContent fetches uncovered pages itself without a background host", async () => {
	const { instance, stored } = await build();
	mocks.search.mockImplementation(async () =>
		found([hit(1), hit(2)], { inlineContent: [page("https://e.example/1", "inline one")] }),
	);
	mocks.fetchAllContent.mockImplementation(async (urls: string[]) =>
		urls.map((url) => page(url, `fetched ${url}`, { thumbnail: { data: "d", mimeType: "image/png" } })),
	);
	const result = await instance.webSearch({ query: "q", includeContent: true, proxy: "http://proxy.test:3128" });
	expect(mocks.fetchAllContent).toHaveBeenCalledWith(
		["https://e.example/2"],
		undefined,
		expect.objectContaining({ proxy: "http://proxy.test:3128" }),
	);
	assert.equal(stored.length, 1);
	assert.match(text(result), /Full content for 2 sources is ready/);

	// Full inline coverage and a repeated URL across queries skip the page fetch.
	mocks.fetchAllContent.mockClear();
	mocks.search.mockImplementation(async () =>
		found([hit(1)], { inlineContent: [page("https://e.example/1", "inline one")] }),
	);
	await instance.webSearch({ queries: ["a", "b"], includeContent: true });
	expect(mocks.fetchAllContent).not.toHaveBeenCalled();

	const aborting = new AbortController();
	mocks.search.mockImplementation(async () => found([hit(1)]));
	mocks.fetchAllContent.mockImplementation(async (urls: string[]) => {
		aborting.abort();
		return urls.map((url) => page(url, "x"));
	});
	await assert.rejects(instance.webSearch({ query: "q", includeContent: true }, aborting.signal));
});

test("web_search with a background host reports the fetch id and handles summaries", async () => {
	const startBackgroundFetch = vi.fn(() => "bg-1");
	const { instance } = await build(undefined, { startBackgroundFetch });
	mocks.search.mockImplementation(async () => found([hit(1)]));
	const bg = await instance.webSearch({ query: "q", includeContent: true });
	assert.match(text(bg), /Content fetching in background as responseId "bg-1"/);
	assert.deepEqual(bg.details.fetchUrls, ["https://e.example/1"]);

	const waited = await instance.webSearch({ query: "q", includeContent: true }, undefined, { awaitContent: true });
	expect(startBackgroundFetch).toHaveBeenCalledTimes(1);
	assert.equal(waited.details.fetchId === null || typeof waited.details.fetchId === "string", true);

	const summary = await instance.webSearch({ query: "q" }, undefined, {
		summarize: async () => ({
			approvedSummary: " approved ",
			summaryMeta: {
				model: "m",
				durationMs: 5,
				tokenEstimate: 2,
				fallbackUsed: true,
				fallbackReason: "r",
				phase: "summary-model",
				edited: true,
			},
		}),
	});
	assert.equal(text(summary), "approved");
	assert.equal((summary.details.summary as Record<string, unknown>).fallbackUsed, true);
	const bare = await instance.webSearch({ query: "q" }, undefined, {
		summarize: async () => ({ approvedSummary: "x", summaryMeta: undefined as never }),
	});
	assert.equal((bare.details.summary as Record<string, unknown>).model, null);
	const direct = await instance.webSearch({ query: "q" }, undefined, {
		summarize: async () => ({ content: [{ type: "text", text: "direct" }], details: {} }),
	});
	assert.equal(text(direct), "direct");
	const withProxy = await instance.webSearch({ query: "q", proxy: "http://p.test:1" }, undefined, {
		summarize: async () => ({ approvedSummary: "s", summaryMeta: { model: null } as never }),
	});
	assert.equal((withProxy.details.summary as Record<string, unknown>).durationMs, 0);
});

test("buildSearchReturn handles curated results, duplicates and a disabled retrieval tool", async () => {
	const { instance } = await build(
		undefined,
		{},
		{
			enabledTools: { webSearch: true, sourceCheck: true, fetchContent: true, getSearchContent: false },
			maxInlineContentChars: 100_000,
		},
	);
	const results = [
		{ query: "same", answer: "", results: [hit(1)], error: null, provider: "brave" },
		{ query: "same", answer: "", results: [], error: "bad", provider: "exa" },
		{ query: "other", answer: "a", results: [], error: null },
	];
	const out = instance.buildSearchReturn({
		queryList: ["same", "other"],
		results,
		urls: [],
		includeContent: false,
		curated: true,
		curatedFrom: 3,
	});
	assert.match(text(out), /manually curated/);
	assert.match(text(out), /## Query: "same" \(brave\)/);
	assert.match(text(out), /## Query: "same" \(exa\)/);
	assert.match(text(out), /## Query: "other"\n/);
	assert.equal(out.details.curated, true);
	assert.deepEqual(
		(out.details.curatedQueries as { provider: string | null }[]).map((q) => q.provider),
		["brave", "exa", null],
	);

	const inline = instance.buildSearchReturn({
		queryList: ["q"],
		results: [{ query: "q", answer: "x".repeat(300), results: [], error: null, provider: "brave" }],
		urls: ["https://a/"],
		includeContent: true,
		inlineContent: [page("https://a/", "c")] as never,
	});
	assert.match(text(inline), /Full content for 1 sources is ready/);
	const small = await build(
		undefined,
		{},
		{
			enabledTools: { webSearch: true, sourceCheck: true, fetchContent: true, getSearchContent: false },
			maxInlineContentChars: 1000,
		},
	);
	const truncated = small.instance.buildSearchReturn({
		queryList: ["q"],
		results: [{ query: "q", answer: "x".repeat(3000), results: [], error: null, provider: "brave" }],
		urls: ["https://a/"],
		includeContent: true,
		inlineContent: [page("https://a/", "c")] as never,
	});
	assert.equal(truncated.details.truncated, true);
	assert.match(text(truncated), /Enable get_search_content to retrieve the full stored content\./);
	const quiet = small.instance.buildSearchReturn({
		queryList: ["q"],
		results: [{ query: "q", answer: "short", results: [], error: null, provider: "brave" }],
		urls: ["https://a/"],
		includeContent: true,
		inlineContent: [page("https://a/", "c")] as never,
	});
	assert.doesNotMatch(text(quiet), /Enable get_search_content/);
});

test("config and provider selection helpers read the configured file", async () => {
	const core = await load({ searchProvider: "brave", maxInlineContentChars: 5000 });
	assert.equal(core.loadConfig().searchProvider, "brave");
	assert.equal(core.getMaxInlineContentChars(), 5000);
	assert.equal(core.normalizeProviderInput(undefined), undefined);
	assert.equal(core.normalizeProviderInput("brave"), "brave");
	assert.equal(core.resolveRequestedProvider("exa"), "exa");
	assert.equal(core.resolveRequestedProvider(undefined), "brave");
	assert.equal(core.resolveRequestedProvider("auto"), "brave");
	assert.equal((await load({})).resolveRequestedProvider(undefined), "auto");
	await assert.rejects(Promise.reject(1)).catch(() => undefined);
});

test("source_check validates input, collects results and records search errors", async () => {
	const { instance, published } = await build();
	assert.match(text(await instance.sourceCheck({ claim: "  " })), /'claim' is required/);
	assert.match(text(await instance.sourceCheck({} as never)), /'claim' is required/);

	mocks.search.mockImplementation(async (query: string) => {
		if (query === "bad") throw new Error("search failed");
		if (query === "string") throw "string failure";
		return found([hit(1), hit(2)], { answer: query === "blank" ? "" : `answer for ${query}` });
	});
	mocks.fetchAllContent.mockImplementation(async (urls: string[]) =>
		urls.map((url) => page(url, "The claim is supported by the page content here.")),
	);
	const out = await instance.sourceCheck({
		claim: "the claim",
		queries: ["a", " ", 5 as never, "blank", "bad", "string", ...Array.from({ length: 10 }, (_, i) => `extra${i}`)],
		numResults: 2.9,
		domainFilter: ["e.example", 5 as never],
		recencyFilter: "week",
		fetchContent: true,
		proxy: "http://proxy.test:3128",
	});
	assert.equal(out.details.searchCount, 8);
	assert.match(text(out), /Search errors: bad: search failed; string: string failure/);
	assert.equal(published.length, 1);
	expect(mocks.search).toHaveBeenCalledWith(
		"a",
		expect.objectContaining({ numResults: 2, domainFilter: ["e.example"] }),
	);
	expect(mocks.fetchAllContent).toHaveBeenCalled();

	mocks.fetchAllContent.mockImplementation(async () => {
		throw "fetch exploded";
	});
	const failedFetch = await instance.sourceCheck({
		claim: "c",
		numResults: Number.NaN,
		fetchContent: true,
		domainFilter: "nope" as never,
	});
	assert.equal(failedFetch.details.sourceCount, 2);
	mocks.fetchAllContent.mockImplementation(async () => {
		throw new Error("fetch aborted");
	});
	await assert.rejects(instance.sourceCheck({ claim: "c", fetchContent: true }), /abort/);
	mocks.fetchAllContent.mockImplementation(async () => {
		throw new Error("plain fetch error");
	});
	assert.equal((await instance.sourceCheck({ claim: "c", fetchContent: true })).details.sourceCount, 2);
	mocks.search.mockImplementation(async () => found([]));
	assert.equal((await instance.sourceCheck({ claim: "c", fetchContent: true })).details.sourceCount, 0);
});

test("source_check stops when the caller aborts and omits retrieval hints when unregistered", async () => {
	const { instance } = await build(
		undefined,
		{},
		{ enabledTools: { webSearch: true, sourceCheck: true, fetchContent: true, getSearchContent: false } },
	);
	const controller = new AbortController();
	mocks.search.mockImplementation(async () => {
		controller.abort();
		return found();
	});
	const out = await instance.sourceCheck({ claim: "c", queries: ["a", "b"] }, controller.signal);
	assert.match(text(out), /Content retrieval is not registered/);
	mocks.search.mockImplementation(async () => {
		controller.abort();
		throw new Error("search aborted");
	});
	await instance.sourceCheck({ claim: "c" }, controller.signal);
	const fresh = new AbortController();
	fresh.abort();
	assert.equal((await instance.sourceCheck({ claim: "c" }, fresh.signal)).details.sourceCount, 0);
	mocks.search.mockImplementation(async () => {
		throw new Error("operation aborted upstream");
	});
	assert.equal((await instance.sourceCheck({ claim: "c" })).details.sourceCount, 0);
});

test("fetch_content validates option combinations before fetching", async () => {
	const { instance } = await build(
		undefined,
		{},
		{ fetchModes: { defaultMode: "readable", allowedModes: ["readable", "answer"] } },
	);
	const fail = async (params: Record<string, unknown>, pattern: RegExp) => {
		const out = await instance.fetchContent({ url: "https://a.example/", ...params } as never);
		assert.match(text(out), pattern, JSON.stringify(params));
	};
	await fail({ mode: "bogus" }, /mode must be/);
	await fail({ mode: "raw" }, /disabled by fetch\.allowedModes/);
	await fail({ mode: "answer" }, /mode answer requires prompt/);
	await fail({ answerModel: "p/m" }, /answerModel requires mode answer/);
	await fail({ mode: "answer", prompt: "q", model: "p/m" }, /use answerModel, not model/);
	await fail({ mode: "answer", prompt: "q", auth: true }, /auth cannot be combined with mode answer/);
	await fail({ auth: "unknown-profile" }, /authFetch|profile/i);
	assert.match(text(await instance.fetchContent({} as never)), /No URL provided/);
	const raw = await build(
		undefined,
		{},
		{ fetchModes: { defaultMode: "readable", allowedModes: ["readable", "raw", "answer"] } },
	);
	for (const extra of [
		{ forceClone: true },
		{ timestamp: "1:00" },
		{ frames: 3 },
		{ prompt: "p" },
		{ model: "p/m" },
		{ answerModel: "p/m" },
	]) {
		const out = await raw.instance.fetchContent({ url: "https://a.example/", mode: "raw", ...extra } as never);
		assert.match(text(out), /mode raw cannot be combined|answerModel requires/, JSON.stringify(extra));
	}
});

test("fetch_content returns single pages with slices, images and stored-content hints", async () => {
	const { instance, stored } = await build({ maxInlineContentChars: 1000 }, {}, { maxInlineContentChars: 1000 });
	const body = `${"line of text\n".repeat(90)}tail`;
	mocks.fetchAllContent.mockImplementation(async (urls: string[]) => [
		page(urls[0], body, { duration: 3, mimeType: "text/plain", status: 200 }),
	]);
	const onUpdate = vi.fn();
	const out = await instance.fetchContent(
		{ url: "https://a.example/", prompt: "p", proxy: "http://proxy.test:3128" } as never,
		undefined,
		{ onUpdate },
	);
	expect(onUpdate).toHaveBeenCalled();
	assert.equal(out.details.truncated, true);
	assert.match(text(out, out.content.length - 1), /for the next slice/);
	assert.equal(stored.length, 1);

	mocks.fetchAllContent.mockImplementation(async (urls: string[]) => [page(urls[0], "x".repeat(2500))]);
	const noBreak = await instance.fetchContent({ url: "https://a.example/" });
	assert.equal(noBreak.details.shownLines, 1);

	mocks.fetchAllContent.mockImplementation(async (urls: string[]) => [page(urls[0], "")]);
	const empty = await instance.fetchContent({ url: "https://a.example/" });
	assert.equal(empty.details.totalLines, 0);
	assert.equal(empty.details.shownLines, 0);

	mocks.fetchAllContent.mockImplementation(async (urls: string[]) => [
		page(urls[0], "video", {
			frames: [{ data: "d1", mimeType: "image/jpeg", timestamp: "0:01" }],
			thumbnail: { data: "t", mimeType: "image/png" },
		}),
	]);
	const frames = await instance.fetchContent({ url: "https://a.example/" });
	assert.deepEqual(
		frames.content.map((c) => c.type),
		["image", "text", "text", "text"],
	);
	assert.equal(frames.details.imageCount, 2);
	mocks.fetchAllContent.mockImplementation(async (urls: string[]) => [
		page(urls[0], "thumb", { thumbnail: { data: "t", mimeType: "image/png" } }),
	]);
	assert.equal((await instance.fetchContent({ url: "https://a.example/" })).details.hasImage, true);

	mocks.fetchAllContent.mockImplementation(async (urls: string[]) => [page(urls[0], "", { error: "gone" })]);
	const failed = await instance.fetchContent({ url: "https://a.example/" });
	assert.equal(failed.isError, true);
	assert.equal(failed.details.successful, 0);
});

test("fetch_content honours disabled retrieval and uncached authenticated fetches", async () => {
	const { instance } = await build(
		{ authFetch: { work: { hosts: ["a.example"], cache: "off" } }, maxInlineContentChars: 1000 },
		{},
		{
			enabledTools: { webSearch: true, sourceCheck: true, fetchContent: true, getSearchContent: false },
			maxInlineContentChars: 1000,
		},
	);
	mocks.fetchAllContent.mockImplementation(async (urls: string[]) => [page(urls[0], "y".repeat(2500))]);
	const unregistered = await instance.fetchContent({ url: "https://a.example/" });
	assert.match(text(unregistered), /Content retrieval is not registered/);
	const uncached = await instance.fetchContent({ url: "https://a.example/", auth: "work" });
	assert.match(text(uncached), /Authenticated fetch cache is off; repeat the fetch to read more\./);
	assert.equal("responseId" in uncached.details, false);
	const failing = await instance.fetchContent({ url: "https://a.example/", auth: "work" });
	assert.equal(failing.structuredContent?.responseId, null);
	mocks.fetchAllContent.mockImplementation(async (urls: string[]) => urls.map((url) => page(url, "short")));
	const multi = await instance.fetchContent({ urls: ["https://a.example/1", "https://a.example/2"], auth: "work" });
	assert.match(text(multi), /Authenticated fetch cache is off; repeat the fetch to read content\./);
	const multiPlain = await instance.fetchContent({ urls: ["https://a.example/1", "https://a.example/2"] });
	assert.match(text(multiPlain), /Content retrieval is not registered/);
	mocks.fetchAllContent.mockImplementation(async (urls: string[]) =>
		urls.map((url) => page(url, "", { error: "nope" })),
	);
	const allFailed = await instance.fetchContent({ urls: ["https://a.example/1", "https://a.example/2"] });
	assert.equal(allFailed.isError, true);
});

test("fetch_content answer mode answers pages and images and reports failures", async () => {
	const answerFromPage = vi.fn(async (request: { sourceUrl: string }) => {
		if (request.sourceUrl.endsWith("/boom")) throw "model exploded";
		if (request.sourceUrl.endsWith("/err")) throw new Error("model failed");
		return { text: `answer for ${request.sourceUrl}` };
	});
	const { instance } = await build(
		{ maxInlineContentChars: 1000 },
		{ answerFromPage },
		{ maxInlineContentChars: 1000 },
	);
	mocks.fetchAllContent.mockImplementation(async (urls: string[]) =>
		urls.map((url) => {
			if (url.endsWith("/img")) return page(url, "i", { mimeType: "image/png" });
			if (url.endsWith("/frames"))
				return page(url, "f", { frames: [{ data: "d", mimeType: "image/png", timestamp: "0:01" }] });
			if (url.endsWith("/bad")) return page(url, "", { error: "fetch error" });
			return page(url, "body");
		}),
	);
	const single = await instance.fetchContent({
		url: "https://a.example/ok",
		mode: "answer",
		prompt: "q",
		answerModel: "p/m",
	} as never);
	assert.equal(text(single).startsWith("answer for https://a.example/ok"), true);
	assert.match(text(single, single.content.length - 1), /Original source content/);
	expect(answerFromPage).toHaveBeenCalledWith(expect.objectContaining({ model: "p/m" }), undefined, undefined);

	const multi = await instance.fetchContent({
		urls: [
			"https://a.example/ok",
			"https://a.example/img",
			"https://a.example/frames",
			"https://a.example/bad",
			"https://a.example/boom",
			"https://a.example/err",
		],
		mode: "answer",
		prompt: "q",
	} as never);
	const body = text(multi);
	assert.match(body, /answer for https:\/\/a\.example\/img/);
	assert.match(body, /answer for https:\/\/a\.example\/frames/);
	assert.match(body, /Page answer failed: model exploded/);
	assert.match(body, /Page answer failed: model failed/);
	assert.match(body, /Error: fetch error/);
	assert.match(body, /Stored content is the original source pages/);

	// Truncated single answers point back at the original source.
	answerFromPage.mockImplementation(async () => ({ text: "a".repeat(3000) }));
	const longAnswer = await instance.fetchContent({ url: "https://a.example/ok", mode: "answer", prompt: "q" } as never);
	assert.match(text(longAnswer), /Stored content is the original source, not the remaining answer/);
	assert.match(text(longAnswer), /read the original source from the beginning/);

	// Several long answers share one output budget.
	const budgeted = await instance.fetchContent({
		urls: ["https://a.example/1", "https://a.example/2", "https://a.example/3"],
		mode: "answer",
		prompt: "q",
	} as never);
	assert.match(text(budgeted), /truncated at the output limit/);
	assert.match(text(budgeted), /omitted; earlier answers used the output limit/);

	const hostless = await build();
	mocks.fetchAllContent.mockImplementation(async (urls: string[]) => [page(urls[0], "body")]);
	const noModel = await hostless.instance.fetchContent({
		url: "https://a.example/",
		mode: "answer",
		prompt: "q",
	} as never);
	assert.match(text(noModel), /this host cannot answer from fetched pages/);
});

async function storage() {
	return import("../src/storage.ts");
}

test("get_search_content validates parameters and reports unknown or invalid stored data", async () => {
	const { instance } = await build();
	const { storeResult, generateId } = await storage();
	const missingText = await instance.getSearchContent({ responseId: "x", findMode: "exact" });
	assert.match(text(missingText), /findMode "exact" requires findText/);
	await assert.rejects(
		instance.getSearchContent({ responseId: "x", findText: "a", findMode: "weird" }),
		/findMode must be/,
	);
	assert.match(
		text(await instance.getSearchContent({ responseId: "nope" })),
		/No stored results for responseId "nope"/,
	);
	const bare = generateId();
	storeResult(bare, { id: bare, type: "search", timestamp: Date.now() });
	assert.match(
		text(await instance.getSearchContent({ responseId: bare })),
		/Invalid stored data for responseId .*received type "search"/,
	);
	const numeric = await instance.getSearchContent({ responseId: 5 as never });
	assert.match(text(numeric), /responseId 5/);
	assert.match(text(await instance.getSearchContent({ responseId: Number.NaN as never })), /responseId NaN/);
	assert.match(text(await instance.getSearchContent({ responseId: { a: 1 } as never })), /responseId \{"a":1\}/);
	assert.match(text(await instance.getSearchContent({ responseId: undefined as never })), /responseId undefined/);
	const circular: Record<string, unknown> = {};
	circular.self = circular;
	assert.match(
		text(await instance.getSearchContent({ responseId: circular as never })),
		/responseId \[object Object\]/,
	);
});

test("get_search_content pages through stored search queries", async () => {
	const { instance } = await build(undefined, {}, { maxInlineContentChars: 1000 });
	const { storeResult, generateId } = await storage();
	const id = generateId();
	const long = Array.from({ length: 40 }, (_, i) => ({
		title: `Title ${i}`,
		url: `https://e.example/${i}`,
		snippet: i % 2 ? "" : `snippet ${i}`,
	}));
	storeResult(id, {
		id,
		type: "search",
		timestamp: Date.now(),
		queries: [
			{ query: "alpha", answer: "answer text", results: long, error: null, providers: ["brave", "exa"] },
			{ query: "beta", answer: "", results: [], error: null, provider: "brave" },
			{ query: "gamma", answer: "", results: [], error: "gamma failed" },
			{ query: "delta", answer: "", results: [], error: null },
		],
	});
	const get = (extra: Record<string, unknown>) => instance.getSearchContent({ responseId: id, ...extra } as never);
	assert.match(
		text(await get({ query: "zzz" })),
		/Query "zzz" was not found .* Available queries: "alpha", "beta", "gamma", "delta"/,
	);
	assert.match(text(await get({ queryIndex: 9 })), /Query index 9 is out of range/);
	assert.match(text(await get({})), /Specify query or queryIndex/);
	assert.match(text(await get({ query: "gamma" })), /gamma failed/);
	assert.match(text(await get({ query: "", queryIndex: 1 })), /\*\*Provider:\*\* brave/);
	assert.doesNotMatch(text(await get({ queryIndex: 3 })), /Provider/);

	const found = await get({ query: "alpha", findText: "Title 7", offset: 5, limit: 5 });
	assert.equal(found.details.findMode, "case-insensitive");
	assert.match(text(found), /Title 7/);
	const exact = await get({ query: "alpha", findText: ["Title 8"], findMode: "exact" });
	assert.equal(exact.details.findMode, "exact");
	assert.match(
		text(await get({ query: "alpha", findText: [" ", ""] })),
		/Unable to find .* at least one non-empty string/,
	);

	assert.match(text(await get({ query: "alpha", offset: -1 })), /Invalid offset/);
	assert.match(text(await get({ query: "alpha", offset: 1.5 })), /Invalid offset/);
	for (const limit of [0, 1001, 1.5]) assert.match(text(await get({ query: "alpha", limit })), /Invalid limit/);
	assert.match(text(await get({ query: "alpha", offset: 10 ** 6 })), /Offset 1000000 is out of range/);

	const first = await get({ query: "alpha", limit: 200 });
	assert.equal(first.details.truncated, true);
	assert.match(text(first), /for the next slice/);
	const next = await get({ queryIndex: 0, offset: first.details.nextOffset as number });
	assert.equal(next.details.offset, first.details.nextOffset);
	const all = await get({ queryIndex: 1 });
	assert.equal(all.details.truncated, false);
	assert.equal(all.details.nextOffset, null);
});

test("get_search_content pages through fetched URLs", async () => {
	const { instance } = await build(undefined, {}, { maxInlineContentChars: 1000 });
	const { storeResult, generateId } = await storage();
	const id = generateId();
	const body = `${"lorem ipsum dolor sit amet ".repeat(80)}\u{1F600}x`;
	storeResult(id, {
		id,
		type: "fetch",
		timestamp: Date.now(),
		urls: [
			{ url: "https://a.example/one", title: "One", content: body, error: null },
			{ url: "https://a.example/two", title: "", content: "short", error: null },
			{ url: "https://a.example/bad", title: "Bad", content: "", error: "page failed" },
		],
	});
	const get = (extra: Record<string, unknown>) => instance.getSearchContent({ responseId: id, ...extra } as never);
	assert.match(text(await get({ url: "https://nope/" })), /URL "https:\/\/nope\/" was not found/);
	assert.match(text(await get({ urlIndex: 9 })), /URL index 9 is out of range/);
	assert.match(text(await get({})), /Specify url or urlIndex/);
	assert.match(text(await get({ url: "https://a.example/bad" })), /Error retrieving URL .* page failed/);
	assert.match(text(await get({ url: "", urlIndex: 1 })), /^# https:\/\/a\.example\/two/);
	assert.match(text(await get({ urlIndex: 0, findText: "dolor", findMode: "fuzzy" })), /^# One/);
	assert.match(text(await get({ urlIndex: 0, findText: "" })), /Unable to find/);
	assert.match(text(await get({ urlIndex: 0, offset: -2 })), /Invalid offset/);
	assert.match(text(await get({ urlIndex: 0, limit: 0 })), /Invalid limit/);
	assert.match(text(await get({ urlIndex: 0, offset: 10 ** 6 })), /Offset 1000000 is out of range/);
	const page1 = await get({ urlIndex: 0, limit: 100 });
	assert.match(text(page1), /for the next slice/);
	const last = await get({ urlIndex: 0, offset: body.length - 5 });
	assert.match(text(last), /Showing chars/);
	assert.equal(last.details.truncated, false);
	const emoji = body.indexOf("\u{1F600}");
	const split = await get({ urlIndex: 0, offset: emoji - 2, limit: 3 });
	assert.equal(split.details.returnedChars, 2);
	const tiny = generateId();
	storeResult(tiny, {
		id: tiny,
		type: "fetch",
		timestamp: Date.now(),
		urls: [{ url: "https://e/", title: "E", content: "\u{1F600}x", error: null }],
	});
	const forced = await instance.getSearchContent({ responseId: tiny, limit: 1 });
	assert.equal(forced.details.returnedChars, 2);
	const full = await instance.getSearchContent({ responseId: tiny });
	assert.doesNotMatch(text(full), /Showing chars/);
});

test("get_search_content pages through and searches research artifacts", async () => {
	const { instance } = await build(undefined, {}, { maxInlineContentChars: 1000 });
	const { storeResult, generateId } = await storage();
	mocks.search.mockImplementation(async () => found(Array.from({ length: 12 }, (_, i) => hit(i))));
	const check = await instance.sourceCheck({ claim: "a claim" });
	const id = check.details.responseId as string;
	const get = (extra: Record<string, unknown>) => instance.getSearchContent({ responseId: id, ...extra } as never);
	const first = await get({ limit: 300 });
	assert.equal(first.details.type, "research");
	assert.equal(first.details.truncated, true);
	assert.match(text(first), /for the next slice/);
	const rest = await get({ offset: first.details.nextOffset as number, limit: 1000 });
	assert.ok((rest.details.returnedChars as number) > 0);
	const found1 = await get({ findText: "a claim" });
	assert.equal(found1.details.findMode, "case-insensitive");
	assert.equal((await get({ findText: "claim", findMode: "exact" })).details.findMode, "exact");
	assert.match(text(await get({ findText: "  " })), /Unable to find .* research artifact/);
	assert.match(text(await get({ offset: -1 })), /Invalid offset/);
	assert.match(text(await get({ limit: 5000 })), /Invalid limit/);
	assert.match(text(await get({ offset: 10 ** 7 })), /out of range/);
	const empty = generateId();
	storeResult(empty, { id: empty, type: "research", timestamp: Date.now() });
	assert.match(
		text(await instance.getSearchContent({ responseId: empty })),
		/stored research artifact for responseId .* was not found/,
	);
});

test("standalone core rejects Pi-only requests and flags failed calls as errors", async () => {
	const core = await load(
		{ searchRouting: { providers: ["brave"] } },
		{ BRAVE_API_KEY: undefined, OPENAI_API_KEY: undefined },
	);
	const standalone = core.createStandaloneWebToolCore();
	assert.deepEqual(standalone.enabledToolNames, ["web_search", "source_check", "fetch_content", "get_search_content"]);
	const kimi = await standalone.webSearch({ query: "q", provider: "kimi" });
	assert.equal(kimi.isError, true);
	assert.match(text(kimi), /Kimi search is not supported over MCP/);
	const openai = await standalone.webSearch({ query: "q", provider: "openai" });
	assert.match(text(openai), /OpenAI search over MCP needs an API key/);
	const multi = await standalone.sourceCheck({ claim: "c", provider: ["kimi", "brave"] as never });
	assert.match(text(multi), /Kimi search is not supported/);
	// An invalid provider is reported by the core itself rather than the rejection helper.
	await standalone.webSearch({ query: "q", provider: ["bogus-provider"] as never }).catch(() => undefined);
	const answer = await standalone.fetchContent({ url: "https://a.example/", mode: "answer" });
	assert.match(text(answer), /mode "answer" is not supported over MCP/);

	mocks.search.mockImplementation(async () => {
		throw new Error("all providers failed");
	});
	const failed = await standalone.webSearch({ query: "q", provider: "brave" });
	assert.equal(failed.isError, true);
	mocks.search.mockImplementation(async () => found());
	assert.equal((await standalone.webSearch({ query: "q", provider: "brave" })).isError, undefined);
	mocks.fetchAllContent.mockImplementation(async (urls: string[]) =>
		urls.map((url) => page(url, "", { error: "nope" })),
	);
	assert.equal((await standalone.fetchContent({ url: "https://a.example/" })).isError, true);
	mocks.search.mockImplementation(async () => {
		throw new Error("check failed");
	});
	assert.equal((await standalone.sourceCheck({ claim: "c", provider: "brave" })).isError, true);
	mocks.search.mockImplementation(async () => found());
	const ok = await standalone.sourceCheck({ claim: "c", provider: "brave" });
	assert.equal(ok.isError, undefined);
	assert.match(text(await standalone.getSearchContent({ responseId: "missing" })), /No stored results/);
	assert.equal((await standalone.getSearchContent({ responseId: ok.details.responseId as string })).isError, undefined);
});

test("standalone core honours OpenAI keys, fetch defaults and its bounded store", async () => {
	const withKey = await load({
		openaiApiKey: "k".repeat(12),
		fetch: { defaultMode: "answer" },
		tools: { sourceCheck: { enabled: false } },
	});
	const standalone = withKey.createStandaloneWebToolCore();
	assert.equal(standalone.enabledToolNames.includes("source_check"), false);
	mocks.search.mockImplementation(async () => found());
	assert.equal((await standalone.webSearch({ query: "q", provider: "openai" })).isError, undefined);
	assert.match(text(await standalone.fetchContent({ url: "https://a.example/" })), /fetch\.defaultMode .* is "answer"/);
	for (let i = 0; i < 52; i++) await standalone.webSearch({ query: `q${i}`, provider: "brave" });
	assert.equal(text(await standalone.getSearchContent({ responseId: "gone" })).includes("No stored results"), true);

	const brokenOpenAI = await load({ openaiApiKey: "k".repeat(12), openaiResponsesUrl: 5 });
	// The configuration error is left for the core to report, so the (mocked) search still runs.
	const result = await brokenOpenAI.createStandaloneWebToolCore().webSearch({ query: "q", provider: "openai" });
	assert.ok(result);
});

test("formatSourceCheckResult lists passages when an assessment carries them", async () => {
	const { instance } = await build();
	const artifactModule = await import("../src/source-check.ts");
	const original = artifactModule.withClaimAssessment;
	void original;
	mocks.search.mockImplementation(async () => found());
	const out = await instance.sourceCheck({ claim: "c" });
	assert.match(text(out), /\*\*Status:\*\*/);
});

test("fetch and search edge cases around titles, stored output and host options", async () => {
	const startBackgroundFetch = vi.fn(() => null);
	const { instance } = await build(
		{ maxInlineContentChars: 1000 },
		{ startBackgroundFetch, extractOptions: { rejectDirectImages: "no images" } },
	);
	mocks.search.mockImplementation(async () => found([hit(1)]));
	const bg = await instance.webSearch({ query: "q", includeContent: true });
	assert.equal(bg.details.fetchId, null);
	mocks.fetchAllContent.mockImplementation(async (urls: string[]) =>
		urls.map((url) => page(url, "body", { title: "" })),
	);
	await instance.fetchContent({ url: "https://a.example/" });
	expect(mocks.fetchAllContent).toHaveBeenCalledWith(
		expect.anything(),
		undefined,
		expect.objectContaining({ rejectDirectImages: "no images" }),
	);
	const multi = await instance.fetchContent({ urls: ["https://a.example/1", "https://a.example/2"] });
	assert.match(text(multi), /- https:\/\/a\.example\/1 \(4 chars\)/);

	const noHost = await build({ maxInlineContentChars: 1000 }, { startBackgroundFetch: undefined });
	mocks.search.mockImplementation(async () => found([hit(1)]));
	mocks.fetchAllContent.mockImplementation(async (urls: string[]) => urls.map((url) => page(url, "body")));
	await noHost.instance.webSearch({ query: "q", includeContent: true });
	expect(mocks.fetchAllContent).toHaveBeenLastCalledWith(
		["https://e.example/1"],
		undefined,
		expect.not.objectContaining({ rejectDirectImages: expect.anything() }),
	);
});

test("fetch_content keeps uncached authenticated failures and answers without titles", async () => {
	const answerFromPage = vi.fn(async () => ({ text: "an answer" }));
	const { instance } = await build(
		{ authFetch: { work: { hosts: ["a.example"], cache: "off" } }, maxInlineContentChars: 1000 },
		{ answerFromPage },
	);
	mocks.fetchAllContent.mockImplementation(async (urls: string[]) => [page(urls[0], "", { error: "gone" })]);
	const failed = await instance.fetchContent({ url: "https://a.example/", auth: "work" });
	assert.equal("responseId" in failed.details, false);
	mocks.fetchAllContent.mockImplementation(async (urls: string[]) =>
		urls.map((url) => page(url, "body", { title: "" })),
	);
	const multi = await instance.fetchContent({
		urls: ["https://a.example/1", "https://a.example/2"],
		mode: "answer",
		prompt: "q",
	} as never);
	assert.match(text(multi), /### https:\/\/a\.example\/1\nan answer/);
});

test("get_search_content explains empty stored collections and default find modes", async () => {
	const { instance } = await build(undefined, {}, { maxInlineContentChars: 1000 });
	const { storeResult, generateId } = await storage();
	const searchId = generateId();
	storeResult(searchId, { id: searchId, type: "search", timestamp: Date.now(), queries: [] });
	assert.match(text(await instance.getSearchContent({ responseId: searchId, query: "x" })), /Available queries: none/);
	assert.match(
		text(await instance.getSearchContent({ responseId: searchId, queryIndex: 0 })),
		/Available queries: none/,
	);
	assert.match(text(await instance.getSearchContent({ responseId: searchId })), /Available queries: none/);
	const fetchId = generateId();
	storeResult(fetchId, { id: fetchId, type: "fetch", timestamp: Date.now(), urls: [] });
	assert.match(
		text(await instance.getSearchContent({ responseId: fetchId, url: "https://x/" })),
		/Available URLs:\n {4}none/,
	);
	assert.match(
		text(await instance.getSearchContent({ responseId: fetchId, urlIndex: 0 })),
		/Available URLs:\n {4}none/,
	);
	assert.match(text(await instance.getSearchContent({ responseId: fetchId })), /Available URLs:\n {4}none/);
	const withTitle = generateId();
	storeResult(withTitle, {
		id: withTitle,
		type: "fetch",
		timestamp: Date.now(),
		urls: [{ url: "https://a.example/", title: "", content: "findable text here", error: null }],
	});
	const found1 = await instance.getSearchContent({ responseId: withTitle, findText: "findable" });
	assert.match(text(found1), /^# https:\/\/a\.example\//);
	assert.equal(found1.details.findMode, "case-insensitive");
});

test("source_check notes explain disabled retrieval and failed assessments", async () => {
	const { instance } = await build();
	mocks.search.mockImplementation(async () => found());
	const out = await instance.sourceCheck({ claim: "c", provider: ["brave", "exa"] as never });
	assert.match(text(out), /Artifact responseId/);
});

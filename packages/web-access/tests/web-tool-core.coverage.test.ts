import assert from "node:assert/strict";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { freshImport, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/web-tool-core.ts");
type Any = (...args: any[]) => any;

const world: Record<string, Any> = {};
const longText = (n: number) => `line of text ${"x".repeat(30)}\n`.repeat(n);

beforeEach(() => {
	Object.assign(world, {
		search: async (query: string) => ({
			answer: `answer for ${query}`,
			results: [{ title: "T", url: "https://a.example/1", snippet: "s" }],
			provider: "exa",
		}),
		fetchAll: async (urls: string[]) =>
			urls.map((url) => ({ url, title: "Page", content: `body of ${url}`, error: null })),
		claims: undefined,
	});
});

/** Registered per load: the real modules the mocks extend resolve their config path on first import. */
function install(): void {
	vi.doMock("../src/gemini-search.ts", async (original) => ({
		...(await original<object>()),
		search: (...args: unknown[]) => world.search(...args),
	}));
	vi.doMock("../src/extract.ts", () => ({ fetchAllContent: (...args: unknown[]) => world.fetchAll(...args) }));
	vi.doMock("../src/source-check.ts", async (original) => {
		const actual = await original<typeof import("../src/source-check.ts")>();
		return {
			...actual,
			withClaimAssessment: (artifact: object, claims: string[]) =>
				world.claims ? { ...artifact, claims: world.claims } : actual.withClaimAssessment(artifact as never, claims),
		};
	});
}

afterEach(() => {
	vi.doUnmock("../src/gemini-search.ts");
	vi.doUnmock("../src/extract.ts");
	vi.doUnmock("../src/source-check.ts");
});

async function loadNoConfig(): Promise<Mod> {
	withConfig(undefined);
	install();
	return await freshImport<Mod>("web-tool-core.ts");
}

async function load(config: unknown = {}, env: Record<string, string | undefined> = {}): Promise<Mod> {
	withConfig(config, env);
	install();
	return await freshImport<Mod>("web-tool-core.ts");
}

function makeCore(
	mod: Mod,
	overrides: Partial<import("../src/web-tool-core.ts").WebToolCoreHost> & {
		max?: number;
		tools?: Partial<Record<keyof import("../src/web-tool-core.ts").ToolNames, boolean>>;
	} = {},
) {
	const stored = new Map<string, unknown>();
	const published: unknown[] = [];
	const { max, tools, ...hostOverrides } = overrides;
	const host: import("../src/web-tool-core.ts").WebToolCoreHost = {
		settings: {
			toolNames: { ...mod.DEFAULT_TOOL_NAMES },
			enabledTools: { webSearch: true, sourceCheck: true, fetchContent: true, getSearchContent: true, ...tools },
			maxInlineContentChars: max ?? 5000,
			fetchModes: { defaultMode: "readable", allowedModes: ["readable", "raw", "answer"] },
		},
		storeFetchedContent: (id, data) => {
			stored.set(id, data);
			void import("../src/storage.ts").then((storage) => storage.storeResult(id, data));
		},
		publishResult: (data) => {
			published.push(data);
		},
		...hostOverrides,
	};
	return { core: mod.createWebToolCore(host), stored, published };
}

const text = (result: { content: Array<{ type: string; text?: string }> }) =>
	result.content.map((entry) => entry.text ?? "").join("\n");

test("config and mode parsing helpers reject malformed input", async () => {
	const mod = await load();
	expect(() => mod.parseConfigRoot("{ nope")).toThrow(/Failed to parse/);
	expect(() => mod.parseConfigRoot("[]")).toThrow(/expected a JSON object/);
	for (const allowedModes of ["raw", [], ["bogus"]]) {
		expect(() => mod.resolveFetchModeConfig({ fetch: { allowedModes } })).toThrow(/must be a non-empty array/);
	}
	expect(() => mod.resolveFetchModeConfig({ fetch: { allowedModes: ["raw", "raw"] } })).toThrow(/duplicates: "raw"/);
	expect(() => mod.resolveFetchModeConfig({ fetch: { allowedModes: ["raw"], defaultMode: "answer" } })).toThrow(
		/must be one of fetch.allowedModes/,
	);
});

test("query normalization helpers", async () => {
	const mod = await load();
	assert.deepEqual(mod.normalizeQueryList([1, "  ", " a ", null, "b"]), ["a", "b"]);
	assert.deepEqual(mod.expandQueryString(5), []);
	assert.deepEqual(mod.expandQueryString('["a", " b ", ""]'), ["a", "b"]);
	assert.deepEqual(mod.expandQueryString('["a", 1]'), ['["a", 1]']);
	assert.deepEqual(mod.expandQueryString("[not json]"), ["[not json]"]);
	assert.equal(mod.normalizeRecencyFilter("month"), "month");
	assert.equal(mod.normalizeRecencyFilter("decade"), undefined);
	assert.equal(
		mod.stripThumbnails([{ url: "u", title: "", content: "", error: null, thumbnail: { data: "d", mimeType: "m" } }])[0]
			.thumbnail,
		undefined,
	);
});

test("fetchUncoveredContent only fetches what the provider did not supply", async () => {
	const mod = await load();
	const page = (url: string, content: string) => ({ url, title: "", content, error: null });
	const fetchPages = vi.fn(async (urls: string[]) => urls.map((url) => page(url, "fetched")));
	const result = await mod.fetchUncoveredContent(
		["a", "b", "c"],
		[page("a", "first"), page("a", "duplicate"), page("c", "third")],
		fetchPages,
	);
	assert.deepEqual(
		result.map((entry) => entry.content),
		["first", "fetched", "third"],
	);
	expect(fetchPages).toHaveBeenCalledWith(["b"]);
	fetchPages.mockClear();
	await mod.fetchUncoveredContent(["a"], [page("a", "x")], fetchPages);
	expect(fetchPages).not.toHaveBeenCalled();
	assert.equal((await mod.fetchUncoveredContent(["a"], undefined, async () => [page("a", "y")]))[0].content, "y");
});

test("buildSearchReturn presents curated, summarized and truncated results", async () => {
	const mod = await load();
	const { core } = makeCore(mod, { max: 1000 });
	const result = (query: string, extra: object = {}) => ({
		query,
		answer: `answer ${query}`,
		results: [{ title: "T", url: `https://x.example/${query}`, snippet: "s" }],
		error: null,
		provider: "exa",
		...extra,
	});
	const curated = core.buildSearchReturn({
		queryList: ["q", "q", "other"],
		results: [
			result("q"),
			result("q", { provider: "brave", providers: ["brave", "exa"] }),
			result("other", { provider: undefined, error: "boom" }),
		],
		urls: [],
		includeContent: false,
		curated: true,
		curatedFrom: 3,
	});
	assert.match(text(curated), /manually curated by the user/);
	assert.match(text(curated), /## Query: "q" \(exa\)/);
	assert.match(text(curated), /## Query: "other"\n\nError: boom/);
	assert.equal((curated.details as { curated?: boolean }).curated, true);
	const plain = core.buildSearchReturn({
		queryList: ["q"],
		results: [result("q", { provider: undefined })],
		urls: [],
		includeContent: false,
	});
	assert.match(text(plain), /\*\*Provider:\*\* unknown/);
	const multi = core.buildSearchReturn({
		queryList: ["q", "r"],
		results: [result("q"), result("r")],
		urls: [],
		includeContent: false,
	});
	assert.match(text(multi), /## Query: "q"/);

	const summarized = core.buildSearchReturn({
		queryList: ["q"],
		results: [result("q")],
		urls: [],
		includeContent: false,
		approvedSummary: "  approved  ",
		workflow: "summary-review",
		summaryMeta: {
			model: "m",
			durationMs: 5,
			tokenEstimate: 2,
			fallbackUsed: true,
			fallbackReason: "r",
			phase: "summary-model",
			edited: true,
		},
	});
	assert.equal(text(summarized).startsWith("approved"), true);
	assert.equal((summarized.details as { summary: { model: string } }).summary.model, "m");
	const bareSummary = core.buildSearchReturn({
		queryList: ["q"],
		results: [result("q")],
		urls: [],
		includeContent: false,
		approvedSummary: "ok",
		workflow: "auto-summary",
	});
	assert.equal((bareSummary.details as { summary: { model: unknown; durationMs: number } }).summary.model, null);

	const big = core.buildSearchReturn({
		queryList: ["q"],
		results: [result("q", { answer: "a".repeat(5000) })],
		urls: [],
		includeContent: false,
	});
	assert.match(text(big), /\[Output truncated\.\]/);
	const noRetrieval = makeCore(mod, { max: 1000, tools: { getSearchContent: false } }).core.buildSearchReturn({
		queryList: ["q"],
		results: [result("q", { answer: "a".repeat(5000) })],
		urls: [],
		includeContent: false,
	});
	assert.match(text(noRetrieval), /Enable get_search_content to retrieve the full stored results/);
	const noRetrievalSmall = makeCore(mod, { tools: { getSearchContent: false } }).core.buildSearchReturn({
		queryList: ["q"],
		results: [result("q")],
		urls: ["https://x.example/q"],
		includeContent: true,
		inlineContent: [{ url: "https://x.example/q", title: "", content: "c", error: null }],
	});
	assert.doesNotMatch(text(noRetrievalSmall), /get_search_content/);
});

test("buildSearchReturn stores inline content or schedules a background fetch", async () => {
	const mod = await load();
	const inline = [{ url: "https://x.example/q", title: "", content: "c", error: null }];
	const results = [
		{
			query: "q",
			answer: "",
			results: [{ title: "T", url: "https://x.example/q", snippet: "" }],
			error: null,
			provider: "exa",
		},
	];
	const { core, stored } = makeCore(mod);
	const ready = core.buildSearchReturn({
		queryList: ["q"],
		results,
		urls: ["https://x.example/q"],
		includeContent: true,
		inlineContent: inline,
	});
	assert.match(text(ready), /Full content for 1 sources is ready/);
	assert.equal(stored.size, 1);
	const background = vi.fn(() => "fetch-1");
	const withBackground = makeCore(mod, { startBackgroundFetch: background }).core;
	const scheduled = withBackground.buildSearchReturn({
		queryList: ["q"],
		results,
		urls: ["https://x.example/q"],
		includeContent: true,
	});
	assert.match(text(scheduled), /Content fetching in background as responseId "fetch-1"/);
	const none = makeCore(mod, { startBackgroundFetch: () => null }).core.buildSearchReturn({
		queryList: ["q"],
		results,
		urls: ["u"],
		includeContent: true,
	});
	assert.doesNotMatch(text(none), /background/);
	const noHook = core.buildSearchReturn({ queryList: ["q"], results, urls: ["u"], includeContent: true });
	assert.equal((noHook.details as { fetchId: unknown }).fetchId, null);
});

test("web_search validates queries, reports progress and maps failures", async () => {
	const mod = await load();
	const { core } = makeCore(mod);
	assert.match(text(await core.webSearch({})), /No query provided/);
	assert.match(text(await core.webSearch({ queries: ["", 3 as never] })), /No query provided/);
	const updates: string[] = [];
	const ok = await core.webSearch({ query: '["one", "two"]', recencyFilter: "week" }, undefined, {
		onUpdate: (update) => updates.push(update.content[0].text),
	});
	assert.match(text(ok), /Providers used:\*\* Query 1: exa; Query 2: exa/);
	assert.ok(
		updates.some((line) => line.startsWith("Searching")) && updates.some((line) => line.startsWith("Completed")),
	);
	world.search = async (query: string) => {
		if (query === "bad") throw "plain failure";
		return {
			answer: "",
			results: [],
			provider: "exa",
			providerResponses: [{ provider: "brave" }, { provider: "exa" }],
			inlineContent: [{ url: "https://i.example/", title: "", content: "inline", error: null }],
		};
	};
	const mixed = await core.webSearch({
		queries: ["good", "bad"],
		provider: "brave",
		numResults: 1,
		includeContent: true,
	});
	assert.match(text(mixed), /Error: plain failure/);
	assert.match(text(mixed), /No results found|brave, exa/);
	world.search = async () => {
		throw new Error("This operation was aborted");
	};
	await expect(core.webSearch({ query: "q" })).rejects.toThrow(/aborted/);
	world.search = async () => {
		throw "aborted by caller";
	};
	await expect(core.webSearch({ query: "q" })).rejects.toBe("aborted by caller");
	const controller = new AbortController();
	controller.abort();
	await expect(core.webSearch({ query: "q" }, controller.signal)).rejects.toThrow();
});

test("web_search summaries, proxies and included content", async () => {
	const mod = await load();
	const { core } = makeCore(mod);
	const early = { content: [{ type: "text" as const, text: "summary refused" }], details: {} };
	assert.equal(
		text(await core.webSearch({ query: "q" }, undefined, { summarize: async () => early })),
		"summary refused",
	);
	const approved = await core.webSearch({ query: "q" }, undefined, {
		summarize: async () => ({
			approvedSummary: "S",
			summaryMeta: { model: null, durationMs: 1, tokenEstimate: 1, fallbackUsed: false },
		}),
	});
	assert.match(text(approved), /^S/);
	const withContent = await core.webSearch({ query: "q", includeContent: true, proxy: "http://127.0.0.1:9" });
	assert.match((withContent.details as { fetchId: string }).fetchId, /./);
	const background = vi.fn(() => "bg");
	const hosted = makeCore(mod, { startBackgroundFetch: background }).core;
	assert.equal(
		((await hosted.webSearch({ query: "q", includeContent: true })).details as { fetchId: string }).fetchId,
		"bg",
	);
	assert.ok(
		(
			(await hosted.webSearch({ query: "q", includeContent: true }, undefined, { awaitContent: true })).details as {
				fetchId: string;
			}
		).fetchId !== "bg",
	);
	world.search = async () => ({
		answer: "",
		results: [{ title: "T", url: "https://covered.example/", snippet: "" }],
		provider: "exa",
		inlineContent: [{ url: "https://covered.example/", title: "", content: "x", error: null }],
	});
	const covered = await core.webSearch({ query: "q", includeContent: true });
	assert.match(text(covered), /ready as responseId/);
});

test("source_check gathers searches, fetches pages and stores an artifact", async () => {
	const mod = await load();
	const { core, published } = makeCore(mod);
	assert.match(text(await core.sourceCheck({ claim: "  " })), /'claim' is required/);
	world.search = async (query: string) => {
		if (query === "bad") throw new Error("search failed");
		return {
			answer: query === "dup" ? "" : "ans",
			results: [
				{ title: "T", url: "https://a.example/1", snippet: "s" },
				{ title: "T2", url: "https://a.example/2", snippet: "s" },
			],
			provider: "exa",
		};
	};
	world.claims = [
		{
			status: "supported",
			confidence: 0.9,
			rationale: "why",
			supporting_passages: ["p1"],
			contradicting_passages: ["p2"],
		},
	];
	const result = await core.sourceCheck({
		claim: "the sky is blue",
		queries: ["good", "bad", "dup", 3 as never],
		numResults: 99.5,
		domainFilter: ["a.example", 5 as never],
		recencyFilter: "year",
		fetchContent: true,
		proxy: "http://127.0.0.1:9",
	});
	assert.match(text(result), /Supporting passages:\*\* p1/);
	assert.match(text(result), /Contradicting passages:\*\* p2/);
	assert.match(text(result), /Search errors: bad: search failed/);
	assert.equal(published.length, 1);
	world.claims = [];
	assert.doesNotMatch(text(await core.sourceCheck({ claim: "no assessment" })), /Status:/);
	world.claims = undefined;
	world.fetchAll = async () => {
		throw new Error("fetch exploded");
	};
	const failedFetch = await core.sourceCheck({ claim: "c", fetchContent: true, provider: "exa" });
	assert.match(text(failedFetch), /Source check/);
	world.fetchAll = async () => {
		throw "string fetch failure";
	};
	await core.sourceCheck({ claim: "c", fetchContent: true });
	world.fetchAll = async () => {
		throw new Error("This operation was aborted");
	};
	await expect(core.sourceCheck({ claim: "c", fetchContent: true })).rejects.toThrow(/aborted/);
	world.search = async () => {
		throw "string search failure";
	};
	assert.match(text(await core.sourceCheck({ claim: "c" })), /Search errors: c: string search failure/);
	world.search = async () => {
		throw new Error("aborted");
	};
	assert.match(text(await core.sourceCheck({ claim: "c" })), /Source check/);
	const controller = new AbortController();
	controller.abort();
	assert.match(text(await core.sourceCheck({ claim: "c" }, controller.signal)), /Source check/);
	const noRetrieval = makeCore(mod, { tools: { getSearchContent: false } }).core;
	world.search = async () => ({ answer: "", results: [], provider: "exa" });
	assert.match(text(await noRetrieval.sourceCheck({ claim: "c" })), /Content retrieval is not registered/);
	let late: AbortController | undefined;
	world.search = async () => {
		late?.abort();
		return { answer: "", results: [], provider: "exa" };
	};
	late = new AbortController();
	await core.sourceCheck({ claim: "c" }, late.signal);
});

test("fetch_content validates its arguments before fetching", async () => {
	const mod = await load({ authFetch: { p: ["a.example"], off: { hosts: ["a.example"], cache: "off" } } });
	const fetched = vi.fn(world.fetchAll);
	world.fetchAll = fetched;
	const { core } = makeCore(mod, { answerFromPage: async () => ({ text: "answer" }) });
	const errorOf = async (params: object) =>
		text(await core.fetchContent({ url: "https://a.example/", ...params } as never));
	assert.match(await errorOf({ mode: "bogus" }), /mode must be/);
	assert.match(await errorOf({ mode: "answer" }), /mode answer requires prompt/);
	assert.match(await errorOf({ mode: "raw", prompt: "q" }), /mode raw cannot be combined/);
	assert.match(await errorOf({ answerModel: "m" }), /answerModel requires mode answer/);
	assert.match(await errorOf({ mode: "answer", prompt: "q", model: "m" }), /use answerModel/);
	assert.match(await errorOf({ mode: "answer", prompt: "q", auth: true }), /auth cannot be combined/);
	assert.match(await errorOf({ auth: "missing" }), /Unknown authFetch profile/);
	assert.match(text(await core.fetchContent({})), /No URL provided/);
	const restricted = makeCore(mod, {
		settings: {
			...(makeCore(mod).core && {
				toolNames: mod.DEFAULT_TOOL_NAMES,
				enabledTools: { webSearch: true, sourceCheck: true, fetchContent: true, getSearchContent: true },
				maxInlineContentChars: 5000,
				fetchModes: { defaultMode: "readable", allowedModes: ["readable"] },
			}),
		},
	} as never).core;
	assert.match(
		text(await restricted.fetchContent({ url: "https://a.example/", mode: "raw" })),
		/disabled by fetch.allowedModes/,
	);
	expect(fetched).not.toHaveBeenCalled();
});

test("fetch_content answers pages, rejects image payloads and survives host failures", async () => {
	const mod = await load({ maxInlineContentChars: 1000 });
	const answer = vi.fn(async () => ({ text: "the answer" }));
	const { core } = makeCore(mod, { answerFromPage: answer });
	const ask = (params: object = {}) =>
		core.fetchContent({ url: "https://a.example/", mode: "answer", prompt: "q", ...params } as never);
	assert.match(text(await ask({ answerModel: "gpt" })), /the answer/);
	expect(answer.mock.calls.at(-1)?.[0]).toMatchObject({ model: "gpt", question: "q" });
	world.fetchAll = async (urls: string[]) => [
		{ url: urls[0], title: "", content: "", error: "page failed" },
		{ url: "img", title: "", content: "", error: null, mimeType: "image/png" },
		{
			url: "frames",
			title: "",
			content: "",
			error: null,
			frames: [{ data: "d", mimeType: "image/png", timestamp: "0:01" }],
		},
	];
	const multi = await core.fetchContent({ urls: ["a", "b", "c"], mode: "answer", prompt: "q" } as never);
	assert.match(text(multi), /Error: page failed/);
	assert.match(text(multi), /Page answer requires textual fetched content/);
	world.fetchAll = async (urls: string[]) =>
		urls.map((url) => ({ url, title: "", content: "x".repeat(300), error: null }));
	const failing = makeCore(mod, {
		answerFromPage: async () => {
			throw "string failure";
		},
	}).core;
	assert.match(
		text(await failing.fetchContent({ url: "https://a.example/", mode: "answer", prompt: "q" })),
		/Page answer failed: string failure/,
	);
	const errorFailing = makeCore(mod, {
		answerFromPage: async () => {
			throw new Error("model down");
		},
	}).core;
	assert.match(
		text(await errorFailing.fetchContent({ url: "https://a.example/", mode: "answer", prompt: "q" })),
		/Page answer failed: model down/,
	);
	const noHost = makeCore(mod).core;
	assert.match(
		text(await noHost.fetchContent({ url: "https://a.example/", mode: "answer", prompt: "q" })),
		/cannot answer from fetched pages/,
	);
	const tiny = makeCore(mod, { max: 1000, answerFromPage: async () => ({ text: "a".repeat(800) }) }).core;
	const budgeted = await tiny.fetchContent({ urls: ["a", "b", "c"], mode: "answer", prompt: "q" } as never);
	assert.match(text(budgeted), /answer truncated at the output limit/);
	assert.match(text(budgeted), /answer omitted; earlier answers used the output limit/);
});

test("fetch_content single-URL results cover errors, truncation, frames and cache-off profiles", async () => {
	const mod = await load({
		maxInlineContentChars: 1000,
		authFetch: { off: { hosts: ["a.example"], cache: "off" }, on: ["a.example"] },
	});
	const { core } = makeCore(mod, { max: 1000 });
	const one = (params: object = {}) => core.fetchContent({ url: "https://a.example/", ...params } as never);
	world.fetchAll = async (urls: string[]) => [{ url: urls[0], title: "", content: "", error: "HTTP 500" }];
	const failed = await one();
	assert.equal(failed.isError, true);
	assert.match(text(failed), /Error: HTTP 500/);
	const content = `${longText(100)}tail`;
	world.fetchAll = async (urls: string[]) => [{ url: urls[0], title: "Title", content, error: null }];
	const truncated = await one();
	assert.match(text(truncated), /Showing \d+ of \d+ chars/);
	assert.match(
		text(truncated),
		/Use get_search_content\(\{ responseId: ".*", urlIndex: 0, offset: \d+ \}\) for the next slice/,
	);
	const off = await one({ auth: "off" });
	assert.match(text(off), /Authenticated fetch cache is off; repeat the fetch to read more/);
	assert.equal((off.details as { responseId?: string }).responseId, undefined);
	const answerTruncated = await makeCore(mod, {
		max: 1000,
		answerFromPage: async () => ({ text: "A".repeat(3000) }),
	}).core.fetchContent({ url: "https://a.example/", mode: "answer", prompt: "q" });
	assert.match(text(answerTruncated), /Stored content is the original source, not the remaining answer/);
	assert.match(text(answerTruncated), /urlIndex: 0, offset: 0 \}\) to read the original source/);
	const noRetrieval = makeCore(mod, { max: 1000, tools: { getSearchContent: false } }).core;
	assert.match(
		text(await noRetrieval.fetchContent({ url: "https://a.example/" })),
		/Content retrieval is not registered/,
	);
	world.fetchAll = async (urls: string[]) => [
		{
			url: urls[0],
			title: "T",
			content: "short",
			error: null,
			frames: [{ data: "d", mimeType: "image/png", timestamp: "0:05" }],
			duration: 9,
		},
	];
	const frames = await one();
	assert.deepEqual(
		frames.content.map((entry) => entry.type),
		["image", "text", "text", "text"],
	);
	world.fetchAll = async (urls: string[]) => [
		{ url: urls[0], title: "T", content: "short", error: null, thumbnail: { data: "d", mimeType: "image/png" } },
	];
	assert.equal((await one()).content[0].type, "image");
	const answering = makeCore(mod, { max: 1000, answerFromPage: async () => ({ text: "short answer" }) }).core;
	assert.match(
		text(await answering.fetchContent({ url: "https://a.example/", mode: "answer", prompt: "q" })),
		/Original source content/,
	);
	assert.doesNotMatch(text(await noRetrieval.fetchContent({ url: "https://a.example/" })), /is stored as responseId/);
});

test("fetch_content multi-URL summaries", async () => {
	const mod = await load({ authFetch: { off: { hosts: ["a.example"], cache: "off" } } });
	const { core } = makeCore(mod);
	world.fetchAll = async (urls: string[]) =>
		urls.map((url, index) => ({
			url,
			title: index ? "" : "First",
			content: "c".repeat(10),
			error: index === 2 ? "bad" : null,
		}));
	const multi = await core.fetchContent({ urls: ["a", "b", "c"] } as never);
	assert.match(text(multi), /- First \(10 chars\)/);
	assert.match(text(multi), /- b \(10 chars\)/);
	assert.match(text(multi), /- c: Error - bad/);
	const off = await core.fetchContent({ urls: ["https://a.example/1", "https://a.example/2"], auth: "off" } as never);
	assert.match(text(off), /Authenticated fetch cache is off; repeat the fetch to read content/);
	world.fetchAll = async (urls: string[]) => urls.map((url) => ({ url, title: "", content: "", error: "bad" }));
	assert.equal((await core.fetchContent({ urls: ["a", "b"] } as never)).isError, true);
	const hidden = makeCore(mod, { tools: { getSearchContent: false } }).core;
	assert.match(text(await hidden.fetchContent({ urls: ["a", "b"] } as never)), /Content retrieval is not registered/);
});

async function seed(mod: Mod) {
	const storage = await import("../src/storage.ts");
	const search = storage.generateId();
	storage.storeResult(search, {
		id: search,
		type: "search",
		timestamp: Date.now(),
		queries: [
			{
				query: "alpha",
				answer: "ans",
				results: [{ title: "A", url: "https://a.example/", snippet: "snip" }],
				error: null,
				providers: ["exa", "brave"],
			},
			{ query: "beta", answer: "", results: [], error: "provider down" },
			{ query: "gamma", answer: "", results: [{ title: "G", url: "https://g.example/", snippet: "" }], error: null },
		],
	});
	const fetchId = storage.generateId();
	storage.storeResult(fetchId, {
		id: fetchId,
		type: "fetch",
		timestamp: Date.now(),
		urls: [
			{
				url: "https://p.example/1",
				title: "One",
				content: `${"abcdefghij".repeat(50)} needle ${"k".repeat(300)}`,
				error: null,
			},
			{ url: "https://p.example/2", title: "", content: "second", error: null },
			{ url: "https://p.example/3", title: "", content: "", error: "page broke" },
		],
	});
	const single = storage.generateId();
	storage.storeResult(single, {
		id: single,
		type: "fetch",
		timestamp: Date.now(),
		urls: [{ url: "https://s.example/", title: "", content: "only page content", error: null }],
	});
	const weird = storage.generateId();
	storage.storeResult(weird, { id: weird, type: "other" } as never);
	void mod;
	return { search, fetchId, single, weird, storage };
}

test("get_search_content retrieves stored search results", async () => {
	const mod = await load();
	const { core } = makeCore(mod, { max: 1000 });
	const { search } = await seed(mod);
	const get = async (params: object) => core.getSearchContent({ responseId: search, ...params } as never);
	assert.match(text(await get({ query: "alpha" })), /Provider.*exa, brave/);
	assert.match(text(await get({ query: "missing" })), /Query "missing" was not found/);
	assert.match(text(await get({ queryIndex: 9 })), /out of range/);
	assert.match(text(await get({})), /Specify query or queryIndex/);
	assert.match(text(await get({ queryIndex: 1 })), /Error retrieving query "beta"/);
	assert.match(text(await get({ queryIndex: 0, findText: "snip" })), /Text matches/);
	assert.match(text(await get({ queryIndex: 0, findText: ["  "] })).length > 0 ? "x" : "", /x/);
	assert.match(text(await get({ queryIndex: 0, offset: -1 })), /Invalid offset/);
	assert.match(text(await get({ queryIndex: 0, limit: 0 })), /Invalid limit/);
	assert.match(text(await get({ queryIndex: 0, offset: 99999 })), /out of range/);
	const slice = await get({ queryIndex: 0, limit: 20 });
	assert.match(text(slice), /Showing chars 0-\d+ of \d+/);
	assert.match(text(await get({ queryIndex: 2, query: "  " })), /Results for: "gamma"/);
	await expect(get({ queryIndex: 0, findMode: "bogus" })).rejects.toThrow(/findMode must be/);
	assert.match(text(await get({ queryIndex: 0, findText: "snip", findMode: "exact" })), /Text matches \(exact\)/);
	assert.match(
		text(
			await core
				.getSearchContent({ responseId: search, queryIndex: 0, findText: "  " } as never)
				.catch((err) => String(err)),
		),
		/at least one non-empty|Unable to find/,
	);
	assert.match(text(await get({ findMode: "exact" })), /findMode "exact" requires findText/);
	assert.match(text(await core.getSearchContent({ responseId: "nope" })), /No stored results/);
});

test("get_search_content retrieves stored pages", async () => {
	const mod = await load();
	const { core } = makeCore(mod, { max: 1000 });
	const { fetchId, single, weird } = await seed(mod);
	const get = async (params: object) => core.getSearchContent({ responseId: fetchId, ...params } as never);
	assert.match(text(await get({ url: "https://p.example/2" })), /# https:\/\/p.example\/2\n\nsecond/);
	assert.match(text(await get({ url: "https://nope.example/" })), /was not found for responseId/);
	assert.match(text(await get({ urlIndex: 7 })), /out of range/);
	assert.match(text(await get({})), /Specify url or urlIndex/);
	assert.match(text(await get({ urlIndex: 2 })), /Error retrieving URL/);
	assert.match(text(await get({ urlIndex: 0, findText: "needle" })), /# One/);
	assert.match(text(await get({ urlIndex: 0, findText: "   " })), /Unable to find .* in URL/);
	assert.match(text(await get({ urlIndex: 1, findText: "second" })), /# https:\/\/p.example\/2/);
	assert.match(text(await get({ urlIndex: 0, offset: -1 })), /Invalid offset/);
	assert.match(text(await get({ urlIndex: 0, limit: 5000 })), /Invalid limit/);
	assert.match(text(await get({ urlIndex: 0, offset: 99999 })), /out of range/);
	const middle = text(await get({ urlIndex: 0, offset: 100, limit: 50 }));
	assert.match(middle, /Showing chars 100-150 of/);
	assert.match(middle, /for the next slice/);
	assert.match(text(await get({ urlIndex: 1, offset: 2 })), /Showing chars 2-6 of 6\.$/);
	assert.match(text(await core.getSearchContent({ responseId: single })), /only page content/);
	assert.match(text(await core.getSearchContent({ responseId: single, findText: "page" })), /# https:\/\/s.example\//);
	assert.match(text(await core.getSearchContent({ responseId: weird })), /Invalid stored data/);
	await expect(get({ urlIndex: 0, findMode: "nope" })).rejects.toThrow(/findMode/);
});

test("get_search_content retrieves research artifacts", async () => {
	const mod = await load();
	const { core } = makeCore(mod);
	world.search = async () => ({
		answer: "a",
		results: [{ title: "T", url: "https://a.example/1", snippet: "snippet text" }],
		provider: "exa",
	});
	const checked = await core.sourceCheck({ claim: "snippet text" });
	const id = (checked.details as { responseId: string }).responseId;
	const get = async (params: object) => core.getSearchContent({ responseId: id, ...params } as never);
	assert.match(text(await get({ findText: "snippet" })), /Text matches/);
	assert.match(text(await get({ findText: "   " }).catch((err) => `threw ${err}`)), /at least one|threw/);
	assert.match(text(await get({ offset: -2 })), /Invalid offset/);
	assert.match(text(await get({ limit: 999999 })), /Invalid limit/);
	assert.match(text(await get({ offset: 9999999 })), /out of range/);
	assert.match(text(await get({ limit: 50 })), /Showing chars 0-\d+/);
	assert.match(text(await get({})), /"query"/);
	const storage = await import("../src/storage.ts");
	storage.deleteResult(id);
	storage.storeResult(id, { id, type: "research", timestamp: Date.now() } as never);
	assert.match(text(await get({})), /artifact .* was not found/);
	await expect(get({ findText: "x", findMode: "wrong" })).rejects.toThrow(/findMode/);
});

test("the standalone core adds MCP-specific rejections and error flags", async () => {
	const mod = await load();
	const standalone = mod.createStandaloneWebToolCore();
	assert.ok(standalone.enabledToolNames.includes("web_search"));
	assert.match(
		text(await standalone.webSearch({ query: "q", provider: "kimi" })),
		/Kimi search is not supported over MCP/,
	);
	assert.match(text(await standalone.sourceCheck({ claim: "c", provider: ["kimi"] as never })), /Kimi search/);
	assert.match(
		text(await standalone.webSearch({ query: "q", provider: "openai" })),
		/OpenAI search over MCP needs an API key/,
	);
	const invalid = await standalone
		.webSearch({ query: "q", provider: "definitely-not-a-provider" as never })
		.catch((err) => err);
	assert.ok(invalid instanceof Error || invalid.isError === true || /Unknown|provider/i.test(text(invalid)));
	assert.match(
		text(await standalone.fetchContent({ url: "https://a.example/", mode: "answer", prompt: "q" })),
		/not supported over MCP/,
	);
	const ok = await standalone.fetchContent({ url: "https://a.example/" });
	assert.equal(ok.isError, undefined);
	assert.match(text(await standalone.getSearchContent({ responseId: "missing" })), /No stored results/);
	world.search = async () => {
		throw new Error("provider failed");
	};
	assert.equal((await standalone.webSearch({ query: "q" })).isError, true);
	assert.equal((await standalone.sourceCheck({ claim: "c" })).isError, true);
	world.fetchAll = async (urls: string[]) => urls.map((url) => ({ url, title: "", content: "", error: "bad" }));
	assert.equal((await standalone.fetchContent({ url: "https://a.example/" })).isError, true);
	for (let i = 0; i < 55; i++) await standalone.fetchContent({ url: `https://a.example/${i}` });
});

test("the standalone core honors configured modes", async () => {
	const mod = await load({ fetch: { allowedModes: ["answer", "readable"], defaultMode: "answer" } });
	const standalone = mod.createStandaloneWebToolCore();
	assert.match(text(await standalone.fetchContent({ url: "https://a.example/" })), /fetch.defaultMode .* is "answer"/);
});

test("tool names and settings combine in every shape", async () => {
	assert.deepEqual((await loadNoConfig()).loadConfig(), {});
	const mod = await load();
	assert.equal(
		mod.isToolEnabled({ tools: { webSearch: { enabled: true } }, webSearch: { enabled: false } }, "webSearch"),
		true,
	);
	assert.equal(mod.isToolEnabled({ webSearch: { enabled: false } }, "sourceCheck"), false);
	assert.equal(mod.isToolEnabled({ webSearch: { enabled: false } }, "fetchContent"), true);
	const names = mod.DEFAULT_TOOL_NAMES;
	const settings = (enabled: Partial<Record<keyof typeof names, boolean>>) => ({
		toolNames: names,
		enabledTools: { webSearch: false, sourceCheck: false, fetchContent: false, getSearchContent: false, ...enabled },
		maxInlineContentChars: 1000,
		fetchModes: { defaultMode: "readable" as const, allowedModes: ["readable" as const] },
	});
	assert.equal(mod.storedContentSourceNames(settings({})), "stored content");
	assert.equal(mod.storedContentSourceNames(settings({ webSearch: true })), "web_search");
	assert.equal(
		mod.storedContentSourceNames(settings({ sourceCheck: true, fetchContent: true })),
		"source_check or fetch_content",
	);
	assert.equal(
		mod.storedContentSourceNames(settings({ webSearch: true, sourceCheck: true, fetchContent: true })),
		"web_search, source_check, or fetch_content",
	);
	assert.deepEqual(mod.registeredFetchToolNames(settings({})), {});
	assert.deepEqual(
		mod.registeredFetchToolNames(settings({ webSearch: true, fetchContent: true, getSearchContent: true })),
		{
			webSearch: "web_search",
			fetchContent: "fetch_content",
			getSearchContent: "get_search_content",
		},
	);
	assert.equal(mod.toCuratorProvider(["exa", "brave"] as never), "all");
	assert.equal(mod.toCuratorProvider("auto"), undefined);
	assert.equal(mod.toCuratorProvider("exa"), "exa");
	assert.equal(mod.getMaxInlineContentChars({ maxInlineContentChars: 5 }), 30_000);
});

test("odd inputs are rendered safely in error messages", async () => {
	const mod = await load();
	const { core } = makeCore(mod);
	const circular: Record<string, unknown> = {};
	circular.self = circular;
	assert.match(
		text(await core.getSearchContent({ responseId: circular } as never)),
		/No stored results for responseId \[object Object\]/,
	);
	assert.match(text(await core.getSearchContent({} as never)), /responseId undefined/);
	const { search } = await seed(mod);
	assert.match(
		text(await core.getSearchContent({ responseId: search, queryIndex: Number.NaN })),
		/Specify query|out of range/,
	);
	assert.match(text(await core.getSearchContent({ responseId: search, queryIndex: 99 })), /out of range/);
	const empty = await seedEmpty();
	assert.match(text(await core.getSearchContent({ responseId: empty.search, query: "x" })), /Available queries: none/);
	assert.match(
		text(await core.getSearchContent({ responseId: empty.search, queryIndex: 0 })),
		/Available queries: none/,
	);
	assert.match(text(await core.getSearchContent({ responseId: empty.search })), /Available queries: none/);
	assert.match(
		text(await core.getSearchContent({ responseId: empty.fetch, url: "x" })),
		/Available URLs:\n {4}none|none/,
	);
	assert.match(text(await core.getSearchContent({ responseId: empty.fetch, urlIndex: 0 })), /none/);
	assert.match(text(await core.getSearchContent({ responseId: empty.fetch })), /none/);
	assert.match(
		text(await core.getSearchContent({ responseId: search, url: "  ", queryIndex: 0 } as never)),
		/Results for/,
	);
});

async function seedEmpty() {
	const storage = await import("../src/storage.ts");
	const search = storage.generateId();
	storage.storeResult(search, { id: search, type: "search", timestamp: Date.now(), queries: [] });
	const fetch = storage.generateId();
	storage.storeResult(fetch, { id: fetch, type: "fetch", timestamp: Date.now(), urls: [] });
	return { search, fetch };
}

test("search presentation helpers cover empty and provider-labelled results", async () => {
	const mod = await load();
	const { core } = makeCore(mod);
	const empty = core.buildSearchReturn({
		queryList: ["q"],
		results: [{ query: "q", answer: "only an answer", results: [], error: null, provider: "exa" }],
		urls: [],
		includeContent: false,
	});
	assert.match(text(empty), /No sources returned/);
	const none = core.buildSearchReturn({
		queryList: ["q"],
		results: [{ query: "q", answer: "", results: [], error: null }],
		urls: [],
		includeContent: false,
	});
	assert.match(text(none), /No results found/);
	const curated = core.buildSearchReturn({
		queryList: ["q"],
		results: [{ query: "q", answer: "", results: [], error: null, provider: "exa" }],
		urls: [],
		includeContent: false,
		curated: true,
		curatedFrom: 1,
	});
	assert.deepEqual((curated.details as { curatedQueries: Array<{ answer: unknown }> }).curatedQueries[0].answer, null);
	const storage = await import("../src/storage.ts");
	const id = storage.generateId();
	storage.storeResult(id, {
		id,
		type: "search",
		timestamp: Date.now(),
		queries: [
			{
				query: "single",
				answer: "a",
				results: [{ title: "T", url: "https://s.example/", snippet: "" }],
				error: null,
				provider: "exa",
			},
			{ query: "none", answer: "", results: [], error: null },
		],
	});
	assert.match(text(await core.getSearchContent({ responseId: id, queryIndex: 0 })), /\*\*Provider:\*\* exa/);
	assert.doesNotMatch(text(await core.getSearchContent({ responseId: id, queryIndex: 1 })), /Provider/);
});

test("surrogate pairs are never split by pagination and slices honor the output ceiling", async () => {
	const mod = await load();
	const { core } = makeCore(mod, { max: 1000 });
	const storage = await import("../src/storage.ts");
	const id = storage.generateId();
	const content = "\u{1F600}".repeat(900);
	storage.storeResult(id, {
		id,
		type: "fetch",
		timestamp: Date.now(),
		urls: [{ url: "https://e.example/", title: "E", content, error: null }],
	});
	for (const limit of [1, 2, 3, 9, 500]) {
		const page = await core.getSearchContent({ responseId: id, urlIndex: 0, offset: 0, limit });
		assert.doesNotMatch(text(page), /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/, String(limit));
	}
	const search = storage.generateId();
	storage.storeResult(search, {
		id: search,
		type: "search",
		timestamp: Date.now(),
		queries: [{ query: "q", answer: "\u{1F600}".repeat(1500), results: [], error: null, provider: "exa" }],
	});
	const sliced = await core.getSearchContent({ responseId: search, queryIndex: 0, limit: 1000 });
	assert.ok(text(sliced).length <= 1000);
	const research = await core.sourceCheck({ claim: "x" });
	const rid = (research.details as { responseId: string }).responseId;
	assert.ok(text(await core.getSearchContent({ responseId: rid, limit: 1000, offset: 3 })).length <= 1000);
	const emptyFetch = storage.generateId();
	storage.storeResult(emptyFetch, {
		id: emptyFetch,
		type: "fetch",
		timestamp: Date.now(),
		urls: [{ url: "https://e.example/", title: "", content: "", error: null }],
	});
	assert.match(text(await core.getSearchContent({ responseId: emptyFetch, urlIndex: 0 })), /# https:\/\/e.example\//);
});

test("fetch_content shows empty pages and raw-mode conflicts", async () => {
	const mod = await load();
	const { core } = makeCore(mod);
	world.fetchAll = async (urls: string[]) => urls.map((url) => ({ url, title: "", content: "", error: null }));
	const empty = await core.fetchContent({ url: "https://a.example/" });
	assert.equal((empty.details as { totalChars: number }).totalChars, 0);
	for (const extra of [{ timestamp: "5" }, { frames: 2 }, { model: "m" }, { answerModel: "m" }, { forceClone: true }]) {
		assert.match(
			text(await core.fetchContent({ url: "https://a.example/", mode: "raw", ...extra } as never)),
			/mode raw cannot be combined|answerModel requires/,
		);
	}
	const withProfile = await load({ authFetch: { off: { hosts: ["a.example"], cache: "off" } } });
	const offCore = makeCore(withProfile).core;
	world.fetchAll = async (urls: string[]) => urls.map((url) => ({ url, title: "", content: "", error: "bad" }));
	const failed = await offCore.fetchContent({ url: "https://a.example/", auth: "off" });
	assert.equal((failed.details as { responseId?: string }).responseId, undefined);
	const restricted = mod.createWebToolCore({
		settings: {
			toolNames: mod.DEFAULT_TOOL_NAMES,
			enabledTools: { webSearch: false, sourceCheck: false, fetchContent: false, getSearchContent: false },
			maxInlineContentChars: 1000,
			fetchModes: { defaultMode: "readable", allowedModes: ["readable"] },
		},
		storeFetchedContent: () => undefined,
	});
	assert.match(text(await restricted.getSearchContent({ responseId: "none" })), /stored content/);
});

test("web_search keeps update callbacks quiet once the caller aborts", async () => {
	const mod = await load();
	const { core } = makeCore(mod);
	const controller = new AbortController();
	const updates: string[] = [];
	world.search = async () => {
		controller.abort();
		throw new Error("aborted");
	};
	await expect(
		core.webSearch({ query: "q" }, controller.signal, { onUpdate: (update) => updates.push(update.content[0].text) }),
	).rejects.toThrow();
	assert.ok(updates.every((line) => !line.startsWith("Completed")));
	world.search = async () => {
		throw new Error("provider failed");
	};
	const failed = await core.webSearch({ query: "q", provider: ["exa", "brave"] as never });
	assert.match(text(failed), /provider failed/);
	assert.equal((failed.structuredContent as { queries: Array<{ provider: unknown }> }).queries[0].provider, "all");
});

test("curated results without answers keep null answers", async () => {
	const mod = await load();
	const { core } = makeCore(mod);
	const result = core.buildSearchReturn({
		queryList: ["q", "r"],
		results: [
			{ query: "q", answer: "", results: [], error: null, provider: "exa" },
			{ query: "r", answer: "text", results: [], error: null, provider: "exa" },
		],
		urls: [],
		includeContent: false,
		curated: true,
		curatedFrom: 2,
	});
	assert.deepEqual(
		(result.details as { curatedQueries: Array<{ answer: unknown }> }).curatedQueries.map((entry) => entry.answer),
		[null, "text"],
	);
});

test("the standalone core only rejects what MCP cannot serve", async () => {
	const mod = await load(
		{ webSearch: { allowedProviders: ["exa"] }, openaiResponsesUrl: 5 },
		{ OPENAI_API_KEY: undefined },
	);
	const standalone = mod.createStandaloneWebToolCore();
	const outcome = await standalone.webSearch({ query: "q", provider: "brave" }).catch((err) => err);
	assert.ok(outcome instanceof Error || outcome.isError === true);
	const broken = (
		await load({ openaiResponsesUrl: "ftp://nope" }, { OPENAI_API_KEY: undefined })
	).createStandaloneWebToolCore();
	const openai = await broken.webSearch({ query: "q", provider: "openai" }).catch((err) => err);
	assert.doesNotMatch(openai instanceof Error ? openai.message : text(openai), /needs an API key/);
	const keyed = (await load({}, { OPENAI_API_KEY: "synthetic-openai-credential" })).createStandaloneWebToolCore();
	const result = await keyed.webSearch({ query: "q", provider: "openai" });
	assert.doesNotMatch(text(result), /needs an API key/);
});

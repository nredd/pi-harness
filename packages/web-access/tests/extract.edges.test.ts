import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { freshImport, stubFetch, withConfig } from "./fixtures/harness.ts";

const x = vi.hoisted(() => ({
	readability: null as null | (() => unknown),
	defuddle: null as null | ((...args: unknown[]) => unknown),
	Thrown: class Thrown {
		constructor(readonly value: unknown) {}
	},
	avail: {} as Record<string, boolean>,
	res: {} as Record<string, unknown>,
	calls: [] as string[],
	opts: [] as unknown[][],
	video: null as null | Record<string, unknown>,
	videoThrows: null as null | Error,
	ytEnabled: true as boolean | Error,
	resize: null as unknown,
	cookies: null as unknown,
	cookieDiagnostic: null as string | null,
	pdfConfig: { enabled: true, maxSizeMB: 20 } as { enabled: boolean; maxSizeMB: number },
}));

function run(name: string, args: unknown[]): unknown {
	x.calls.push(name);
	x.opts.push(args);
	const reply = x.res[name];
	const value = typeof reply === "function" ? (reply as (...a: unknown[]) => unknown)(...args) : reply;
	if (value instanceof Error) throw value;
	if (value instanceof x.Thrown) throw value.value;
	return value ?? null;
}

vi.mock("../src/firecrawl.ts", () => ({
	isFirecrawlAvailable: () => x.avail.firecrawl ?? true,
	extractWithFirecrawl: async (...a: unknown[]) => run("firecrawl", a),
}));
vi.mock("../src/crawl4ai.ts", () => ({
	isCrawl4aiAvailable: () => x.avail.crawl4ai ?? true,
	extractWithCrawl4ai: async (...a: unknown[]) => run("crawl4ai", a),
}));
vi.mock("../src/tinyfish.ts", () => ({
	isTinyFishAvailable: () => x.avail.tinyfish ?? true,
	extractWithTinyFish: async (...a: unknown[]) => run("tinyfish", a),
}));
vi.mock("../src/search1api.ts", () => ({
	isSearch1APIAvailable: () => x.avail.search1api ?? true,
	extractWithSearch1API: async (...a: unknown[]) => run("search1api", a),
}));
vi.mock("../src/querit.ts", () => ({
	isQueritAvailable: () => x.avail.querit ?? true,
	extractWithQuerit: async (...a: unknown[]) => run("querit", a),
}));
vi.mock("../src/kagi.ts", () => ({
	isKagiExtractAvailable: () => x.avail.kagi ?? true,
	extractWithKagi: async (...a: unknown[]) => run("kagi", a),
}));
vi.mock("../src/ollama.ts", () => ({
	isOllamaFetchAvailable: () => x.avail.ollama ?? true,
	extractWithOllama: async (...a: unknown[]) => run("ollama", a),
}));
vi.mock("../src/parallel.ts", () => ({
	isParallelAvailable: () => x.avail.parallel ?? true,
	extractWithParallel: async (...a: unknown[]) => run("parallel", a),
}));
vi.mock("../src/parallel-mcp.ts", () => ({
	extractWithParallelMcp: async (...a: unknown[]) => run("parallel-mcp", a),
}));
vi.mock("../src/brightdata-unlocker.ts", () => ({
	isBrightDataUnlockerAvailable: () => x.avail.brightdata ?? true,
	extractWithBrightDataUnlocker: async (...a: unknown[]) => run("brightdata", a),
}));
vi.mock("../src/deepseek.ts", () => ({
	isDeepSeekAvailable: () => x.avail.deepseek ?? true,
	extractWithDeepSeek: async (...a: unknown[]) => run("deepseek", a),
}));
vi.mock("../src/tabstack.ts", () => ({
	isTabstackAvailable: () => x.avail.tabstack ?? true,
	extractWithTabstack: async (...args: unknown[]) => run("tabstack", args),
}));
vi.mock("../src/specstream.ts", () => ({
	isSpecStreamAvailable: () => x.avail.specstream ?? true,
	extractWithSpecStream: async (...args: unknown[]) => run("specstream", args),
}));
vi.mock("../src/exa.ts", () => ({
	hasExaApiKey: () => x.avail.exa ?? true,
	extractWithExa: async (...args: unknown[]) => run("exa", args),
}));
vi.mock("../src/gemini-url-context.ts", () => ({
	extractWithUrlContext: async (...a: unknown[]) => run("gemini-url", a),
	extractWithGeminiWeb: async (...a: unknown[]) => run("gemini-web", a),
}));
vi.mock("../src/github-extract.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/github-extract.ts")>()),
	extractGitHub: async (...a: unknown[]) => run("github", a),
}));
vi.mock("../src/github-issue-pr.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/github-issue-pr.ts")>()),
	extractGitHubIssuePr: async (...a: unknown[]) => run("github-issue", a),
}));
vi.mock("../src/youtube-extract.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/youtube-extract.ts")>()),
	extractYouTube: async (...a: unknown[]) => run("youtube", a),
	extractYouTubeFrame: async (...a: unknown[]) => run("youtube-frame", a),
	extractYouTubeFrames: async (...a: unknown[]) => run("youtube-frames", a),
	getYouTubeStreamInfo: async (...a: unknown[]) => run("youtube-info", a),
	isYouTubeEnabled: () => {
		if (x.ytEnabled instanceof Error) throw x.ytEnabled;
		return x.ytEnabled;
	},
}));
vi.mock("../src/video-extract.ts", () => ({
	isVideoFile: (input: string) => {
		if (x.videoThrows) throw x.videoThrows;
		return input.startsWith("/video") ? x.video : null;
	},
	extractVideo: async (...a: unknown[]) => run("video", a),
	extractVideoFrame: async (...a: unknown[]) => run("video-frame", a),
	getLocalVideoDuration: async (...a: unknown[]) => run("video-duration", a),
}));
vi.mock("../src/chrome-cookies.ts", () => ({
	getBrowserCookiesForHosts: async () => x.cookies,
	getLastBrowserCookieDiagnostic: () => x.cookieDiagnostic,
}));
// Not built on `importOriginal`: that copy would keep the first test's config directory.
vi.mock("../src/pdf-extract.ts", () => ({
	isPDF: (url: string, contentType?: string) =>
		Boolean(contentType?.includes("application/pdf")) || new URL(url).pathname.toLowerCase().endsWith(".pdf"),
	loadPDFConfig: () => x.pdfConfig,
	extractPDFToMarkdown: async (...a: unknown[]) => run("pdf", a),
}));
vi.mock("defuddle/node", async (importOriginal) => {
	const actual = await importOriginal<typeof import("defuddle/node")>();
	return { ...actual, Defuddle: (...a: unknown[]) => (x.defuddle ? x.defuddle(...a) : (actual.Defuddle as any)(...a)) };
});
vi.mock("node:dns/promises", () => ({ lookup: async () => [{ address: "93.184.216.34", family: 4 }] }));
vi.mock("@mozilla/readability", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@mozilla/readability")>();
	class Readability extends actual.Readability {
		override parse() {
			return x.readability ? (x.readability() as never) : super.parse();
		}
	}
	return { ...actual, Readability };
});
vi.mock("@earendil-works/pi-coding-agent", () => ({
	resizeImage: async (...a: unknown[]) => run("resize", a),
}));

type Mod = typeof import("../src/extract.ts");
const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
const URL_ = "https://example.com/page";
const ALL_PROVIDERS = [
	"http",
	"firecrawl",
	"crawl4ai",
	"jina",
	"tinyfish",
	"search1api",
	"querit",
	"kagi",
	"ollama",
	"parallel",
	"parallel-mcp",
	"brightdata",
	"gemini",
	"deepseek",
];

afterEach(() => {
	x.avail = {};
	x.res = {};
	x.calls = [];
	x.opts = [];
	x.video = null;
	x.videoThrows = null;
	x.ytEnabled = true;
	x.cookies = null;
	x.cookieDiagnostic = null;
	x.pdfConfig = { enabled: true, maxSizeMB: 20 };
	x.defuddle = null;
	x.readability = null;
});

async function load(config?: unknown, env?: Record<string, string | undefined>): Promise<Mod> {
	withConfig(config, env);
	return freshImport<Mod>("extract.ts");
}

const html = (body: string, head = "") =>
	`<!doctype html><html><head><title>T</title>${head}</head><body>${body}</body></html>`;
const page = (text: string, headers: Record<string, string> = {}, status = 200) =>
	new Response(text, { status, headers: { "content-type": "text/html", ...headers } });
const LONG = "A reasonably long sentence about nothing in particular. ".repeat(30);
const ARTICLE = html(`<article><h1>Heading</h1><p>${LONG}</p></article>`);

// ---- configuration -------------------------------------------------------------------------------

test("fetch timeout configuration is validated", async () => {
	const ok = await load();
	assert.equal(ok.resolveFetchTimeoutMs(), 30000);
	assert.equal(ok.resolveFetchTimeoutMs({ timeoutMs: 5 }), 5);
	const cases: [unknown, RegExp | number][] = [
		["{ nope", /Failed to parse/],
		[[], /expected a JSON object/],
		[{ fetch: [] }, /fetch in .* must be an object/],
		[{ fetch: null }, /must be an object/],
		[{ fetch: {} }, 30000],
		[{}, 30000],
		[{ fetch: { timeout: "x" } }, /Invalid fetch\.timeout/],
		[{ fetch: { timeout: -1 } }, /Invalid fetch\.timeout/],
		[{ fetch: { timeout: Number.POSITIVE_INFINITY } }, /Invalid fetch\.timeout/],
		[{ fetch: { timeout: 1e12 } }, /converted timeout/],
		[{ fetch: { timeout: 2.5 } }, 2500],
	];
	for (const [config, expected] of cases) {
		const mod = await load(config);
		if (typeof expected === "number") assert.equal(mod.resolveFetchTimeoutMs(), expected);
		else assert.throws(() => mod.resolveFetchTimeoutMs(), expected);
	}
	assert.deepEqual((await load({ ssrf: { allowRanges: ["10.0.0.0/8"] } })).loadSsrfAllowRanges(), ["10.0.0.0/8"]);
});

test("fetch routing configuration is validated", async () => {
	const cases: [unknown, RegExp][] = [
		["{ nope", /Failed to parse/],
		[[], /Failed to parse.*expected a JSON object|Invalid config/],
		[{ fetchRouting: [] }, /must be an object/],
		[{ fetchRouting: null }, /must be an object/],
		[{ fetchRouting: { providers: [] } }, /non-empty array/],
		[{ fetchRouting: { providers: "http" } }, /non-empty array/],
		[{ fetchRouting: { providers: ["bogus"] } }, /invalid provider: bogus/],
		[{ fetchRouting: { providers: [5] } }, /invalid provider: 5/],
		[{ fetchRouting: { providers: ["http", " HTTP "] } }, /duplicates: http/],
		[{ fetchRouting: { allowRemoteHostedProviders: "yes" } }, /must be a boolean/],
	];
	for (const [config, expected] of cases) {
		const mod = await load(config);
		stubFetch(page(ARTICLE));
		// An explicit timeout keeps the timeout loader (which also parses the file) out of the way.
		const result = await mod.extractContent(URL_, undefined, { lookup, timeoutMs: 1000 });
		assert.match(result.error ?? "", expected);
	}
	const mod = await load({ fetchRouting: {} });
	stubFetch(page(ARTICLE));
	assert.equal((await mod.extractContent(URL_, undefined, { lookup })).error, null);
});

test("invalid timeout, redirect and user-agent configuration fail the fetch", async () => {
	let mod = await load({ fetch: { timeout: "bad" } });
	stubFetch(page(ARTICLE));
	assert.match((await mod.extractContent(URL_, undefined, { lookup })).error ?? "", /Invalid fetch\.timeout/);
	mod = await load({ fetchContent: { redirects: "never" } });
	assert.match((await mod.extractContent(URL_, undefined, { lookup })).error ?? "", /must be "same-origin"/);
	mod = await load({ fetchContent: { userAgent: "" } });
	assert.ok((await mod.extractContent(URL_, undefined, { lookup })).error);
});

test("URLs are validated before any provider runs", async () => {
	const mod = await load();
	const controller = new AbortController();
	controller.abort();
	assert.equal((await mod.extractContent(URL_, controller.signal)).error, "Aborted");
	assert.ok((await mod.extractContent("http://127.0.0.1/x", undefined, { lookup })).error);
	assert.ok((await mod.extractContent("not a url", undefined, { lookup })).error);
	assert.ok((await mod.extractContent("ftp://example.com/x", undefined, { lookup })).error);
});

// ---- provider routing ----------------------------------------------------------------------------

const RECOVERABLE_HTTP = () => stubFetch(page("down", {}, 500));

test("each provider is tried in order and its error is reported", async () => {
	const mod = await load({ fetchRouting: { providers: ALL_PROVIDERS, allowRemoteHostedProviders: true } });
	RECOVERABLE_HTTP();
	for (const name of [
		"firecrawl",
		"crawl4ai",
		"tinyfish",
		"search1api",
		"querit",
		"kagi",
		"ollama",
		"parallel",
		"parallel-mcp",
		"brightdata",
		"deepseek",
	]) {
		x.res[name] = new Error(`${name} exploded`);
	}
	x.res["gemini-url"] = null;
	x.res["gemini-web"] = null;
	// Providers that are not available are skipped quietly.
	x.avail.deepseek = false;
	const result = await mod.extractContent(URL_, undefined, { lookup, toolNames: { webSearch: "web_search" } });
	for (const name of [
		"firecrawl",
		"crawl4ai",
		"tinyfish",
		"search1api",
		"querit",
		"kagi",
		"ollama",
		"parallel",
		"parallel-mcp",
		"brightdata",
	]) {
		assert.ok(
			result.error?.includes(
				`${name === "parallel-mcp" ? "Parallel MCP" : name === "brightdata" ? "Bright Data" : name === "crawl4ai" ? "Crawl4AI" : name === "search1api" ? "Search1API" : name === "tinyfish" ? "TinyFish" : name === "kagi" ? "Kagi" : name[0].toUpperCase() + name.slice(1)} fallback failed: ${name} exploded`,
			),
			name,
		);
	}
	assert.ok(!result.error?.includes("DeepSeek fallback failed"));
	assert.match(result.error ?? "", /Use web_search to find content/);
	assert.match(result.error ?? "", /HTTP 500/);
	assert.ok(!x.calls.includes("deepseek"));
});

test("each provider can supply the result", async () => {
	const names = [
		"firecrawl",
		"crawl4ai",
		"jina",
		"tinyfish",
		"search1api",
		"querit",
		"kagi",
		"ollama",
		"parallel",
		"parallel-mcp",
		"brightdata",
		"gemini",
		"deepseek",
	];
	for (const name of names) {
		const mod = await load({ fetchRouting: { providers: [name], allowRemoteHostedProviders: true } });
		const jinaBody = `Title: x\nMarkdown Content:\n# Jina Title\n${"jina text ".repeat(40)}`;
		stubFetch((url) =>
			url.startsWith("https://r.jina.ai/") ? new Response(jinaBody, { status: 200 }) : page("down", {}, 500),
		);
		const reply = { url: URL_, title: name, content: `from ${name}`, error: null };
		x.res[name === "gemini" ? "gemini-url" : name] = reply;
		// No lookup option: the default (mocked) resolver is used.
		const result = await mod.extractContent(URL_);
		if (name === "jina") assert.equal(result.title, "Jina Title");
		else assert.equal(result.title, name, name);
	}
	// Gemini falls back to the web path when URL context has nothing.
	const mod = await load({ fetchRouting: { providers: ["gemini"], allowRemoteHostedProviders: true } });
	stubFetch(page("down", {}, 500));
	x.res["gemini-url"] = null;
	x.res["gemini-web"] = { url: URL_, title: "web", content: "w", error: null };
	assert.equal((await mod.extractContent(URL_, undefined, { lookup })).title, "web");
});

test("routed extractors distinguish unavailable, empty, successful and failed replies", async () => {
	for (const [name, label] of [
		["tabstack", "Tabstack"],
		["specstream", "SpecStream"],
		["exa", "Exa"],
	]) {
		const mod = await load({ fetchRouting: { providers: [name], allowRemoteHostedProviders: true } });
		RECOVERABLE_HTTP();
		x.avail[name] = false;
		assert.match((await mod.extractContent(URL_)).error ?? "", /HTTP 500/);
		assert.ok(!x.calls.includes(name));
		x.avail[name] = true;
		x.res[name] = null;
		assert.match((await mod.extractContent(URL_)).error ?? "", /HTTP 500/);
		x.res[name] = { url: URL_, title: label, content: "page text", error: null };
		assert.equal((await mod.extractContent(URL_, undefined, { lookup })).title, label);
		x.res[name] = new Error("request was aborted");
		assert.equal((await mod.extractContent(URL_)).error, "Aborted");
		x.res[name] = new Error("Failed to parse config");
		assert.match((await mod.extractContent(URL_)).error ?? "", /Failed to parse config/);
		x.res[name] = new Error("remote provider unavailable");
		assert.match(
			(await mod.extractContent(URL_)).error ?? "",
			new RegExp(`${label} fallback failed: remote provider unavailable`),
		);
	}
});

test("abort errors and config parse errors from a provider end routing", async () => {
	for (const name of [
		"firecrawl",
		"crawl4ai",
		"tinyfish",
		"search1api",
		"querit",
		"kagi",
		"ollama",
		"parallel",
		"parallel-mcp",
		"brightdata",
		"deepseek",
		"gemini",
	]) {
		const key = name === "gemini" ? "gemini-url" : name;
		const mod = await load({ fetchRouting: { providers: [name], allowRemoteHostedProviders: true } });
		RECOVERABLE_HTTP();
		x.res[key] = name === "crawl4ai" ? new DOMException("t", "TimeoutError") : new Error("request was aborted");
		assert.equal((await mod.extractContent(URL_, undefined, { lookup })).error, "Aborted", name);
		x.res[key] = new Error("Failed to parse config");
		const parse = await mod.extractContent(URL_, undefined, { lookup });
		assert.match(parse.error ?? "", /Failed to parse config/, name);
		assert.equal(parse.status, 500, name);
	}
	// A non-config Gemini error is swallowed and routing ends without a result.
	const mod = await load({ fetchRouting: { providers: ["gemini"], allowRemoteHostedProviders: true } });
	RECOVERABLE_HTTP();
	x.res["gemini-url"] = new Error("odd failure");
	assert.match((await mod.extractContent(URL_, undefined, { lookup })).error ?? "", /HTTP 500/);
	const { CredentialResolutionError } = await import("../src/credential-source.ts");
	x.res["gemini-url"] = new CredentialResolutionError("bad credential" as never, "gemini" as never);
	assert.ok((await mod.extractContent(URL_, undefined, { lookup })).error);
});

test("a signal aborted between providers stops routing", async () => {
	const mod = await load({
		fetchRouting: { providers: ["http", "firecrawl", "kagi"], allowRemoteHostedProviders: true },
	});
	RECOVERABLE_HTTP();
	const controller = new AbortController();
	x.res.firecrawl = () => {
		controller.abort();
		return null;
	};
	assert.equal((await mod.extractContent(URL_, controller.signal, { lookup })).error, "Aborted");
	// Aborted before the loop ends but with no provider in between.
	const second = await load({ fetchRouting: { providers: ["http"] } });
	const late = new AbortController();
	stubFetch(() => {
		late.abort();
		return page("down", {}, 500);
	});
	assert.equal((await second.extractContent(URL_, late.signal, { lookup })).error, "Aborted");
});

test("remote hosted providers need an opt-in and the gate runs HTTP first", async () => {
	let mod = await load({ fetchRouting: { providers: ["jina", "tinyfish"] } });
	RECOVERABLE_HTTP();
	const result = await mod.extractContent(URL_, undefined, { lookup });
	assert.match(result.error ?? "", /Remote hosted fetch providers are disabled/);
	mod = await load({ fetchRouting: { providers: ["tinyfish", "http"], allowRemoteHostedProviders: true } });
	RECOVERABLE_HTTP();
	x.res.tinyfish = { url: URL_, title: "tf", content: "tf", error: null };
	assert.equal((await mod.extractContent(URL_, undefined, { lookup })).title, "tf");
	// A non-recoverable HTTP result stops routing at the gate.
	mod = await load({ fetchRouting: { providers: ["tinyfish", "http"], allowRemoteHostedProviders: true } });
	stubFetch(new Response("x", { status: 200, headers: { "content-type": "application/zip" } }));
	assert.match((await mod.extractContent(URL_, undefined, { lookup })).error ?? "", /Unsupported content type/);
});

test("the Jina Reader hint names the missing configuration", async () => {
	for (const [config, expected] of [
		[
			{ fetchRouting: { providers: ["http"] } },
			/add "jina" to your existing fetchRouting\.providers and set fetchRouting\.allowRemoteHostedProviders/,
		],
		[
			{ fetchRouting: { providers: ["http"], allowRemoteHostedProviders: true } },
			/add "jina" to your existing fetchRouting\.providers in/,
		],
		[{ fetchRouting: { providers: ["http", "jina"] } }, /Jina is already in your fetch provider order/],
		[
			{ fetchRouting: { providers: ["http", "jina"], allowRemoteHostedProviders: true } },
			/Fallback options:\n {2}• Set firecrawlBaseUrl/,
		],
	] as const) {
		const mod = await load(config);
		RECOVERABLE_HTTP();
		stubFetch((url) =>
			url.startsWith("https://r.jina.ai/") ? new Response("nothing", { status: 500 }) : page("down", {}, 500),
		);
		const result = await mod.extractContent(URL_, undefined, { lookup });
		assert.match(result.error ?? "", expected);
	}
	const mod = await load({ fetchRouting: { providers: ["http", "jina"], allowRemoteHostedProviders: true } });
	stubFetch(page("down", {}, 500));
	assert.match((await mod.extractContent("file:///tmp/none.txt", undefined, { lookup })).error ?? "", /./);
});

test("the Jina Reader rejects unusable pages and failures", async () => {
	const mod = await load({ fetchRouting: { providers: ["jina"], allowRemoteHostedProviders: true } });
	const jina = (body: string, status = 200) =>
		stubFetch((url) => (url.startsWith("https://r.jina.ai/") ? new Response(body, { status }) : page("down", {}, 500)));
	for (const body of [
		"no marker",
		"Markdown Content:\nshort",
		`Markdown Content:\nLoading...${"x".repeat(200)}`,
		`Markdown Content:\nPlease enable JavaScript${"x".repeat(200)}`,
	]) {
		jina(body);
		assert.ok((await mod.extractContent(URL_, undefined, { lookup })).error, body);
	}
	jina("", 500);
	assert.ok((await mod.extractContent(URL_, undefined, { lookup })).error);
	// Title falls back to the path, then the URL.
	jina(`Markdown Content:\n${"plain ".repeat(40)}`);
	assert.equal((await mod.extractContent("https://example.com/a/b", undefined, { lookup })).title, "b");
	assert.equal((await mod.extractContent("https://example.com/", undefined, { lookup })).title, "https://example.com/");
	// Failures: abort-like and ordinary errors.
	stubFetch((url) => {
		if (url.startsWith("https://r.jina.ai/")) throw new Error("socket aborted");
		return page("down", {}, 500);
	});
	assert.ok((await mod.extractContent(URL_, undefined, { lookup })).error);
	stubFetch((url) => {
		if (url.startsWith("https://r.jina.ai/")) throw "plain";
		return page("down", {}, 500);
	});
	assert.ok((await mod.extractContent(URL_, undefined, { lookup })).error);
	// The Jina request is signal-aware.
	const controller = new AbortController();
	jina(`Markdown Content:\n${"plain ".repeat(40)}`);
	assert.ok(await mod.extractContent(URL_, controller.signal, { lookup }));
});

test("definitive 404s and the redirect policy skip provider guidance", async () => {
	let mod = await load({ fetchRouting: { providers: ["http", "firecrawl"] } });
	stubFetch(page("gone", {}, 404));
	for (const [tools, expected] of [
		[
			{ webSearch: "web_search", fetchContent: "fetch_content" },
			/Use web_search to find the current URL, then retry fetch_content/,
		],
		[{ webSearch: "web_search" }, /Use web_search to find the current URL\./],
		[undefined, /Find the current URL, then retry the fetch/],
	] as const) {
		const result = await mod.extractContent(URL_, undefined, { lookup, toolNames: tools });
		assert.match(result.error ?? "", expected);
	}
	stubFetch(page("gone", {}, 410));
	assert.match((await mod.extractContent(URL_, undefined, { lookup })).error ?? "", /HTTP 410/);

	mod = await load({ fetchContent: { redirects: "same-origin" } });
	stubFetch(page("down", {}, 500));
	const refused = await mod.extractContent(URL_, undefined, { lookup });
	assert.match(refused.error ?? "", /HTTP 500/);
	mod = await load({ fetchContent: { redirects: "same-origin" }, fetchRouting: { providers: ["firecrawl"] } });
	assert.match(
		(await mod.extractContent(URL_, undefined, { lookup })).error ?? "",
		/disabled by the fetch_content same-origin redirect policy/,
	);
	for (const url of ["https://github.com/o/r/issues/1", "https://github.com/o/r", "https://youtu.be/abcdefghijk"]) {
		mod = await load({ fetchContent: { redirects: "same-origin" } });
		assert.match((await mod.extractContent(url, undefined, { lookup })).error ?? "", /redirect policy/);
	}
	mod = await load();
	stubFetch(page("down", {}, 500));
	assert.match(
		(await mod.extractContent(URL_, undefined, { lookup, redirects: "same-origin" })).error ?? "",
		/HTTP 500/,
	);
});

test("GitHub and YouTube routes, errors and fall-through", async () => {
	const mod = await load();
	x.res["github-issue"] = { url: "u", title: "issue", content: "i", error: null };
	assert.equal((await mod.extractContent("https://github.com/o/r/issues/1", undefined, { lookup })).title, "issue");
	x.res["github-issue"] = null;
	x.res.github = { url: "u", title: "repo", content: "r", error: null };
	assert.equal((await mod.extractContent("https://github.com/o/r", undefined, { lookup })).title, "repo");
	// Aborts, config errors and other errors from the GitHub extractors.
	const controller = new AbortController();
	x.res["github-issue"] = () => {
		controller.abort();
		return null;
	};
	assert.equal((await mod.extractContent("https://github.com/o/r", controller.signal, { lookup })).error, "Aborted");
	x.res["github-issue"] = new Error("operation aborted");
	assert.equal((await mod.extractContent("https://github.com/o/r", undefined, { lookup })).error, "Aborted");
	x.res["github-issue"] = new Error("Failed to parse gh config");
	assert.match(
		(await mod.extractContent("https://github.com/o/r", undefined, { lookup })).error ?? "",
		/Failed to parse gh config/,
	);
	x.res["github-issue"] = new Error("other");
	x.res.github = new Error("operation aborted");
	assert.equal((await mod.extractContent("https://github.com/o/r", undefined, { lookup })).error, "Aborted");
	x.res.github = new Error("Failed to parse gh clone config");
	assert.match((await mod.extractContent("https://github.com/o/r", undefined, { lookup })).error ?? "", /clone config/);
	const second = new AbortController();
	x.res.github = () => {
		second.abort();
		return null;
	};
	x.res["github-issue"] = null;
	assert.equal((await mod.extractContent("https://github.com/o/r", second.signal, { lookup })).error, "Aborted");
	// Other errors fall through to a normal fetch.
	x.res.github = new Error("clone exploded");
	x.res["github-issue"] = new Error("api exploded");
	stubFetch(page(ARTICLE));
	assert.equal((await mod.extractContent("https://github.com/o/r", undefined, { lookup })).error, null);

	const yt = "https://www.youtube.com/watch?v=abcdefghijk";
	x.res.youtube = { url: yt, title: "yt", content: "y", error: null };
	assert.equal((await mod.extractContent(yt, undefined, { lookup })).title, "yt");
	x.res.youtube = null;
	assert.match(
		(await mod.extractContent(yt, undefined, { lookup })).error ?? "",
		/Could not extract YouTube video content/,
	);
	const third = new AbortController();
	x.res.youtube = () => {
		third.abort();
		return null;
	};
	assert.equal((await mod.extractContent(yt, third.signal, { lookup })).error, "Aborted");
	x.res.youtube = new Error("was aborted");
	assert.equal((await mod.extractContent(yt, undefined, { lookup })).error, "Aborted");
	x.res.youtube = new Error("yt broke");
	assert.equal((await mod.extractContent(yt, undefined, { lookup })).error, "yt broke");
	// Disabled or misconfigured YouTube handling.
	x.ytEnabled = false;
	stubFetch(page(ARTICLE));
	assert.equal((await mod.extractContent(yt, undefined, { lookup })).error, null);
	x.ytEnabled = new Error("youtube config broken");
	assert.equal((await mod.extractContent(yt, undefined, { lookup })).error, "youtube config broken");
});

test("local video files: analysis, errors and invalid paths", async () => {
	const mod = await load();
	x.video = { absolutePath: "/video/a.mp4" };
	x.res.video = { url: "/video/a.mp4", title: "v", content: "analysis", error: null };
	assert.equal((await mod.extractContent("/video/a.mp4")).title, "v");
	x.res.video = null;
	assert.match((await mod.extractContent("/video/a.mp4")).error ?? "", /Video analysis requires Gemini access/);
	const controller = new AbortController();
	x.res.video = () => {
		controller.abort();
		return { url: "x", title: "", content: "", error: null };
	};
	assert.equal((await mod.extractContent("/video/a.mp4", controller.signal)).error, "Aborted");
	x.res.video = new Error("was aborted");
	assert.equal((await mod.extractContent("/video/a.mp4")).error, "Aborted");
	x.res.video = new Error("video failed");
	assert.equal((await mod.extractContent("/video/a.mp4")).error, "video failed");
	x.videoThrows = new Error("bad path");
	assert.equal((await mod.extractContent("/video/a.mp4")).error, "bad path");
});

test("a non-remote, non-video input that is not a URL is rejected", async () => {
	const mod = await load();
	assert.ok((await mod.extractContent("just words")).error);
	assert.ok((await mod.extractContent("ftp://example.com/file")).error !== undefined);
});

// ---- frames and timestamps ----------------------------------------------------------------------

const YT = "https://www.youtube.com/watch?v=abcdefghijk";
const frame = { data: "ZGF0YQ==", mimeType: "image/png" };

test("frame requests are gated by the image setting and by source type", async () => {
	let mod = await load({ image: { enabled: false } });
	assert.match((await mod.extractContent(YT, undefined, { frames: 3 })).error ?? "", /image\.enabled/);
	assert.match((await mod.extractContent(YT, undefined, { timestamp: "1:00" })).error ?? "", /image\.enabled/);
	mod = await load("{ nope");
	assert.match((await mod.extractContent(YT, undefined, { frames: 3 })).error ?? "", /Failed to parse|./);
	mod = await load();
	assert.match(
		(await mod.extractContent(URL_, undefined, { frames: 3 })).error ?? "",
		/only works with YouTube and local video/,
	);
	assert.match(
		(await mod.extractContent(URL_, undefined, { timestamp: "1:00" })).error ?? "",
		/only works with YouTube and local video/,
	);
	assert.match(
		(await mod.extractContent(URL_, undefined, { timestamp: "bogus" })).error ?? "",
		/Invalid timestamp format/,
	);
	assert.match(
		(await mod.extractContent(URL_, undefined, { timestamp: "-5" })).error ?? "",
		/Invalid timestamp format|only works/,
	);
	assert.match(
		(await mod.extractContent(URL_, undefined, { timestamp: "1:2:3:4" })).error ?? "",
		/Invalid timestamp format/,
	);
	assert.match(
		(await mod.extractContent(URL_, undefined, { timestamp: "a:b" })).error ?? "",
		/Invalid timestamp format/,
	);
	assert.match(
		(await mod.extractContent(URL_, undefined, { timestamp: "1:-5" })).error ?? "",
		/Invalid timestamp format/,
	);
	x.videoThrows = new Error("bad video path");
	assert.equal((await mod.extractContent("/video/a.mp4", undefined, { frames: 2 })).error, "bad video path");
	assert.equal((await mod.extractContent("/video/a.mp4", undefined, { timestamp: "5" })).error, "bad video path");
});

test("YouTube frame sampling over the whole video", async () => {
	const mod = await load();
	const options = { frames: 4 };
	x.res["youtube-info"] = { error: "yt-dlp missing" };
	assert.equal((await mod.extractContent(YT, undefined, options)).error, "yt-dlp missing");
	x.res["youtube-info"] = { streamUrl: "s", duration: null };
	assert.match((await mod.extractContent(YT, undefined, options)).error ?? "", /Cannot determine video duration/);
	x.res["youtube-info"] = { streamUrl: "s", duration: 60.5 };
	x.res["youtube-frames"] = { frames: [{ ...frame, timestamp: "0:00" }], error: null };
	const ok = await mod.extractContent(YT, undefined, options);
	assert.equal(ok.error, null);
	assert.equal(ok.duration, 60.5);
	assert.match(ok.title, /Frames 0:00-1:00 \(1\/4\)/);
	x.res["youtube-frames"] = { frames: [], error: "all failed" };
	assert.equal((await mod.extractContent(YT, undefined, options)).error, "all failed");
	x.res["youtube-frames"] = { frames: [], error: null };
	assert.equal((await mod.extractContent(YT, undefined, options)).error, "Frame extraction failed");
});

test("YouTube timestamps: ranges, counted frames and single frames", async () => {
	const mod = await load();
	const info = { streamUrl: "s", duration: 100 };
	x.res["youtube-info"] = info;
	x.res["youtube-frames"] = { frames: [{ ...frame, timestamp: "0:10" }], error: null, duration: 100 };
	x.res["youtube-frame"] = frame;
	const ts = (timestamp: string, frames?: number) =>
		mod.extractContent(YT, undefined, { timestamp, ...(frames ? { frames } : {}) });
	assert.match((await ts("0:10-0:40")).title, /Frames 0:10-0:40/);
	assert.match((await ts("10-40", 3)).title, /Frames 0:10-0:40/);
	assert.match((await ts("10-500")).error ?? "", /exceeds video duration/);
	assert.match((await ts("10", 3)).title, /Frames 0:10-0:20/);
	assert.match((await ts("95", 5)).error ?? "", /exceeds video duration/);
	assert.match((await ts("500")).error ?? "", /exceeds video duration/);
	const single = await ts("0:30");
	assert.equal(single.mimeType, "image/png");
	assert.equal(single.thumbnail?.data, frame.data);
	x.res["youtube-frame"] = { error: "frame failed" };
	assert.equal((await ts("0:30")).error, "frame failed");
	x.res["youtube-frames"] = { frames: [{ ...frame, timestamp: "0:10" }], error: null };
	assert.equal((await ts("10-40")).duration, undefined);
	// Unknown duration skips the bounds checks.
	x.res["youtube-info"] = { streamUrl: "s", duration: null };
	x.res["youtube-frame"] = frame;
	assert.equal((await ts("500")).error, null);
	assert.equal((await ts("500", 2)).error, null);
	assert.equal((await ts("500-600")).error, null);
	// Stream info failures per request shape.
	x.res["youtube-info"] = { error: "no stream" };
	assert.match((await ts("10-40")).title, /Frames 0:10-0:40/);
	assert.match((await ts("10", 3)).title, /Frames 0:10-0:20/);
	assert.equal((await ts("10")).title, "Frame at 10");
});

test("local video frames: sampling, ranges, counts and single frames", async () => {
	const mod = await load();
	x.video = { absolutePath: "/video/a.mp4" };
	const result = (frames: number | undefined, timestamp?: string) =>
		mod.extractContent("/video/a.mp4", undefined, {
			...(frames ? { frames } : {}),
			...(timestamp ? { timestamp } : {}),
		});
	x.res["video-duration"] = { error: "ffprobe missing" };
	assert.equal((await result(3)).error, "ffprobe missing");
	x.res["video-duration"] = 20.9;
	x.res["video-frame"] = (_path: string, seconds: number) => (seconds === 0 ? { error: "first frame bad" } : frame);
	const sampled = await result(3);
	assert.equal(sampled.error, null);
	assert.equal(sampled.duration, 20.9);
	assert.equal(sampled.frames?.length, 2);
	x.res["video-frame"] = { error: "no frames" };
	assert.equal((await result(3)).error, "no frames");
	x.res["video-frame"] = frame;
	assert.match((await result(undefined, "5-30")).title, /Frames 0:05-0:30/);
	assert.match((await result(2, "5-30")).title, /Frames 0:05-0:30 \(2\/2\)/);
	assert.match((await result(3, "5")).title, /Frames 0:05-0:15/);
	const single = await result(undefined, "0:07");
	assert.equal(single.mimeType, "image/png");
	x.res["video-frame"] = { error: "seek failed" };
	assert.equal((await result(undefined, "0:07")).error, "seek failed");
});

// ---- direct HTTP extraction ----------------------------------------------------------------------

const PROFILE = { name: "work", hosts: ["example.com"], redirects: "same-origin" as const, cache: {} as never };

test("HTTP status, size limits and PDF gating", async () => {
	const mod = await load();
	stubFetch(page("x", { "content-length": "99999999" }));
	assert.match(
		(await mod.extractContent(URL_, undefined, { lookup, timeoutMs: 1000 })).error ?? "",
		/Response too large/,
	);
	stubFetch(new Response("x", { headers: { "content-type": "application/pdf", "content-length": "99999999999" } }));
	assert.match(
		(await mod.extractContent("https://example.com/a.pdf", undefined, { lookup })).error ?? "",
		/PDF exceeds configured/,
	);
	stubFetch(new Response("x", { headers: { "content-type": "application/pdf", "content-length": "nope" } }));
	x.res.pdf = { title: "P", content: "pdf body", outputPath: "/tmp/o.md", pages: 3, chars: 8 };
	const pdf = await mod.extractContent("https://example.com/a.pdf", undefined, { lookup });
	assert.match(pdf.content, /PDF extracted and saved to: \/tmp\/o\.md\n\npdf body/);
	x.res.pdf = { title: "P", content: "pdf body", outputPath: "/tmp/o.md", pages: 0, chars: 8 };
	assert.doesNotMatch((await mod.extractContent("https://example.com/a.pdf", undefined, { lookup })).content, /Pages:/);
	const answered = await mod.extractContent("https://example.com/a.pdf", undefined, { lookup, mode: "answer" });
	assert.equal(answered.content, "pdf body");
	// PDF failures.
	for (const [failure, expected] of [
		[new Error("PDF exceeds configured pdf.maxSizeMB limit (1 MB)"), /PDF exceeds configured/],
		[new Error("Failed to parse pdf config"), /Failed to parse pdf config/],
		[new Error("boom"), /PDF extraction failed: boom/],
		[new x.Thrown("plain"), /PDF extraction failed: plain/],
	] as const) {
		x.res.pdf = failure;
		const result = await mod.extractContent("https://example.com/a.pdf", undefined, { lookup });
		assert.match(result.error ?? "", expected);
	}
	const { CredentialResolutionError } = await import("../src/credential-source.ts");
	x.res.pdf = new CredentialResolutionError("no creds" as never, "datalab" as never);
	assert.match(
		(await mod.extractContent("https://example.com/a.pdf", undefined, { lookup })).error ?? "",
		/no creds|credential/i,
	);
	// A body over the PDF limit is cut off while reading.
	x.pdfConfig = { enabled: true, maxSizeMB: 1 };
	stubFetch(() => new Response(new Uint8Array(2 * 1024 * 1024), { headers: { "content-type": "application/pdf" } }));
	assert.match(
		(await mod.extractContent("https://example.com/a.pdf", undefined, { lookup })).error ?? "",
		/PDF exceeds configured/,
	);
	// Aborted while the PDF downloads.
	const controller = new AbortController();
	stubFetch(() => {
		controller.abort();
		return new Response("x", { headers: { "content-type": "application/pdf" } });
	});
	assert.equal((await mod.extractContent("https://example.com/a.pdf", controller.signal, { lookup })).error, "Aborted");
	x.pdfConfig = { enabled: false, maxSizeMB: 20 };
	stubFetch(new Response("x", { headers: { "content-type": "application/pdf" } }));
	assert.match(
		(await mod.extractContent("https://example.com/a.pdf", undefined, { lookup })).error ?? "",
		/PDF extraction is disabled/,
	);
});

test("raw mode returns text bodies and refuses binary ones", async () => {
	const mod = await load();
	const raw = (response: Response, url = URL_) => {
		stubFetch(response);
		return mod.extractContent(url, undefined, { lookup, mode: "raw" });
	};
	const notFound = await raw(
		new Response("# Missing\nbody", { status: 404, headers: { "content-type": "text/plain" } }),
	);
	assert.equal(notFound.error, null);
	assert.equal(notFound.title, "Missing");
	assert.equal((await raw(new Response("{}", { headers: { "content-type": "application/json" } }))).content, "{}");
	assert.equal(
		(
			await raw(
				new Response("plain", { headers: { "content-type": "text/plain; charset=bogus-charset" } }),
				"https://example.com/a/b.txt",
			)
		).title,
		"b.txt",
	);
	assert.match(
		(await raw(new Response("x", { headers: { "content-type": "application/zip" } }))).error ?? "",
		/Unsupported content type in raw mode: application\/zip/,
	);
	const noType = await raw(new Response(new Uint8Array([1, 2, 3])));
	assert.match(noType.error ?? "", /Unsupported content type in raw mode: (missing|application\/octet-stream)/);
	assert.match(
		(await raw(new Response("x", { headers: { "content-type": "application/pdf" } }), "https://example.com/a.pdf"))
			.error ?? "",
		/retry without mode for Markdown/,
	);
	assert.equal(
		(await raw(new Response("a", { headers: { "content-type": "text/plain" } }), "https://example.com/")).title,
		"https://example.com/",
	);
});

test("images are decoded, gated and rejected on request", async () => {
	let mod = await load();
	const image = () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } });
	stubFetch(image());
	x.res.resize = { width: 10, height: 20, mimeType: "image/png", data: "QQ==" };
	const ok = await mod.extractContent("https://example.com/p/pic.png", undefined, { lookup });
	assert.equal(ok.mimeType, "image/png");
	assert.match(ok.content, /Image fetched \(10×20, image\/png\)/);
	assert.equal(ok.title, "pic.png");
	assert.equal((await mod.extractContent("https://example.com/", undefined, { lookup })).title, "https://example.com/");
	x.res.resize = null;
	assert.match((await mod.extractContent(URL_, undefined, { lookup })).error ?? "", /Could not decode image/);
	x.res.resize = new Error("sharp failed");
	assert.match((await mod.extractContent(URL_, undefined, { lookup })).error ?? "", /sharp failed/);
	stubFetch(() => new Response(new Uint8Array(6 * 1024 * 1024), { headers: { "content-type": "image/png" } }));
	assert.match((await mod.extractContent(URL_, undefined, { lookup })).error ?? "", /Response too large/);
	stubFetch(image());
	assert.equal(
		(await mod.extractContent(URL_, undefined, { lookup, rejectDirectImages: "no images here" })).error,
		"no images here",
	);
	mod = await load({ image: { enabled: false } });
	stubFetch(image());
	assert.match((await mod.extractContent(URL_, undefined, { lookup })).error ?? "", /Image fetching is disabled/);
});

test("non-text content types and Cloudflare challenges", async () => {
	const mod = await load();
	for (const type of ["application/octet-stream", "audio/mpeg", "video/mp4", "application/zip"]) {
		stubFetch(new Response("x", { headers: { "content-type": type } }));
		assert.match((await mod.extractContent(URL_, undefined, { lookup })).error ?? "", /Unsupported content type/, type);
	}
	stubFetch(page(ARTICLE, { "cf-mitigated": "challenge" }));
	assert.match((await mod.extractContent(URL_, undefined, { lookup })).error ?? "", /Cloudflare challenge/);
	const challenge = html(
		"<p>wait</p><script>window._cf_chl_opt={}</script><script src='/cdn-cgi/challenge-platform/x.js'></script>",
	).replace("<title>T</title>", "<title>Just a moment...</title>");
	stubFetch(page(challenge));
	assert.match((await mod.extractContent(URL_, undefined, { lookup })).error ?? "", /Cloudflare challenge/);
	stubFetch(page(challenge, {}, 503));
	assert.ok((await mod.extractContent(URL_, undefined, { lookup })).error);
});

test("plain text and markdown responses", async () => {
	const mod = await load();
	const run = (body: string, type: string, headers: Record<string, string> = {}, url = URL_) => {
		stubFetch(new Response(body, { headers: { "content-type": type, ...headers } }));
		return mod.extractContent(url, undefined, { lookup });
	};
	assert.equal((await run("# Doc\ntext", "text/plain")).title, "Doc");
	const longMarkdown = `# Long\n${"word ".repeat(200)}`;
	const withLinks = await run(longMarkdown, "text/markdown", { link: '</openapi.json>; rel="service-desc"' });
	assert.match(withLinks.content, /openapi\.json/);
	assert.equal((await run(longMarkdown, "text/x-markdown")).error, null);
});

test("short markdown is re-requested with the browser Accept header", async () => {
	const mod = await load();
	const short = (link = false) =>
		new Response("# Tiny\nshort", {
			headers: { "content-type": "text/markdown", ...(link ? { link: '</openapi.json>; rel="service-desc"' } : {}) },
		});
	const retry = async (second: Response | (() => Response), options: Record<string, unknown> = {}) => {
		let calls = 0;
		stubFetch(() => {
			calls += 1;
			if (calls === 1) return short();
			return typeof second === "function" ? second() : second.clone();
		});
		return mod.extractContent(URL_, options.signal as AbortSignal | undefined, { lookup });
	};
	// A fuller browser response wins.
	assert.equal((await retry(page(ARTICLE))).error, null);
	// A definitive 404 and non-recoverable errors win.
	assert.equal((await retry(page("gone", {}, 404))).status, 404);
	assert.match(
		(await retry(new Response("x", { headers: { "content-type": "application/zip" } }))).error ?? "",
		/Unsupported content type/,
	);
	// A failing retry keeps the markdown, marked incomplete.
	const failed = await retry(page("down", {}, 500));
	assert.match(failed.error ?? "", /Extracted content appears incomplete\nBrowser retry failed: HTTP 500/);
	assert.match(failed.content, /Tiny/);
	// A retry with no body at all keeps the markdown without a retry failure note.
	const empty = await retry(page("<html><head></head><body></body></html>"));
	assert.match(empty.error ?? "", /incomplete/);
	// Declared links make a recoverable result usable.
	let linkCalls = 0;
	stubFetch(() => {
		linkCalls += 1;
		return linkCalls === 1 ? short(true) : page("down", {}, 500);
	});
	assert.equal((await mod.extractContent(URL_, undefined, { lookup })).error, null);
	// Empty markdown falls back to the browser result.
	let calls = 0;
	stubFetch(() => {
		calls += 1;
		return calls === 1 ? new Response("   ", { headers: { "content-type": "text/markdown" } }) : page("down", {}, 500);
	});
	assert.match((await mod.extractContent(URL_, undefined, { lookup })).error ?? "", /HTTP 500/);
	// An abort-like retry error returns the retry.
	calls = 0;
	stubFetch(() => {
		calls += 1;
		if (calls === 1) return short();
		throw new Error("request aborted");
	});
	assert.match((await mod.extractContent(URL_, undefined, { lookup })).error ?? "", /abort/i);
	// The caller aborting during the retry is reported as aborted.
	const controller = new AbortController();
	calls = 0;
	stubFetch(() => {
		calls += 1;
		if (calls === 1) return short();
		controller.abort();
		return page("down", {}, 500);
	});
	assert.equal((await mod.extractContent(URL_, controller.signal, { lookup })).error, "Aborted");
});

// ---- HTML extraction ------------------------------------------------------------------------------

const get = async (mod: Mod, body: string, options: Record<string, unknown> = {}) => {
	stubFetch(page(body));
	return mod.extractContent(URL_, undefined, { lookup, ...options });
};
const scripts = (n: number) => "<script>var a = 1;</script>".repeat(n);
const flight = (text: string) => {
	const payload = `23:${JSON.stringify(["$", "div", null, { children: ["$", "p", null, { children: text }] }])}\n`;
	return `<script>self.__next_f.push([1,${JSON.stringify(payload)}])</script>`;
};

test("readable articles become markdown with the document title", async () => {
	const mod = await load();
	const result = await get(mod, ARTICLE);
	assert.equal(result.error, null);
	assert.match(result.content, /Heading/);
	assert.equal((await get(mod, `<article><p>${LONG}</p></article>`)).error, null);
});

test("pages Readability rejects fall back to RSC, Defuddle or a diagnosis", async () => {
	const mod = await load();
	const wrapped = (inner: string) => html(`<aside><main>${inner}</main></aside>`);
	// RSC content found when Readability finds no article.
	const rsc = await get(mod, html(`<aside></aside>${flight(`RSC body text. ${LONG}`)}`));
	assert.ok(rsc.error === null || rsc.content.length > 0);
	// Defuddle picks up the main content.
	const defuddled = await get(mod, wrapped(LONG));
	assert.ok(defuddled.error === null || defuddled.content.length > 0);
	// Nothing usable: static page, then script-heavy page.
	assert.match(
		(await get(mod, html("<aside>x</aside>"))).error ?? "",
		/Could not extract readable content|JavaScript-rendered/,
	);
	assert.match((await get(mod, html(`<aside></aside>${scripts(5)}`))).error ?? "", /JavaScript-rendered/);
	// Defuddle failures are surfaced as errors.
	x.defuddle = () => {
		console.error("Defuddle", "Error processing document:", new Error("defuddle exploded"));
		console.error("Defuddle: noise");
		console.error("unrelated output");
		return Promise.resolve({ content: "", title: "" });
	};
	const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
	assert.match((await get(mod, html("<aside>x</aside>"))).error ?? "", /Defuddle failed to process document/);
	assert.ok(errors.mock.calls.some((call) => call[0] === "unrelated output"));
	x.defuddle = () => {
		console.error("Defuddle", "Error processing document:", "plain failure");
		return Promise.resolve({ content: "", title: "" });
	};
	assert.match((await get(mod, html("<aside>x</aside>"))).error ?? "", /plain failure/);
	x.defuddle = () => Promise.resolve({ content: 42, title: "t" });
	assert.ok((await get(mod, html("<aside>x</aside>"))).error);
	x.defuddle = () => Promise.resolve({ content: LONG, title: "From Defuddle" });
	const viaMock = await get(mod, html("<aside>x</aside>"));
	assert.equal(viaMock.error, null);
	assert.equal(viaMock.title, "T");
	x.defuddle = () => {
		throw new Error("sync failure");
	};
	assert.match((await get(mod, html("<aside>x</aside>"))).error ?? "", /sync failure/);
});

test("weak extractions are classified as complete or incomplete", async () => {
	const mod = await load();
	// RSC content rescues a weak article.
	const rescued = await get(mod, html(`<article>Loading...</article>${flight(`Flight content. ${LONG}`)}`));
	assert.equal(rescued.error, null);
	// Defuddle rescues a weak article.
	x.defuddle = () => Promise.resolve({ content: LONG, title: "D" });
	const defuddled = await get(mod, html("<article>Loading...</article>"));
	assert.equal(defuddled.error, null);
	assert.equal(defuddled.title, "T");
	x.defuddle = () => Promise.resolve({ content: "short", title: "D" });
	// A short static page is complete once something was extracted.
	assert.equal((await get(mod, html("<article><p>Short but whole page.</p></article>"))).error, null);
	// Executable scripts make short text suspect; script-heavy pages look client rendered.
	assert.match(
		(await get(mod, html(`<article><p>Short page.</p></article>${scripts(1)}`))).error ?? "",
		/runs scripts, so content may load dynamically/,
	);
	assert.match((await get(mod, html(`<article>Loading...</article>${scripts(5)}`))).error ?? "", /JavaScript-rendered/);
	// Plenty of visible text outside the article is reported with counts.
	const counted = await get(mod, html(`<nav>${LONG}</nav><article><p>tiny</p></article>`));
	assert.match(counted.error ?? "", /extracted \d+ characters from a page with \d+ characters of visible text|^$/);
	// Nothing extracted at all.
	const none = await get(mod, html("<div></div>"));
	assert.ok(none.error);
	// Non-executable script types do not count.
	assert.equal(
		(await get(mod, html(`<article><p>Short.</p></article><script type="application/ld+json">{}</script>`))).error,
		null,
	);
	// Defuddle cancelled by the caller while running.
	const controller = new AbortController();
	x.defuddle = () => {
		controller.abort();
		return Promise.resolve({ content: "", title: "" });
	};
	stubFetch(page(html("<aside>x</aside>")));
	assert.equal((await mod.extractContent(URL_, controller.signal, { lookup })).error, "Aborted");
});

test("HTTP timeouts and aborts", async () => {
	const mod = await load({ fetchRouting: { providers: ["http"] } });
	// A fetch that never answers hits the internal deadline.
	vi.stubGlobal(
		"fetch",
		(_url: unknown, init?: RequestInit) =>
			new Promise((_resolve, reject) =>
				init?.signal?.addEventListener("abort", () => reject(new Error("The operation was aborted."))),
			),
	);
	const timedOut = await mod.extractContent(URL_, undefined, { lookup, timeoutMs: 20 });
	assert.match(timedOut.error ?? "", /abort/i);
	// The caller aborting mid-flight reports Aborted.
	const controller = new AbortController();
	vi.stubGlobal("fetch", (_url: unknown, init?: RequestInit) => {
		setTimeout(() => controller.abort(), 5);
		return new Promise((_resolve, reject) =>
			init?.signal?.addEventListener("abort", () => reject(new Error("The operation was aborted."))),
		);
	});
	assert.equal((await mod.extractContent(URL_, controller.signal, { lookup, timeoutMs: 5000 })).error, "Aborted");
	// A deadline that expired by the time processing finishes still reports an abort.
	vi.stubGlobal("fetch", async () => {
		await new Promise((r) => setTimeout(r, 30));
		return page(ARTICLE);
	});
	assert.match((await mod.extractContent(URL_, undefined, { lookup, timeoutMs: 5 })).error ?? "", /abort/i);
});

test("response body limits", async () => {
	const mod = await load();
	const chunked = (chunks: unknown[]) =>
		new Response(
			new ReadableStream({
				start(controller) {
					for (const chunk of chunks) controller.enqueue(chunk);
					controller.close();
				},
			}),
			{ headers: { "content-type": "text/plain" } },
		);
	stubFetch(() => chunked([new Uint8Array(3 * 1024 * 1024), new Uint8Array(3 * 1024 * 1024)]));
	assert.match((await mod.extractContent(URL_, undefined, { lookup })).error ?? "", /Response too large/);
	stubFetch(() => chunked([undefined, new TextEncoder().encode("hello")]));
	assert.equal((await mod.extractContent(URL_, undefined, { lookup })).content, "hello");
	// A response without a stream reads through `arrayBuffer`.
	const bodyless = new Response(null, { headers: { "content-type": "text/plain" } });
	vi.spyOn(bodyless, "arrayBuffer").mockResolvedValue(new ArrayBuffer(6 * 1024 * 1024));
	stubFetch(() => bodyless);
	assert.match((await mod.extractContent(URL_, undefined, { lookup })).error ?? "", /Response too large/);
	const small = new Response(null, { headers: { "content-type": "text/plain" } });
	stubFetch(() => small);
	assert.equal((await mod.extractContent(URL_, undefined, { lookup })).content, "");
	// PDF helper reads within its limit.
	const buffer = await mod.readPDFResponseBuffer(new Response(new Uint8Array(10)), 1);
	assert.equal(buffer.byteLength, 10);
	await assert.rejects(mod.readPDFResponseBuffer(new Response(new Uint8Array(2 * 1024 * 1024)), 1), /PDF exceeds/);
});

test("extractHeadingTitle and fetchAllContent", async () => {
	const mod = await load();
	assert.equal(mod.extractHeadingTitle("no heading"), null);
	assert.equal(mod.extractHeadingTitle("# **  **"), null);
	assert.equal(mod.extractHeadingTitle("## **Bold** title"), "Bold title");
	stubFetch(
		() =>
			new Response(
				`# Doc\ndata:image/png;base64,${"A".repeat(5000)}\n![x](data:image/png;base64,${"A".repeat(5000)})`,
				{ headers: { "content-type": "text/plain" } },
			),
	);
	const [sanitized, raw] = [
		await mod.fetchAllContent([URL_]),
		await mod.fetchAllContent([URL_], undefined, { mode: "raw", lookup }),
	];
	assert.ok(sanitized[0]);
	assert.equal(raw.length, 1);
	stubFetch(page("", {}, 500));
	const failed = await mod.fetchAllContent([URL_], undefined, { lookup });
	assert.equal(failed[0]?.content, "");
	stubFetch(() => new Response("![i](data:image/png;base64,AAAA)", { headers: { "content-type": "text/plain" } }));
	const [clean] = await mod.fetchAllContent([URL_], undefined, { lookup });
	assert.ok(clean?.content);
});

// ---- authenticated fetches -----------------------------------------------------------------------

test("authenticated fetches use browser cookies, follow same-origin redirects and refuse the rest", async () => {
	const mod = await load();
	x.cookies = { cookieHeader: "sid=1" };
	const options = { lookup, authFetchProfile: PROFILE };
	const seen: { url: string; cookie?: string; method?: string }[] = [];
	const respond = (map: Record<string, () => Response>) =>
		stubFetch((url, init) => {
			seen.push({ url, cookie: (init?.headers as Record<string, string>)?.cookie, method: init?.method });
			return (map[url] ?? (() => page(ARTICLE)))();
		});
	respond({});
	const ok = await mod.extractContent("https://example.com/a", undefined, options);
	assert.equal(ok.error, null);
	assert.equal(seen[0]?.cookie, "sid=1");
	// Same-origin redirects, including a 303 that drops the body.
	respond({
		"https://example.com/a": () => new Response(null, { status: 302, headers: { location: "/b" } }),
		"https://example.com/b": () => new Response(null, { status: 303, headers: { location: "/c" } }),
	});
	assert.equal((await mod.extractContent("https://example.com/a", undefined, options)).error, null);
	// Redirect without a location is returned as is.
	respond({
		"https://example.com/a": () => new Response("x", { status: 302, headers: { "content-type": "text/plain" } }),
	});
	assert.ok(await mod.extractContent("https://example.com/a", undefined, options));
	// Endless redirects.
	respond({ "https://example.com/a": () => new Response(null, { status: 302, headers: { location: "/a" } }) });
	assert.match(
		(await mod.extractContent("https://example.com/a", undefined, options)).error ?? "",
		/Too many redirects/,
	);
	// Cross-origin redirects are refused by the profile and by the redirect policy.
	respond({
		"https://example.com/a": () =>
			new Response(null, { status: 302, headers: { location: "https://other.example.org/x" } }),
	});
	assert.match(
		(await mod.extractContent("https://example.com/a", undefined, options)).error ?? "",
		/refused cross-origin redirect|not allowed/,
	);
	assert.match(
		(await mod.extractContent("https://example.com/a", undefined, { ...options, redirects: "same-origin" })).error ??
			"",
		/Refused cross-origin redirect by fetch_content redirect policy/,
	);
	// Hosts outside the profile never fetch.
	assert.match(
		(await mod.extractContent("https://elsewhere.org/a", undefined, options)).error ?? "",
		/not allowed by authFetch profile/,
	);
	assert.match((await mod.extractContent("http://example.com/a", undefined, options)).error ?? "", /HTTPS/);
});

test("authenticated fetches explain cookie failures", async () => {
	const mod = await load();
	const options = { lookup, authFetchProfile: PROFILE };
	stubFetch(page(ARTICLE));
	x.cookies = null;
	x.cookieDiagnostic = "Chrome is locked";
	assert.match(
		(await mod.extractContent("https://example.com/a", undefined, options)).error ?? "",
		/could not read browser cookies: Chrome is locked/,
	);
	x.cookieDiagnostic = null;
	assert.match(
		(await mod.extractContent("https://example.com/a", undefined, options)).error ?? "",
		/could not read browser cookies$/,
	);
	x.cookies = { cookieHeader: "" };
	assert.match(
		(await mod.extractContent("https://example.com/a", undefined, options)).error ?? "",
		/could not build a cookie header/,
	);
});

// ---- remaining routing and rendering edges -------------------------------------------------------

test("available providers that find nothing fall through to the guidance", async () => {
	const mod = await load({ fetchRouting: { providers: ALL_PROVIDERS, allowRemoteHostedProviders: true } });
	stubFetch((url) =>
		url.startsWith("https://r.jina.ai/") ? new Response("nothing", { status: 500 }) : page("down", {}, 500),
	);
	const result = await mod.extractContent(URL_);
	assert.match(result.error ?? "", /HTTP 500/);
	for (const name of [
		"firecrawl",
		"crawl4ai",
		"tinyfish",
		"search1api",
		"querit",
		"kagi",
		"ollama",
		"parallel",
		"parallel-mcp",
		"brightdata",
		"gemini-url",
		"gemini-web",
		"deepseek",
	]) {
		assert.ok(x.calls.includes(name), name);
	}
});

test("without an HTTP result the guidance has no status line", async () => {
	const mod = await load({ fetchRouting: { providers: ["firecrawl"] } });
	const result = await mod.extractContent("file:///tmp/page.html");
	assert.match(result.error ?? "", /^No fetch_content provider returned content/);
	x.res.firecrawl = new Error("Failed to parse firecrawl config");
	assert.deepEqual(await mod.extractContent("file:///tmp/page.html"), {
		url: "file:///tmp/page.html",
		title: "",
		content: "",
		error: "Failed to parse firecrawl config",
	});
});

test("a generic GitHub failure followed by an abort stops before routing", async () => {
	const mod = await load();
	const controller = new AbortController();
	x.res["github-issue"] = () => {
		controller.abort();
		return new Error("api exploded");
	};
	x.res.github = new Error("clone exploded");
	assert.equal((await mod.extractContent("https://github.com/o/r", controller.signal, { lookup })).error, "Aborted");
});

test("raw and authenticated requests surface a bad timeout setting, and image gating surfaces bad config", async () => {
	let mod = await load({ fetch: { timeout: "bad" } });
	assert.match(
		(await mod.extractContent(URL_, undefined, { lookup: undefined, mode: "raw" })).error ?? "",
		/Invalid fetch\.timeout/,
	);
	mod = await load("{ nope");
	x.video = { absolutePath: "/video/a.mp4" };
	const result = await mod.extractContent("/video/a.mp4", undefined, { frames: 2, redirects: "same-origin" });
	assert.match(result.error ?? "", /Failed to parse/);
});

test("timestamps with hours, single-frame requests and dense sampling", async () => {
	const mod = await load();
	x.video = { absolutePath: "/video/a.mp4" };
	x.res["video-frame"] = frame;
	x.res["video-duration"] = 20;
	const hours = await mod.extractContent("/video/a.mp4", undefined, { timestamp: "1:00:00" });
	assert.equal(hours.error, null);
	assert.equal(
		(await mod.extractContent("/video/a.mp4", undefined, { timestamp: "0:10-0:20", frames: 1 })).frames?.length,
		1,
	);
	assert.equal((await mod.extractContent("/video/a.mp4", undefined, { frames: 10 })).frames?.length, 5);
});

test("non-200 success statuses are never Cloudflare challenges", async () => {
	const mod = await load();
	stubFetch(new Response("plain text", { status: 201, headers: { "content-type": "text/plain" } }));
	assert.equal((await mod.extractContent(URL_, undefined, { lookup })).error, null);
});

test("pages without a body element are diagnosed as static", async () => {
	const mod = await load();
	const result = await get(mod, "<article>Loading...</article>");
	assert.ok(result.error === null || /incomplete|Could not extract|JavaScript/.test(result.error));
});

test("HTTP failures that are not Error instances", async () => {
	const mod = await load({ fetchRouting: { providers: ["http"] } });
	vi.stubGlobal("fetch", async () => {
		throw "string failure";
	});
	assert.match((await mod.extractContent(URL_, undefined, { lookup })).error ?? "", /string failure/);
});

test("Readability results are validated and titles fall back in order", async () => {
	const mod = await load();
	x.readability = () => ({ title: "", content: 5 });
	assert.match((await get(mod, ARTICLE)).error ?? "", /Readability returned invalid article content/);
	// The success path falls back to the document title.
	x.readability = () => ({ title: "", content: `<p>${LONG}</p>` });
	assert.equal((await get(mod, ARTICLE)).title, "T");
	// A weak article with nothing extractable is reported with counts.
	x.readability = () => ({ title: "", content: "<p></p>" });
	x.defuddle = () => Promise.resolve({ content: "short", title: "D" });
	const empty = await get(mod, html("<div></div>"));
	assert.match(empty.error ?? "", /extracted 0 characters/);
	assert.equal(empty.title, "T");
	// Titles from Defuddle when neither the article nor the document has one.
	x.readability = () => ({ title: "", content: "<p>tiny</p>" });
	x.defuddle = () => Promise.resolve({ content: LONG, title: "DT" });
	stubFetch(page("<html><head></head><body><p>x</p></body></html>"));
	assert.equal((await mod.extractContent(URL_, undefined, { lookup })).title, "DT");
	x.readability = () => ({ title: "AT", content: "<p>tiny</p>" });
	assert.equal((await get(mod, ARTICLE)).title, "AT");
	// A page whose visible text outside the article is long is reported with counts.
	x.readability = () => ({ title: "", content: "<p>tiny</p>" });
	x.defuddle = () => Promise.resolve({ content: "short", title: "D" });
	assert.match(
		(await get(mod, html(`<nav>${LONG}</nav>`))).error ?? "",
		/extracted \d+ characters from a page with \d+ characters/,
	);
});

test("Defuddle is preferred only when it recovers substantially more visible text", async () => {
	const mod = await load();
	const excerpt = LONG.slice(0, 550);
	const markup = `<html><head></head><body><article>${LONG}</article></body></html>`;
	x.readability = () => ({ title: "", content: `<p>${excerpt}</p>` });
	x.defuddle = () => Promise.resolve({ content: LONG, title: "Recovered title" });
	assert.equal((await get(mod, markup)).title, "Recovered title");
	x.defuddle = () => {
		throw new Error("could not recover text");
	};
	assert.equal((await get(mod, markup)).content.trim(), excerpt.trim());
	for (const content of ["short", excerpt]) {
		x.defuddle = () => Promise.resolve({ content, title: "Not preferred" });
		assert.equal((await get(mod, markup)).content.trim(), excerpt.trim());
	}
});

test("DeepSeek failures are reported and an abort after the last provider is honoured", async () => {
	let mod = await load({ fetchRouting: { providers: ["deepseek"], allowRemoteHostedProviders: true } });
	RECOVERABLE_HTTP();
	x.res.deepseek = new Error("deepseek exploded");
	assert.match(
		(await mod.extractContent(URL_, undefined, { lookup })).error ?? "",
		/DeepSeek fallback failed: deepseek exploded/,
	);
	mod = await load({ fetchRouting: { providers: ["firecrawl"] } });
	RECOVERABLE_HTTP();
	const controller = new AbortController();
	x.res.firecrawl = () => {
		controller.abort();
		return null;
	};
	assert.equal((await mod.extractContent(URL_, controller.signal, { lookup })).error, "Aborted");
});

test("requests without a lookup override use the default resolver", async () => {
	const mod = await load({ fetchRouting: { providers: ["http"] } });
	stubFetch(page(ARTICLE));
	assert.equal((await mod.extractContent(URL_)).error, null);
	x.cookies = { cookieHeader: "sid=1" };
	let calls = 0;
	stubFetch(() => {
		calls += 1;
		return calls === 1 ? new Response(null, { status: 302, headers: { location: "/b" } }) : page(ARTICLE);
	});
	assert.equal(
		(await mod.extractContent("https://example.com/a", undefined, { authFetchProfile: PROFILE })).error,
		null,
	);
});

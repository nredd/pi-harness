import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { freshImport, stubFetch, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/extract.ts");
type Impl = (...args: unknown[]) => Promise<unknown>;

const URL_UNDER_TEST = "https://93.184.216.34/page";
const lookup = async () => [{ address: "93.184.216.34", family: 4 as const }];

interface Fake {
	available: boolean;
	impl: Impl;
	calls: unknown[][];
}

/** Stand-ins for every extraction collaborator, keyed by provider. */
let fakes: Record<string, Fake>;

const PROVIDERS = [
	["firecrawl", "firecrawl.ts", "isFirecrawlAvailable", "extractWithFirecrawl", "Firecrawl"],
	["crawl4ai", "crawl4ai.ts", "isCrawl4aiAvailable", "extractWithCrawl4ai", "Crawl4AI"],
	["tinyfish", "tinyfish.ts", "isTinyFishAvailable", "extractWithTinyFish", "TinyFish"],
	["search1api", "search1api.ts", "isSearch1APIAvailable", "extractWithSearch1API", "Search1API"],
	["querit", "querit.ts", "isQueritAvailable", "extractWithQuerit", "Querit"],
	["kagi", "kagi.ts", "isKagiExtractAvailable", "extractWithKagi", "Kagi"],
	["ollama", "ollama.ts", "isOllamaFetchAvailable", "extractWithOllama", "Ollama"],
	["parallel", "parallel.ts", "isParallelAvailable", "extractWithParallel", "Parallel"],
	["parallel-mcp", "parallel-mcp.ts", undefined, "extractWithParallelMcp", "Parallel MCP"],
	[
		"brightdata",
		"brightdata-unlocker.ts",
		"isBrightDataUnlockerAvailable",
		"extractWithBrightDataUnlocker",
		"Bright Data",
	],
	["deepseek", "deepseek.ts", "isDeepSeekAvailable", "extractWithDeepSeek", "DeepSeek"],
] as const;

function fake(name: string): Fake {
	fakes[name] ??= { available: true, impl: async () => null, calls: [] };
	return fakes[name];
}

function callThrough(name: string, args: unknown[]): Promise<unknown> {
	const entry = fake(name);
	entry.calls.push(args);
	return entry.impl(...args);
}

beforeEach(() => {
	fakes = {};
	for (const [name, file, available, extract] of PROVIDERS) {
		vi.doMock(`../src/${file}`, () => ({
			...(available ? { [available]: () => fake(name).available } : {}),
			[extract]: (...args: unknown[]) => callThrough(name, args),
		}));
	}
	vi.doMock("../src/gemini-url-context.ts", () => ({
		extractWithUrlContext: (...args: unknown[]) => callThrough("urlcontext", args),
		extractWithGeminiWeb: (...args: unknown[]) => callThrough("geminiweb", args),
	}));
});

afterEach(() => {
	vi.doUnmock("../src/gemini-url-context.ts");
	for (const [, file] of PROVIDERS) vi.doUnmock(`../src/${file}`);
});

async function load(config: unknown, env: Record<string, string | undefined> = {}): Promise<Mod> {
	withConfig(config, env);
	return await freshImport<Mod>("extract.ts");
}

const routing = (providers: string[]) => ({ fetchRouting: { providers, allowRemoteHostedProviders: true } });
const page = (name: string) => ({ url: URL_UNDER_TEST, title: "T", content: `from-${name}`, error: null });
const blocked = () => stubFetch(new Response("blocked", { status: 500, statusText: "Boom" }));

test("every fallback provider can answer, decline, abort, fail to parse or fail", async () => {
	for (const [name, , , , label] of PROVIDERS) {
		const mod = await load(routing(["http", name]));
		const opts = [undefined, { lookup }] as const;
		for (const options of opts) {
			blocked();
			fake(name).impl = async () => page(name);
			let result = await mod.extractContent(URL_UNDER_TEST, undefined, options);
			assert.equal(result.content, `from-${name}`, name);

			fake(name).impl = async () => null;
			result = await mod.extractContent(URL_UNDER_TEST, undefined, options);
			assert.match(result.error ?? "", /Fallback options:/, name);
		}
		fake(name).impl = async () => {
			throw name === "crawl4ai" ? new DOMException("gone", "AbortError") : new Error("This operation was aborted");
		};
		assert.equal((await mod.extractContent(URL_UNDER_TEST)).error, "Aborted", name);
		if (name === "crawl4ai") {
			fake(name).impl = async () => {
				throw new DOMException("slow", "TimeoutError");
			};
			assert.equal((await mod.extractContent(URL_UNDER_TEST)).error, "Aborted", name);
		}
		fake(name).impl = async () => {
			throw new Error("Failed to parse config");
		};
		assert.equal((await mod.extractContent(URL_UNDER_TEST)).error, "Failed to parse config", name);
		fake(name).impl = async () => {
			throw "string boom";
		};
		assert.match(
			(await mod.extractContent(URL_UNDER_TEST)).error ?? "",
			new RegExp(`${label} fallback failed: string boom`),
			name,
		);
		if ("available" in fake(name) && PROVIDERS.find((entry) => entry[0] === name)?.[2]) {
			fake(name).available = false;
			fake(name).calls.length = 0;
			await mod.extractContent(URL_UNDER_TEST);
			assert.equal(fake(name).calls.length, 0, name);
		}
	}
});

test("providers listed first run behind the HTTP gate and lookups are forwarded", async () => {
	const mod = await load(routing(["firecrawl", "http"]));
	blocked();
	fake("firecrawl").impl = async () => page("firecrawl");
	const result = await mod.extractContent(URL_UNDER_TEST, undefined, { lookup, timeoutMs: 1234 });
	assert.equal(result.content, "from-firecrawl");
	const options = fake("firecrawl").calls[0][2] as { lookup?: unknown; timeoutMs?: number };
	assert.equal(options.lookup, lookup);
	assert.equal(options.timeoutMs, 1234);
});

test("the Gemini provider falls back from URL context to Gemini web and surfaces credential problems", async () => {
	const mod = await load(routing(["http", "gemini"]));
	blocked();
	fake("urlcontext").impl = async () => null;
	fake("geminiweb").impl = async () => page("geminiweb");
	assert.equal((await mod.extractContent(URL_UNDER_TEST)).content, "from-geminiweb");
	fake("urlcontext").impl = async () => page("urlcontext");
	assert.equal((await mod.extractContent(URL_UNDER_TEST)).content, "from-urlcontext");
	fake("urlcontext").impl = async () => {
		throw new Error("This operation was aborted");
	};
	assert.equal((await mod.extractContent(URL_UNDER_TEST)).error, "Aborted");
	const { CredentialResolutionError } = await import("../src/credential-source.ts");
	fake("urlcontext").impl = async () => {
		throw new CredentialResolutionError("Gemini", "command-failed");
	};
	assert.match((await mod.extractContent(URL_UNDER_TEST)).error ?? "", /Gemini credential resolution failed/);
	fake("urlcontext").impl = async () => {
		throw new Error("Failed to parse x");
	};
	assert.equal((await mod.extractContent(URL_UNDER_TEST)).error, "Failed to parse x");
	fake("urlcontext").impl = async () => {
		throw new Error("plain");
	};
	fake("geminiweb").impl = async () => null;
	assert.match((await mod.extractContent(URL_UNDER_TEST)).error ?? "", /Fallback options/);
});

test("the Jina reader answers, declines on every kind of bad response and swallows failures", async () => {
	const mod = await load(routing(["http", "jina"]));
	const jina = (response: Response | (() => never)) =>
		stubFetch((url) => {
			if (url.startsWith("https://r.jina.ai/")) return typeof response === "function" ? response() : response.clone();
			return new Response("blocked", { status: 500 });
		});
	const good = `Markdown Content:\n# Title\n\n${"body ".repeat(40)}`;
	jina(new Response(good));
	assert.equal((await mod.extractContent(URL_UNDER_TEST, undefined, { lookup })).title, "Title");
	jina(new Response("Markdown Content:\nbody without heading ".repeat(5)));
	assert.equal((await mod.extractContent(URL_UNDER_TEST, undefined, { lookup })).title, "page");
	for (const body of [
		"no marker at all",
		"Markdown Content:\nshort",
		`Markdown Content:\nLoading...${"x".repeat(200)}`,
		`Markdown Content:\nPlease enable JavaScript${"x".repeat(200)}`,
	]) {
		jina(new Response(body));
		assert.match((await mod.extractContent(URL_UNDER_TEST, undefined, { lookup })).error ?? "", /Fallback options/);
	}
	jina(new Response("no", { status: 502 }));
	assert.match((await mod.extractContent(URL_UNDER_TEST)).error ?? "", /Fallback options/);
	for (const failure of [new Error("This operation was aborted"), new Error("network down"), "string failure"]) {
		jina(() => {
			throw failure;
		});
		assert.match((await mod.extractContent(URL_UNDER_TEST)).error ?? "", /Fallback options/);
	}
});

test("fetch routing and timeout configuration errors are reported", async () => {
	const cases: [unknown, RegExp][] = [
		["{ nope", /Failed to parse/],
		["[]", /expected a JSON object/],
		[{ fetchRouting: 5 }, /fetchRouting .* must be an object/],
		[{ fetchRouting: [] }, /must be an object/],
		[{ fetchRouting: { providers: [] } }, /non-empty array/],
		[{ fetchRouting: { providers: "http" } }, /non-empty array/],
		[{ fetchRouting: { providers: ["nope"] } }, /invalid provider: nope/],
		[{ fetchRouting: { providers: [5] } }, /invalid provider: 5/],
		[{ fetchRouting: { providers: ["http", " HTTP "] } }, /duplicates: http/],
		[{ fetchRouting: { allowRemoteHostedProviders: "yes" } }, /must be a boolean/],
		[{ fetch: 5 }, /fetch in .* must be an object/],
		[{ fetch: [] }, /must be an object/],
		[{ fetch: { timeout: "soon" } }, /Invalid fetch.timeout/],
		[{ fetch: { timeout: 1e12 } }, /converted timeout must be/],
	];
	for (const [config, pattern] of cases) {
		const mod = await load(config);
		const result = await mod.extractContent(URL_UNDER_TEST, undefined, { lookup });
		assert.match(result.error ?? "", pattern, JSON.stringify(config));
	}
	const mod = await load({ fetch: {}, fetchRouting: { providers: ["http"] } });
	assert.equal(mod.resolveFetchTimeoutMs(), 30_000);
	assert.equal(mod.resolveFetchTimeoutMs({ timeoutMs: 5 }), 5);
	const configured = await load({ fetch: { timeout: 7 } });
	assert.equal(configured.resolveFetchTimeoutMs(), 7000);
});

test("routing restrictions under the redirect policy and hosted-provider opt-in", async () => {
	let mod = await load({ fetchRouting: { providers: ["firecrawl"] } });
	let result = await mod.extractContent(URL_UNDER_TEST, undefined, { lookup, redirects: "same-origin" });
	assert.match(result.error ?? "", /Extraction path firecrawl is disabled/);
	mod = await load({ fetchRouting: { providers: ["jina"], allowRemoteHostedProviders: false } });
	result = await mod.extractContent(URL_UNDER_TEST, undefined, { lookup });
	assert.match(result.error ?? "", /Remote hosted fetch providers are disabled/);
	mod = await load({ fetchRouting: { providers: ["http"] } });
	blocked();
	result = await mod.extractContent(URL_UNDER_TEST, undefined, { lookup, redirects: "same-origin" });
	assert.match(result.error ?? "", /HTTP 500/);
	assert.doesNotMatch(result.error ?? "", /Fallback options/);
	for (const target of [
		"https://github.com/owner/repo",
		"https://github.com/owner/repo/issues/1",
		"https://www.youtube.com/watch?v=abcdefghijk",
	]) {
		const refused = await mod.extractContent(target, undefined, { lookup, redirects: "same-origin" });
		assert.match(refused.error ?? "", /is disabled by the fetch_content same-origin redirect policy/, target);
	}
});

test("guidance reflects the guidance state: 404s, declared links, tool names and Jina hints", async () => {
	for (const [config, hint] of [
		[{ fetchRouting: { providers: ["http", "firecrawl"] } }, /add "jina" to your existing fetchRouting.providers/],
		[{ fetchRouting: { providers: ["http", "jina", "firecrawl"] } }, /allowRemoteHostedProviders to true/],
		[
			{ fetchRouting: { providers: ["http", "firecrawl"], allowRemoteHostedProviders: true } },
			/add "jina" to your existing fetchRouting.providers in/,
		],
	] as const) {
		const mod = await load(config);
		blocked();
		const result = await mod.extractContent(URL_UNDER_TEST, undefined, { lookup, toolNames: { webSearch: "search" } });
		assert.match(result.error ?? "", hint);
		assert.match(result.error ?? "", /Use search to find content/);
	}
	const mod = await load(routing(["http"]));
	stubFetch(new Response("gone", { status: 404, statusText: "Not Found" }));
	for (const [toolNames, pattern] of [
		[{ webSearch: "s", fetchContent: "f" }, /Use s to find the current URL, then retry f/],
		[{ webSearch: "s" }, /Use s to find the current URL\./],
		[undefined, /Find the current URL, then retry the fetch/],
	] as const) {
		stubFetch(new Response("gone", { status: 410 }));
		const result = await mod.extractContent(URL_UNDER_TEST, undefined, { lookup, toolNames });
		assert.match(result.error ?? "", pattern);
	}
	const withLinks = await load(routing(["http", "firecrawl"]));
	stubFetch(
		new Response("<html><head><title>x</title></head><body></body></html>", {
			status: 200,
			headers: { "content-type": "text/html", link: '</docs>; rel="service-doc"' },
		}),
	);
	assert.equal((await withLinks.extractContent(URL_UNDER_TEST, undefined, { lookup })).error, null);
	const empty = await load(routing(["firecrawl"]));
	const result = await empty.extractContent("ftp://files.example/x");
	assert.match(result.error ?? "", /No fetch_content provider returned content/);
});

test("a provider that aborts silently stops the remaining providers", async () => {
	const mod = await load(routing(["http", "firecrawl", "crawl4ai"]));
	for (const controller of [new AbortController(), new AbortController()]) {
		blocked();
		const first = controller;
		fake("firecrawl").impl = async () => {
			first.abort();
			return null;
		};
		assert.equal((await mod.extractContent(URL_UNDER_TEST, controller.signal)).error, "Aborted");
	}
	const last = await load(routing(["http", "firecrawl"]));
	const controller = new AbortController();
	blocked();
	fake("firecrawl").impl = async () => {
		controller.abort();
		return null;
	};
	assert.equal((await last.extractContent(URL_UNDER_TEST, controller.signal)).error, "Aborted");
});

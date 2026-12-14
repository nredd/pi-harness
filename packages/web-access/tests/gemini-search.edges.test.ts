import assert from "node:assert/strict";
import { afterEach, expect, test, vi } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";

type Mod = typeof import("../src/gemini-search.ts");
type Any = (...args: any[]) => any;

/** [name, module, availability function, search function] for every provider module. */
const PROVIDERS = [
	["openai", "openai-search.ts", "isOpenAISearchAvailable", "searchWithOpenAI"],
	["brave", "brave.ts", "isBraveAvailable", "searchWithBrave"],
	["parallel", "parallel.ts", "isParallelAvailable", "searchWithParallel"],
	["parallel-mcp", "parallel-mcp.ts", "isParallelMcpAvailable", "searchWithParallelMcp"],
	["tinyfish", "tinyfish.ts", "isTinyFishAvailable", "searchWithTinyFish"],
	["search1api", "search1api.ts", "isSearch1APIAvailable", "searchWithSearch1API"],
	["searchinfinity", "searchinfinity.ts", "isSearchinfinityAvailable", "searchWithSearchinfinity"],
	["querit", "querit.ts", "isQueritAvailable", "searchWithQuerit"],
	["tavily", "tavily.ts", "isTavilyAvailable", "searchWithTavily"],
	["you", "you.ts", "isYouAvailable", "searchWithYou"],
	["firecrawl", "firecrawl.ts", "isFirecrawlAvailable", "searchWithFirecrawl"],
	["jina", "jina-search.ts", "isJinaSearchAvailable", "searchWithJina"],
	["searxng", "searxng.ts", "isSearXNGAvailable", "searchWithSearXNG"],
	["degoog", "degoog.ts", "isDegoogAvailable", "searchWithDegoog"],
	["duckduckgo", "duckduckgo.ts", "isDuckDuckGoAvailable", "searchWithDuckDuckGo"],
	["perplexity", "perplexity.ts", "isPerplexityAvailable", "searchWithPerplexity"],
	["kimi", "kimi-search.ts", "isKimiSearchAvailable", "searchWithKimi"],
	["exa", "exa.ts", "isExaAvailable", "searchWithExa"],
	["serpdive", "serpdive.ts", "isSerpdiveAvailable", "searchWithSerpdive"],
	["kagi", "kagi.ts", "isKagiAvailable", "searchWithKagi"],
	["ollama", "ollama.ts", "isOllamaAvailable", "searchWithOllama"],
	["anysearch", "anysearch.ts", "isAnySearchAvailable", "searchWithAnySearch"],
	["xai", "xai-search.ts", "isXaiSearchAvailable", "searchWithXai"],
	["mistral", "mistral-search.ts", "isMistralAvailable", "searchWithMistral"],
	["brightdata", "brightdata.ts", "isBrightDataAvailable", "searchWithBrightData"],
	["serpbase", "serpbase.ts", "isSerpBaseAvailable", "searchWithSerpBase"],
	["serpapi", "serpapi.ts", "isSerpApiAvailable", "searchWithSerpApi"],
	["serper", "serper.ts", "isSerperAvailable", "searchWithSerper"],
	["serply", "serply.ts", "isSerplyAvailable", "searchWithSerply"],
	["valyu", "valyu.ts", "isValyuAvailable", "searchWithValyu"],
	["bocha", "bocha.ts", "isBochaAvailable", "searchWithBocha"],
	["xcrawl", "xcrawl.ts", "isXcrawlAvailable", "searchWithXCrawl"],
	["baizhi", "baizhi.ts", "isBaizhiAvailable", "searchWithBaizhi"],
	["zai", "zai.ts", "isZaiAvailable", "searchWithZai"],
	["keenable", "keenable.ts", "isKeenableAvailable", "searchWithKeenable"],
	["ceramic", "ceramic.ts", "isCeramicAvailable", "searchWithCeramic"],
	["deepseek", "deepseek.ts", "isDeepSeekAvailable", "searchWithDeepSeek"],
	["linkup", "linkup.ts", "isLinkupAvailable", "searchWithLinkup"],
	["ninerouter", "ninerouter.ts", "isNineRouterAvailable", "searchWithNineRouter"],
	["cloudflare", "cloudflare-search.ts", "isCloudflareSearchAvailable", "searchWithCloudflare"],
	["searchapi", "searchapi.ts", "isSearchApiAvailable", "searchWithSearchApi"],
	["tabstack", "tabstack.ts", "isTabstackAvailable", "searchWithTabstack"],
	["sofya", "sofya.ts", "isSofyaAvailable", "searchWithSofya"],
	["outcrawl", "outcrawl.ts", "isOutcrawlAvailable", "searchWithOutcrawl"],
	["specstream", "specstream.ts", "isSpecStreamAvailable", "searchWithSpecStream"],
	["autom", "autom.ts", "isAutomAvailable", "searchWithAutom"],
	["cloro", "cloro.ts", "isCloroAvailable", "searchWithCloro"],
] as const;

/** One class for every registration, so `instanceof` checks agree across re-registered mocks. */
class AlphaUnsupported extends Error {}

interface Fake {
	available: boolean | Error;
	impl: Any;
	calls: unknown[][];
}

const fakes: Record<string, Fake> = {};
const world: Record<string, any> = {};
const ok = (answer = "answer", url = "https://r.example/1") => ({
	answer,
	results: [{ title: "T", url, snippet: "" }],
});

function fake(name: string): Fake {
	fakes[name] ??= { available: false, impl: async () => null, calls: [] };
	return fakes[name];
}

function reset(): void {
	for (const key of Object.keys(fakes)) delete fakes[key];
	Object.assign(world, {
		adc: false,
		gateway: false,
		geminiApi: false,
		apiKey: null,
		fetchGemini: async () => json({ candidates: [] }),
		webCookies: null,
		webThrow: undefined,
		webText: "web answer [Source](https://w.example/a) [Again](https://w.example/a) [Other](https://w.example/b)",
		webDiagnostic: null,
		webAvailableThrows: false,
		subscription: false,
		currentModelEligible: false,
	});
}

function install(): void {
	for (const [name, file, available, search] of PROVIDERS) {
		const extra =
			name === "openai"
				? {
						isCurrentModelHostedSearchEligible: () => world.currentModelEligible,
						isOpenAISubscriptionModelSelected: () => world.subscription,
						searchWithCurrentModelOpenAI: (...args: unknown[]) => {
							fake("openai-current").calls.push(args);
							return fake("openai-current").impl(...args);
						},
						OpenAIAlphaSearchUnsupportedError: AlphaUnsupported,
					}
				: {};
		const base: Record<string, unknown> = {
			[available]: async (...args: unknown[]) => {
				const value = fake(name).available;
				if (value instanceof Error) throw value;
				void args;
				return value;
			},
			[search]: (...args: unknown[]) => {
				fake(name).calls.push(args);
				return fake(name).impl(...args);
			},
			...extra,
		};
		vi.doMock(`../src/${file}`, async (original) =>
			name === "perplexity" ? { ...(await original<object>()), ...base } : base,
		);
	}
	vi.doMock("../src/gemini-adc.ts", () => ({ isGeminiAdcAvailable: () => world.adc }));
	vi.doMock("../src/gemini-api.ts", () => ({
		fetchGeminiApi: (...args: unknown[]) => world.fetchGemini(...args),
		getApiKey: async () => world.apiKey,
		getVersionedApiBase: () => "https://gemini.example/v1",
		isGatewayConfigured: () => world.gateway,
		isGeminiApiAvailable: () => world.geminiApi,
		redactGeminiApiResponse: (_res: unknown, text: string) => text,
	}));
	vi.doMock("../src/gemini-web.ts", () => ({
		isGeminiWebAvailable: async () => {
			if (world.webAvailableThrows) throw new Error("cookie store locked");
			return world.webCookies;
		},
		getGeminiWebAvailabilityDiagnostic: () => world.webDiagnostic,
		queryWithCookies: async (...args: unknown[]) => {
			if (world.webText instanceof Error) throw world.webText;
			if (world.webThrow !== undefined) throw world.webThrow;
			void args;
			return world.webText;
		},
	}));
}

afterEach(() => {
	for (const [, file] of PROVIDERS) vi.doUnmock(`../src/${file}`);
	for (const file of ["gemini-adc", "gemini-api", "gemini-web"]) vi.doUnmock(`../src/${file}.ts`);
});

async function load(config: unknown = {}, env: Record<string, string | undefined> = {}): Promise<Mod> {
	reset();
	withConfig(config, env);
	install();
	return await freshImport<Mod>("gemini-search.ts");
}

const failing = (message: string) => async () => {
	throw new Error(message);
};

test("configuration is validated with specific messages", async () => {
	const cases: [unknown, RegExp][] = [
		["{ nope", /Failed to parse/],
		["[]", /expected a JSON object/],
		[{ webSearch: 5 }, /webSearch in .* must be an object/],
		[{ webSearch: null }, /must be an object/],
		[{ webSearch: [] }, /must be an object/],
		[{ searchRouting: 5 }, /searchRouting in .* must be an object/],
		[{ searchRouting: { providers: ["brave"], fallbackOn: "x" } }, /fallbackOn .* non-empty array/],
		[{ searchRouting: { providers: ["brave"], fallbackOn: [] } }, /non-empty array/],
		[{ searchRouting: { providers: ["brave"], fallbackOn: ["quota", 5] } }, /may only contain transient/],
		[{ searchRouting: { providers: ["brave"], fallbackOn: ["bogus"] } }, /may only contain transient/],
		[
			{ searchRouting: { providers: ["brave"], fallbackOn: ["quota"], useCurrentModel: "yes" } },
			/useCurrentModel .* boolean/,
		],
		[{ searchRouting: { providers: [], fallbackOn: ["quota"] } }, /non-empty array/],
		[{ searchRouting: { providers: ["nope"], fallbackOn: ["quota"] } }, /invalid provider: nope/],
		[{ searchRouting: { providers: ["brave", "brave"], fallbackOn: ["quota"] } }, /duplicates: brave/],
		[
			{ webSearch: { allowedProviders: ["brave"] }, searchProvider: "exa" },
			/searchProvider in .* disabled provider "exa"/,
		],
		[{ webSearch: { allowedProviders: ["brave"] }, provider: "exa" }, /provider in .* disabled provider "exa"/],
		[
			{
				webSearch: { allowedProviders: ["brave"] },
				searchRouting: { providers: ["brave", "exa", "kagi"], fallbackOn: ["quota"] },
			},
			/disabled providers: exa, kagi/,
		],
	];
	for (const [config, pattern] of cases) {
		const mod = await load(config);
		expect(() => mod.getAllowedSearchProviders(), JSON.stringify(config)).toThrow(pattern);
	}
	const mod = await load({
		searchModel: "  custom  ",
		searchRouting: { providers: ["brave"], fallbackOn: ["quota", "quota"], useCurrentModel: true },
	});
	assert.deepEqual(mod.getConfiguredSearchRouting(), {
		providers: ["brave"],
		useCurrentModel: true,
		fallbackOn: ["quota"],
	});
	const configured = await load({
		searchProvider: "exa",
		searchRouting: { providers: ["brave"], fallbackOn: ["quota"] },
	});
	assert.equal(configured.getConfiguredSearchRouting(), undefined);
	assert.equal(mod.normalizeSearchProviderSelection(["Brave", "exa"]).length, 2);
	assert.equal(mod.normalizeSearchProviderSelection("nope"), "auto");
	assert.equal(mod.normalizeSearchProviderSelection(5), "auto");
	assert.deepEqual([...mod.getAllowedSearchProviders()], [...mod.RESOLVED_SEARCH_PROVIDERS]);
	mod.assertSearchProviderSelectionAllowed("all", "label");
});

test("every provider has a label and an explicit dispatch", async () => {
	const mod = await load();
	for (const provider of mod.RESOLVED_SEARCH_PROVIDERS) {
		assert.ok(mod.providerLabel(provider).length > 0, provider);
		if (provider === "gemini") continue;
		fake(provider).impl = async () => ok(`from ${provider}`);
		const response = await mod.search("q", { provider });
		assert.equal(response.provider, provider);
		assert.equal(response.answer, `from ${provider}`);
	}
	assert.equal(mod.providerLabel("exa"), "Exa");
	fake("exa").impl = async () => ({ answer: "", results: [] });
	assert.deepEqual((await mod.search("q", { provider: "exa" })).results, []);
});

test("the explicit Gemini provider combines API and web results strictly", async () => {
	const mod = await load();
	world.geminiApi = true;
	world.apiKey = "key";
	world.fetchGemini = async () =>
		json({
			candidates: [
				{
					content: { parts: [{ text: "line one" }, { text: undefined }, { text: "line two" }] },
					groundingMetadata: {
						groundingChunks: [
							{},
							{ web: { title: "Direct", uri: "https://direct.example/" } },
							{ web: { uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc" } },
							{
								web: { uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/def", title: "Unresolved" },
							},
							{ web: { title: "No uri" } },
						],
					},
				},
			],
		});
	let hop = 0;
	const calls = stubFetch(() =>
		hop++ === 0
			? new Response(null, { status: 302, headers: { location: "https://resolved.example/" } })
			: new Response(null, { status: 302 }),
	);
	const response = await mod.search("q", { provider: "gemini", signal: new AbortController().signal });
	assert.equal(response.answer, "line one\nline two");
	assert.deepEqual(
		response.results.map((result) => result.url),
		[
			"https://direct.example/",
			"https://resolved.example/",
			"https://vertexaisearch.cloud.google.com/grounding-api-redirect/def",
		],
	);
	assert.equal(calls.length, 2);
	stubFetch(() => {
		throw new Error("network down");
	});
	const unresolved = await mod.search("q", { provider: "gemini" });
	assert.equal(unresolved.results.length, 3);
});

test("Gemini API failures, ADC, gateway and empty answers", async () => {
	const mod = await load();
	world.geminiApi = true;
	world.apiKey = null;
	world.gateway = false;
	world.adc = false;
	await expect(mod.search("q", { provider: "gemini" })).rejects.toThrow(/Gemini search unavailable/);
	world.adc = true;
	world.fetchGemini = async () => json({ candidates: [{}] });
	await expect(mod.search("q", { provider: "gemini" })).rejects.toThrow(/Gemini search unavailable/);
	world.adc = false;
	world.gateway = true;
	world.fetchGemini = async () => new Response("rate limited", { status: 429 });
	await expect(mod.search("q", { provider: "gemini" })).rejects.toThrow(
		/Gemini search failed:\n {2}- Gemini API: Gemini API error 429: rate limited/,
	);
	world.fetchGemini = async () => {
		throw new Error("This operation was aborted");
	};
	await expect(mod.search("q", { provider: "gemini" })).rejects.toThrow(/aborted/);
	const { CredentialResolutionError } = await import("../src/credential-source.ts");
	world.fetchGemini = async () => {
		throw new CredentialResolutionError("Gemini", "command-failed");
	};
	await expect(mod.search("q", { provider: "gemini" })).rejects.toThrow(/credential resolution failed/);
	world.fetchGemini = async () => {
		throw "string failure";
	};
	await expect(mod.search("q", { provider: "gemini" })).rejects.toThrow(/string failure/);
});

test("Gemini web search builds prompts, extracts sources and reports failures", async () => {
	const mod = await load();
	world.webCookies = { cookies: {}, warnings: [] };
	const prompts: string[] = [];
	vi.doMock("../src/gemini-web.ts", () => ({
		isGeminiWebAvailable: async () => world.webCookies,
		getGeminiWebAvailabilityDiagnostic: () => world.webDiagnostic,
		queryWithCookies: async (prompt: string) => {
			prompts.push(prompt);
			if (world.webText instanceof Error) throw world.webText;
			return world.webText;
		},
	}));
	const fresh = await freshImport<Mod>("gemini-search.ts");
	const response = await fresh.search("q", {
		provider: "gemini",
		recencyFilter: "week",
		domainFilter: ["a.example", "-b.example"],
		signal: new AbortController().signal,
	});
	assert.deepEqual(
		response.results.map((result) => result.url),
		["https://w.example/a", "https://w.example/b"],
	);
	assert.match(prompts[0], /past week/);
	assert.match(prompts[0], /Only cite sources from: a.example/);
	assert.match(prompts[0], /Do not cite sources from: b.example/);
	await fresh.search("q", { provider: "gemini", recencyFilter: "day", domainFilter: ["-only.example"] });
	await fresh.search("q", { provider: "gemini", recencyFilter: "month", domainFilter: ["only.example"] });
	await fresh.search("q", { provider: "gemini", recencyFilter: "year" });
	assert.match(prompts[1], /past 24 hours/);
	world.webText = new Error("This operation was aborted");
	await expect(fresh.search("q", { provider: "gemini" })).rejects.toThrow(/aborted/);
	world.webText = new Error("cookie rejected");
	await expect(fresh.search("q", { provider: "gemini" })).rejects.toThrow(/Gemini Web: cookie rejected/);
	world.webText = "text";
	world.webCookies = null;
	world.webDiagnostic = "no cookies found";
	await expect(fresh.search("q", { provider: "gemini" })).rejects.toThrow(/Gemini Web: no cookies found/);
	world.webDiagnostic = null;
	await expect(fresh.search("q", { provider: "gemini" })).rejects.toThrow(/Gemini search unavailable/);
	void mod;
});

test("errors are classified for configured routing", async () => {
	const mod = await load({ searchRouting: { providers: ["brave", "kagi"], fallbackOn: ["quota"] } });
	const { CredentialResolutionError } = await import("../src/credential-source.ts");
	const classify = async (provider: string, error: unknown) => {
		// Only "transient" keeps routing going, so an exhausted run means the error classified as transient.
		const fresh = await load({ searchRouting: { providers: [provider], fallbackOn: ["transient"] } });
		fake(provider).available = true;
		fake(provider).impl = async () => {
			throw error;
		};
		const thrown = await fresh.search("q").catch((err: unknown) => err);
		return (thrown as { kind?: string }).kind ?? "transient";
	};
	const cases: [string, unknown, string][] = [
		["brave", new CredentialResolutionError("Brave", "command-failed"), "credential"],
		["brave", new Error("API key not found"), "credential"],
		["brave", new Error("This operation was aborted"), "aborted"],
		["openai", new AlphaUnsupported("no alpha"), "unsupported"],
		["xai", new Error("xAI error 403: spending limit reached"), "quota"],
		["xai", new Error("xAI error 403: forbidden"), "auth"],
		["brave", new Error("Brave error 401"), "auth"],
		["openai", new Error("OpenAI error 400: web_search tool is not supported"), "unsupported"],
		["brave", new Error("Brave error 422"), "invalid-request"],
		["brave", new Error("Brave error 402"), "quota"],
		["tavily", new Error("Tavily error 432"), "quota"],
		["brave", new Error("Brave error 503"), "transient"],
		["brave", new Error("Brave error 408"), "transient"],
		["brave", new Error("too many requests"), "quota"],
		["brave", new Error("permission denied"), "auth"],
		["brave", new Error("Bad Request"), "invalid-request"],
		["brave", new Error("invalid json from upstream"), "invalid-response"],
		["brave", new Error("service unavailable"), "transient"],
		["brave", new TypeError("something odd"), "network"],
		["brave", new Error("ECONNRESET"), "network"],
		["brave", new Error("Invalid config value"), "config"],
		["brave", new Error("who knows"), "unknown"],
		["brave", "plain string", "unknown"],
		["openai", new Error("OpenAI API stream error: rate_limit_exceeded"), "quota"],
		["openai", new Error("OpenAI API stream error: usage limit reached"), "quota"],
		["openai", new Error("OpenAI API stream error: authentication_error"), "auth"],
		["openai", new Error("OpenAI API stream error: invalid_api_key"), "auth"],
		["openai", new Error("OpenAI API stream error: internal_error"), "transient"],
		["openai", new Error("OpenAI API stream error: overloaded"), "transient"],
		["openai", new Error("OpenAI API stream error: something_else"), "invalid-response"],
	];
	for (const [provider, error, kind] of cases) {
		assert.equal(await classify(provider, error), kind, `${provider}: ${String(error)}`);
	}
	void mod;
});

test("configured routing walks providers, honors fallbackOn and reports exhaustion", async () => {
	const mod = await load({
		searchRouting: {
			providers: ["brave", "openai", "kagi"],
			fallbackOn: ["quota", "transient"],
			useCurrentModel: true,
		},
	});
	assert.deepEqual(mod.getConfiguredSearchRouting()?.providers, ["brave", "openai", "kagi"]);
	fake("brave").available = false;
	fake("openai-current").impl = async () => ok("current model");
	world.currentModelEligible = true;
	fake("openai").available = true;
	assert.equal((await mod.search("q")).answer, "current model");
	world.currentModelEligible = false;
	fake("kagi").available = true;
	fake("kagi").impl = async () => ok("from kagi");
	assert.equal((await mod.search("q")).answer, "from kagi");
	fake("kagi").impl = failing("Kagi error 429");
	await expect(mod.search("q")).rejects.toThrow(
		/Configured search routing exhausted:\n {2}- brave: unavailable\n {2}- openai: unavailable\n {2}- kagi \[quota\]/,
	);
	fake("kagi").impl = failing("Kagi error 401");
	await expect(mod.search("q")).rejects.toMatchObject({ kind: "auth" });
});

test("configured routing ignores invalid domain filters and stops at its deadline", async () => {
	const mod = await load({ searchRouting: { providers: ["brave"], fallbackOn: ["domain-miss"], timeoutMs: 1000 } });
	fake("brave").available = true;
	fake("brave").impl = async () => ok("kept");
	assert.equal((await mod.search("q", { domainFilter: ["   "] })).answer, "kept");
	const deadline = new AbortController();
	vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
	const availability = fake("brave");
	Object.defineProperty(availability, "available", {
		configurable: true,
		get: () => {
			deadline.abort();
			return true;
		},
	});
	try {
		await expect(mod.search("q")).rejects.toThrow(/brave: routing timeout after 1000ms/);
		const caller = new AbortController();
		vi.mocked(AbortSignal.timeout).mockReturnValue(new AbortController().signal);
		Object.defineProperty(availability, "available", {
			configurable: true,
			get: () => {
				caller.abort();
				return true;
			},
		});
		await expect(mod.search("q", { signal: caller.signal })).rejects.toThrow(/Aborted/);
		vi.mocked(AbortSignal.timeout).mockReturnValue(deadline.signal);
	} finally {
		Object.defineProperty(availability, "available", { configurable: true, writable: true, value: true });
	}
	await expect(mod.search("q")).rejects.toThrow(/routing timeout after 1000ms/);
});

test("every provider reports availability to configured routing", async () => {
	const mod = await load({
		searchRouting: {
			providers: [...(await load()).RESOLVED_SEARCH_PROVIDERS].filter((provider) => provider !== "gemini"),
			fallbackOn: ["quota"],
		},
	});
	const diagnostic = await mod.search("q").catch((err: Error) => err.message);
	for (const provider of mod.RESOLVED_SEARCH_PROVIDERS) {
		if (provider !== "gemini") assert.match(String(diagnostic), new RegExp(`${provider}: unavailable`), provider);
	}
	const withGemini = await load({ searchRouting: { providers: ["gemini"], fallbackOn: ["quota"] } });
	assert.match(String(await withGemini.search("q").catch((err: Error) => err.message)), /gemini: unavailable/);
	world.geminiApi = true;
	world.webCookies = null;
	world.webAvailableThrows = true;
	assert.match(String(await withGemini.search("q").catch((err: Error) => err.message)), /gemini|Gemini/);
	const viaWeb = await load({ searchRouting: { providers: ["gemini"], fallbackOn: ["quota"] } });
	world.webAvailableThrows = true;
	assert.match(String(await viaWeb.search("q").catch((err: Error) => err.message)), /unavailable/);
	world.webAvailableThrows = false;
	world.webCookies = { cookies: {}, warnings: [] };
	world.webText = "routed through web";
	assert.equal((await viaWeb.search("q")).answer, "routed through web");
});

test("the all provider fans out, merges and reports partial failures", async () => {
	const mod = await load();
	await expect(mod.search("q", { provider: "all" })).rejects.toThrow(
		/No configured search provider available for provider "all"/,
	);
	for (const name of ["searxng", "exa", "brave", "kagi"]) fake(name).available = true;
	world.geminiApi = true;
	world.apiKey = "key";
	world.fetchGemini = async () => json({ candidates: [{ content: { parts: [{ text: "gemini says" }] } }] });
	fake("searxng").impl = async () => ({
		answer: "",
		results: [{ title: "A", url: "https://dup.example/", snippet: "" }],
		inlineContent: [{ url: "https://dup.example/", title: "", content: "c", error: null }],
	});
	fake("exa").impl = async () => ({
		answer: "exa",
		results: [
			{ title: "A2", url: "https://dup.example/", snippet: "" },
			{ title: "B", url: "https://b.example/", snippet: "" },
		],
		inlineContent: [
			{ url: "https://dup.example/", title: "", content: "again", error: null },
			{ url: "https://b.example/", title: "", content: "bee", error: null },
		],
	});
	fake("brave").impl = failing("Brave error 500");
	fake("kagi").impl = failing("Kagi error 500");
	const merged = await mod.search("q", { provider: "all" });
	assert.equal(merged.provider, "all");
	assert.match(merged.answer, /## SearXNG\n\n\(No answer text returned\.\)/);
	assert.match(merged.answer, /## Provider errors/);
	assert.equal(merged.results.length, 2);
	assert.equal(merged.inlineContent?.length, 2);
	assert.equal(merged.providerErrors?.length, 2);
	const clean = await mod.search("q", { provider: ["searxng", "exa"] });
	assert.equal(clean.providerErrors, undefined);
	const controller = new AbortController();
	fake("exa").impl = async () => {
		controller.abort();
		return ok();
	};
	await expect(mod.search("q", { provider: "all", signal: controller.signal })).rejects.toThrow(/Aborted/);
});

test("the all provider falls back to configured routing only when every failure is routable", async () => {
	const mod = await load({
		searchRouting: { providers: ["brave", "kagi", "exa"], fallbackOn: ["transient"] },
		webSearch: {},
	});
	fake("brave").available = true;
	fake("brave").impl = failing("Brave error 503");
	fake("kagi").available = true;
	fake("kagi").impl = failing("Kagi error 503");
	fake("exa").available = true;
	fake("exa").impl = async () => ok("routed answer");
	const routed = await mod.search("q", { provider: ["brave", "kagi"], providerFromConfig: true });
	assert.equal(routed.answer, "routed answer");
	fake("brave").impl = failing("Brave error 401");
	await expect(mod.search("q", { provider: ["brave", "kagi"], providerFromConfig: true })).rejects.toThrow(
		/Selected-provider search failed/,
	);
	fake("brave").impl = failing("Brave error 503");
	fake("exa").impl = failing("Exa error 503");
	await expect(mod.search("q", { provider: ["brave", "kagi"], providerFromConfig: true })).rejects.toThrow(
		/Selected-provider search failed:[\s\S]*Configured search routing exhausted/,
	);
	const nothingLeft = await load({ searchRouting: { providers: ["brave", "kagi"], fallbackOn: ["transient"] } });
	fake("brave").impl = failing("Brave error 503");
	fake("kagi").impl = failing("Kagi error 503");
	await expect(nothingLeft.search("q", { provider: ["brave", "kagi"], providerFromConfig: true })).rejects.toThrow(
		/no untried providers/,
	);
	const aborting = await load({ searchRouting: { providers: ["brave", "kagi", "exa"], fallbackOn: ["transient"] } });
	fake("brave").impl = failing("Brave error 503");
	fake("kagi").impl = failing("Kagi error 503");
	fake("exa").available = true;
	fake("exa").impl = failing("This operation was aborted");
	await expect(aborting.search("q", { provider: ["brave", "kagi"], providerFromConfig: true })).rejects.toThrow(
		/aborted/,
	);
	const perCall = await load({ searchRouting: { providers: ["brave", "kagi", "exa"], fallbackOn: ["transient"] } });
	fake("brave").impl = failing("Brave error 503");
	fake("kagi").impl = failing("Kagi error 503");
	await expect(perCall.search("q", { provider: ["brave", "kagi"], providerFromConfig: false })).rejects.toThrow(
		/Selected-provider search failed/,
	);
});

test("automatic selection tries searxng, OpenAI, Exa and then the remaining providers", async () => {
	const mod = await load();
	await expect(mod.search("q")).rejects.toThrow(/No search provider available/);

	fake("searxng").available = true;
	fake("searxng").impl = async () => ok("searx");
	assert.equal((await mod.search("q")).provider, "searxng");
	fake("searxng").impl = async () => ({ answer: "  ", results: [] });
	fake("exa").available = true;
	fake("exa").impl = async () => ok("exa answer");
	assert.equal((await mod.search("q")).provider, "exa");

	// OpenAI goes first without a Pi context and after Exa with an unrelated model.
	fake("openai").available = true;
	fake("openai").impl = async () => ok("openai answer");
	assert.equal((await mod.search("q")).provider, "openai");
	world.subscription = false;
	assert.equal((await mod.search("q", { extensionContext: {} as never })).provider, "exa");
	fake("exa").impl = async () => null;
	assert.equal((await mod.search("q", { extensionContext: {} as never })).provider, "openai");
	world.subscription = true;
	fake("openai").impl = failing("OpenAI down");
	fake("exa").impl = failing("Exa down");
	fake("searxng").available = false;
	fake("brave").available = true;
	fake("brave").impl = failing("Brave down");
	await expect(mod.search("q", { extensionContext: {} as never })).rejects.toThrow(
		/Auto provider search failed:\n {2}- SearXNG|OpenAI: OpenAI down/,
	);
	fake("openai").impl = failing("This operation was aborted");
	await expect(mod.search("q")).rejects.toThrow(/aborted/);
	fake("openai").impl = failing("OpenAI down");
	fake("exa").impl = failing("This operation was aborted");
	await expect(mod.search("q")).rejects.toThrow(/aborted/);
	const { CredentialResolutionError } = await import("../src/credential-source.ts");
	fake("exa").impl = async () => {
		throw new CredentialResolutionError("Exa", "command-failed");
	};
	await expect(mod.search("q")).rejects.toThrow(/credential resolution failed/);
	fake("exa").impl = failing("Exa down");
	fake("openai").available = new Error("openai availability probe failed");
	await expect(mod.search("q")).rejects.toThrow(/Auto provider search failed/);
	fake("openai").available = true;
	fake("brave").impl = failing("This operation was aborted");
	await expect(mod.search("q")).rejects.toThrow(/aborted/);
});

test("automatic selection falls through to later providers and Gemini, keeping the first empty answer", async () => {
	const mod = await load();
	const names = [
		"brave",
		"parallel",
		"tinyfish",
		"search1api",
		"searchinfinity",
		"querit",
		"tavily",
		"firecrawl",
		"jina",
		"serpdive",
		"kagi",
		"bocha",
		"ollama",
		"perplexity",
	];
	for (const name of names) {
		for (const other of names) fake(other).available = other === name;
		fake(name).impl = async () => ok(`from ${name}`);
		assert.equal((await mod.search("q")).provider, name);
	}
	for (const name of names) fake(name).available = false;
	world.geminiApi = true;
	world.apiKey = "key";
	world.fetchGemini = async () => json({ candidates: [{ content: { parts: [{ text: "gemini answer" }] } }] });
	assert.equal((await mod.search("q")).provider, "gemini");
	world.fetchGemini = async () => json({ candidates: [] });
	await expect(mod.search("q", { provider: "gemini", model: "gemini-3.6-flash" })).rejects.toThrow(
		/Gemini API returned no answer or sources/,
	);
	world.geminiApi = true;
	fake("searxng").available = true;
	fake("searxng").impl = async () => ({ answer: "", results: [] });
	const empty = await mod.search("q");
	assert.equal(empty.provider, "searxng");
	fake("searxng").available = false;
	world.fetchGemini = async () => {
		throw new Error("Gemini API error 500");
	};
	await expect(mod.search("q")).rejects.toThrow(/No search provider available/);
	const { CredentialResolutionError } = await import("../src/credential-source.ts");
	world.fetchGemini = async () => {
		throw new CredentialResolutionError("Gemini", "command-failed");
	};
	await expect(mod.search("q")).rejects.toThrow(/Auto provider search failed:\n {2}- Gemini: /);
	world.fetchGemini = async () => {
		throw new Error("This operation was aborted");
	};
	await expect(mod.search("q")).rejects.toThrow(/aborted/);
	const restricted = await load({ webSearch: { allowedProviders: ["gemini"] } });
	world.geminiApi = true;
	world.apiKey = "key";
	world.fetchGemini = async () => json({ candidates: [{ content: { parts: [{ text: "only gemini" }] } }] });
	assert.equal((await restricted.search("q")).provider, "gemini");
	const noGemini = await load({ webSearch: { allowedProviders: ["brave"] } });
	await expect(noGemini.search("q")).rejects.toThrow(/No search provider available/);
	void names;
});

test("small configuration and dispatch edges", async () => {
	withConfig(undefined);
	reset();
	install();
	const none = await freshImport<Mod>("gemini-search.ts");
	assert.equal(none.getConfiguredSearchRouting(), undefined);
	none.assertSearchProviderSelectionAllowed("exa");
	const blank = await load({ searchModel: "   " });
	assert.equal(blank.getConfiguredSearchRouting(), undefined);
	const bad = await load({ searchRouting: { providers: [5], fallbackOn: ["quota"] } });
	expect(() => bad.getAllowedSearchProviders()).toThrow(/invalid provider: 5/);
	const routed = await load({ searchRouting: { providers: ["brave"], fallbackOn: ["quota"] } });
	const { SearchProviderError } = routed;
	fake("brave").available = true;
	fake("brave").impl = async () => {
		throw new SearchProviderError("brave", "network", "already classified", undefined, undefined);
	};
	await expect(routed.search("q")).rejects.toMatchObject({ kind: "network" });
});

test("the all provider covers its Gemini branch, label and optional inline content", async () => {
	const mod = await load();
	fake("exa").available = true;
	fake("exa").impl = failing("Exa down");
	world.geminiApi = true;
	world.apiKey = "key";
	world.fetchGemini = async () => json({ candidates: [] });
	await expect(mod.search("q", { provider: "all" })).rejects.toThrow(
		/All-provider search failed:[\s\S]*Gemini: Gemini API search returned no results/,
	);
	fake("exa").impl = async () => ok("plain");
	world.fetchGemini = async () => json({ candidates: [{ content: { parts: [{ text: "g" }] } }] });
	const response = await mod.search("q", { provider: "all" });
	assert.equal(response.inlineContent, undefined);
});

test("OpenAI is tried after Exa and may decline", async () => {
	const mod = await load();
	fake("openai").available = false;
	fake("exa").available = true;
	fake("exa").impl = async () => null;
	await expect(mod.search("q", { extensionContext: {} as never })).rejects.toThrow(/No search provider available/);
});

test("Gemini web failures that are not Error instances are reported", async () => {
	const mod = await load();
	world.webCookies = { cookies: {}, warnings: [] };
	world.webThrow = "string web failure";
	await expect(mod.search("q", { provider: "gemini" })).rejects.toThrow(/Gemini Web: string web failure/);
});

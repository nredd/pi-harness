import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";

type OpenAI = typeof import("../src/openai-search.ts");
const KEY = "synthetic-openai-key";

async function openai(config?: unknown, env: Record<string, string | undefined> = {}) {
	withConfig(config, { OPENAI_API_KEY: undefined, ...env });
	return freshImport<OpenAI>("openai-search.ts");
}

const sse = (events: unknown[]) =>
	new Response(events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n`).join("\n"));
const searchCall = { type: "web_search_call", action: { sources: [{ url: "https://a.example/1", title: "A" }] } };
const message = (text: string, annotations?: unknown) => ({
	type: "message",
	content: [{ type: "output_text", text, ...(annotations === undefined ? {} : { annotations }) }],
});
const done = (item: unknown) => ({ type: "response.output_item.done", item });
const okSse = () => sse([done(searchCall), done(message("answer"))]);

const jwt = (payload: unknown) => `h.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.s`;

function piCtx(models: unknown[], resolved: unknown = { ok: true, apiKey: KEY }, extra: Record<string, unknown> = {}) {
	return {
		modelRegistry: {
			getAll: () => models,
			getApiKeyAndHeaders: async () => resolved,
		},
		...extra,
	} as never;
}
const gpt = (id: string, provider = "openai", extra: Record<string, unknown> = {}) => ({
	provider,
	id,
	baseUrl: "https://api.openai.com/v1",
	...extra,
});

test("current-model eligibility requires an HTTPS official OpenAI endpoint", async () => {
	const s = await openai();
	assert.equal(
		s.isCurrentModelHostedSearchEligible({
			model: { id: "gpt-5", provider: "openai", api: "openai-responses", baseUrl: "http://api.openai.com/v1" },
		} as never),
		false,
	);
	assert.equal(s.isCurrentModelHostedSearchEligible(), false);
	assert.equal(s.isOpenAISubscriptionModelSelected(), false);
});

test("current-model search reports authentication problems", async () => {
	const s = await openai();
	const model = { id: "gpt-5", provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" };
	const run = (resolved: unknown, signal?: AbortSignal) =>
		s.searchWithCurrentModelOpenAI("q", { signal }, {
			model,
			modelRegistry: { getApiKeyAndHeaders: async () => resolved },
		} as never);
	await assert.rejects(run({ ok: false, error: "no creds" }), /authentication failed: no creds/);
	await assert.rejects(run({ ok: true }), /API key unavailable/);
	await assert.rejects(s.searchWithCurrentModelOpenAI("q"), /requires an extension context/);
	const controller = new AbortController();
	await assert.rejects(
		s.searchWithCurrentModelOpenAI("q", { signal: controller.signal }, {
			model,
			modelRegistry: {
				getApiKeyAndHeaders: async () => {
					controller.abort();
					return { ok: true, apiKey: KEY };
				},
			},
		} as never),
		(error: Error) => error.name === "AbortError" || /abort/i.test(error.message),
	);
	stubFetch(okSse());
	const out = await s.searchWithCurrentModelOpenAI("q", {}, {
		model,
		modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: KEY }) },
	} as never);
	assert.equal(out.answer, "answer");
});

test("OpenAI config validation reports malformed values", async () => {
	await assert.rejects((await openai("{nope")).searchWithOpenAI("q"), /Failed to parse/);
	for (const [config, pattern] of [
		[{ openaiResponsesUrl: 5 }, /absolute http\(s\) URL/],
		[{ openaiResponsesUrl: "ftp://x.test/" }, /must use http or https/],
		[{ openaiResponsesUrl: "http://opencode.ai/v1/responses" }, /HTTPS for opencode\.ai/],
		[{ openaiUseProviderBaseUrl: "yes" }, /must be a boolean/],
		[{ openaiSearchModel: " " }, /non-empty string/],
		[{ openaiSearchProviders: [""] }, /non-empty Pi provider ids/],
		[{ openaiUseAlphaSearch: "yes", openaiApiKey: KEY }, /must be a boolean/],
	] as const) {
		const s = await openai(config);
		stubFetch(okSse());
		await assert.rejects(
			s.searchWithOpenAI("q", {}, piCtx([])).catch((e: Error) => {
				if (!pattern.test(e.message)) return s.resolveOpenAIAuth().then(() => assert.fail(`no error for ${e.message}`));
				throw e;
			}),
			pattern,
		);
	}
	assert.equal(
		await (await openai({ openaiResponsesUrl: "  " })).isOpenAISearchAvailable().catch(() => "threw"),
		"threw",
	);
});

test("OpenAI reports missing credentials", async () => {
	const s = await openai();
	await assert.rejects(s.searchWithOpenAI("q"), /OpenAI web search unavailable/);
	assert.equal(await s.resolveOpenAIAuth(), undefined);
	assert.equal(await s.isOpenAISearchAvailable(), false);
});

test("Pi credential resolution skips unusable providers and rethrows host faults", async () => {
	const s = await openai({ openaiApiKey: KEY });
	const throwing = {
		getAll: () => [gpt("gpt-5")],
		getApiKeyAndHeaders: async () => {
			throw new Error("registry down");
		},
	};
	assert.equal((await s.resolveOpenAIAuth({ modelRegistry: throwing } as never))?.apiKey, KEY);
	assert.equal(
		(
			await s.resolveOpenAIAuth({
				modelRegistry: {
					getAll: () => {
						throw new Error("no models");
					},
				},
			} as never)
		)?.apiKey,
		KEY,
	);
	assert.equal((await s.resolveOpenAIAuth(piCtx([gpt("gpt-5")], { ok: true, apiKey: "" })))?.apiKey, KEY);
	assert.equal((await s.resolveOpenAIAuth(piCtx([gpt("gpt-5")], { ok: false })))?.apiKey, KEY);
	assert.equal((await s.resolveOpenAIAuth(piCtx([gpt("other", "elsewhere")])))?.apiKey, KEY);
	const auth = await s.resolveOpenAIAuth(piCtx([gpt("gpt-5")], { ok: true, apiKey: "pi-key" }));
	assert.deepEqual(auth?.headers, {});
	assert.equal(auth?.apiKey, "pi-key");
	await assert.rejects(s.resolveOpenAIAuth(piCtx([null])), TypeError);
	await assert.rejects(s.isOpenAISearchAvailable(piCtx([null])), TypeError);
});

test("Pi credentials with custom base URLs need explicit opt-in", async () => {
	const s = await openai({ openaiApiKey: KEY });
	const gateway = gpt("gpt-5", "openai", { baseUrl: "https://gateway.example/v1" });
	await assert.rejects(s.resolveOpenAIAuth(piCtx([gateway])), /cannot reuse Pi credentials with a custom baseUrl/);
	assert.equal(await s.isOpenAISearchAvailable(piCtx([gateway])), false);
	const withJwt = await s.resolveOpenAIAuth(
		piCtx([gateway], { ok: true, apiKey: jwt({ "https://api.openai.com/auth": { chatgpt_account_id: " acc " } }) }),
	);
	assert.equal(withJwt?.useCodexEndpoint, true);
	const unparsable = gpt("gpt-5", "openai", { baseUrl: "not a url" });
	await assert.rejects(s.resolveOpenAIAuth(piCtx([unparsable])), /custom baseUrl/);
	const resolvedBase = await s.resolveOpenAIAuth(
		piCtx([gpt("gpt-5")], { ok: true, apiKey: "k2", baseUrl: "https://api.openai.com/v1/", headers: { "X-A": "1" } }),
	);
	assert.equal(resolvedBase?.headers["X-A"], "1");
});

test("provider base URLs are validated and reused", async () => {
	const s = await openai({ openaiUseProviderBaseUrl: true });
	const make = (baseUrl: unknown, provider = "openai") => piCtx([gpt("gpt-5", provider, { baseUrl })]);
	for (const baseUrl of [undefined, "", "   ", "not a url", "ftp://x.test/v1", "http://opencode.ai/v1"]) {
		await assert.rejects(s.resolveOpenAIAuth(make(baseUrl)), /OpenAI search configuration/, String(baseUrl));
		assert.equal(await s.isOpenAISearchAvailable(make(baseUrl)), false);
	}
	assert.equal(
		(await s.resolveOpenAIAuth(make("https://gw.example/v1/responses")))?.responsesUrl,
		"https://gw.example/v1/responses",
	);
	assert.equal(
		(await s.resolveOpenAIAuth(make("https://gw.example")))?.responsesUrl,
		"https://gw.example/v1/responses",
	);
	assert.equal(
		(await s.resolveOpenAIAuth(make("https://chatgpt.com/backend-api", "openai-codex")))?.responsesUrl,
		"https://chatgpt.com/backend-api/codex/responses",
	);
	assert.equal(
		(await s.resolveOpenAIAuth(make("https://gw.example/custom/")))?.responsesUrl,
		"https://gw.example/custom/responses",
	);
	await assert.rejects(s.resolveOpenAIAuth(), /requires selected Pi provider credentials/);
	assert.equal(await s.isOpenAISearchAvailable(), false);
	// An invalid first provider is skipped when a later one resolves.
	const mixed = piCtx([
		gpt("gpt-5", "openai-codex", { baseUrl: "not a url" }),
		gpt("gpt-5", "openai", { baseUrl: "https://gw.example/v1" }),
	]);
	assert.equal((await s.resolveOpenAIAuth(mixed))?.provider, "openai");
});

test("Codex JWTs select the Codex endpoint and account header", async () => {
	const s = await openai({ openaiApiKey: jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acc-1" } }) });
	const calls = stubFetch(okSse());
	await s.searchWithOpenAI("q");
	assert.equal(calls[0]?.url, "https://chatgpt.com/backend-api/codex/responses");
	assert.equal(new Headers(calls[0]?.init?.headers).get("chatgpt-account-id"), "acc-1");
	for (const payload of [
		{ "https://api.openai.com/auth": { chatgpt_account_id: "  " } },
		{ "https://api.openai.com/auth": "str" },
		null,
		5,
	]) {
		const t = await openai({ openaiApiKey: jwt(payload) });
		const seen = stubFetch(okSse());
		await t.searchWithOpenAI("q");
		assert.equal(new Headers(seen[0]?.init?.headers).has("chatgpt-account-id"), false);
	}
	for (const token of ["a.!!!.c", "a..c", "only-one-part", `a.${Buffer.from("not json").toString("base64url")}.c`]) {
		const t = await openai({ openaiApiKey: token.padEnd(8, "x") });
		const seen = stubFetch(okSse());
		await t.searchWithOpenAI("q");
		assert.equal(seen[0]?.url, "https://api.openai.com/v1/responses");
	}
});

test("request shaping: filters, recency, result counts and headers", async () => {
	const s = await openai({ openaiApiKey: KEY });
	let calls = stubFetch(okSse());
	await s.searchWithOpenAI("q", {
		domainFilter: ["", "a.example", "-b.example"],
		recencyFilter: "year",
		numResults: 99,
	});
	let body = JSON.parse(String(calls[0]?.init?.body));
	assert.deepEqual(body.tools[0].filters, { allowed_domains: ["a.example"], blocked_domains: ["b.example"] });
	assert.match(body.instructions, /past year/);
	assert.match(body.instructions, /around 20 distinct/);
	calls = stubFetch(okSse());
	await s.searchWithOpenAI("q", { domainFilter: ["a.example"] });
	assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)).tools[0].filters, { allowed_domains: ["a.example"] });
	calls = stubFetch(okSse());
	await s.searchWithOpenAI("q", { domainFilter: ["-b.example"] });
	assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)).tools[0].filters, { blocked_domains: ["b.example"] });
	calls = stubFetch(okSse());
	await s.searchWithOpenAI("q", { domainFilter: ["", "  "], numResults: -3 });
	body = JSON.parse(String(calls[0]?.init?.body));
	assert.equal("filters" in body.tools[0], false);
	const withHeaders = await s.resolveOpenAIAuth(
		piCtx([gpt("gpt-5")], { ok: true, apiKey: KEY, headers: { "X-Keep": "v", "X-Null": null } }),
	);
	assert.equal(withHeaders?.headers["X-Null"], null);
	calls = stubFetch(okSse());
	await s.searchWithOpenAI(
		"q",
		{},
		piCtx([gpt("gpt-5")], { ok: true, apiKey: KEY, headers: { "X-Keep": "v", "X-Null": null } }),
	);
	assert.equal(new Headers(calls[0]?.init?.headers).get("x-keep"), "v");
	assert.equal(new Headers(calls[0]?.init?.headers).has("x-null"), false);
});

test("response parsing: JSON bodies, arrays and stream edge cases", async () => {
	const s = await openai({ openaiApiKey: KEY });
	const answerOf = async (response: Response) => {
		stubFetch(response);
		return s.searchWithOpenAI("q");
	};
	assert.equal((await answerOf(json({ output: [searchCall, message("from json")] }))).answer, "from json");
	assert.equal((await answerOf(json([searchCall, message("from array")]))).answer, "from array");
	await assert.rejects(answerOf(json({ output: "nope" })), /no web_search_call/);
	await assert.rejects(answerOf(new Response("{broken")), /invalid JSON/);
	await assert.rejects(
		answerOf(new Response("event: ping\n\ndata: \ndata: [DONE]\ndata: {nope\n")),
		/no parseable response output/,
	);
	await assert.rejects(answerOf(new Response("")), /no parseable response output/);

	const completed = (response: unknown, type = "response.completed") => ({ type, response });
	assert.equal(
		(
			await answerOf(
				sse([{ type: "response.web_search_call.completed" }, completed({ output: [message("done msg")] })]),
			)
		).answer,
		"done msg",
	);
	assert.equal(
		(await answerOf(sse([done(searchCall), completed({ output: [] }), done(message("late"))]))).answer,
		"late",
	);
	await assert.rejects(
		answerOf(
			sse([
				completed({ output: [searchCall, message("x")] }, "response.done"),
				completed({ error: null }, "response.failed"),
			]),
		),
		/stream failed with no error payload/,
	);
	assert.equal((await answerOf(sse([completed({ output: [searchCall, message("with call")] })]))).answer, "with call");
	await assert.rejects(answerOf(sse([completed({ output: [message("no call")] })])), /no web_search_call/);
	await assert.rejects(answerOf(sse([done(message("only items"))])), /no web_search_call/);
	await assert.rejects(
		answerOf(sse([completed({ status: "incomplete" }, "response.incomplete"), done(message("x"))])),
		/no web_search_call|no answer/,
	);
	assert.equal(
		(await answerOf(sse([{ type: "response.output_item.done", item: null }, done(searchCall), done(message("kept"))])))
			.answer,
		"kept",
	);
});

test("stream errors are described from every error shape", async () => {
	const s = await openai({ openaiApiKey: KEY });
	const fails = async (events: unknown[]) => {
		stubFetch(sse(events));
		return s.searchWithOpenAI("q").then(
			() => "no error",
			(e: Error) => e.message,
		);
	};
	assert.match(await fails([{ type: "error", error: "string error" }]), /stream error: string error/);
	assert.match(await fails([{ type: "error", message: "top level", code: "c1" }]), /\(c1\): top level/);
	assert.match(await fails([{ type: "error" }]), /OpenAI API stream failed/);
	assert.match(
		await fails([{ type: "error", error: { type: "t", code: "c", message: "  " } }]),
		/\(t\/c\): OpenAI API stream failed/,
	);
	assert.match(await fails([{ type: "response.completed", response: { error: { message: "resp err" } } }]), /resp err/);
});

test("results come from annotations, search calls and fall back to cleaned URLs", async () => {
	const s = await openai({ openaiApiKey: KEY });
	const long = "w".repeat(500);
	stubFetch(
		sse([
			done(null),
			done({ type: "other" }),
			done({ type: "message", content: "nope" }),
			done({ type: "message", content: [null, 5, { text: "plain" }, { annotations: [] }] }),
			done({
				type: "message",
				content: [
					{ text: 5, annotations: [{ type: "url_citation", url: "https://x.example/?utm_source=openai" }] },
					{
						text: `${long} [md](http://m)`,
						annotations: [
							null,
							5,
							{ type: "x" },
							{
								type: "url_citation",
								url: "https://b.example/2?utm_source=openai",
								title: "B",
								start_index: 0,
								end_index: 3,
							},
							{ type: "url_citation", url: "bad url?utm_source=openai", start_index: "x" },
							{ type: "url_citation", url: "  " },
							{ type: "url_citation", url: "https://b.example/2" },
						],
					},
					{
						text: "z".repeat(1000),
						annotations: [{ type: "url_citation", url: "https://t.example/", start_index: 400, end_index: 700 }],
					},
				],
			}),
			done({
				type: "web_search_call",
				action: "act",
				sources: [
					null,
					5,
					{ url: "https://c.example/3", title: "C" },
					{ source_website_url: "https://d.example/4", caption: "D" },
				],
				results: "bad",
			}),
			done({ type: "web_search_call", action: { sources: "bad" } }),
			done({ type: "message", content: [{ text: "  " }, { text: "kept" }] }),
		]),
	);
	const out = await s.searchWithOpenAI("q");
	assert.deepEqual(
		out.results.map((r) => r.url),
		[
			"https://x.example/",
			"https://b.example/2",
			"bad url",
			"https://t.example/",
			"https://c.example/3",
			"https://d.example/4",
		],
	);
	assert.equal(out.results[3]?.snippet.length, 300);
	assert.equal(out.answer, `plain\n${long} [md](http://m)\n${"z".repeat(1000)}\nkept`);
});

test("empty and failed requests surface faithful errors without leaking the key", async () => {
	const s = await openai({ openaiApiKey: KEY });
	stubFetch(sse([done({ type: "web_search_call" })]));
	await assert.rejects(s.searchWithOpenAI("q"), /returned no answer or sources/);
	stubFetch(new Response(`denied ${KEY}`, { status: 401 }));
	await assert.rejects(
		s.searchWithOpenAI("q"),
		(e: Error) => /API error 401/.test(e.message) && !e.message.includes(KEY),
	);
	stubFetch(new DOMException("aborted", "AbortError"));
	await assert.rejects(s.searchWithOpenAI("q", { signal: new AbortController().signal }), /aborted/);
	stubFetch(Object.assign(new TypeError(`fail ${KEY}`), { name: "Named" }));
	await assert.rejects(s.searchWithOpenAI("q"), (e: Error) => !e.message.includes(KEY) && e.name === "Named");
	stubFetch(() => {
		throw `raw ${KEY}`;
	});
	await assert.rejects(s.searchWithOpenAI("q"), (e: Error) => !e.message.includes(KEY) && e.name === "Error");
	stubFetch(() => {
		throw "plain";
	});
	await assert.rejects(s.searchWithOpenAI("q"));
});

test("searchWithOpenAI works without options", async () => {
	const s = await openai({ openaiApiKey: KEY });
	stubFetch(okSse());
	assert.equal((await s.searchWithOpenAI("q")).answer, "answer");
});

test("alpha search shapes its body, headers and results", async () => {
	const s = await openai({ openaiApiKey: KEY, openaiUseAlphaSearch: true });
	const calls = stubFetch(
		json({
			output: " text ",
			results: [
				null,
				{ type: "other" },
				{ type: "text_result", url: 5 },
				{ type: "text_result", url: "ftp://x.example/" },
				{ type: "text_result", url: "not a url" },
				{ type: "text_result", url: "https://a.example/1", title: "A", snippet: 5 },
				{ type: "text_result", url: "https://b.example/2", title: "B", snippet: "with snippet" },
			],
		}),
	);
	const out = await s.searchWithOpenAI("q", { domainFilter: ["a.example"], recencyFilter: "week" });
	const body = JSON.parse(String(calls[0]?.init?.body));
	assert.deepEqual(body.commands.search_query[0].domains, ["a.example"]);
	assert.equal(body.commands.search_query[0].recency, 7);
	assert.equal(out.answer, "text");
	assert.equal(out.results[0]?.snippet, "");
	stubFetch(json({ results: [] }));
	await assert.rejects(s.searchWithOpenAI("q"), /no parseable results or plaintext output/);
	stubFetch(json([]));
	await assert.rejects(s.searchWithOpenAI("q"), /invalid response/);
	stubFetch(new Response("nope"));
	await assert.rejects(s.searchWithOpenAI("q"), /invalid JSON/);
	stubFetch(json({ output: "t" }));
	assert.equal((await s.searchWithOpenAI("q", { numResults: 0 })).answer, "t");
	stubFetch(new Response("missing", { status: 404 }));
	await assert.rejects(s.searchWithOpenAI("q"), s.OpenAIAlphaSearchUnsupportedError);
	stubFetch(new Response("boom", { status: 500 }));
	await assert.rejects(s.searchWithOpenAI("q"), (e: Error) => !(e instanceof s.OpenAIAlphaSearchUnsupportedError));
});

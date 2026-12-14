import assert from "node:assert/strict";
import { test } from "vitest";
import { freshImport, json, stubFetch, withConfig } from "./fixtures/harness.ts";

const KEY = "secret-key-123";

async function load(config: unknown = {}, key: string | null = KEY) {
	withConfig(config, { MISTRAL_API_KEY: key ?? undefined });
	return freshImport("mistral-search.ts");
}

const message = (...content: unknown[]) => ({ outputs: [{ type: "message.output", content }] });
const text = (value: string) => ({ type: "text", text: value });
const ref = (extra: Record<string, unknown>) => ({ type: "tool_reference", ...extra });

test("availability needs a credential and a valid model and tool selection", async () => {
	assert.equal((await load({}, null)).isMistralAvailable(), false);
	assert.equal((await load({})).isMistralAvailable(), true);
	assert.equal((await load({ mistralSearchModel: " " })).isMistralAvailable(), false);
	assert.equal((await load({ mistralSearchModel: 3 })).isMistralAvailable(), false);
	assert.equal((await load({ mistralSearchTool: "other" })).isMistralAvailable(), false);
	assert.equal(
		(await load({ mistralSearchTool: "web_search_premium", mistralSearchModel: " m " })).isMistralAvailable(),
		true,
	);
	withConfig("{nope", { MISTRAL_API_KEY: KEY });
	assert.equal((await freshImport("mistral-search.ts")).isMistralAvailable(), false);
});

test("a search runs without any config file or domain filter", async () => {
	withConfig(undefined, { MISTRAL_API_KEY: KEY });
	const mod = await freshImport("mistral-search.ts");
	stubFetch(json(message(ref({ url: "https://a.test/1" }))));
	assert.equal((await mod.searchWithMistral("q")).results.length, 1);
});

test("config problems and a missing key fail the search", async () => {
	withConfig("{nope");
	await assert.rejects(
		(await freshImport("mistral-search.ts")).searchWithMistral("q"),
		/Failed to parse .*web-search\.json/,
	);
	withConfig("[1]");
	await assert.rejects((await freshImport("mistral-search.ts")).searchWithMistral("q"), /expected a JSON object/);
	await assert.rejects((await load({}, null)).searchWithMistral("q"), /Mistral API key not found/);
	await assert.rejects(
		(await load({ mistralSearchModel: "" })).searchWithMistral("q"),
		/mistralSearchModel .* must be a non-empty string/,
	);
	await assert.rejects(
		(await load({ mistralSearchTool: "x" })).searchWithMistral("q"),
		/mistralSearchTool .* must be either/,
	);
	// A config cached by an earlier call is reused after the file is gone.
	const dir = withConfig({ mistralApiKey: "cfg" });
	const mod = await freshImport("mistral-search.ts");
	stubFetch(json(message(text("answer"))));
	await mod.searchWithMistral("q");
	(await import("node:fs")).rmSync(`${dir}/web-search.json`);
	await mod.searchWithMistral("q");
});

test("the request names the configured model and tool and a prompt built from the options", async () => {
	const mod = await load({ mistralSearchModel: " custom ", mistralSearchTool: "web_search_premium" });
	const calls = stubFetch(json(message(text("ok"))));
	await mod.searchWithMistral("topic", {
		recencyFilter: "week",
		numResults: 3,
		domainFilter: ["keep.test", "-drop.test", "keep.test", ""],
	});
	const body = JSON.parse(calls[0].init?.body as string);
	assert.equal(body.model, "custom");
	assert.deepEqual(body.tools, [{ type: "web_search_premium" }]);
	assert.equal(
		body.inputs[0].content,
		"Prefer sources from the past week. Prefer up to 3 distinct sources. Only use sources from: keep.test. Do not use sources from: drop.test.\n\ntopic",
	);
	await mod.searchWithMistral("topic", { recencyFilter: "decade" as never, numResults: 0 });
	assert.match(
		JSON.parse(calls[1].init?.body as string).inputs[0].content,
		/^Prefer sources from the decade\.\n\ntopic$/,
	);
	await mod.searchWithMistral("topic", { numResults: 99 });
	assert.match(JSON.parse(calls[2].init?.body as string).inputs[0].content, /^Prefer up to 20 distinct sources/);
	await mod.searchWithMistral("topic", { numResults: Number.NaN });
	assert.equal(JSON.parse(calls[3].init?.body as string).inputs[0].content, "topic");
	await mod.searchWithMistral("topic", { signal: new AbortController().signal });
});

test("answers join text chunks and sources are de-duplicated, filtered and limited", async () => {
	const mod = await load();
	stubFetch(
		json({
			outputs: [
				null,
				[],
				{ type: "tool.execution" },
				{ type: "message.output", content: "  plain  " },
				{ type: "message.output", content: "   " },
				{ type: "message.output", content: 5 },
				{
					type: "message.output",
					content: [
						null,
						"scalar",
						{ type: "text", text: " first " },
						{ type: "text", text: "  " },
						{ type: "text", text: 4 },
						{ type: "other" },
						ref({ url: "https://a.test/1", title: " A ", description: "da" }),
						ref({ url: "https://a.test/1" }),
						ref({ url: "https://b.test/2" }),
						ref({ url: "https://drop.test/3" }),
						ref({ url: "ftp://c.test/4" }),
						ref({ url: "not a url" }),
						ref({ url: "  " }),
						ref({ url: 5 }),
						ref({ url: "https://d.test/5", title: 3, description: 7 }),
					],
				},
			],
		}),
	);
	const result = await mod.searchWithMistral("q", { numResults: 3, domainFilter: ["-drop.test"] });
	assert.equal(result.answer, "plain\nfirst");
	assert.deepEqual(
		result.results.map((r: any) => [r.title, r.url, r.snippet]),
		[
			["A", "https://a.test/1", "da"],
			["https://b.test/2", "https://b.test/2", ""],
			["https://d.test/5", "https://d.test/5", ""],
		],
	);
	stubFetch(json(message(ref({ url: "https://only.test" }), ref({ url: "https://two.test" }))));
	assert.equal((await mod.searchWithMistral("q", { numResults: 1, domainFilter: ["only.test"] })).results.length, 1);
	stubFetch(json(message(ref({ url: "https://keep.test/1" }), ref({ url: "https://other.test/2" }))));
	assert.equal((await mod.searchWithMistral("q", { domainFilter: ["keep.test"] })).results.length, 1);
});

test("malformed or empty responses are rejected", async () => {
	const mod = await load();
	for (const [body, pattern] of [
		["scalar", /expected an object envelope/],
		[[1], /expected an object envelope/],
		[{ outputs: "no" }, /outputs must be an array/],
		[{ outputs: [] }, /no answer or sources/],
	] as const) {
		stubFetch(json(body));
		await assert.rejects(mod.searchWithMistral("q"), pattern);
	}
	stubFetch(new Response("not json"));
	await assert.rejects(mod.searchWithMistral("q"), /Mistral API returned invalid JSON/);
});

test("transport and HTTP failures are redacted and classified", async () => {
	const mod = await load();
	stubFetch(new Response(`denied ${KEY} token`, { status: 401 }));
	await assert.rejects(
		mod.searchWithMistral("q"),
		(error: Error) => /Mistral API error 401: denied .* token/.test(error.message) && !error.message.includes(KEY),
	);
	const plain = new Error("socket hang up");
	stubFetch(plain);
	await assert.rejects(mod.searchWithMistral("q"), (error) => error === plain);
	stubFetch(new Error(`leaked ${KEY}`));
	await assert.rejects(
		mod.searchWithMistral("q"),
		(error: Error) => !error.message.includes(KEY) && error.name === "Error",
	);
	stubFetch(new DOMException(`The operation was aborted ${KEY}`, "AbortError"));
	await assert.rejects(
		mod.searchWithMistral("q"),
		(error: Error) => error.name === "AbortError" && !error.message.includes(KEY),
	);
	stubFetch(() => {
		throw `text ${KEY}`;
	});
	await assert.rejects(
		mod.searchWithMistral("q"),
		(error: Error) => error instanceof Error && !error.message.includes(KEY),
	);
});

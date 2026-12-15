import assert from "node:assert/strict";
import { test } from "vitest";
import { buildDeterministicSummary, buildSummaryPrompt, generateSummaryDraft } from "../src/summary-review.ts";

const model = { provider: "anthropic", id: "claude-haiku-4-5", api: "x", input: ["text"] };

const query = (overrides: Record<string, unknown> = {}) => ({
	query: "q",
	answer: "an answer",
	results: [{ title: "T", url: "https://a.example/", snippet: "snip" }],
	error: null,
	provider: "p",
	...overrides,
});

function ctx(registry: Record<string, unknown> = {}, scopedModels: unknown[] = []) {
	return {
		modelRegistry: {
			find: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
			getAvailable: () => [model],
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k", headers: { h: "v" } }),
			...registry,
		},
		scopedModels,
	} as never;
}

// A stand-in for the pi-ai `complete` function; the tests only exercise the response shape.
const reply = (content: unknown, extra: Record<string, unknown> = {}) =>
	(async () => ({ stopReason: "stop", content, ...extra })) as never;

test("summary prompt renders errors, missing providers, empty sources and snippet budgets", () => {
	const prompt = buildSummaryPrompt([
		query({ error: "provider down" }) as never,
		query({ provider: undefined, answer: "", results: [] }) as never,
		query({
			answer: "",
			results: Array.from({ length: 30 }, (_, i) => ({
				title: `S${i}`,
				url: `https://e.example/${i}`,
				snippet: i % 2 ? "" : "w ".repeat(400),
			})),
		}) as never,
	]);
	assert.match(prompt, /Status: Error\nError: provider down/);
	assert.match(prompt, /Provider: unknown/);
	assert.match(prompt, /Answer: \(no answer text returned\)\nSources: none/);
	assert.match(prompt, /…/);
});

test("deterministic summaries cover failures, previews, plurals and long source lists", () => {
	assert.match(buildDeterministicSummary([]).summary, /No completed search results/);
	const many = Array.from({ length: 14 }, (_, i) => ({ title: "t", url: `https://e.example/${i}`, snippet: "" }));
	const { summary, meta } = buildDeterministicSummary([
		query({ error: "boom" }) as never,
		query({ query: "blank", answer: "  \n " }) as never,
		query({ query: "only sources", answer: "Sources: https://x.example" }) as never,
		query({ query: "long", answer: "x".repeat(400), results: many }) as never,
		query({ query: "one", answer: "", results: [many[0]] }) as never,
		query({ query: "two", answer: "", results: many.slice(0, 2) }) as never,
		query({ query: "dupe", answer: "short answer", results: [many[0], many[0]] }) as never,
	]);
	assert.match(summary, /- q: failed \(boom\)/);
	assert.match(summary, /- blank: returned 1 source without answer text\./);
	assert.match(summary, /- only sources: returned 1 source without answer text\./);
	assert.match(summary, /- long: x{237}\.\.\./);
	assert.match(summary, /- one: returned 1 source without answer text\./);
	assert.match(summary, /- two: returned 2 sources without answer text\./);
	assert.match(summary, /- dupe: short answer/);
	assert.match(summary, /- \.\.\. and 3 more/);
	assert.equal(meta.fallbackUsed, true);

	const empty = buildDeterministicSummary([query({ results: [] }) as never]).summary;
	assert.match(empty, /Sources\n- None$/);
});

test("summary generation validates its context, selector and credentials", async () => {
	await assert.rejects(generateSummaryDraft([], {} as never), /context unavailable/);
	const bad = await generateSummaryDraft([], ctx({}), undefined, "no-slash");
	assert.match(bad.meta.fallbackReason ?? "", /summary-model-settings-error: Invalid summary model: no-slash/);
	const everything = (provider: string, id: string) => ({ provider, id, api: "x", input: ["text"] });
	const noKey = await generateSummaryDraft(
		[],
		ctx({ find: everything, getApiKeyAndHeaders: async () => ({ ok: false }) }),
		undefined,
		undefined,
		undefined,
		reply([{ text: "x" }]),
	);
	assert.match(
		noKey.meta.fallbackReason ?? "",
		/summary-model-unavailable: none of the \d+ summary models could be used: .*\(no API key\)/,
	);
	const throwing = await generateSummaryDraft(
		[],
		ctx({
			getApiKeyAndHeaders: async () => {
				throw "plain";
			},
		}),
		undefined,
		undefined,
		undefined,
		reply([{ text: "x" }]),
	);
	assert.match(throwing.meta.fallbackReason ?? "", /settings-error: plain/);
	const unavailable = await generateSummaryDraft(
		[],
		ctx({ getAvailable: () => [], find: () => undefined }),
		undefined,
		undefined,
		undefined,
		reply([]),
	);
	assert.match(unavailable.meta.fallbackReason ?? "", /summary-model-unavailable: .*\(not found\)/);
});

test("summary generation maps model responses and failures", async () => {
	const results = [query() as never];
	const run = (completeFn: never, signal?: AbortSignal) =>
		generateSummaryDraft(results, ctx(), signal, undefined, undefined, completeFn);

	const ok = await run(reply([{ text: "A" }, null, { refusal: "R" }, { type: "image" }, { text: "  " }]));
	assert.equal(ok.summary, "A\nR");

	for (const [content, label] of [
		[[{ type: "image" }, null, 5, {}], "image, unknown, unknown, unknown"],
		[[], "none"],
		["not an array", "none"],
	] as const) {
		const failed = await run(reply(content));
		assert.match(failed.meta.fallbackReason ?? "", new RegExp(`empty response \\(content parts: ${label}\\)`));
	}

	const plain = await run((async () => {
		throw "string failure";
	}) as never);
	assert.match(plain.meta.fallbackReason ?? "", /summary-model-unavailable: .*\(string failure\)/);

	await assert.rejects(run((async () => ({ stopReason: "aborted", content: [] })) as never), /Aborted/);
	await assert.rejects(
		run((async () => {
			throw Object.assign(new Error("x"), { name: "AbortError" });
		}) as never),
		(e: Error) => e.name === "AbortError",
	);
	await assert.rejects(
		run((async () => {
			throw new Error("request was Aborted upstream");
		}) as never),
		/aborted upstream/i,
	);
	const nothing = await run((async () => {
		throw null;
	}) as never);
	assert.match(nothing.meta.fallbackReason ?? "", /summary-model-unavailable: .*\(null\)/);
	const blank = await run((async () => {
		throw new Error("");
	}) as never);
	assert.match(blank.meta.fallbackReason ?? "", /summary-model-unavailable: none of the \d+ summary models/);
});

test("strict summary mode without a named model reports an empty candidate list", async () => {
	const outcome = await generateSummaryDraft(
		[query() as never],
		ctx(),
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		{ preferredFallback: false },
	);
	assert.equal(outcome.meta.fallbackReason, "summary-model-unavailable");
});

test("summary generation honours caller aborts and the deadline", async () => {
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(generateSummaryDraft([], ctx(), controller.signal), /Aborted/);

	const mid = new AbortController();
	await assert.rejects(
		generateSummaryDraft([query() as never], ctx(), mid.signal, undefined, undefined, (async () => {
			mid.abort();
			return new Promise(() => {});
		}) as never),
		/Aborted/,
	);

	const slow = await generateSummaryDraft(
		[query() as never],
		ctx(),
		undefined,
		undefined,
		undefined,
		(() => new Promise(() => {})) as never,
		20,
	);
	assert.equal(slow.meta.fallbackReason, "summary-generation-timeout");
});

test("summary generation routes through streamSimple and applies thinking suffixes", async () => {
	const streamed: unknown[] = [];
	const registry = {
		streamSimple: (_model: unknown, _context: unknown, options: unknown) => {
			streamed.push(options);
			return { result: async () => ({ stopReason: "stop", content: [{ text: "streamed" }] }) };
		},
		getSessionId: undefined,
	};
	const context = { ...(ctx(registry) as object), sessionManager: { getSessionId: () => "sess" } } as never;
	const out = await generateSummaryDraft([query() as never], context, undefined, "anthropic/claude-haiku-4-5:off");
	assert.equal(out.summary, "streamed");
	assert.equal((streamed[0] as { sessionId: string }).sessionId, "sess");
	assert.equal("reasoning" in (streamed[0] as object), false);
});

test("summary generation uses the registry complete and the pi-ai defaults", async () => {
	const calls: unknown[] = [];
	const viaRegistry = await generateSummaryDraft(
		[query() as never],
		ctx({
			complete: async (_m: unknown, _c: unknown, options: unknown) => {
				calls.push(options);
				return { stopReason: "stop", content: [{ text: "reg" }] };
			},
		}),
		undefined,
		"anthropic/claude-haiku-4-5:high",
	);
	assert.equal(viaRegistry.summary, "reg");
	assert.equal("apiKey" in (calls[0] as object), false);
	assert.ok("reasoning" in (calls[0] as object));
});

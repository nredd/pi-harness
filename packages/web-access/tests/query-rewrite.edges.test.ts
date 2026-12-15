import assert from "node:assert/strict";
import { test } from "vitest";
import { rewriteSearchQuery } from "../src/query-rewrite.ts";

const haiku = { api: "x", provider: "anthropic", id: "claude-haiku-4-5", input: ["text"] };

function ctx(registry: Record<string, unknown>) {
	return {
		modelRegistry: {
			find: (provider: string, id: string) => (provider === haiku.provider && id === haiku.id ? haiku : undefined),
			getAvailable: () => [haiku],
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }),
			...registry,
		},
		scopedModels: [],
	} as never;
}

test("rewriteSearchQuery throws naming every candidate when none authenticates", async () => {
	const failing = ctx({ getApiKeyAndHeaders: async () => ({ ok: false, error: "no key" }) });
	await assert.rejects(
		rewriteSearchQuery("q", failing, new AbortController().signal),
		/No enabled model available: anthropic\/claude-haiku-4-5, google\/gemini-3\.6-flash, openai\/gpt-5-mini/,
	);
});

test("configured rewrites fail without substituting another model", async () => {
	const signal = new AbortController().signal;
	await assert.rejects(rewriteSearchQuery("q", ctx({}), signal, "current"), /no active Pi session model/);
	await assert.rejects(
		rewriteSearchQuery("q", ctx({}), signal, "example/missing"),
		/model not found: example\/missing/,
	);
	await assert.rejects(
		rewriteSearchQuery(
			"q",
			ctx({ getApiKeyAndHeaders: async () => ({ ok: false }) }),
			signal,
			"anthropic/claude-haiku-4-5",
		),
		/No API key available for query rewrite model/,
	);
});

test("rewriteSearchQuery routes through streamSimple and reads its result", async () => {
	let options: { signal?: AbortSignal } | undefined;
	const signal = new AbortController().signal;
	const text = await rewriteSearchQuery(
		"q",
		ctx({
			streamSimple: (_model: unknown, _context: unknown, opts: { signal?: AbortSignal }) => {
				options = opts;
				return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: " better q " }] }) };
			},
		}),
		signal,
	);
	assert.equal(text, "better q");
	assert.equal(options?.signal, signal);
});

test("rewriteSearchQuery aborts when streamSimple reports an aborted stop", async () => {
	await assert.rejects(
		rewriteSearchQuery(
			"q",
			ctx({ streamSimple: () => ({ result: async () => ({ stopReason: "aborted", content: [] }) }) }),
			new AbortController().signal,
		),
		/Aborted/,
	);
});

test("rewriteSearchQuery rejects an empty or non-array response", async () => {
	for (const content of [undefined, [], [{ type: "image" }, { type: "text", text: 5 }, null]]) {
		await assert.rejects(
			rewriteSearchQuery(
				"q",
				ctx({ streamSimple: () => ({ result: async () => ({ stopReason: "stop", content }) }) }),
				new AbortController().signal,
			),
			/Rewrite returned empty response/,
		);
	}
});

test("rewriteSearchQuery aborts when the signal fires before the provider call", async () => {
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(rewriteSearchQuery("q", ctx({}), controller.signal), /Aborted/);
	await assert.rejects(rewriteSearchQuery("q", ctx({ streamSimple: () => undefined }), controller.signal), /Aborted/);
});

test("rewriteSearchQuery aborts when the signal fires right after the default completer loads", async () => {
	// The signal flips to aborted as awaitWithAbort detaches its listener, i.e. after its own checks.
	let aborted = false;
	const signal = {
		get aborted() {
			return aborted;
		},
		addEventListener() {},
		removeEventListener() {
			aborted = true;
		},
	} as unknown as AbortSignal;
	await assert.rejects(rewriteSearchQuery("q", ctx({}), signal), /Aborted/);
});

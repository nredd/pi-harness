import assert from "node:assert/strict";
import { expect, test, vi } from "vitest";

const complete = vi.fn();
const completeSimple = vi.fn();
vi.mock("@earendil-works/pi-ai/compat", () => ({ complete, completeSimple }));

const { rewriteSearchQuery } = await import("../src/query-rewrite.ts");

test("rewriteSearchQuery falls back to pi-ai complete with the resolved key and headers", async () => {
	const model = { api: "x", provider: "anthropic", id: "claude-haiku-4-5", input: ["text"] };
	complete.mockResolvedValue({ stopReason: "stop", content: [{ type: "text", text: "rewritten" }] });
	const signal = new AbortController().signal;
	const text = await rewriteSearchQuery(
		"q",
		{
			modelRegistry: {
				find: () => model,
				getAvailable: () => [model],
				getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k", headers: { h: "v" } }),
			},
			scopedModels: [],
		} as never,
		signal,
	);
	assert.equal(text, "rewritten");
	expect(complete).toHaveBeenCalledWith(model, expect.anything(), { apiKey: "k", headers: { h: "v" }, signal });
});

test("passes configured thinking only to runtimes that request it", async () => {
	const model = { api: "x", provider: "openai", id: "gpt-5-mini", input: ["text"], reasoning: true };
	const response = { stopReason: "stop", content: [{ type: "text", text: "rewritten" }] };
	completeSimple.mockResolvedValue(response);
	const signal = new AbortController().signal;
	const registry = {
		find: () => model,
		getAvailable: () => [model],
		getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k" }),
	};
	for (const [level, reasoning] of [
		["off", undefined],
		["low", "low"],
	]) {
		assert.equal(
			await rewriteSearchQuery(
				"q",
				{ modelRegistry: registry, scopedModels: [] } as never,
				signal,
				`openai/gpt-5-mini:${level}`,
			),
			"rewritten",
		);
		expect(completeSimple).toHaveBeenLastCalledWith(model, expect.anything(), {
			apiKey: "k",
			headers: undefined,
			signal,
			...(reasoning ? { reasoning } : {}),
		});
	}
	const streamSimple = vi.fn(() => ({ result: async () => response }));
	assert.equal(
		await rewriteSearchQuery(
			"q",
			{ modelRegistry: { ...registry, streamSimple }, scopedModels: [] } as never,
			signal,
			"openai/gpt-5-mini:low",
		),
		"rewritten",
	);
	expect(streamSimple).toHaveBeenCalledWith(model, expect.anything(), { signal, reasoning: "low" });
	const registryComplete = vi.fn(async () => response);
	assert.equal(
		await rewriteSearchQuery(
			"q",
			{ modelRegistry: { ...registry, complete: registryComplete }, scopedModels: [] } as never,
			signal,
			"openai/gpt-5-mini:low",
		),
		"rewritten",
	);
	expect(registryComplete).toHaveBeenCalledWith(model, expect.anything(), {
		signal,
		reasoning: "low",
		reasoningEffort: "low",
	});
	await assert.rejects(
		rewriteSearchQuery(
			"q",
			{ modelRegistry: registry, scopedModels: [{ model: { ...model, id: "not-in-scope" } }] } as never,
			signal,
			"openai/gpt-5-mini",
		),
		/model is not enabled/,
	);
});

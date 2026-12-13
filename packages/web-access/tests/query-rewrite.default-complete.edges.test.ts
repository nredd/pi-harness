import assert from "node:assert/strict";
import { expect, test, vi } from "vitest";

const complete = vi.fn();
vi.mock("@earendil-works/pi-ai/compat", () => ({ complete }));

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

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, test } from "vitest";

const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const agentDir = await mkdtemp(join(tmpdir(), "pi-query-rewrite-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
afterAll(async () => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	await rm(agentDir, { recursive: true, force: true });
});

const { rewriteSearchQuery } = await import("../src/query-rewrite.ts");

test("rewriteSearchQuery uses the registered provider runtime", async () => {
	const model = {
		api: "custom-rewrite-api",
		provider: "anthropic",
		id: "claude-haiku-4-5",
		input: ["text"],
	};
	let request;
	const signal = new AbortController().signal;
	const result = await rewriteSearchQuery(
		"http status codes",
		{
			modelRegistry: {
				// @ts-expect-error -- untyped upstream test double
				find: () => model,
				// @ts-expect-error -- untyped upstream test double
				getAvailable: () => [model],
				getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }),
				// @ts-expect-error -- untyped upstream test double
				complete: async (calledModel, context, options) => {
					request = { model: calledModel, context, options };
					return {
						stopReason: "stop",
						content: [{ type: "text", text: "HTTP status code semantics RFC 9110" }],
					};
				},
			},
			scopedModels: [],
		},
		signal,
	);

	assert.equal(result, "HTTP status code semantics RFC 9110");
	assert.equal(request.model, model);
	assert.equal(request.options.signal, signal);
	assert.match(request.context.messages[0].content[0].text, /Query: http status codes/);
});

test("rewriteSearchQuery skips models outside the host's resolved scope", async () => {
	const haiku = { api: "custom-rewrite-api", provider: "anthropic", id: "claude-haiku-4-5", input: ["text"] };
	const flash = { api: "custom-rewrite-api", provider: "google", id: "gemini-3.6-flash", input: ["text"] };
	const used = [];
	const result = await rewriteSearchQuery(
		"http status codes",
		{
			modelRegistry: {
				// @ts-expect-error -- untyped upstream test double
				find: (provider, id) => [haiku, flash].find((model) => model.provider === provider && model.id === id),
				// @ts-expect-error -- untyped upstream test double
				getAvailable: () => [haiku, flash],
				getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "test-key" }),
				// @ts-expect-error -- untyped upstream test double
				complete: async (calledModel) => {
					used.push(`${calledModel.provider}/${calledModel.id}`);
					return { stopReason: "stop", content: [{ type: "text", text: "rewritten" }] };
				},
			},
			// @ts-expect-error -- untyped upstream test double
			scopedModels: [{ model: flash }],
		},
		new AbortController().signal,
	);

	assert.equal(result, "rewritten");
	assert.deepEqual(used, ["google/gemini-3.6-flash"]);
});

test("rewriteSearchQuery uses a model whose provider authenticates without an API key", async () => {
	const haiku = { api: "custom-rewrite-api", provider: "anthropic", id: "claude-haiku-4-5", input: ["text"] };
	const used = [];
	const result = await rewriteSearchQuery(
		"http status codes",
		{
			modelRegistry: {
				// @ts-expect-error -- untyped upstream test double
				find: (provider, id) => (provider === haiku.provider && id === haiku.id ? haiku : undefined),
				// @ts-expect-error -- untyped upstream test double
				getAvailable: () => [haiku],
				getApiKeyAndHeaders: async () => ({ ok: true }),
				// @ts-expect-error -- untyped upstream test double
				complete: async (calledModel) => {
					used.push(`${calledModel.provider}/${calledModel.id}`);
					return { stopReason: "stop", content: [{ type: "text", text: "rewritten" }] };
				},
			},
			scopedModels: [],
		},
		new AbortController().signal,
	);

	assert.equal(result, "rewritten");
	assert.deepEqual(used, ["anthropic/claude-haiku-4-5"]);
});

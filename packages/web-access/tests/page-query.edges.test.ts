import assert from "node:assert/strict";
import { expect, test, vi } from "vitest";
import { freshImport, withConfig } from "./fixtures/harness.ts";

const complete = vi.fn();
const completeSimple = vi.fn();
vi.mock("@earendil-works/pi-ai/compat", () => ({ complete, completeSimple }));

/** Load the module under a fresh agent directory (the config directory is cached per module load). */
async function setup(config?: unknown) {
	withConfig(config);
	const { answerFromPage } = await freshImport<typeof import("../src/page-query.ts")>("page-query.ts");
	return answerFromPage;
}

const model = { api: "x", provider: "test", id: "m", input: ["text"], contextWindow: 10_000 };
const input = { question: "q?", pageText: "page", sourceUrl: "https://example.com" };

function ctx(overrides: Record<string, unknown> = {}, registry: Record<string, unknown> = {}) {
	return {
		model,
		modelRegistry: {
			find: (provider: string, id: string) => (provider === "test" && id === "m" ? model : undefined),
			getAvailable: () => [model],
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k", headers: { h: "v" } }),
			...registry,
		},
		scopedModels: [],
		...overrides,
	} as never;
}

const reply = (content: unknown, extra: Record<string, unknown> = {}) => ({ stopReason: "stop", content, ...extra });
const streaming = (response: unknown) => ({ streamSimple: () => ({ result: async () => response }) });

test("answerFromPage reports a config file that is not valid JSON", async () => {
	const answerFromPage = await setup("{nope");
	await assert.rejects(answerFromPage(input, ctx()), /Failed to parse .*web-search\.json/);
});

test("answerFromPage ignores configs without a usable fetch answer model", async () => {
	for (const config of ["5", "[]", { fetch: 1 }, { fetch: [] }, { fetch: {} }]) {
		const answerFromPage = await setup(config);
		const out = await answerFromPage(input, ctx({}, streaming(reply([{ text: "ok" }]))));
		assert.equal(out.text, "ok");
	}
});

test("answerFromPage rejects malformed per-call model overrides", async () => {
	const answerFromPage = await setup();
	for (const bad of ["nomodel", "/m", "test/"]) {
		await assert.rejects(answerFromPage({ ...input, model: bad }, ctx()), /Invalid answerModel/);
	}
});

test("answerFromPage names an override or configured model that cannot be found", async () => {
	const answerFromPage = await setup();
	await assert.rejects(answerFromPage({ ...input, model: "other/x" }, ctx()), /Answer model not found: other\/x/);
	await assert.rejects(answerFromPage(input, ctx({ model: undefined })), /No current model available/);
	// Each setup() reloads the module, and a module caches its config directory on first use.
	const configured = await setup({ fetch: { answerProvider: "other", answerModel: "y" } });
	await assert.rejects(configured(input, ctx()), /Answer model not found: other\/y/);
});

test("answerFromPage aborts before and after resolving the default completer", async () => {
	const answerFromPage = await setup();
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(answerFromPage(input, ctx(), controller.signal), /Aborted/);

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
	await assert.rejects(answerFromPage(input, ctx(), signal), /Aborted/);
});

test("answerFromPage falls back to pi-ai complete with credentials and joins text parts", async () => {
	const answerFromPage = await setup();
	complete.mockResolvedValue(reply([{ text: "a" }, null, { type: "image" }, { text: "b" }]));
	const out = await answerFromPage(input, ctx());
	assert.equal(out.text, "a\n\n\nb");
	expect(complete).toHaveBeenCalledWith(
		model,
		expect.anything(),
		expect.objectContaining({ apiKey: "k", headers: { h: "v" } }),
	);
});

test("compat sends unlabeled images and the lowest supported reasoning level", async () => {
	const answerFromPage = await setup();
	const imageModel = {
		...model,
		input: ["text", "image"],
		reasoning: true,
		thinkingLevelMap: { off: null, minimal: null, low: "low" },
	};
	completeSimple.mockResolvedValue(reply([{ text: "ok" }]));
	const image = { data: "aW1hZ2U=", mimeType: "image/png" };
	assert.equal((await answerFromPage({ ...input, images: [image] }, ctx({ model: imageModel }))).text, "ok");
	expect(completeSimple).toHaveBeenCalledWith(
		imageModel,
		expect.objectContaining({
			messages: [expect.objectContaining({ content: [expect.anything(), { ...image, type: "image" }] })],
		}),
		expect.objectContaining({ reasoning: "low" }),
	);
});

test("answerFromPage maps aborted, failed and empty model responses to errors", async () => {
	const answerFromPage = await setup();
	await assert.rejects(answerFromPage(input, ctx({}, streaming({ stopReason: "aborted", content: [] }))), /Aborted/);
	await assert.rejects(
		answerFromPage(input, ctx({}, streaming({ stopReason: "error", errorMessage: "provider down", content: [] }))),
		/provider down/,
	);
	await assert.rejects(
		answerFromPage(input, ctx({}, streaming({ stopReason: "error", content: [] }))),
		/Page answer model failed/,
	);
	for (const content of ["not an array", [], [{ text: 3 }]]) {
		await assert.rejects(
			answerFromPage(input, ctx({}, streaming(reply(content)))),
			/Page answer model returned an empty response/,
		);
	}
});

test("answerFromPage truncates oversized pages and falls back when the context window is unknown", async () => {
	const answerFromPage = await setup();
	const unknownWindow = { ...model, contextWindow: 0 };
	const out = await answerFromPage(
		{ ...input, pageText: "x".repeat(300_000) },
		ctx({ model: unknownWindow }, streaming(reply([{ text: "ok" }]))),
	);
	assert.equal(out.truncated, true);
	assert.equal(out.inputChars, 144_000);
	assert.match(out.text, /truncated to 144000 of 300000 characters/);
});

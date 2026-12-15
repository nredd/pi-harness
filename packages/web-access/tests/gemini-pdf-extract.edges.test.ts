import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { freshImport } from "./fixtures/harness.ts";

type Mod = typeof import("../src/gemini-pdf-extract.ts");

const world = { result: {} as Record<string, unknown>, calls: [] as unknown[][] };

beforeEach(() => {
	world.calls = [];
	vi.doMock("../src/gemini-api.ts", () => ({
		queryGeminiApiWithInlineData: async (...args: unknown[]) => {
			world.calls.push(args);
			return world.result;
		},
	}));
});

afterEach(() => {
	vi.doUnmock("../src/gemini-api.ts");
});

const load = async () => (await freshImport<Mod>("gemini-pdf-extract.ts")).extractPDFViaGemini;
const input = Uint8Array.from([1, 2]).buffer;
const reply = (text: string, extra: Record<string, unknown> = {}) => {
	world.result = { text, finishReason: "STOP", ...extra };
};

test("an unbounded request asks for up to maxPages and uses the default timeout", async () => {
	const extract = await load();
	reply("<!-- Page 1 -->\nbody");
	assert.equal(await extract(input, { maxPages: 3, title: "T" }), "<!-- Page 1 -->\nbody");
	const [prompt, , , options] = world.calls[0] as [string, string, string, { timeoutMs: number }];
	assert.match(prompt, /up to the first 3 pages/);
	assert.equal(options.timeoutMs, 120_000);
});

test("an explicit page count and timeout are forwarded", async () => {
	const extract = await load();
	reply("<!-- Page 1 -->\na\n\n<!-- Page 2 -->\nb");
	await extract(input, { pages: 2, maxPages: 9, title: "T", timeoutMs: 5 });
	const [prompt, , , options] = world.calls[0] as [string, string, string, { timeoutMs: number }];
	assert.match(prompt, /pages 1 through 2/);
	assert.equal(options.timeoutMs, 5);
});

test("blocked, incomplete and empty results are errors", async () => {
	const extract = await load();
	world.result = { text: "", blockReason: "SAFETY" };
	await assert.rejects(extract(input, { maxPages: 1, title: "T" }), /blocked PDF extraction: SAFETY/);
	world.result = { text: "x", finishReason: "MAX_TOKENS" };
	await assert.rejects(extract(input, { maxPages: 1, title: "T" }), /did not complete normally: MAX_TOKENS/);
	world.result = { text: "x" };
	await assert.rejects(extract(input, { maxPages: 1, title: "T" }), /missing finish reason/);
	reply("  \n ");
	await assert.rejects(extract(input, { maxPages: 1, title: "T" }), /returned empty PDF extraction/);
});

test("page markers are validated for presence, count, bound and sequence", async () => {
	const extract = await load();
	reply("no markers here");
	await assert.rejects(extract(input, { maxPages: 2, title: "T" }), /no page markers/);
	reply("<!-- Page 1 -->\na");
	await assert.rejects(extract(input, { pages: 2, maxPages: 2, title: "T" }), /returned 1 page markers; expected 2/);
	reply("<!-- Page 1 -->\na\n<!-- Page 2 -->\nb\n<!-- Page 3 -->\nc");
	await assert.rejects(extract(input, { maxPages: 2, title: "T" }), /3 page markers; expected at most 2/);
	reply("<!-- Page 1 -->\na\n<!-- Page 3 -->\nb");
	await assert.rejects(extract(input, { maxPages: 2, title: "T" }), /out of sequence at page 2/);
});

test("only a duplicated initial title is removed", async () => {
	const extract = await load();
	reply("<!-- Page 1 -->\n# **My Doc!**\n\nbody");
	assert.equal(await extract(input, { maxPages: 1, title: "my doc" }), "<!-- Page 1 -->\nbody");
	reply("<!-- Page 1 -->\n# Other\n\nbody");
	assert.equal(await extract(input, { maxPages: 1, title: "my doc" }), "<!-- Page 1 -->\n# Other\n\nbody");
});

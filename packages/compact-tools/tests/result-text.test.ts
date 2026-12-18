import assert from "node:assert/strict";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { test } from "vitest";
import { diffBodyLines, resultTextLines } from "../src/render/result-text.ts";
import { mockTheme } from "./test-helpers.ts";

const imageBlock = { type: "image" as const, data: "x", mimeType: "image/png" };

test("empty output and image counts are visible", () => {
	assert.deepEqual(resultTextLines({ content: [], details: {} }, mockTheme), ["(no output)"]);
	assert.deepEqual(resultTextLines({ content: [imageBlock, imageBlock], details: {} }, mockTheme), ["[2 images]"]);
	assert.deepEqual(resultTextLines({ content: [{ type: "text", text: "body" }, imageBlock], details: {} }, mockTheme), [
		"body",
		"[1 image]",
	]);
});

test("diff payload is sanitized before painting", () => {
	const result: AgentToolResult<unknown> = { content: [], details: { diff: "\u001b[31m-a\u001b[0m\n+b" } };
	const lines = diffBodyLines(result, mockTheme);
	assert.deepEqual(lines, ["-a", "+b"]);
});

test("diff payload expands tabs before painting", () => {
	const result: AgentToolResult<unknown> = { content: [], details: { diff: "-\ta" } };
	const lines = diffBodyLines(result, mockTheme);
	assert.deepEqual(lines, ["-    a"]);
});

test("a non-string or blank diff payload is ignored", () => {
	assert.equal(diffBodyLines({ content: [], details: { diff: 1 } }, mockTheme), undefined);
	assert.equal(diffBodyLines({ content: [], details: { diff: "   " } }, mockTheme), undefined);
	assert.equal(diffBodyLines({ content: [], details: {} }, mockTheme), undefined);
	assert.equal(diffBodyLines({ content: [], details: null }, mockTheme), undefined);
});

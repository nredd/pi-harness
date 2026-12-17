import assert from "node:assert/strict";
import { test } from "vitest";
import { diffBodyLines, resultTextLines } from "../src/render/result-text.ts";

const theme = { fg: (_token, text) => text };

test("empty output and image counts are visible", () => {
	assert.deepEqual(resultTextLines({ content: [] }, theme), ["(no output)"]);
	assert.deepEqual(resultTextLines({ content: [{ type: "image" }, { type: "image" }] }, theme), ["[2 images]"]);
	assert.deepEqual(resultTextLines({ content: [{ type: "text", text: "body" }, { type: "image" }] }, theme), [
		"body",
		"[1 image]",
	]);
});

test("diff payload is sanitized before painting", () => {
	const lines = diffBodyLines({ content: [], details: { diff: "\u001b[31m-a\u001b[0m\n+b" } }, theme);
	assert.deepEqual(lines, ["-a", "+b"]);
});

test("diff payload expands tabs before painting", () => {
	const lines = diffBodyLines({ content: [], details: { diff: "-\ta" } }, theme);
	assert.deepEqual(lines, ["-    a"]);
});

test("a non-string or blank diff payload is ignored", () => {
	assert.equal(diffBodyLines({ content: [], details: { diff: 1 } }, theme), undefined);
	assert.equal(diffBodyLines({ content: [], details: { diff: "   " } }, theme), undefined);
	assert.equal(diffBodyLines({ content: [], details: {} }, theme), undefined);
});

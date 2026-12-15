import assert from "node:assert/strict";
import { test } from "vitest";
import { parseStringifiedArrays } from "../src/tool-arguments.ts";

test("non-object arguments are returned unchanged", () => {
	assert.equal(parseStringifiedArrays(null, ["provider"]), null);
	assert.equal(parseStringifiedArrays("text", ["provider"]), "text");
	const list = ["a"];
	assert.equal(parseStringifiedArrays(list, ["provider"]), list);
});

test("stringified arrays of strings are parsed, other values are left alone", () => {
	assert.deepEqual(parseStringifiedArrays({ provider: '["a","b"]', other: 1 }, ["provider", "missing"]), {
		provider: ["a", "b"],
		other: 1,
	});
	const mixed = { provider: "[1]", note: "plain" };
	assert.deepEqual(parseStringifiedArrays(mixed, ["provider", "note"]), mixed);
	assert.throws(
		() => parseStringifiedArrays({ provider: "[oops" }, ["provider"]),
		/provider must be an array of strings/,
	);
});

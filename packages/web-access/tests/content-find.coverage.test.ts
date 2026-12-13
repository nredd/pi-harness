import assert from "node:assert/strict";
import { test } from "vitest";
import { findContent } from "../src/content-find.ts";

test("findContent fuzzy mode returns nothing for a query without word tokens", () => {
	const result = findContent("some text", ["!!!"], "fuzzy");
	assert.equal(result.matchCount, 0);
	assert.match(result.text, /Text matches \(fuzzy\): no matches/);
});

test("findContent fuzzy mode skips whitespace-only paragraphs", () => {
	const result = findContent("alpha\n\n  \n\nalpha", ["alpha"], "fuzzy");
	assert.equal(result.matchCount, 2);
});

test("findContent reports no matches with an empty legend", () => {
	const result = findContent("hello", ["zzz"], "exact");
	assert.equal(result.text, 'Text matches (exact): no matches\n\nNo matches: "zzz"');
});

test("findContent bounds output when query metadata alone exceeds the limit", () => {
	const queries = Array.from({ length: 30 }, (_, index) => `${String(index).padStart(2, "0")}${"q".repeat(998)}`);
	const result = findContent(queries.join("\n\n"), queries, "exact");
	assert.equal(result.returnedMatches, 0);
	assert.equal(result.matchCount, 30);
	assert.match(result.text, /Unable to format bounded excerpts/);
});

test("findContent tolerates case folding that shifts offsets past the text", () => {
	// "İ" lower-cases to two code units, so offsets found in the folded text drift from the original.
	const drifted = findContent("İ  x  ", ["x"], "case-insensitive");
	assert.equal(drifted.matchCount, 1);
	const beyond = findContent(`${"İ".repeat(30)}x`, ["x"], "case-insensitive");
	assert.equal(beyond.matchCount, 1);
	const long = `${"İ".repeat(30)}${"y".repeat(30_000)}x ${"İ".repeat(30)}  x  `;
	const overflow = findContent(long, ["x", "y"], "case-insensitive");
	assert.ok(overflow.text.length <= 20_000);
});

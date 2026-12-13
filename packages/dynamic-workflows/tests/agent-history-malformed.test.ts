import assert from "node:assert/strict";
import { test } from "vitest";
import { compactAgentHistory } from "../src/agent-history.js";

test("compactAgentHistory skips non-object messages, blank user text and malformed assistant blocks", () => {
	const entries = compactAgentHistory([
		null,
		"text",
		{ role: "user", content: "   " },
		{ role: "user", content: [{ type: "image" }, { type: "text", text: "kept" }] },
		{ role: "assistant", content: "not an array" },
		{ role: "assistant", content: [null, { text: "no type" }, { type: "text", text: "  " }] },
		{ role: "unknown", content: "ignored" },
	]);
	assert.equal(entries.length, 1);
	assert.equal(entries[0]?.text, "kept");
});

test("compactAgentHistory renders a tool call without arguments and a tool result without name or text", () => {
	const entries = compactAgentHistory([
		{ role: "assistant", content: [{ type: "toolCall", name: "noop" }] },
		{ role: "toolResult", content: "plain text result" },
		{ role: "toolResult", content: { not: "an array" }, isError: true },
	]);
	assert.equal(entries[0]?.text, "{}");
	assert.equal(entries[1]?.text, "plain text result");
	assert.equal(entries[1]?.toolName, undefined);
	assert.equal(entries[2]?.text, "(no text output)");
	assert.equal(entries[2]?.kind, "error");
});

test("compactAgentHistory falls back to String() for arguments JSON cannot serialize", () => {
	const circular: Record<string, unknown> = {};
	circular.self = circular;
	const [entry] = compactAgentHistory([
		{ role: "assistant", content: [{ type: "toolCall", name: "loop", arguments: circular }] },
	]);
	assert.equal(entry?.text, "[object Object]");
});

test("compactAgentHistory stops at the total budget and truncates tiny budgets without a marker", () => {
	const messages = [
		{ role: "user", content: "a".repeat(30) },
		{ role: "user", content: "b".repeat(30) },
		{ role: "user", content: "c".repeat(30) },
	];
	const bounded = compactAgentHistory(messages, { maxTotalChars: 40, maxTextChars: 30 });
	assert.equal(bounded.length, 2);
	assert.equal(bounded.at(-1)?.text, "c".repeat(30));
	assert.equal(bounded[0]?.text.length, 10);
	assert.equal(bounded[0]?.text.endsWith("[truncated]"), false);
	const large = compactAgentHistory([{ role: "user", content: "z".repeat(100) }], { maxTextChars: 60 });
	assert.ok(large[0]?.text.endsWith("... [truncated]"));
});

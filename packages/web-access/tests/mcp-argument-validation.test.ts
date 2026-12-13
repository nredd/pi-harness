import assert from "node:assert/strict";
import { test } from "vitest";
import { MCP_TOOL_DEFINITIONS, validateMcpToolArguments } from "../src/mcp-tool-definitions.ts";

const search = MCP_TOOL_DEFINITIONS.find((tool) => tool.name === "web_search");

test("valid arguments produce no problems and each failure is described", () => {
	assert.ok(search);
	assert.deepEqual(validateMcpToolArguments(search, { query: "q" }), []);
	const problems = validateMcpToolArguments(search, { query: 5, extra: true });
	assert.ok(problems.some((problem) => /query/.test(problem)));
	assert.ok(problems.some((problem) => /unknown properties extra/.test(problem)));
	assert.ok(validateMcpToolArguments(search, "scalar").length > 0);
});

test("a schema failure that only reports boolean schemas falls back to a generic message", () => {
	const tool = { ...search, inputSchema: false } as never;
	assert.deepEqual(validateMcpToolArguments(tool, { extra: 1 }), ["arguments do not match the input schema"]);
});

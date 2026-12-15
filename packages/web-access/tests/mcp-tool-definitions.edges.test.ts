import assert from "node:assert/strict";
import { test } from "vitest";
import { MCP_TOOL_DEFINITIONS, validateMcpToolArguments } from "../src/mcp-tool-definitions.ts";

test("reports an unknown provider together with schema errors", () => {
	const tool = MCP_TOOL_DEFINITIONS.find(({ name }) => name === "web_search");
	assert.ok(tool);
	const problems = validateMcpToolArguments(tool, { query: "q", provider: "not-a-provider", numResults: 0 });
	assert.match(problems.join("\n"), /unknown provider "not-a-provider"/);
	assert.match(problems.join("\n"), /numResults/);
});

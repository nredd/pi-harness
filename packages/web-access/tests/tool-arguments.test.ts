import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "vitest";

import { parseStringifiedArrays } from "../src/tool-arguments.ts";
import { tempDir } from "./fixtures/harness.ts";
import { runNode } from "./fixtures/run-node.ts";

const indexUrl = new URL("../src/index.ts", import.meta.url).href;

test("JSON-string arrays become arrays; other values are untouched", () => {
	const args = { provider: '["parallel-mcp"]', queries: '["a", "b"]', domainFilter: "example.com", numResults: 8 };
	assert.deepEqual(parseStringifiedArrays(args, ["provider", "queries", "domainFilter"]), {
		provider: ["parallel-mcp"],
		queries: ["a", "b"],
		domainFilter: "example.com",
		numResults: 8,
	});
	// @ts-expect-error -- untyped upstream test double
	assert.equal(parseStringifiedArrays({ provider: "exa" }, ["provider"]).provider, "exa");
	assert.throws(
		() => parseStringifiedArrays({ provider: "[not json" }, ["provider"]),
		/provider must be an array of strings; the given value is not valid JSON/,
	);
	// @ts-expect-error -- untyped upstream test double
	assert.equal(parseStringifiedArrays({ provider: "[1, 2]" }, ["provider"]).provider, "[1, 2]");
	const unchanged = { query: "x" };
	assert.equal(parseStringifiedArrays(unchanged, ["provider"]), unchanged);
});

test("web_search repairs stringified queries but leaves the provider string for the provider parser", async () => {
	const home = tempDir("pi-web-access-args-");
	const result = await runNode(["--input-type=module"], {
		input: `
			const tools = [];
			(await import(${JSON.stringify(indexUrl)})).default({ registerTool(t) { tools.push(t); }, registerCommand() {}, registerShortcut() {}, on() {} });
			const search = tools.find((t) => t.name === "web_search");
			console.log(JSON.stringify(search.prepareArguments({ provider: '["parallel-mcp"]', queries: '["q"]' })));
		`,
		encoding: "utf8",
		env: {
			...process.env,
			PI_CODING_AGENT_DIR: home,
			XDG_CONFIG_HOME: "",
			HOME: join(home, "home"),
			USERPROFILE: join(home, "home"),
		},
	});
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(JSON.parse(result.stdout.trim().split("\n").pop()), {
		provider: '["parallel-mcp"]',
		queries: ["q"],
	});
});

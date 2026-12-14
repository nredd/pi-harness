import assert from "node:assert/strict";

import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { onTestFinished, test } from "vitest";
import { runNode } from "./fixtures/run-node.ts";

const indexUrl = new URL("../src/index.ts", import.meta.url).href;
const CREDENTIALS = ["BRAVE_API_KEY", "EXA_API_KEY", "TAVILY_API_KEY"];

async function registrations(extraEnv = {}) {
	const home = makeTestTempDir("pi-web-access-tool-size-", onTestFinished);
	const env = {
		...process.env,
		PI_CODING_AGENT_DIR: home,
		XDG_CONFIG_HOME: "",
		HOME: join(home, "home"),
		USERPROFILE: join(home, "home"),
	};
	for (const key of CREDENTIALS) delete env[key];
	const result = await runNode(["--input-type=module"], {
		input: `
			const { default: initializeExtension } = await import(${JSON.stringify(indexUrl)});
			const register = () => {
				const tools = [];
				initializeExtension({ registerTool(t) { tools.push(t); }, registerCommand() {}, registerShortcut() {}, on() { return () => {}; } });
				return tools.filter(t => t.name !== "web_enable").map(t => ({ definition: { name: t.name, description: t.description, parameters: t.parameters }, promptSnippet: t.promptSnippet }));
			};
			console.log(JSON.stringify([register(), register()]));
		`,
		encoding: "utf8",
		env: { ...env, ...extraEnv },
	});
	assert.equal(result.status, 0, result.stderr);
	return JSON.parse(result.stdout.trim().split("\n").pop());
}

test("the default tool definitions stay within the per-request size budget", async (t) => {
	const [tools] = await registrations();
	assert.deepEqual(
		tools.map((tool) => tool.definition.name),
		["web_search", "source_check", "fetch_content", "get_search_content"],
	);
	let total = 0;
	for (const { definition, promptSnippet } of tools) {
		const chars = JSON.stringify(definition).length;
		total += chars;
		// @ts-expect-error -- untyped upstream test double
		t.diagnostic(
			`${definition.name}: ${chars} chars (~${Math.round(chars / 4)} tokens), promptSnippet ${promptSnippet.length} chars`,
		);
	}
	// @ts-expect-error -- untyped upstream test double
	t.diagnostic(`total: ${total} chars (~${Math.round(total / 4)} tokens)`);
	assert.ok(total <= 4400, `tool definitions total ${total} chars, budget 4400`);
	for (const { definition } of tools.slice(0, 2)) {
		assert.ok(
			JSON.stringify(definition.parameters.properties.provider).length <= 200,
			`${definition.name} provider schema is too large`,
		);
	}
	const unions = tools.flatMap(({ definition }) =>
		Object.entries(definition.parameters.properties)
			// @ts-expect-error -- untyped upstream test double
			.filter(([, schema]) => schema.anyOf)
			.map(([key]) => `${definition.name}.${key}`),
	);
	assert.deepEqual(unions, ["fetch_content.auth", "get_search_content.findText"]);
});

test("tool definitions are byte-stable across registrations and provider credentials", async () => {
	const [first, second] = (await registrations()).map((tools) => JSON.stringify(tools.map((tool) => tool.definition)));
	assert.equal(second, first);
	const [withKeys] = await registrations(Object.fromEntries(CREDENTIALS.map((key) => [key, "test-key"])));
	assert.equal(JSON.stringify(withKeys.map((tool) => tool.definition)), first);
});

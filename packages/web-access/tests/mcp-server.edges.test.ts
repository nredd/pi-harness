import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { onTestFinished, test } from "vitest";
import { createMcpServer } from "../src/mcp-server.ts";

async function connect(core: unknown, enabled?: readonly string[]) {
	const server = createMcpServer(core as never, { name: "t", version: "0.0.0" }, enabled);
	const client = new Client({ name: "c", version: "0.0.0" });
	const [a, b] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(b), client.connect(a)]);
	onTestFinished(async () => {
		await client.close();
		await server.close();
	});
	return client;
}

test("createMcpServer serves only the enabled tools and refuses the rest", async () => {
	const client = await connect({}, ["web_search"]);
	assert.deepEqual(
		(await client.listTools()).tools.map((tool) => tool.name),
		["web_search"],
	);
	await assert.rejects(client.callTool({ name: "fetch_content", arguments: {} }), /Unknown tool: fetch_content/);
});

test("createMcpServer validates missing arguments and reports non-Error failures", async () => {
	const client = await connect({
		webSearch: async () => {
			throw "string failure";
		},
		getSearchContent: async () => ({ content: [{ type: "text", text: "ok" }], isError: true }),
	});
	// No `arguments` at all is treated as an empty object, which the schema then rejects.
	const invalid = await client.callTool({ name: "get_search_content" });
	assert.equal(invalid.isError, true);
	assert.match(JSON.stringify(invalid.content), /Invalid arguments for get_search_content/);
	const failed = await client.callTool({ name: "web_search", arguments: { query: "q" } });
	assert.equal(failed.isError, true);
	assert.match(JSON.stringify(failed.content), /string failure/);
});

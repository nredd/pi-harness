import assert from "node:assert/strict";
import { afterEach, expect, test, vi } from "vitest";
import { freshImport, withConfig } from "./fixtures/harness.ts";

type Opts = { fetch: (url: string, init?: RequestInit) => Promise<Response> };

let transportOptions: Opts | undefined;
let toolArguments: Record<string, unknown> | undefined;
let connect: (transport: unknown) => Promise<void> = async () => undefined;
let callTool: () => Promise<unknown> = async () => ({ content: [] });

function mockSdk() {
	vi.doMock("@modelcontextprotocol/sdk/client/index.js", () => ({
		Client: class {
			connect(transport: unknown) {
				return connect(transport);
			}
			callTool(request: { arguments: Record<string, unknown> }) {
				toolArguments = request.arguments;
				return callTool();
			}
			async close() {}
		},
	}));
	vi.doMock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
		StreamableHTTPClientTransport: class {
			constructor(_url: URL, options: Opts) {
				transportOptions = options;
			}
			async terminateSession() {
				throw new Error("DELETE unsupported");
			}
		},
	}));
}

async function load(config?: unknown) {
	withConfig(config, { BAIZHI_API_KEY: "synthetic-baizhi-credential" });
	mockSdk();
	return await freshImport<typeof import("../src/baizhi.ts")>("baizhi.ts");
}

afterEach(() => {
	vi.doUnmock("@modelcontextprotocol/sdk/client/index.js");
	vi.doUnmock("@modelcontextprotocol/sdk/client/streamableHttp.js");
	transportOptions = undefined;
	toolArguments = undefined;
	connect = async () => undefined;
	callTool = async () => ({ content: [] });
});

test("availability comes from the environment when no config file exists", async () => {
	const { isBaizhiAvailable } = await load();
	assert.equal(isBaizhiAvailable(), true);
});

test("a non-object config file is rejected without echoing its content", async () => {
	const { isBaizhiAvailable } = await load("[1]");
	expect(() => isBaizhiAvailable()).toThrow(/expected a JSON object/);
});

test("domain filters dedupe and may be include-only or exclude-only", async () => {
	const { searchWithBaizhi } = await load();
	callTool = async () => ({ content: [{ type: "text", text: "ok" }] });
	await searchWithBaizhi("q", { domainFilter: ["example.com", "example.com"] });
	assert.deepEqual(toolArguments?.filter, { domains: ["example.com"] });
	await searchWithBaizhi("q", { domainFilter: ["-example.com"] });
	assert.deepEqual(toolArguments?.filter, { exclude_domains: ["example.com"] });
});

test("the transport fetch refuses any endpoint but the fixed one", async () => {
	const { searchWithBaizhi } = await load();
	connect = async () => {
		await transportOptions?.fetch("https://other.example/mcp");
	};
	await assert.rejects(searchWithBaizhi("q"), /Baizhi MCP request failed/);
});

test("non-Error failures and malformed content map to fixed messages", async () => {
	const { searchWithBaizhi } = await load();
	connect = async () => {
		throw "plain string";
	};
	await assert.rejects(searchWithBaizhi("q"), /Baizhi MCP request failed/);
	connect = async () => undefined;
	callTool = async () => ({ content: "not-an-array" });
	await assert.rejects(searchWithBaizhi("q"), /no search text or structured content/);
	callTool = async () => ({ content: [{ type: "image" }, { type: "text", text: "  " }, { type: "text", text: 5 }] });
	await assert.rejects(searchWithBaizhi("q"), /no search text or structured content/);
});

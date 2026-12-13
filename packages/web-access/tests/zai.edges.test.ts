import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { freshImport, withConfig } from "./fixtures/harness.ts";

interface Behavior {
	connect: () => Promise<void> | void;
	listTools: () => Promise<unknown> | unknown;
	callTool: () => Promise<unknown> | unknown;
	terminate: () => Promise<void> | void;
}

const transports: { fetch: (url: URL | string, init?: RequestInit) => Promise<Response> }[] = [];
const behavior: Behavior = {
	connect: () => {},
	listTools: () => ({ tools: [{ name: "web_search_prime" }] }),
	callTool: () => ({ content: [{ type: "text", text: "[]" }] }),
	terminate: () => {},
};

vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
	Client: class {
		connect = () => behavior.connect();
		listTools = () => behavior.listTools();
		callTool = () => behavior.callTool();
		close = async () => {};
	},
}));
vi.mock("@modelcontextprotocol/sdk/client/streamableHttp.js", () => ({
	StreamableHTTPClientTransport: class {
		constructor(_url: URL, options: { fetch: (url: URL | string, init?: RequestInit) => Promise<Response> }) {
			transports.push(options);
		}
		terminateSession = () => behavior.terminate();
	},
}));

afterEach(() => {
	transports.length = 0;
	Object.assign(behavior, {
		connect: () => {},
		listTools: () => ({ tools: [{ name: "web_search_prime" }] }),
		callTool: () => ({ content: [{ type: "text", text: "[]" }] }),
		terminate: () => {},
	});
});

async function zai(config?: unknown, env: Record<string, string | undefined> = { ZAI_API_KEY: "k" }) {
	withConfig(config, env);
	return freshImport<typeof import("../src/zai.ts")>("zai.ts");
}

const reply = (payload: unknown) => {
	behavior.callTool = () => ({ content: [{ type: "text", text: JSON.stringify(payload) }] });
};

test("Z.ai is unavailable without a config file or key", async () => {
	const { isZaiAvailable } = await zai(undefined, { ZAI_API_KEY: undefined });
	assert.equal(isZaiAvailable(), false);
});

test("Z.ai rejects config that is not a JSON object", async () => {
	for (const config of ["[]", "null", "{bad"]) {
		const { searchWithZai } = await zai(config);
		await assert.rejects(searchWithZai("q"), /expected a JSON object/);
	}
});

test("Z.ai rejects a domain filter that is not a domain", async () => {
	const { searchWithZai } = await zai({});
	await assert.rejects(searchWithZai("q", { domainFilter: ["http://"] }), /valid domain/);
});

test("Z.ai parses plain arrays and skips malformed entries", async () => {
	const { searchWithZai } = await zai({});
	reply([
		null,
		"text",
		{ link: 5 },
		{ link: "not a url" },
		{ link: "ftp://example.com/f" },
		{ link: "https://other.example/x", title: "off" },
		{ link: "https://example.com/ok", title: "  ", content: 9 },
	]);
	const out = await searchWithZai("q", { domainFilter: ["example.com"] });
	assert.deepEqual(out.results, [{ title: "Source 1", url: "https://example.com/ok", snippet: "" }]);
});

test("Z.ai rejects a result payload that is not a list", async () => {
	const { searchWithZai } = await zai({});
	reply({ results: [] });
	await assert.rejects(searchWithZai("q"), /expected a result list/);
});

test("Z.ai reports a result without text content or with non-array content", async () => {
	const { searchWithZai } = await zai({});
	for (const result of [
		{ content: "nope" },
		{ content: [{ type: "image" }] },
		{ content: [{ type: "text", text: 1 }] },
	]) {
		behavior.callTool = () => result;
		await assert.rejects(searchWithZai("q"), /no search text/);
	}
});

test("Z.ai honours a caller signal that is already aborted", async () => {
	const { searchWithZai } = await zai({});
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(searchWithZai("q", { signal: controller.signal }), /Aborted/);
});

test("Z.ai reports Aborted when the caller cancels mid-request", async () => {
	const { searchWithZai } = await zai({});
	const controller = new AbortController();
	behavior.connect = () => {
		controller.abort();
		throw new Error("cancelled");
	};
	await assert.rejects(searchWithZai("q", { signal: controller.signal }), /^Error: Aborted$/);
});

test("Z.ai reports its own timeout when the deadline signal fires", async () => {
	const { searchWithZai } = await zai({});
	const deadline = new AbortController();
	vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
	behavior.connect = () => {
		deadline.abort();
		throw new Error("deadline");
	};
	await assert.rejects(searchWithZai("q"), /timed out after 60s/);
});

test("Z.ai refuses a key that cannot be sent as a header", async () => {
	const { searchWithZai } = await zai({}, { ZAI_API_KEY: "bad\nkey" });
	await assert.rejects(searchWithZai("q"), /invalid-header-value/);
});

test("Z.ai transport fetch pins the endpoint and tolerates DELETE failures", async () => {
	const { searchWithZai } = await zai({});
	behavior.terminate = () => {
		throw new Error("no DELETE support");
	};
	behavior.connect = async () => {
		await assert.rejects(transports[0].fetch("https://elsewhere.example/mcp"), /endpoint changed unexpectedly/);
		throw new Error("stop");
	};
	await assert.rejects(searchWithZai("q"), /Z\.ai MCP request failed/);
});

test("Z.ai transport fetch forwards the caller signal and pins redirect handling", async () => {
	const { searchWithZai } = await zai({});
	const seen: RequestInit[] = [];
	vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
		seen.push(init);
		return new Response("{}");
	});
	const url = "https://api.z.ai/api/mcp/web_search_prime/mcp";
	behavior.connect = async () => {
		const own = new AbortController();
		await transports[0].fetch(url, { signal: own.signal });
		await transports[0].fetch(url);
	};
	await searchWithZai("q");
	assert.equal(seen.length, 2);
	assert.ok(seen.every((init) => init.redirect === "error" && init.signal));
});

test("Z.ai maps error codes and shapes without leaking details", async () => {
	const { searchWithZai } = await zai({});
	const cases: [unknown, RegExp][] = [
		[Object.assign(new Error("x"), { code: 429 }), /HTTP 429/],
		[Object.assign(new Error("x"), { code: -32700 }), /returned invalid response$/],
		[Object.assign(new Error("x"), { code: -32602 }), /returned invalid response$/],
		[new SyntaxError("x"), /returned invalid response$/],
		[new TypeError("x"), /network request failed/],
		["a string", /MCP request failed/],
		[Object.assign(new Error("x"), { code: 12 }), /MCP request failed/],
	];
	for (const [error, pattern] of cases) {
		behavior.connect = () => {
			throw error;
		};
		await assert.rejects(searchWithZai("q"), pattern);
	}
});

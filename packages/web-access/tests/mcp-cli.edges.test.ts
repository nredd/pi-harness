import assert from "node:assert/strict";
import { afterEach, expect, test, vi } from "vitest";
import pkg from "../package.json" with { type: "json" };

const state = vi.hoisted(() => ({
	connect: undefined as undefined | (() => Promise<void>),
	close: undefined as undefined | (() => Promise<void>),
	created: [] as unknown[][],
}));

vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
	StdioServerTransport: class {
		kind = "stdio";
	},
}));
vi.mock("../src/web-tool-core.ts", () => ({
	createStandaloneWebToolCore: () => ({ enabledToolNames: ["web_search"] }),
}));
vi.mock("../src/mcp-server.ts", () => ({
	createMcpServer: (...args: unknown[]) => {
		state.created.push(args);
		return { connect: () => state.connect?.(), close: () => state.close?.() };
	},
}));

const consoleMethods = { log: console.log, info: console.info, debug: console.debug, error: console.error };

afterEach(() => {
	Object.assign(console, consoleMethods);
	state.created.length = 0;
});

/** Import the CLI under spies: registered process hooks are captured and process.exit never leaves the test. */
async function start() {
	vi.resetModules();
	const hooks = new Map<string, () => void>();
	vi.spyOn(process.stdin, "once").mockImplementation(((event: string, handler: () => void) => {
		hooks.set(`stdin:${event}`, handler);
		return process.stdin;
	}) as never);
	vi.spyOn(process, "once").mockImplementation(((event: string, handler: () => void) => {
		hooks.set(event, handler);
		return process;
	}) as never);
	const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
	const errors: unknown[][] = [];
	vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void errors.push(args));
	await import("../src/mcp-cli.ts");
	return { hooks, exit, errors };
}

test("the MCP CLI serves the enabled tools and shuts down once on stdin end", async () => {
	state.connect = async () => {};
	state.close = async () => {};
	const { hooks, exit } = await start();
	assert.equal(state.created.length, 1);
	assert.deepEqual(state.created[0]?.[2], ["web_search"]);
	assert.deepEqual(state.created[0]?.[1], { name: "pi-web-access", version: pkg.version });
	assert.equal(console.log, console.error);
	hooks.get("stdin:end")?.();
	hooks.get("stdin:close")?.();
	hooks.get("SIGINT")?.();
	hooks.get("SIGTERM")?.();
	await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
	expect(exit).toHaveBeenCalledTimes(1);
});

test("the MCP CLI still exits when closing the server fails", async () => {
	state.connect = async () => {};
	state.close = async () => {
		throw new Error("close failed");
	};
	const { hooks, exit, errors } = await start();
	hooks.get("SIGTERM")?.();
	await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
	assert.match(String(errors[0]?.[0]), /error during shutdown/);
	hooks.get("SIGINT")?.();
});

test("the MCP CLI exits non-zero when the transport cannot connect", async () => {
	state.connect = async () => {
		throw new Error("no stdio");
	};
	const { exit } = await start();
	expect(exit).toHaveBeenCalledWith(1);
});

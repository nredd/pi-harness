import assert from "node:assert/strict";
import { expect, test, vi } from "vitest";
import { registerWebToolActivation } from "../src/tool-activation.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

function host(options: { throwOnSet?: () => unknown; failGetBranch?: () => unknown } = {}) {
	const tools = new Map<string, { execute: () => Promise<unknown> }>();
	const handlers = new Map<string, Handler[]>();
	let active = ["read"];
	const pi = {
		registerTool(tool: { name: string; execute: () => Promise<unknown> }) {
			tools.set(tool.name, tool);
		},
		on(event: string, handler: Handler) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			return () => {};
		},
		getAllTools: () => [...tools.keys()].map((name) => ({ name })),
		getActiveTools: () => [...active],
		setActiveTools(names: string[]) {
			if (options.throwOnSet) throw options.throwOnSet();
			active = [...names];
		},
	};
	const ctx = {
		model: undefined,
		sessionManager: {
			getBranch: () => {
				if (options.failGetBranch) throw options.failGetBranch();
				return [];
			},
		},
	};
	const fire = async (event: string) => {
		for (const handler of handlers.get(event) ?? []) await handler({}, ctx);
	};
	return { pi: pi as never, tools, fire, active: () => active, setActive: (names: string[]) => (active = names) };
}

const web = [{ name: "web_search", capability: "search" as const }];

test("web_enable reports a non-Error activation failure", async () => {
	const h = host({ throwOnSet: () => "plain failure" });
	registerWebToolActivation(h.pi, web, "dynamic");
	// The loader executes only once the web tool itself is registered.
	h.tools.set("web_search", { execute: async () => ({}) });
	const result = (await h.tools.get("web_enable")?.execute()) as { isError: boolean; details: { error: string } };
	assert.equal(result.isError, true);
	assert.equal(result.details.error, "plain failure");
});

test("session setup failures warn once, for Error and non-Error causes", async () => {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const h = host({ failGetBranch: () => "string cause" });
	registerWebToolActivation(h.pi, web, "dynamic");
	await h.fire("session_start");
	await h.fire("session_tree");
	expect(warn).toHaveBeenCalledTimes(1);
	expect(String(warn.mock.calls[0]?.[0])).toContain("string cause");

	const e = host({ failGetBranch: () => new Error("branch broke") });
	registerWebToolActivation(e.pi, web, "dynamic");
	await e.fire("session_start");
	expect(String(warn.mock.calls[1]?.[0])).toContain("branch broke");
});

test("before_agent_start restores a dropped loader and tolerates a rejecting host", async () => {
	const h = host();
	registerWebToolActivation(h.pi, web, "dynamic");
	await h.fire("session_start");
	h.setActive(["read"]);
	await h.fire("before_agent_start");
	assert.deepEqual(h.active(), ["read", "web_enable"]);
	// Already active: nothing changes.
	await h.fire("before_agent_start");
	assert.deepEqual(h.active(), ["read", "web_enable"]);

	const rejecting = host();
	registerWebToolActivation(rejecting.pi, web, "dynamic");
	await rejecting.fire("session_start");
	rejecting.setActive(["read"]);
	const pi = rejecting.pi as { setActiveTools: (names: string[]) => void };
	pi.setActiveTools = () => {
		throw new Error("rejected");
	};
	await rejecting.fire("before_agent_start");
	assert.deepEqual(rejecting.active(), ["read"]);
});

import type { AgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { createHarness, fauxAssistantMessage } from "../src/harness.ts";
import { asStockRpcUiRequest, decodeStockRpcLine, runStockPrint, runStockRpc } from "../src/stock-rpc.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";

test("runStockRpc captures RPC frames, redirects stdout writes to stderr, and supports repeated runs", async ({
	onTestFinished,
}) => {
	const dir = makeTestTempDir("stock-rpc-", onTestFinished);
	const first = await createHarness({
		cwd: dir,
		extensionFactories: [
			(pi) => {
				pi.registerCommand("emit", {
					description: "emit stdout and stderr with callbacks",
					handler: async () => {
						await new Promise<void>((resolve) => {
							process.stdout.write("stdout-via-guard\n", () => resolve());
						});
						await new Promise<void>((resolve) => {
							process.stderr.write("stderr-with-encoding\n", "utf8", () => resolve());
						});
					},
				});
			},
		],
	});
	onTestFinished(() => first.session.dispose());
	first.setResponses([() => fauxAssistantMessage("FIRST_RPC_REPLY")]);

	const out1 = await runStockRpc(first, [
		{
			type: "get_commands",
			settled: (o) =>
				o.lines.some((line) => line.command === "get_commands" && JSON.stringify(line.data).includes('"emit"')),
		},
		{
			message: "/emit",
			settled: (o) => o.stderr.includes("stderr-with-encoding"),
		},
		{
			message: "hello",
			settled: (o) => o.lines.some((line) => line.type === "agent_end"),
		},
	]);

	expect(out1.lines.some((line) => line.type === "agent_end")).toBe(true);
	expect(out1.stdout).toContain("FIRST_RPC_REPLY");
	expect(out1.stderr).toContain("stdout-via-guard");
	expect(out1.stderr).toContain("stderr-with-encoding");

	// Second call in the same process exercises the already-primed stdout guard path.
	const second = await createHarness({
		cwd: dir,
		extensionFactories: [
			(pi) => {
				pi.registerCommand("ping", {
					description: "write to guarded stdout",
					handler: async () => {
						process.stdout.write("second-run-stdout\n");
					},
				});
			},
		],
	});
	onTestFinished(() => second.session.dispose());
	second.setResponses([() => fauxAssistantMessage("SECOND_RPC_REPLY")]);

	const out2 = await runStockRpc(second, [
		{
			message: "/ping",
			settled: (o) => o.stderr.includes("second-run-stdout"),
		},
		{
			message: "again",
			settled: (o) => o.lines.some((line) => line.type === "agent_end"),
		},
	]);

	expect(out2.stdout).toContain("SECOND_RPC_REPLY");
	expect(out2.stderr).toContain("second-run-stdout");

	// After runStockRpc returns, runStockPrint still captures stdout and stderr cleanly.
	const third = await createHarness({
		cwd: dir,
		extensionFactories: [
			(pi) => {
				pi.registerCommand("err", {
					description: "emit stderr during print mode",
					handler: async () => {
						process.stderr.write("print-stderr-line\n");
					},
				});
			},
		],
	});
	onTestFinished(() => third.session.dispose());
	third.setResponses([() => fauxAssistantMessage("PRINT_AFTER_RPC")]);
	const printed = await runStockPrint(third, {
		mode: "text",
		initialMessage: "/err",
		messages: ["print after rpc"],
	});
	expect(printed.exitCode).toBe(0);
	expect(printed.stdout).toContain("PRINT_AFTER_RPC");
	expect(printed.stderr).toContain("print-stderr-line");

	third.setResponses([() => fauxAssistantMessage("PRINT_SESSION_DIRECT")]);
	const direct = await runStockPrint(third.session, { mode: "json", initialMessage: "direct" });
	expect(direct.exitCode).toBe(0);
	expect(direct.stdout).toContain("PRINT_SESSION_DIRECT");
});

test("runStockRpc observes fire-and-forget UI frames and replies to interactive UI requests", async ({
	onTestFinished,
}) => {
	const dir = makeTestTempDir("stock-rpc-ui-", onTestFinished);
	const observed: Array<string | undefined> = [];
	const harness = await createHarness({
		cwd: dir,
		extensionFactories: [
			(pi) => {
				pi.registerCommand("ask", {
					description: "emit notify and select UI requests",
					handler: async (_args, ctx) => {
						ctx.ui.notify("hello-notify", "info");
						const chosen = await ctx.ui.select("Pick one", ["alpha", "beta"]);
						observed.push(chosen);
						const cancelled = await ctx.ui.confirm("Cancel me?", "default cancel");
						observed.push(String(cancelled));
					},
				});
			},
		],
	});
	onTestFinished(() => harness.session.dispose());
	harness.setResponses([() => fauxAssistantMessage("UI_DONE")]);

	const out = await runStockRpc(
		harness,
		[
			{
				message: "/ask",
				settled: () => observed.length === 2,
			},
		],
		{
			onUiRequest: (req) => (req.method === "select" ? { value: "beta" } : undefined),
		},
	);

	expect(observed).toEqual(["beta", "false"]);
	expect(out.uiRequests.map((r) => r.method)).toEqual(["notify", "select", "confirm"]);
});

test("decodeStockRpcLine accepts objects and rejects null, arrays and primitives", () => {
	expect(decodeStockRpcLine('{"type":"x"}')).toEqual({ type: "x" });
	for (const line of ["null", "[]", "3", '"s"']) {
		expect(() => decodeStockRpcLine(line)).toThrow("not a JSON object");
	}
	expect(() => decodeStockRpcLine("{")).toThrow();
});

test("asStockRpcUiRequest requires the ui type and string id and method", () => {
	const frame = { type: "extension_ui_request", id: "1", method: "select" };
	expect(asStockRpcUiRequest(frame)).toBe(frame);
	expect(asStockRpcUiRequest({ type: "response", id: "1", method: "m" })).toBeUndefined();
	expect(asStockRpcUiRequest({ type: "extension_ui_request", id: 1, method: "m" })).toBeUndefined();
	expect(asStockRpcUiRequest({ type: "extension_ui_request", id: "1" })).toBeUndefined();
	expect(asStockRpcUiRequest({ type: "extension_ui_request", id: "1", method: 2 })).toBeUndefined();
});

test("asStockRpcUiRequest rejects malformed optional fields and accepts well-typed ones", () => {
	const base = { type: "extension_ui_request", id: "1", method: "select" };
	const ok = { ...base, title: "t", message: "m", options: ["a"], prefill: "p", placeholder: "h", notifyType: "info" };
	expect(asStockRpcUiRequest(ok)).toBe(ok);
	const emptyOptions = { ...base, options: [] };
	expect(asStockRpcUiRequest(emptyOptions)).toBe(emptyOptions);
	for (const bad of [
		{ options: "alpha" },
		{ options: { find: 1 } },
		{ options: ["a", 2] },
		{ options: null },
		{ title: 1 },
		{ message: {} },
		{ prefill: false },
		{ placeholder: [] },
		{ notifyType: 3 },
	]) {
		expect(asStockRpcUiRequest({ ...base, ...bad })).toBeUndefined();
	}
});

test("runStockRpc drives a session runtime it is given", async ({ onTestFinished }) => {
	const harness = await createHarness({ cwd: makeTestTempDir("stock-rpc-runtime-", onTestFinished) });
	onTestFinished(harness.cleanup);
	harness.setResponses([fauxAssistantMessage("RUNTIME_REPLY")]);
	let rebound = false;
	const runtime = {
		session: harness.session,
		newSession: async () => ({ cancelled: true }),
		setRebindSession() {
			rebound = true;
		},
		dispose: async () => {},
	} as unknown as AgentSessionRuntime;

	const { stdout } = await runStockRpc(runtime, [
		{ message: "hello", settled: (o) => o.lines.some((line) => line.type === "agent_end") },
	]);

	expect(rebound).toBe(true);
	expect(stdout).toContain("RUNTIME_REPLY");
});

test("runStockPrint drives a session runtime it is given and reports stderr as it arrives", async ({
	onTestFinished,
}) => {
	const harness = await createHarness({ cwd: makeTestTempDir("stock-print-runtime-", onTestFinished) });
	onTestFinished(harness.cleanup);
	harness.setResponses([fauxAssistantMessage("RUNTIME_REPLY")]);
	const runtime = {
		session: harness.session,
		newSession: async () => ({ cancelled: true }),
		setRebindSession() {},
		dispose: async () => {
			process.stderr.write("disposed");
		},
	} as unknown as AgentSessionRuntime;
	const seen: string[] = [];

	const { stdout, stderr } = await runStockPrint(runtime, { mode: "text", initialMessage: "hello" }, (text) => {
		seen.push(text);
	});

	expect(stdout).toContain("RUNTIME_REPLY");
	expect(stderr).toBe("disposed");
	expect(seen).toEqual(["disposed"]);
});

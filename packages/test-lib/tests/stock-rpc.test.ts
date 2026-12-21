import { type AgentSessionRuntime, runPrintMode } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { createHarness, fauxAssistantMessage } from "../src/harness.ts";
import { runStockRpc } from "../src/stock-rpc.ts";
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

	// After runStockRpc returns, later spies on process.stdout/stderr still observe writes routed through Pi's primed stdout guard.
	const third = await createHarness({ cwd: dir });
	onTestFinished(() => third.session.dispose());
	third.setResponses([() => fauxAssistantMessage("PRINT_AFTER_RPC")]);
	let printed = "";
	const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(((
		chunk: string | Uint8Array,
		encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
		callback?: (error?: Error | null) => void,
	) => {
		printed += String(chunk);
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}) as typeof process.stdout.write);
	try {
		await runPrintMode(
			{
				session: third.session,
				setRebindSession() {},
				dispose: async () => {},
			} as unknown as AgentSessionRuntime,
			{
				mode: "text",
				initialMessage: "print after rpc",
			},
		);
	} finally {
		outSpy.mockRestore();
	}
	expect(printed).toContain("PRINT_AFTER_RPC");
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

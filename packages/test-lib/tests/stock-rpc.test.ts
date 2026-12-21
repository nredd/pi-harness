import { expect, test } from "vitest";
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
});

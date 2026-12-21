import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { expect, test } from "vitest";
import { GoalStack } from "../../packages/session-kit/tests/host/goal-support.ts";

const notify = (needle: string) => (o: { lines: Record<string, unknown>[] }) =>
	o.lines.some((line) => line.method === "notify" && String(line.message).includes(needle));
const end = (o: { lines: Record<string, unknown>[] }) => o.lines.some((line) => line.type === "agent_end");

async function report(root: string, extensions: ExtensionFactory[], command: string, needle: string) {
	const manager = SessionManager.create(root, join(root, "sessions"));
	const harness = await createHarness({ cwd: root, sessionManager: manager, extensionFactories: extensions });
	let request = "";
	harness.setResponses([
		(context) => {
			request = JSON.stringify(context);
			return fauxAssistantMessage("rpc followup");
		},
	]);
	try {
		const output = await runStockRpc(harness, [
			{ message: command, settled: notify(needle) },
			{ message: "next synthetic request", settled: end },
		]);
		expect(
			output.lines.some(
				(line) =>
					line.type === "extension_ui_request" && line.method === "notify" && String(line.message).includes(needle),
			),
		).toBe(true);
		expect(readFileSync(manager.getSessionFile() as string, "utf8")).not.toContain(needle);
		expect(request).not.toContain(needle);
		expect(request).toContain("next synthetic request");
	} finally {
		harness.cleanup();
	}
}

test("roster is an RPC notify, absent from session and next request", async () => {
	const stack = await GoalStack.create();
	try {
		stack.registerPhysical([{ provider: "kid", id: "child" }]);
		const root = join(stack.home.root, "repo");
		await report(
			root,
			[await stack.subagents(), stack.router([{ provider: "kid", id: "child" }])],
			"/agents roster",
			'"handle":"parent"',
		);
	} finally {
		await stack.cleanup();
	}
});

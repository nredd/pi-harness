/**
 * #1933 slice SA evidence conversion: todo RPC (T1, T9) and session_tree replay (T14).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import steps from "../../src/index.ts";

const end = (o: { lines: Record<string, unknown>[] }) => o.lines.some((line) => line.type === "agent_end");

test("todo T1 + T9 in stock RPC: update_steps persists and enters next request; /steps emits notify frame only", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("sa-more-todo-rpc-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		initialActiveToolNames: ["update_steps"],
		allowedToolNames: ["update_steps"],
		extensionFactories: [steps],
	});
	const requests: string[] = [];
	try {
		harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage([
					fauxToolCall("update_steps", {
						steps: [{ title: "rpc-step-one", status: "done" }],
					}),
				]);
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("rpc-done");
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("rpc-after-steps");
			},
		]);
		const output = await runStockRpc(harness, [
			{
				message: "/steps",
				settled: (o) =>
					o.lines.some(
						(line) =>
							line.type === "extension_ui_request" &&
							line.method === "notify" &&
							String(line.message).includes("No active steps."),
					),
			},
			{ message: "do-step", settled: end },
			{
				message: "/steps",
				settled: (o) =>
					o.lines.some(
						(line) =>
							line.type === "extension_ui_request" &&
							line.method === "notify" &&
							String(line.message).includes("rpc-step-one"),
					),
			},
			{
				message: "after-steps",
				settled: (o) => o.lines.filter((line) => line.type === "agent_end").length >= 2,
			},
		]);
		const notifies = output.lines.filter((line) => line.type === "extension_ui_request" && line.method === "notify");
		expect(notifies.some((line) => String(line.message).includes("No active steps."))).toBe(true);
		expect(notifies.some((line) => String(line.message).includes("rpc-step-one"))).toBe(true);
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).toContain('"customType":"pi-steps-state"');
		expect(persisted).toContain("rpc-step-one");
		expect(persisted).not.toContain("No active steps.");
		// T1: tool result in request; T9: /steps notify text never in request.
		expect(requests.at(-1)).toContain("rpc-step-one");
		expect(requests.at(-1)).not.toContain("No active steps.");
	} finally {
		harness.cleanup();
	}
});

test("todo T14: session_tree navigation replays branch steps without emitting transcript rows", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("sa-more-todo-tree-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		initialActiveToolNames: ["update_steps"],
		allowedToolNames: ["update_steps"],
		extensionFactories: [steps],
	});
	try {
		host.harness.setResponses([fauxAssistantMessage("before-steps-reply")]);
		await host.submit("before-steps");
		const leafBeforeSteps = manager.getLeafId();
		expect(leafBeforeSteps).toBeTruthy();

		host.harness.setResponses([
			fauxAssistantMessage([
				fauxToolCall("update_steps", {
					steps: [{ title: "branch-only-step", status: "done" }],
				}),
			]),
			fauxAssistantMessage("after-steps-reply"),
		]);
		await host.submit("add-steps");
		await host.submit("/steps");
		expect(host.viewport().join("\n")).toContain("branch-only-step");
		host.input("\x1b");
		await host.settle();

		// Navigate back to the leaf before update_steps -> session_tree replays empty state.
		await host.harness.session.navigateTree(leafBeforeSteps as string, { summarize: false });
		await host.settle();
		await host.submit("/steps");
		expect(host.viewport().join("\n")).toContain("No active steps.");
	} finally {
		await host.dispose();
	}
});

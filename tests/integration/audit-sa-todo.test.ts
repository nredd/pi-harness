/**
 * #1933 slice SA evidence conversion: todo RPC (T1, T9), plan integration (T7, T15),
 * and session_tree/session_compact replay (T14).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import planMode from "../../packages/plan-mode/src/plan-mode.ts";
import steps, { PLAN_APPROVED_EVENT } from "../../packages/todo/src/index.ts";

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

test("todo T7 + T15 with real plan-mode: plan active suppresses settle reminder; PLAN_APPROVED seeds steps", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("sa-more-todo-plan-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	let emitApproved: ((sessionId: string) => void) | undefined;
	const emitBridge: ExtensionFactory = (pi) => {
		emitApproved = (sessionId: string) => {
			pi.events.emit(PLAN_APPROVED_EVENT, {
				version: 1,
				sessionId,
				planId: "plan-synthetic-1",
				plan: "# Plan\n\n1. Seeded alpha step\n2. Seeded beta step\n",
			});
		};
	};
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		initialActiveToolNames: ["update_steps", "plan_mode_question", "plan_mode_complete"],
		allowedToolNames: ["update_steps", "plan_mode_question", "plan_mode_complete"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) }), steps, emitBridge],
	});
	const requests: string[] = [];
	try {
		// T7: PLAN_APPROVED_EVENT seeds pi-steps-state entry with no transcript row and no model request.
		const sessionId = manager.getSessionId();
		emitApproved?.(sessionId);
		await host.settle();
		const screenAfterSeed = host.viewport().join("\n");
		expect(screenAfterSeed).not.toContain("Seeded alpha step");

		await host.submit("/steps");
		expect(host.viewport().join("\n")).toContain("Seeded alpha step");
		expect(host.viewport().join("\n")).toContain("Seeded beta step");

		// T15: Enter real Plan mode, mark a step in_progress, stop -> settle reminder must be suppressed.
		await host.submit("/plan start");
		host.harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage([
					fauxToolCall("update_steps", {
						steps: [{ title: "plan-active-step", status: "in_progress" }],
					}),
				]);
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("stopped-in-plan-mode");
			},
		]);
		await host.submit("work while planning");
		// Only 2 requests (tool call + final stop), NOT 3 (no settle continuation turn).
		expect(requests).toHaveLength(2);
		expect(requests.join("\n")).not.toContain("These steps are still marked");
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).toContain('"customType":"pi-steps-state"');
		expect(persisted).toContain("Seeded alpha step");
		expect(persisted).not.toContain("pi-steps-settle-reminder");
	} finally {
		await host.dispose();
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

		// Navigate back to the leaf before update_steps -> session_tree replays empty state.
		await host.harness.session.navigateTree(leafBeforeSteps as string, { summarize: false });
		await host.settle();
		await host.submit("/steps");
		expect(host.viewport().join("\n")).toContain("No active steps.");
	} finally {
		await host.dispose();
	}
});

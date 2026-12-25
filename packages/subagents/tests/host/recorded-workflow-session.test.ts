/** A session recorded while `SubagentWorkflow` existed, reopened after its removal (#1997). */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { afterEach, expect, it } from "vitest";
import registerCompactTools from "../../../compact-tools/src/index.ts";
import { GoalStack } from "../../../session-kit/tests/host/goal-support.ts";

let stack: GoalStack;
let host: InteractiveHarness;
afterEach(async () => {
	try {
		await host?.dispose();
	} finally {
		await stack?.cleanup();
	}
});

async function reload(target: InteractiveHarness): Promise<void> {
	target.input("/reload");
	target.input("\r");
	await target.settle();
	expect(target.viewport().join("\n")).toContain("Reloaded keybindings");
}

// The shapes a session recorded before #1997 holds: the tool call and its result, the entry a
// `--subagents-workflow-file` run left, and that run's hidden notice.
it.each([
	["stock", []],
	["compact-tools", [registerCompactTools]],
])("opens, draws and compacts a recorded workflow session with %s rows", async (_rows, rowFactories) => {
	stack = await GoalStack.create();
	const cwd = join(stack.home.root, "repo");
	mkdirSync(cwd, { recursive: true });
	host = await createInteractiveHarness({
		cwd,
		extensionFactories: [await stack.subagents(), ...rowFactories],
		settings: { compaction: { enabled: false, keepRecentTokens: 1 } },
	});
	const h = host.harness;
	const script = 'export const meta = { name: "audit", description: "Audit" }; return "ok";';
	const call = fauxToolCall("SubagentWorkflow", { script });
	h.sessionManager.appendMessage({ role: "user", content: "audit it", timestamp: Date.now() });
	h.sessionManager.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	h.sessionManager.appendMessage({
		role: "toolResult",
		toolName: "SubagentWorkflow",
		toolCallId: call.id,
		timestamp: Date.now(),
		isError: false,
		content: [{ type: "text", text: 'Workflow "audit" started in the background.\nTask ID: wf_recorded' }],
		details: { taskId: "wf_recorded" },
	});
	h.sessionManager.appendCustomEntry("subagents:workflow", {
		name: "from-file",
		status: "completed",
		startTime: 0,
		endTime: 1000,
		agentCount: 1,
		totalTokens: 0,
		progress: [{ type: "workflow_agent", index: 0, label: "survey step", state: "done", agentType: "Explore" }],
	});
	h.sessionManager.appendCustomMessageEntry("workflow-result", "<task-notification>wf</task-notification>", false);
	h.sessionManager.appendMessage(fauxAssistantMessage("AUDIT REPORTED"));
	await reload(host);
	const screen = () => host.viewport().join("\n");
	// The call is a row like any unregistered tool's; the entry and the hidden notice draw nothing.
	expect(screen()).toContain("SubagentWorkflow");
	expect(screen()).toContain("AUDIT REPORTED");
	for (const gone of ["from-file", "survey step", "task-notification"]) expect(screen()).not.toContain(gone);
	host.input("\x0f");
	await host.settle();
	expect(screen()).toContain("Task ID: wf_recorded");
	h.setResponses([fauxAssistantMessage("SUMMARY"), fauxAssistantMessage("SUMMARY")]);
	await h.session.compact();
	await reload(host);
	expect(screen()).toContain("[compaction]");
	expect(screen()).not.toMatch(/Error|Failed/);
});

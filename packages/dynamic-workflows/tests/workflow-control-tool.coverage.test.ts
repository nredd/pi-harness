import assert from "node:assert/strict";
import { test } from "vitest";
import type { PersistedRunState } from "../src/run-persistence.js";
import { createWorkflowControlTool } from "../src/workflow-control-tool.js";
import type { WorkflowManager } from "../src/workflow-manager.js";

function persisted(): PersistedRunState {
	return {
		runId: "audit-abc123",
		workflowName: "audit",
		script: "export const meta = { name: 'audit', description: 'audit' }; return 1",
		status: "running",
		phases: [],
		agents: [],
		logs: [],
		startedAt: "2026-07-14T00:00:00.000Z",
		updatedAt: "2026-07-14T00:00:01.000Z",
	};
}

test("a run that disappears after a successful action is summarized from the pre-action record", async () => {
	const original = persisted();
	let lookups = 0;
	const manager = {
		listRuns: () => [original],
		// Present for the pre-action lookup, gone once the action has been applied.
		listAllRuns: () => (lookups++ === 0 ? [original] : []),
		getSnapshot: () => null,
		pause: () => true,
	} as unknown as WorkflowManager;
	const tool = createWorkflowControlTool({ manager });
	const out = await (tool.execute as any)("id", { action: "pause", runId: original.runId }, undefined, undefined, {});
	assert.match(out.content[0].text, /^action=pause result=paused runId=audit-abc123 /);
	assert.equal(out.details.run.status, "running");
});

test("every error carries a non-empty allowed list", async () => {
	const manager = { listAllRuns: () => [], listRuns: () => [] } as unknown as WorkflowManager;
	const tool = createWorkflowControlTool({ manager });
	const out = await (tool.execute as any)("id", { action: "stop", runId: "nope" }, undefined, undefined, {});
	assert.match(out.content[0].text, /error=run not found allowed=list$/);
});

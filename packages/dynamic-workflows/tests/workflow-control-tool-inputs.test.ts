import assert from "node:assert/strict";
import { test } from "vitest";
import type { PersistedRunState, RunStatus } from "../src/run-persistence.js";
import { createWorkflowControlTool } from "../src/workflow-control-tool.js";
import type { WorkflowManager } from "../src/workflow-manager.js";

function run(status: RunStatus): PersistedRunState {
	return {
		runId: `run-${status}`,
		workflowName: "audit",
		script: "return 1",
		status,
		phases: [],
		agents: [],
		logs: [],
		startedAt: "2026-07-14T00:00:00.000Z",
		updatedAt: "2026-07-14T00:00:01.000Z",
	} as unknown as PersistedRunState;
}

const STATUSES: RunStatus[] = ["running", "paused", "failed", "pending", "completed", "aborted"];

function manager(overrides: Record<string, unknown> = {}): WorkflowManager {
	const runs = STATUSES.map(run);
	return {
		listRuns: () => runs,
		listAllRuns: () => runs,
		getSnapshot: () => undefined,
		pause: () => true,
		stop: () => true,
		resume: async () => true,
		...overrides,
	} as unknown as WorkflowManager;
}

async function call(tool: ReturnType<typeof createWorkflowControlTool>, params: unknown) {
	const prepared = tool.prepareArguments ? tool.prepareArguments(params) : params;
	const output = await tool.execute("id", prepared as never, undefined, undefined, undefined as never);
	return (output.content[0] as { text: string }).text;
}

test("workflow_control rejects malformed arguments before reaching the manager", () => {
	const tool = createWorkflowControlTool({ manager: manager() });
	const prepare = (value: unknown) => () => tool.prepareArguments?.(value);
	for (const bad of [null, "x", ["list"], []]) assert.throws(prepare(bad), /requires an object argument/);
	assert.throws(prepare({}), /requires action/);
	assert.throws(prepare({ action: "dance" }), /requires action/);
	assert.throws(prepare({ action: "list", runId: "r" }), /does not accept runId/);
	assert.throws(prepare({ action: "pause", runId: "r", checkpointId: "c" }), /does not accept checkpointId/);
	assert.throws(prepare({ action: "stop" }), /requires runId/);
	assert.throws(prepare({ action: "stop", runId: "  " }), /requires runId/);
	assert.throws(prepare({ action: "resume", runId: "r", checkpointId: "" }), /non-empty checkpointId/);
	assert.throws(prepare({ action: "resume", runId: "r", checkpointId: 5 }), /non-empty checkpointId/);
});

test("workflow_control reports a missing manager, unknown runs and a missing run id", async () => {
	const none = createWorkflowControlTool({});
	await assert.rejects(call(none, { action: "list" }), /no WorkflowManager configured/);
	const tool = createWorkflowControlTool({ getManager: () => manager() });
	assert.match(await call(tool, { action: "status", runId: "nope" }), /error=run not found/);
	const output = await tool.execute("id", { action: "status" } as never, undefined, undefined, undefined as never);
	assert.match((output.content[0] as { text: string }).text, /runId is required for this action/);
});

test("workflow_control lists, passes resume options and reports invalid transitions per status", async () => {
	const resumes: unknown[] = [];
	const tool = createWorkflowControlTool({
		manager: manager({
			resume: async (id: string, resumeOptions: unknown) => {
				resumes.push(resumeOptions);
				return id !== "run-completed";
			},
		}),
	});
	assert.match(await call(tool, { action: "list" }), /runs=6/);
	assert.match(
		await call(createWorkflowControlTool({ manager: manager({ listRuns: () => [], listAllRuns: () => [] }) }), {
			action: "list",
		}),
		/runs=0/,
	);
	await call(tool, { action: "resume", runId: "run-paused", checkpointId: "c1", resumeMode: "replay-completed" });
	await call(tool, { action: "resume", runId: "run-paused" });
	assert.deepEqual(resumes, [{ checkpointId: "c1", resumeMode: "replay-completed" }, undefined]);
	for (const status of STATUSES) {
		const refusing = createWorkflowControlTool({
			manager: manager({ pause: () => false, stop: () => false, resume: async () => false }),
		});
		for (const action of ["pause", "resume", "stop"]) {
			const text = await call(refusing, { action, runId: `run-${status}` });
			assert.match(text, new RegExp(`cannot ${action} run with status ${status}`));
			assert.match(text, /allowed=/);
		}
	}
});

test("workflow_control turns a manager failure into a structured error", async () => {
	const tool = createWorkflowControlTool({
		manager: manager({
			stop: () => {
				throw new Error("disk full");
			},
			pause: () => {
				throw "plain failure";
			},
		}),
	});
	assert.match(await call(tool, { action: "stop", runId: "run-running" }), /error=disk full/);
	assert.match(await call(tool, { action: "pause", runId: "run-running" }), /error=plain failure/);
});

test("workflow_control summarizes live snapshots, falling back to the persisted run", async () => {
	const live = {
		name: "live-name",
		currentPhase: "Scan",
		agents: [{ id: 1, label: "a", status: "running" }],
		tokenUsage: { input: 5, output: 5, total: 10, cost: 0, cacheRead: 3, cacheWrite: 0, estimated: true },
	};
	const tool = createWorkflowControlTool({
		manager: manager({ getSnapshot: (id: string) => (id === "run-running" ? live : undefined) }),
	});
	const text = await call(tool, { action: "status", runId: "run-running" });
	assert.match(text, /name="live-name"/);
	assert.match(text, /phase="Scan"/);
	assert.match(text, /active="a"/);
	assert.match(text, /tokens=~/);
	assert.match(await call(tool, { action: "status", runId: "run-failed" }), /phase="-"/);
});

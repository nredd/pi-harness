import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import planMode from "../../src/plan-mode.ts";

const PLAN_STATE_ENTRY_TYPE = "plan-mode-state";

test("before_agent_start clears awaitingAction/latestPlan and announces pending approval without entering model context", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-before-start-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	manager.appendCustomEntry(PLAN_STATE_ENTRY_TYPE, {
		enabled: true,
		executionMode: "manual",
		phase: "planning",
		awaitingAction: true,
		latestPlan: "# Stale plan before next prompt\n\n- Step 1.",
		latestPlanSource: "plan_mode_complete",
		declinedPlans: 0,
	});
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["plan_mode_question", "plan_mode_complete"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	try {
		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-after-before-agent-start");
			},
		]);
		await host.submit("synthetic next planning prompt");
		await host.harness.session.waitForIdle();

		// latestPlan was cleared in persisted plan-mode-state by before_agent_start
		const states = manager.getBranch().filter((e) => e.type === "custom" && e.customType === PLAN_STATE_ENTRY_TYPE);
		const latest = states[states.length - 1] as
			| { data?: { awaitingAction?: boolean; latestPlan?: string } }
			| undefined;
		expect(latest?.data?.awaitingAction).toBe(false);
		expect(latest?.data?.latestPlan).toBeUndefined();
		expect(outgoing).toContain("synthetic next planning prompt");
	} finally {
		await host.dispose();
	}
});

test("agent_end warns on malformed legacy proposed_plan and agent_settled retries then warns on finalize miss", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-agent-end-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["plan_mode_question", "plan_mode_complete"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	try {
		await host.submit("/plan start");
		host.harness.setResponses([fauxAssistantMessage("Here is a broken plan:\n<proposed_plan>\n# Unclosed block")]);
		await host.submit("produce a malformed legacy plan");
		await host.harness.session.waitForIdle();
		expect(host.viewport().join("\n")).toContain("proposed_plan");

		// Now run /plan finalize and return plain text twice to trigger retry then failure warning
		const requests: string[] = [];
		host.harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("plain text miss 1");
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("plain text miss 2");
			},
		]);
		await host.submit("/plan finalize");
		await host.harness.session.waitForIdle();

		expect(requests.length).toBe(2);
		expect(requests[1]).toContain("plain text miss 1");
		const viewport = host.viewport().join("\n");
		expect(viewport).toContain("Plan finalization ended twice");
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		const persisted = readFileSync(path, "utf8");
		expect(persisted).not.toContain("Plan finalization ended twice");
		expect(persisted).toContain("plain text miss 2");
	} finally {
		await host.dispose();
	}
});

test("plan-edit over stock RPC persists hidden plan-mode-edit custom_message and delivers diff to next model request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-plan-edit-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	manager.appendCustomEntry(PLAN_STATE_ENTRY_TYPE, {
		enabled: false,
		executionMode: "manual",
		savedPlan: {
			plan: "# Synthetic saved plan\n\n- Keep the first step.",
			source: "plan_mode_complete",
		},
	});
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	try {
		let nextReq = "";
		harness.setResponses([
			(context) => {
				nextReq = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-after-plan-edit");
			},
		]);
		const result = await runStockRpc(
			harness,
			[
				{
					message: "/plan",
					settled: ({ lines }) =>
						lines.some((line) => line.type === "extension_ui_request" && line.message === "Plan updated."),
				},
				{
					message: "confirm the edited plan",
					settled: ({ lines }) =>
						lines.some((line) => line.type === "response" && line.id === "c1" && line.success === true),
				},
			],
			{
				onUiRequest: (req) => {
					if (req.method === "select") {
						const editOption = (req.options ?? []).find((o) => o.includes("Edit plan"));
						return { value: editOption ?? "Edit plan…" };
					}
					if (req.method === "editor") {
						return { value: "# Synthetic saved plan\n\n- Keep the edited step." };
					}
					return { cancelled: true };
				},
			},
		);

		expect(result.uiRequests.some((r) => r.method === "select")).toBe(true);
		expect(result.uiRequests.some((r) => r.method === "editor")).toBe(true);
		expect(result.uiRequests.some((r) => r.method === "notify" && r.message === "Plan updated.")).toBe(true);

		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("session file missing");
		const persisted = readFileSync(sessionFile, "utf8");
		expect(persisted).toContain("plan-mode-plan-edit");
		expect(persisted).toContain("Keep the edited step.");
		expect(persisted).not.toContain("Plan updated.");
		const editEntry = manager
			.getBranch()
			.find((e) => e.type === "custom_message" && e.customType === "plan-mode-plan-edit");
		expect(editEntry).toMatchObject({ display: false });
		expect(nextReq).toContain("Keep the edited step.");
		await harness.session.reload();
		expect(JSON.stringify(manager.getBranch())).toContain("plan-mode-plan-edit");
	} finally {
		harness.cleanup();
	}
});

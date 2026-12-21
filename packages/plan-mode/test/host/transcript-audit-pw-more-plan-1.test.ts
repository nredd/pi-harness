import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import planMode from "../../src/plan-mode.ts";

const PLAN_STATE_ENTRY_TYPE = "plan-mode-state";

test("context_with_system reconciles missing Plan contract into request without persisting a custom_message", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-reconcile-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	// Seed enabled Plan state without any plan-mode-transition custom_message to isolate context_with_system reconciliation.
	manager.appendCustomEntry(PLAN_STATE_ENTRY_TYPE, {
		enabled: true,
		executionMode: "manual",
		phase: "planning",
		workflowGeneration: 1,
		declinedPlans: 0,
		reproposalReview: "none",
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
				return fauxAssistantMessage("synthetic-reconciled-answer");
			},
		]);
		await host.submit("synthetic question after restored state");
		expect(outgoing).toContain("[PI PLAN MODE CONTRACT v1: PLAN]");
		expect(outgoing).toContain("[CODEX-LIKE PLAN MODE ACTIVE]");
		expect(host.viewport().join("\n")).not.toContain("[PI PLAN MODE CONTRACT v1: PLAN]");
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		const persisted = readFileSync(path, "utf8");
		expect(persisted).not.toContain("plan-mode-transition");
		expect(persisted).not.toContain("[PI PLAN MODE CONTRACT v1: PLAN]");
		await host.harness.session.reload();
		expect(JSON.stringify(manager.getBranch())).not.toContain("plan-mode-transition");
	} finally {
		await host.dispose();
	}
});

test("decline-contract injects [PI PLAN MODE: PLAN DECLINED x1] into request only after user declines ready plan", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-decline-live-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	manager.appendCustomEntry(PLAN_STATE_ENTRY_TYPE, {
		enabled: true,
		executionMode: "manual",
		phase: "planning",
		awaitingAction: true,
		latestPlan: "# Synthetic ready plan\n\n- Step 1.",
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
				return fauxAssistantMessage("synthetic-after-decline");
			},
		]);
		// Replying while a plan awaits action records a plan decline and requires reproposal review.
		await host.submit("please revise step 1 before approving");
		expect(outgoing).toContain("[PI PLAN MODE: PLAN DECLINED x1]");
		expect(host.viewport().join("\n")).not.toContain("[PI PLAN MODE: PLAN DECLINED x1]");
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		const persisted = readFileSync(path, "utf8");
		expect(persisted).not.toContain("plan-mode-decline");
		expect(persisted).not.toContain("[PI PLAN MODE: PLAN DECLINED x1]");
		await host.harness.session.reload();
		expect(JSON.stringify(manager.getBranch())).not.toContain("plan-mode-decline");
	} finally {
		await host.dispose();
	}
});

test("mode-contract and prompt helpers emit plan-auto and normal hidden contracts into session and request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-contracts-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["plan_mode_question", "plan_mode_complete", "exit_plan_mode", "request_plan_review"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	try {
		await host.submit("/plan auto");
		let autoReq = "";
		host.harness.setResponses([
			(context) => {
				autoReq = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-auto-answer");
			},
		]);
		await host.submit("synthetic auto question");
		expect(autoReq).toContain("[PI PLAN MODE CONTRACT v1: PLAN-AUTO]");
		expect(autoReq).toContain("[AUTO PLAN-EXECUTE MODE ACTIVE]");
		expect(host.viewport().join("\n")).not.toContain("[AUTO PLAN-EXECUTE MODE ACTIVE]");

		await host.submit("/plan off");
		let normalReq = "";
		host.harness.setResponses([
			(context) => {
				normalReq = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-normal-answer");
			},
		]);
		await host.submit("synthetic normal question");
		expect(normalReq).toContain("[PI PLAN MODE CONTRACT v1: NORMAL]");
		expect(host.viewport().join("\n")).not.toContain("[PI PLAN MODE CONTRACT v1: NORMAL]");

		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		const persisted = readFileSync(path, "utf8");
		expect(persisted).toContain("[PI PLAN MODE CONTRACT v1: PLAN-AUTO]");
		expect(persisted).toContain("[PI PLAN MODE CONTRACT v1: NORMAL]");
		const contracts = manager
			.getBranch()
			.filter((entry) => entry.type === "custom_message" && entry.customType === "plan-mode-transition");
		expect(contracts.length).toBeGreaterThanOrEqual(2);
		for (const entry of contracts) {
			expect(entry).toMatchObject({ display: false });
		}
		await host.harness.session.reload();
		expect(JSON.stringify(manager.getBranch())).toContain("[PI PLAN MODE CONTRACT v1: NORMAL]");
	} finally {
		await host.dispose();
	}
});

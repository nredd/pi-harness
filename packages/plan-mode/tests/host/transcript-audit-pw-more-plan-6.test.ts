import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import planMode from "../../src/plan-mode.ts";

test("session_before_tree vetoes plan-mode-transition target, session_tree restores prior state, and session_shutdown stays quiet", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-lifecycle-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["read", "plan_mode_question", "plan_mode_complete"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	try {
		host.harness.setResponses([fauxAssistantMessage("synthetic-before-plan-reply")]);
		await host.submit("synthetic turn before plan mode");
		await host.harness.session.waitForIdle();
		const beforePlanLeaf = manager.getLeafId();
		expect(beforePlanLeaf).toBeTruthy();

		await host.submit("/plan start");
		const transitionEntry = manager
			.getBranch()
			.find((e) => e.type === "custom_message" && e.customType === "plan-mode-transition");
		expect(transitionEntry).toBeDefined();
		if (!transitionEntry || !beforePlanLeaf) throw new Error("expected entries missing");

		// Navigating directly to the internal plan-mode-transition marker is vetoed by session_before_tree
		const vetoed = await host.harness.session.navigateTree(transitionEntry.id);
		expect(vetoed.cancelled).toBe(true);
		await vi.waitFor(
			() => {
				expect(host.viewport().join("\n")).toContain("Plan mode transition markers are internal");
			},
			{ timeout: 2000, interval: 10 },
		);

		// Navigating back to the pre-plan entry succeeds and restores normal mode (no Plan contract)
		const restored = await host.harness.session.navigateTree(beforePlanLeaf);
		expect(restored.cancelled).toBe(false);

		let afterTreeReq = "";
		host.harness.setResponses([
			(context) => {
				afterTreeReq = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-after-tree-reply");
			},
		]);
		await host.submit("synthetic turn after tree restore");
		await host.harness.session.waitForIdle();

		expect(afterTreeReq).not.toContain("[CODEX-LIKE PLAN MODE ACTIVE]");
		expect(afterTreeReq).not.toContain("Plan mode transition markers are internal");
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		const persisted = readFileSync(path, "utf8");
		expect(persisted).not.toContain("Plan mode transition markers are internal");
	} finally {
		await host.dispose();
	}
});

test("input hook re-enters auto Plan mode on a new idle prompt after execution and agent_start refreshes auto status", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-input-hook-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["read", "plan_mode_question", "plan_mode_complete", "exit_plan_mode", "request_plan_review"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	try {
		await host.submit("/plan auto");
		let reentryRequest = "";
		host.harness.setResponses([
			toolCall("exit_plan_mode", { plan: "# Auto plan 1\n\n- Step 1." }),
			fauxAssistantMessage("synthetic-execution-complete"),
			(context) => {
				reentryRequest = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-reentry-planning-reply");
			},
		]);

		// First prompt plans and auto-executes to idle
		await host.submit("first synthetic auto task");
		await host.harness.session.waitForIdle();

		// New idle user prompt triggers input hook -> re-enters auto Plan mode
		await host.submit("second synthetic auto task");
		await host.harness.session.waitForIdle();

		expect(reentryRequest).toContain("second synthetic auto task");
		expect(reentryRequest).toContain("[PI PLAN MODE CONTRACT v1: PLAN-AUTO]");
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		const persisted = readFileSync(path, "utf8");
		expect(persisted).toContain("second synthetic auto task");
		expect(persisted).toContain("synthetic-reentry-planning-reply");
	} finally {
		await host.dispose();
	}
});

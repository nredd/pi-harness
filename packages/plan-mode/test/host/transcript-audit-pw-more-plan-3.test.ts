import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import planMode from "../../src/plan-mode.ts";

test("auto handoff/review custom messages and request_plan_review tool persist and reach the model", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-auto-review-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["plan_mode_question", "plan_mode_complete", "exit_plan_mode", "request_plan_review"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	try {
		await host.submit("/plan auto");
		let execRequest = "";
		let reviewRequest = "";
		host.harness.setResponses([
			// Turn 1 (planning): call exit_plan_mode to trigger auto handoff
			toolCall("exit_plan_mode", { plan: "# Synthetic auto plan\n\n- Step 1: verify handoff." }),
			// Turn 2 (executing): capture auto-handoff in request, then call request_plan_review
			(context) => {
				execRequest = JSON.stringify(context);
				return toolCall("request_plan_review", {
					reason: "synthetic blocker encountered",
					summary: "step 1 hit a replan trigger",
				});
			},
			// Turn 3 (review): capture auto-review in request and return assistant reply
			(context) => {
				reviewRequest = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-review-reply");
			},
		]);

		await host.submit("plan and execute a synthetic change");
		await host.harness.session.waitForIdle();

		expect(execRequest).toContain("Synthetic auto plan");
		expect(reviewRequest).toContain("synthetic blocker encountered");
		expect(reviewRequest).toContain("[PI PLAN MODE CONTRACT v1: PLAN-AUTO]");

		const viewport = host.viewport().join("\n");
		expect(viewport).toContain("synthetic-review-reply");

		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		const persisted = readFileSync(path, "utf8");
		expect(persisted).toContain("plan-mode-auto-handoff");
		expect(persisted).toContain("plan-mode-auto-review");
		expect(persisted).toContain("request_plan_review");
		const branch = manager.getBranch();
		const handoffEntry = branch.find((e) => e.type === "custom_message" && e.customType === "plan-mode-auto-handoff");
		const reviewEntry = branch.find((e) => e.type === "custom_message" && e.customType === "plan-mode-auto-review");
		expect(handoffEntry).toMatchObject({ display: true });
		expect(reviewEntry).toMatchObject({ display: true });
		await host.harness.session.reload();
		expect(JSON.stringify(manager.getBranch())).toContain("plan-mode-auto-review");
	} finally {
		await host.dispose();
	}
});

test("plan_mode_enter helper tool enters Plan mode after turn settles and persists contract", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-enter-tool-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["plan_mode_enter", "plan_mode_question", "plan_mode_complete"],
		extensionFactories: [
			(pi) =>
				planMode(pi, {
					readSettings: async () => ({
						kind: "loaded",
						settings: { thinkingLevel: "inherit", modelPlanEntry: true, modelPlanEntryConfirm: false },
					}),
				}),
		],
	});
	try {
		let afterEnterRequest = "";
		host.harness.setResponses([
			toolCall("plan_mode_enter", { reason: "synthetic multi-file refactor" }),
			(context) => {
				afterEnterRequest = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-post-enter-reply");
			},
		]);
		await host.submit("please refactor three synthetic files");
		await host.harness.session.waitForIdle();

		// Follow-up turn observes Plan mode active after settlement
		host.harness.setResponses([
			(context) => {
				afterEnterRequest = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-planning-reply");
			},
		]);
		await host.submit("continue planning");
		await host.harness.session.waitForIdle();

		expect(afterEnterRequest).toContain("[PI PLAN MODE CONTRACT v1: PLAN]");
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		const persisted = readFileSync(path, "utf8");
		expect(persisted).toContain("plan_mode_enter");
		expect(persisted).toContain("Entering Plan mode after this turn settles.");
		expect(persisted).toContain("[PI PLAN MODE CONTRACT v1: PLAN]");
	} finally {
		await host.dispose();
	}
});

test("tool_call hook blocks mutating bash commands during Plan mode and returns block error to the model", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-tool-call-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["read", "bash", "plan_mode_question", "plan_mode_complete"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	try {
		await host.submit("/plan start");
		let afterBlockRequest = "";
		host.harness.setResponses([
			toolCall("bash", { command: "touch blocked.txt" }),
			(context) => {
				afterBlockRequest = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-acknowledged-block");
			},
		]);
		await host.submit("try touching a file during planning");
		await host.harness.session.waitForIdle();

		expect(afterBlockRequest).toContain("Plan mode");
		expect(afterBlockRequest).toContain("touch");
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		const persisted = readFileSync(path, "utf8");
		expect(persisted).toContain("Plan mode");
		expect(persisted).toContain("synthetic-acknowledged-block");
	} finally {
		await host.dispose();
	}
});

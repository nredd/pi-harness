import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import planMode from "../../src/plan-mode.ts";
import { runStockRpcInteractive } from "./transcript-audit-pw-more-support.ts";

const PLAN_STATE_ENTRY_TYPE = "plan-mode-state";

test("invalid/recovered settings emits transient warning without persisting or reaching the model", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-invalid-settings-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["read", "plan_mode_question", "plan_mode_complete"],
		extensionFactories: [
			(pi) =>
				planMode(pi, {
					readSettings: async () => ({
						kind: "invalid",
						reason: "synthetic malformed JSON",
					}),
				}),
		],
	});
	try {
		await vi.waitFor(
			() => {
				expect(host.viewport().join("\n")).toContain("synthetic malformed JSON");
			},
			{ timeout: 2000, interval: 10 },
		);

		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-after-invalid-settings");
			},
		]);
		await host.submit("synthetic prompt after invalid settings");
		await host.harness.session.waitForIdle();

		expect(outgoing).not.toContain("synthetic malformed JSON");
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		expect(readFileSync(path, "utf8")).not.toContain("synthetic malformed JSON");
	} finally {
		await host.dispose();
	}
});

test("presentation status and plan widget emit transient RPC setStatus/setWidget without persisting or reaching the model", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-status-widget-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	manager.appendCustomEntry(PLAN_STATE_ENTRY_TYPE, {
		enabled: false,
		executionMode: "manual",
		savedPlan: {
			plan: "# Saved widget plan\n\n- Step 1.",
			source: "plan_mode_complete",
		},
	});
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	try {
		let outgoing = "";
		harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-widget-reply");
			},
		]);
		const result = await runStockRpcInteractive(harness, [
			{
				message: "synthetic prompt with saved plan widget",
				settled: (lines) => lines.some((line) => line.type === "response" && line.id === "c0" && line.success === true),
			},
		]);

		expect(result.uiRequests.some((r) => r.method === "setStatus")).toBe(true);
		expect(result.uiRequests.some((r) => r.method === "setWidget")).toBe(true);
		expect(outgoing).not.toContain("Plan saved — /plan to show");
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		expect(readFileSync(path, "utf8")).not.toContain("Plan saved — /plan to show");
	} finally {
		harness.cleanup();
	}
});

test("saved-plan-preflight and plan-export notifications and blocked-ui launch menu stay out of session and model", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-notify-menus-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	manager.appendCustomEntry(PLAN_STATE_ENTRY_TYPE, {
		enabled: false,
		executionMode: "manual",
		savedPlan: {
			plan: "# Preflight plan\n\n- Step 1.",
			source: "plan_mode_complete",
		},
	});
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["read", "plan_mode_question", "plan_mode_complete"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	try {
		// saved-plan-preflight.ts notification when trying /plan start with a saved plan
		await host.submit("/plan start");
		expect(host.viewport().join("\n")).toContain("A plan is saved for later");

		// plan-export.ts notification on export
		const exportPath = join(root, "preflight-export.md");
		await host.submit(`/plan export ${exportPath}`);
		expect(host.viewport().join("\n")).toContain("Plan exported");

		// blocked-ui / plan-action-menus: open /plan menu and dismiss with Escape
		const menuRun = host.harness.session.prompt("/plan");
		await vi.waitFor(
			() => {
				expect(host.viewport().join("\n")).toContain("Saved plan");
			},
			{ timeout: 3000, interval: 10 },
		);
		host.input("\u001b");
		await menuRun;

		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-after-notify-menus");
			},
		]);
		await host.submit("synthetic prompt after notifications and menu cancel");
		await host.harness.session.waitForIdle();

		expect(outgoing).not.toContain("Plan exported");
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		const persisted = readFileSync(path, "utf8");
		expect(persisted).not.toContain("Plan exported");
	} finally {
		await host.dispose();
	}
});

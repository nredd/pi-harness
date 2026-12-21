import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage, registerFauxProvider } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import planMode from "../../src/plan-mode.ts";
import { runStockRpcInteractive } from "./transcript-audit-pw-more-support.ts";

const PLAN_STATE_ENTRY_TYPE = "plan-mode-state";
const PLAN_APPROVAL_ENTRY_TYPE = "plan-mode-approved-plan";

test("/plan save, export, tools, and implement persist state/approval entries and deliver implementation handoff", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-subcmds-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	manager.appendCustomEntry(PLAN_STATE_ENTRY_TYPE, {
		enabled: true,
		executionMode: "manual",
		phase: "planning",
		awaitingAction: true,
		latestPlan: "# Synthetic implementation plan\n\n- Step 1: ship it.",
		latestPlanSource: "plan_mode_complete",
		declinedPlans: 0,
	});
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["read", "plan_mode_question", "plan_mode_complete"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	try {
		// /plan tools while active emits a locked warning
		await host.submit("/plan tools");
		expect(host.viewport().join("\n")).toContain("Plan-mode tools are locked");

		// /plan save stores savedPlan in plan-mode-state and exits Plan mode
		await host.submit("/plan save");
		expect(host.viewport().join("\n")).toContain("Plan saved");

		// /plan export writes the file without adding a session message
		const exportPath = join(root, "exported-plan.md");
		await host.submit(`/plan export ${exportPath}`);
		expect(existsSync(exportPath)).toBe(true);
		expect(readFileSync(exportPath, "utf8")).toContain("Synthetic implementation plan");

		// /plan implement records plan-mode-approved-plan custom entry and kicks off implementation
		let implRequest = "";
		host.harness.setResponses([
			(context) => {
				implRequest = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-implementation-reply");
			},
		]);
		await host.submit("/plan implement");
		await host.harness.session.waitForIdle();

		expect(implRequest).toContain("Synthetic implementation plan");
		expect(implRequest).not.toContain("Plan-mode tools are locked");
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		const persisted = readFileSync(path, "utf8");
		expect(persisted).toContain(PLAN_STATE_ENTRY_TYPE);
		expect(persisted).toContain(PLAN_APPROVAL_ENTRY_TYPE);
		expect(persisted).not.toContain("Plan-mode tools are locked");

		const approval = manager.getBranch().find((e) => e.type === "custom" && e.customType === PLAN_APPROVAL_ENTRY_TYPE);
		expect(approval).toBeDefined();
		await host.harness.session.reload();
		expect(JSON.stringify(manager.getBranch())).toContain(PLAN_APPROVAL_ENTRY_TYPE);
	} finally {
		await host.dispose();
	}
});

test("/plan settings and /plan tools open RPC select UI without persisting entries when cancelled", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-settings-tools-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	try {
		const result = await runStockRpcInteractive(
			harness,
			[
				{
					message: "/plan settings",
					settled: (lines) =>
						lines.some((line) => line.type === "response" && line.id === "c0" && line.success === true),
				},
				{
					message: "/plan tools",
					settled: (lines) =>
						lines.some((line) => line.type === "response" && line.id === "c1" && line.success === true),
				},
			],
			() => ({ cancelled: true }),
		);
		expect(result.uiRequests.filter((r) => r.method === "select").length).toBeGreaterThanOrEqual(2);
		expect(manager.getBranch().length).toBe(0);
	} finally {
		harness.cleanup();
	}
});

test("fresh-implementation creates a new session with normal contract, approval entry, and handoff user message", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-fresh-impl-", onTestFinished);
	const sessionsDir = join(root, "sessions");
	const manager = SessionManager.create(root, sessionsDir);
	manager.appendCustomEntry(PLAN_STATE_ENTRY_TYPE, {
		enabled: false,
		executionMode: "manual",
		savedPlan: {
			plan: "# Synthetic fresh plan\n\n- Step 1: implement in clean session.",
			source: "plan_mode_complete",
		},
	});
	const originalSessionId = manager.getSessionId();
	const fauxProvider = registerFauxProvider();
	onTestFinished(() => fauxProvider.unregister());
	let freshRequest = "";
	fauxProvider.setResponses([
		(context) => {
			freshRequest = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-fresh-session-reply");
		},
	]);
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowNewSession: true,
		fauxProvider,
		allowedToolNames: ["read", "plan_mode_question", "plan_mode_complete"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	try {
		// Open saved-plan menu and select "Start fresh" (item 2: Show, Implement here, Start fresh)
		const menuRun = host.harness.session.prompt("/plan");
		await vi.waitFor(
			() => {
				if (!host.viewport().join("\n").includes("Start fresh")) {
					throw new Error("Waiting for saved-plan menu");
				}
			},
			{ timeout: 5000, interval: 10 },
		);
		// Arrow down twice to highlight "Start fresh", then Enter
		host.input("\u001b[B");
		host.input("\u001b[B");
		host.input("\r");
		await vi.waitFor(
			() => {
				if (!freshRequest) throw new Error(`Waiting for freshRequest; viewport:\n${host.viewport().join("\n")}`);
			},
			{ timeout: 3000, interval: 20 },
		);
		await host.harness.session.waitForIdle();
		void menuRun;

		const replacementManager = host.harness.session.sessionManager;
		expect(replacementManager.getSessionId()).not.toBe(originalSessionId);
		expect(freshRequest).toContain("Synthetic fresh plan");
		expect(freshRequest).toContain("[PI PLAN MODE CONTRACT v1: NORMAL]");

		const branch = replacementManager.getBranch();
		expect(branch.some((e) => e.type === "custom" && e.customType === PLAN_APPROVAL_ENTRY_TYPE)).toBe(true);
		expect(
			branch.some(
				(e) =>
					e.type === "custom_message" &&
					e.customType === "plan-mode-transition" &&
					e.display === false &&
					String(e.content).includes("[PI PLAN MODE CONTRACT v1: NORMAL]"),
			),
		).toBe(true);
		const freshFile = replacementManager.getSessionFile();
		if (freshFile) {
			const persisted = readFileSync(freshFile, "utf8");
			expect(persisted).toContain(PLAN_APPROVAL_ENTRY_TYPE);
			expect(persisted).toContain("Synthetic fresh plan");
		}
	} finally {
		await host.dispose();
	}
});

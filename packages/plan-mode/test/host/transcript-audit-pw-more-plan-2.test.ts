import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import planMode from "../../src/plan-mode.ts";

test("/plan start, auto, exit, off, and /plan <prompt> notifications stay out of model while prompt reaches model", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-commands-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["plan_mode_question", "plan_mode_complete", "exit_plan_mode", "request_plan_review"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	try {
		await host.submit("/plan start");
		expect(host.viewport().join("\n")).toContain("Plan mode enabled");
		await host.submit("/plan start");
		expect(host.viewport().join("\n")).toContain("Plan mode is already active");
		await host.submit("/plan exit");
		expect(host.viewport().join("\n")).toContain("Plan mode disabled");
		await host.submit("/plan auto");
		expect(host.viewport().join("\n")).toContain("Auto Plan mode enabled");
		await host.submit("/plan off");
		expect(host.viewport().join("\n")).toContain("Plan mode disabled");

		let promptRequest = "";
		host.harness.setResponses([
			(context) => {
				promptRequest = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-plan-prompt-reply");
			},
		]);
		await host.submit("/plan design a synthetic feature");
		await host.harness.session.waitForIdle();
		expect(promptRequest).toContain("design a synthetic feature");
		expect(promptRequest).toContain("[CODEX-LIKE PLAN MODE ACTIVE]");
		expect(promptRequest).not.toContain("Plan mode enabled. I will explore");
		expect(promptRequest).not.toContain("Plan mode disabled.");
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		const persisted = readFileSync(path, "utf8");
		expect(persisted).toContain("design a synthetic feature");
		expect(persisted).not.toContain("Plan mode enabled. I will explore");
		expect(persisted).not.toContain("Plan mode disabled.");
	} finally {
		await host.dispose();
	}
});

test("empty /plan in headless mode throws without persisting or reaching the model", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-audit-pw-empty-headless-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	try {
		const errors: string[] = [];
		harness.session.extensionRunner?.onError((err) => {
			errors.push(err.error);
		});
		await harness.session.prompt("/plan");
		expect(errors.some((e) => e.includes("interactive /plan menu is unavailable"))).toBe(true);
		expect(JSON.stringify(manager.getBranch())).not.toContain("interactive /plan menu");
	} finally {
		harness.cleanup();
	}
});

test("/plan finalize warns when inactive and sends the finalization user message when active (idle and streaming followUp)", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-finalize-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["plan_mode_question", "plan_mode_complete"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	try {
		await host.submit("/plan finalize");
		expect(host.viewport().join("\n")).toContain("Plan mode is not active");

		await host.submit("/plan start");
		let idleFinalizeReq = "";
		host.harness.setResponses([
			(context) => {
				idleFinalizeReq = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-idle-finalize-reply");
			},
		]);
		await host.submit("/plan finalize");
		await host.harness.session.waitForIdle();
		expect(idleFinalizeReq).toContain("plan_mode_complete");
		expect(idleFinalizeReq).not.toContain("Plan mode is not active");

		const started = deferred<void>();
		const release = deferred<void>();
		let inflightReq = "";
		let followUpReq = "";
		host.harness.setResponses([
			(context) => {
				inflightReq = JSON.stringify(context);
				started.resolve();
				return release.promise.then(() => fauxAssistantMessage("synthetic-streaming-reply"));
			},
			(context) => {
				followUpReq = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-followup-finalize-reply");
			},
		]);
		const running = host.submit("synthetic mid-stream planning turn");
		try {
			await started.promise;
			await host.harness.session.prompt("/plan finalize");
		} finally {
			release.resolve();
		}
		await running;
		await host.harness.session.waitForIdle();

		// The streaming turn itself did not receive the followUp prompt; the subsequent followUp turn did.
		expect(inflightReq).toContain("synthetic mid-stream planning turn");
		expect(followUpReq).toContain("synthetic-streaming-reply");
		expect(followUpReq).toContain("plan_mode_complete");
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		const persisted = readFileSync(path, "utf8");
		expect(persisted).not.toContain("Plan mode is not active");
		expect(persisted).toContain("synthetic-followup-finalize-reply");
		await host.harness.session.reload();
		expect(JSON.stringify(manager.getBranch())).toContain("synthetic-followup-finalize-reply");
	} finally {
		await host.dispose();
	}
});

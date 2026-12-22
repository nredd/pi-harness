import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import planMode from "../../src/plan-mode.ts";

test("real Plan mode contract reaches the provider while its hidden message survives reload", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-audit-pw-plan-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["plan_mode_question", "plan_mode_complete"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	try {
		await host.submit("/plan start");
		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-plan-answer");
			},
		]);
		await host.submit("synthetic-plan-question");
		expect(outgoing).toContain("[CODEX-LIKE PLAN MODE ACTIVE]");
		const entries = manager.getBranch();
		const contract = entries.find(
			(entry) => entry.type === "custom_message" && entry.customType === "plan-mode-transition",
		);
		expect(contract).toMatchObject({ display: false });
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		expect(readFileSync(path, "utf8")).toContain("[CODEX-LIKE PLAN MODE ACTIVE]");
		expect(host.viewport().join("\n")).not.toContain("[CODEX-LIKE PLAN MODE ACTIVE]");
		await host.harness.session.reload();
		expect(JSON.stringify(manager.getBranch())).toContain("[CODEX-LIKE PLAN MODE ACTIVE]");
	} finally {
		await host.dispose();
	}
});

test("real Plan completion persists the proposal and supplies it to the next request", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-audit-pw-proposal-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const mounted = deferred<void>();
	const observe: ExtensionFactory = (pi) => {
		pi.on("session_start", (_event, ctx) => {
			const custom = ctx.ui.custom.bind(ctx.ui);
			ctx.ui.custom = (factory, options) =>
				custom((...args) => {
					const component = factory(...args);
					mounted.resolve();
					return component;
				}, options);
		});
	};
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["plan_mode_question", "plan_mode_complete"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) }), observe],
	});
	try {
		await host.submit("/plan start");
		host.harness.setResponses([
			toolCall("plan_mode_complete", { plan: "# Synthetic proposal\n\n- Inspect the synthetic result." }),
		]);
		const run = host.harness.session.prompt("draft synthetic proposal");
		await mounted.promise;
		await host.settle();
		expect(host.viewport().join("\n")).toContain("Plan ready");
		host.input("\u001b");
		await run;
		await host.harness.session.waitForIdle();
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		expect(readFileSync(path, "utf8")).toContain("Synthetic proposal");
		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic followup");
			},
		]);
		await host.submit("continue discussion");
		expect(outgoing).toContain("Synthetic proposal");
		await host.harness.session.reload();
		expect(JSON.stringify(manager.getBranch())).toContain("Synthetic proposal");
	} finally {
		await host.dispose();
	}
});

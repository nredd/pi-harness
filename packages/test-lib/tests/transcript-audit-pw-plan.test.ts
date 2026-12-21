import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import planMode from "../../plan-mode/src/plan-mode.ts";
import { fauxAssistantMessage } from "../src/harness.ts";
import { createInteractiveHarness } from "../src/interactive.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";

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

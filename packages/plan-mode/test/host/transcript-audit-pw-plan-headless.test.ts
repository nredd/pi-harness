import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import planMode from "../../src/plan-mode.ts";

test("real headless Plan show publishes the proposal into the next request", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-audit-plan-headless-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["plan_mode_question", "plan_mode_complete"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	try {
		await harness.session.prompt("/plan start");
		harness.setResponses([
			toolCall("plan_mode_complete", { plan: "# Synthetic headless plan\n\n- Inspect the result." }),
		]);
		await harness.session.prompt("draft a synthetic plan");
		await harness.session.prompt("/plan show");
		const entry = manager
			.getBranch()
			.find((item) => item.type === "custom_message" && item.customType === "proposed-plan");
		expect(entry).toMatchObject({ display: true });
		if (entry?.type !== "custom_message" || typeof entry.content !== "string") {
			throw new Error("expected textual proposed-plan entry");
		}
		let outgoing = "";
		harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic headless response");
			},
		]);
		await harness.session.prompt("synthetic followup");
		expect(outgoing).toContain("Synthetic headless plan");
		expect(outgoing).toContain(JSON.stringify(entry.content).slice(1, -1));
		await harness.session.reload();
		expect(JSON.stringify(manager.getBranch())).toContain("proposed-plan");
	} finally {
		harness.cleanup();
	}
});

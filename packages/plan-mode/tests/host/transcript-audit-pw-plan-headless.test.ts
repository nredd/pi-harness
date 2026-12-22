import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { runStockPrint } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import planMode from "../../src/plan-mode.ts";

const HEADING = "**Proposed Plan**";

for (const mode of ["text", "json"] as const) {
	test(`real ${mode} mode Plan show writes to stderr, never the session or the next request`, async ({
		onTestFinished,
	}) => {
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
			const output = await runStockPrint(harness, { mode, initialMessage: "/plan show" });
			expect(output.exitCode).toBe(0);
			expect(output.stderr).toContain(`${HEADING}\n\n# Synthetic headless plan\n\n- Inspect the result.\n`);
			expect(output.stdout).not.toContain(HEADING);
			let outgoing = "";
			harness.setResponses([
				(context) => {
					outgoing = JSON.stringify(context);
					return fauxAssistantMessage("synthetic headless response");
				},
			]);
			await harness.session.prompt("synthetic followup");
			expect(outgoing).toContain("synthetic followup");
			// Only the plan_mode_complete result carries the heading; the report adds no second copy.
			expect(outgoing.split(HEADING)).toHaveLength(2);
			expect(JSON.stringify(manager.getBranch())).not.toContain("proposed-plan");
		} finally {
			harness.cleanup();
		}
	});
}

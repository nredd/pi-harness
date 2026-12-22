import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import planMode from "../../src/plan-mode.ts";

const end = (o: { lines: Record<string, unknown>[] }) => o.lines.some((line) => line.type === "agent_end");

test("plan proposal through RPC is a notification, absent from the session and the next request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("rpc-plan-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		allowedToolNames: ["plan_mode_question", "plan_mode_complete"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) })],
	});
	let request = "";
	try {
		await harness.session.prompt("/plan start");
		harness.setResponses([toolCall("plan_mode_complete", { plan: "# Synthetic RPC plan\n\n- Inspect the result." })]);
		await harness.session.prompt("draft a synthetic plan");
		harness.setResponses([
			(context) => {
				request = JSON.stringify(context);
				return fauxAssistantMessage("rpc followup");
			},
		]);
		const output = await runStockRpc(harness, [
			{
				message: "/plan show",
				settled: (o) => o.uiRequests.some(({ message }) => message?.includes("Synthetic RPC plan")),
			},
			{ message: "synthetic followup", settled: end },
		]);
		expect(output.uiRequests).toContainEqual(
			expect.objectContaining({
				method: "notify",
				message: "**Proposed Plan**\n\n# Synthetic RPC plan\n\n- Inspect the result.",
			}),
		);
		expect(output.stdout).not.toContain("proposed-plan");
		const session = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(session).not.toContain('"customType":"proposed-plan"');
		expect(request).toContain("synthetic followup");
		// Only the plan_mode_complete result carries the plan heading; the report adds no second copy.
		expect(request.split("**Proposed Plan**")).toHaveLength(2);
	} finally {
		harness.cleanup();
	}
});

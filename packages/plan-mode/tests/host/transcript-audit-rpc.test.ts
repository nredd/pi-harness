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

test("plan proposal through RPC is emitted, persisted and carried into the next request", async ({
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
			{ message: "/plan show", settled: (o) => o.stdout.includes("proposed-plan") },
			{ message: "synthetic followup", settled: end },
		]);
		expect(output.stdout).toContain("proposed-plan");
		expect(output.stdout).toContain("Synthetic RPC plan");
		const session = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(session).toContain('"customType":"proposed-plan"');
		expect(session).toContain("Synthetic RPC plan");
		expect(request).toContain("**Proposed Plan**");
		expect(request).toContain("Synthetic RPC plan");
	} finally {
		harness.cleanup();
	}
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { defaultConfig, FEATURES } from "../../../src/config.ts";
import { createSessionKit } from "../../../src/index.ts";

const notify = (needle: string) => (o: { lines: Record<string, unknown>[] }) =>
	o.lines.some((line) => line.method === "notify" && String(line.message).includes(needle));
const end = (o: { lines: Record<string, unknown>[] }) => o.lines.some((line) => line.type === "agent_end");

test("goal pause error is an RPC notify, absent from session and next request", async ({ onTestFinished }) => {
	const root = makeTestTempDir("rpc-goal-", onTestFinished);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "goal";
	const manager = SessionManager.create(root, join(root, "sessions"));
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config, agentDir: root })],
	});
	let request = "";
	harness.setResponses([
		(context) => {
			request = JSON.stringify(context);
			return fauxAssistantMessage("rpc followup");
		},
	]);
	try {
		const output = await runStockRpc(harness, [
			{ message: "/goal pause", settled: notify("no active goal to pause") },
			{ message: "next synthetic request", settled: end },
		]);
		expect(
			output.lines.some(
				(line) =>
					line.type === "extension_ui_request" &&
					line.method === "notify" &&
					String(line.message).includes("no active goal to pause"),
			),
		).toBe(true);
		expect(readFileSync(manager.getSessionFile() as string, "utf8")).not.toContain("no active goal to pause");
		expect(request).not.toContain("no active goal to pause");
		expect(request).toContain("next synthetic request");
	} finally {
		harness.cleanup();
	}
});

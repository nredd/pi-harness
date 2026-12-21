import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { defaultConfig, FEATURES } from "../../session-kit/src/config.ts";
import { createSessionKit } from "../../session-kit/src/index.ts";
import { fauxAssistantMessage } from "../src/harness.ts";
import { createInteractiveHarness } from "../src/interactive.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";

test("goal pause error is visible but does not enter the session or request", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-k1-goal-", onTestFinished);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "goal";
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config, agentDir: root })],
	});
	try {
		await host.submit("/goal pause");
		await host.submit("/goal pause");
		expect(host.viewport().join("\n")).toContain("no active goal to pause");
		host.resize(100, 30);
		await host.settle();
		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		await host.submit("synthetic-question");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		expect(readFileSync(file, "utf8")).not.toContain("no active goal to pause");
		expect(outgoing).not.toContain("no active goal to pause");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("no active goal to pause");
	} finally {
		await host.dispose();
	}
});

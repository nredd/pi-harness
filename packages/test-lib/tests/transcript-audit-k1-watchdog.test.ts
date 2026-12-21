import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { defaultConfig, FEATURES } from "../../session-kit/src/config.ts";
import { createSessionKit } from "../../session-kit/src/index.ts";
import { fauxAssistantMessage } from "../src/harness.ts";
import { createInteractiveHarness } from "../src/interactive.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";

test("unarmed watchdog notification is not persisted or sent to the model", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-k1-watchdog-", onTestFinished);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "watchdog";
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config, agentDir: root })],
	});
	try {
		await host.submit("/orchestrator-watchdog");
		await host.submit("/orchestrator-watchdog stop");
		expect(host.viewport().join("\n")).toContain("no orchestrator assignment");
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
		expect(readFileSync(file, "utf8")).not.toContain("no orchestrator assignment");
		expect(outgoing).not.toContain("no orchestrator assignment");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("no orchestrator assignment");
	} finally {
		await host.dispose();
	}
});

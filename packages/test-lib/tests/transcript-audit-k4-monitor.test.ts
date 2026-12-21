import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { defaultConfig, FEATURES } from "../../session-kit/src/config.ts";
import { createSessionKit } from "../../session-kit/src/index.ts";
import { fauxAssistantMessage } from "../src/harness.ts";
import { createInteractiveHarness } from "../src/interactive.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";

test("empty process monitor status stays out of session and request", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k4-monitor-", onTestFinished);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "monitor";
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config, agentDir: root, monitorRoot: join(root, "monitors") })],
	});
	try {
		await host.submit("/monitor list");
		await host.submit("/monitor list");
		expect(host.viewport().join("\n")).toContain("no monitors");
		let request = "";
		host.harness.setResponses([
			(context) => {
				request = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		await host.submit("synthetic-question");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		expect(readFileSync(file, "utf8")).not.toContain("no monitors");
		expect(request).not.toContain("no monitors");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("no monitors");
	} finally {
		await host.dispose();
	}
});

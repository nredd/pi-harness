import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { defaultConfig, FEATURES } from "../../../src/config.ts";
import { createSessionKit } from "../../../src/index.ts";

test("empty task listing is transient and absent from the next request", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k4-tasks-", onTestFinished);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "tasks";
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config, agentDir: root, monitorRoot: join(root, "monitors") })],
	});
	try {
		await host.submit("/tasks");
		await host.submit("/tasks");
		expect(host.viewport().join("\n")).toContain("No tasks.");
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
		expect(readFileSync(file, "utf8")).not.toContain("No tasks.");
		expect(request).not.toContain("No tasks.");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("No tasks.");
	} finally {
		await host.dispose();
	}
});

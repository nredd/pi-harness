import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { defaultConfig, FEATURES } from "../../../src/config.ts";
import { createSessionKit } from "../../../src/index.ts";

test("path rule injection persists as a tool result and is not repeated after reload", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k4-rules-", onTestFinished);
	mkdirSync(join(root, ".pi", "rules"), { recursive: true });
	mkdirSync(join(root, "src"));
	writeFileSync(join(root, ".pi", "rules", "ts.md"), "---\npaths:\n  - src/**/*.ts\n---\nsynthetic-rule-body\n");
	writeFileSync(join(root, "src", "a.ts"), "synthetic-file-content\n");
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "rules";
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		initialActiveToolNames: ["read"],
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config, agentDir: root })],
	});
	try {
		let firstRequest = "";
		host.harness.setResponses([
			toolCall("read", { path: "src/a.ts" }),
			(context) => {
				firstRequest = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		await host.submit("synthetic-question");
		expect(firstRequest).toContain("synthetic-rule-body");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		const log = readFileSync(file, "utf8");
		expect(log).toContain("session-kit:rule-injected");
		expect(log).toContain("synthetic-rule-body");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).toContain("synthetic-rule-body");
		let next = "";
		host.harness.setResponses([
			toolCall("read", { path: "src/a.ts" }),
			(context) => {
				next = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-next-answer");
			},
		]);
		await host.submit("synthetic-next-question");
		expect(next.match(/synthetic-rule-body/g)).toHaveLength(1);
		expect(readFileSync(file, "utf8").match(/session-kit:rule-injected/g)).toHaveLength(1);
	} finally {
		await host.dispose();
	}
});

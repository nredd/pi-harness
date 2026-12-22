import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { defaultConfig } from "../../../src/config.ts";
import { register } from "../../../src/rules/index.ts";

test("path rule enters tool result and next request once and replays", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k2-rules-", onTestFinished);
	mkdirSync(join(root, ".pi", "rules"), { recursive: true });
	writeFileSync(join(root, ".pi", "rules", "synthetic.md"), "---\npaths:\n  - '*.txt'\n---\nsynthetic-rule-body\n");
	writeFileSync(join(root, "synthetic.txt"), "synthetic-file\n");
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		initialActiveToolNames: ["read"],
		extensionFactories: [(pi) => register(pi, defaultConfig(), { agentDir: root })],
	});
	try {
		let request = "";
		host.harness.setResponses([
			toolCall("read", { path: "synthetic.txt" }),
			(context) => {
				request = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		await host.submit("read synthetic file");
		await host.settle();
		expect(request).toContain("synthetic-rule-body");
		expect(host.viewport().join("\n")).toContain("synthetic-answer");
		host.harness.setResponses([
			toolCall("read", { path: "synthetic.txt" }),
			(context) => {
				request = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-repeat-answer");
			},
		]);
		await host.submit("read synthetic file again");
		expect(request.match(/synthetic-rule-body/g)).toHaveLength(1);
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		const jsonl = readFileSync(file, "utf8");
		expect(jsonl).toContain("synthetic-rule-body");
		expect(jsonl).toContain("session-kit:rule-injected");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).toContain("synthetic-rule-body");
	} finally {
		await host.dispose();
	}
});

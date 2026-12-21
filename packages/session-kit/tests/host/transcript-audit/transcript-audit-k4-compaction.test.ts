import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { defaultConfig, FEATURES } from "../../../src/config.ts";
import { createSessionKit } from "../../../src/index.ts";

test("micro compaction changes outgoing context without rewriting the persisted tool result", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k4-compact-", onTestFinished);
	const payload = "synthetic-long-output-".repeat(400);
	writeFileSync(join(root, "synthetic.txt"), payload);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "compaction";
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		initialActiveToolNames: ["read"],
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config, agentDir: root })],
	});
	try {
		host.harness.setResponses([toolCall("read", { path: "synthetic.txt" }), fauxAssistantMessage("synthetic-answer")]);
		await host.submit("synthetic-first-question");
		let outgoing = "";
		for (let turn = 0; turn < 8; turn++) {
			host.harness.setResponses([
				(context) => {
					outgoing = JSON.stringify(context);
					return fauxAssistantMessage("synthetic-later-answer");
				},
			]);
			await host.submit(`synthetic-later-question-${turn}`);
		}
		expect(outgoing).toContain("[compacted tool output: read");
		expect(outgoing).not.toContain(payload);
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		expect(readFileSync(file, "utf8")).toContain(payload);
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).toContain(payload);
	} finally {
		await host.dispose();
	}
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { defaultConfig, FEATURES } from "../../../src/config.ts";
import { createSessionKit } from "../../../src/index.ts";

test("child identity persists once without entering transcript or outgoing context", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k4-child-", onTestFinished);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "ergonomics";
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			(pi) => {
				pi.on("session_start", () => pi.setSessionName("synthetic#deadbeef"));
				createSessionKit({ config, agentDir: root })(pi);
			},
		],
	});
	try {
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
		const rows = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(rows.filter((row) => row.customType === "session-kit:child")).toHaveLength(1);
		expect(host.viewport().join("\n")).not.toContain("session-kit:child");
		expect(request).not.toContain("session-kit:child");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("session-kit:child");
		expect(
			manager.getBranch().filter((row) => row.type === "custom" && row.customType === "session-kit:child"),
		).toHaveLength(1);
	} finally {
		await host.dispose();
	}
});

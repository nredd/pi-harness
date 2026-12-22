import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { runStockPrint } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { defaultConfig, FEATURES } from "../../../src/config.ts";
import { createSessionKit } from "../../../src/index.ts";

for (const mode of ["text", "json"] as const) {
	test(`empty stats uses stock ${mode} output and next model request`, async ({ onTestFinished }) => {
		const root = makeTestTempDir("transcript-k4-stats-", onTestFinished);
		const config = defaultConfig();
		for (const feature of FEATURES) config.features[feature] = feature === "stats";
		const manager = SessionManager.create(root, join(root, "sessions"));
		const harness = await createHarness({
			cwd: root,
			sessionManager: manager,
			extensionFactories: [createSessionKit({ config, agentDir: root })],
		});
		try {
			const { exitCode, stdout, stderr } = await runStockPrint(harness, { mode, initialMessage: "/stats" });
			const output = mode === "json" ? stderr : stdout;
			expect(exitCode).toBe(0);
			expect(output.length).toBeGreaterThan(0);
			let request = "";
			harness.setResponses([
				(context) => {
					request = JSON.stringify(context);
					return fauxAssistantMessage("synthetic-answer");
				},
			]);
			await harness.session.prompt("synthetic-question");
			const file = manager.getSessionFile();
			if (!file) throw new Error("session file missing");
			const persisted = readFileSync(file, "utf8");
			if (mode === "json") {
				expect(output).toContain("session-kit:stats");
				expect(stdout).not.toContain("session-kit:stats");
				expect(persisted).not.toContain("session-kit:stats");
				expect(request).not.toContain("/stats: no usage recorded yet");
			} else {
				expect(persisted).not.toContain("session-kit:stats");
				expect(request).not.toContain("/stats: no usage recorded yet");
			}
		} finally {
			harness.cleanup();
		}
	});
}

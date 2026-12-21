import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentSessionRuntime, runPrintMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import { defaultConfig, FEATURES } from "../../../src/config.ts";
import { createSessionKit } from "../../../src/index.ts";

for (const mode of ["text", "json"] as const) {
	test(`mon is silent in stock ${mode} mode`, async ({ onTestFinished }) => {
		const root = makeTestTempDir("transcript-k4-mon-", onTestFinished);
		const config = defaultConfig();
		for (const feature of FEATURES) config.features[feature] = feature === "mon";
		const manager = SessionManager.create(root, join(root, "sessions"));
		const harness = await createHarness({
			cwd: root,
			sessionManager: manager,
			extensionFactories: [createSessionKit({ config, agentDir: root })],
		});
		let output = "";
		const writer = ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
			output += String(chunk);
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") done();
			return true;
		}) as typeof process.stdout.write;
		const spy = vi.spyOn(process.stdout, "write").mockImplementation(writer);
		const runtime = {
			session: harness.session,
			setRebindSession() {},
			takeUnreportedDiagnostics: () => [],
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;
		try {
			expect(await runPrintMode(runtime, { mode, initialMessage: "/mon" })).toBe(0);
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
			expect(output).not.toContain("/mon requires an interactive terminal");
			expect(readFileSync(file, "utf8")).not.toContain("/mon requires an interactive terminal");
			expect(request).not.toContain("/mon requires an interactive terminal");
		} finally {
			spy.mockRestore();
			harness.cleanup();
		}
	});
}

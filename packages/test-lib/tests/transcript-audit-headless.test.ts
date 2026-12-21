import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentSessionRuntime, runPrintMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { createHarness, fauxAssistantMessage } from "../src/harness.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";

for (const mode of ["text", "json"] as const) {
	test(`stock ${mode} mode emits synthetic messages and requests separately`, async ({ onTestFinished }) => {
		const root = makeTestTempDir("transcript-headless-", onTestFinished);
		const manager = SessionManager.create(root, join(root, "sessions"));
		const harness = await createHarness({
			cwd: root,
			sessionManager: manager,
			extensionFactories: [
				(pi) => {
					pi.on("session_start", async (_event, ctx) => {
						ctx.ui.notify("synthetic-notification", "info");
						pi.sendMessage(
							{ customType: "audit-visible", content: "synthetic-visible", display: true },
							{ triggerTurn: false },
						);
						pi.sendMessage(
							{ customType: "audit-hidden", content: "synthetic-hidden", display: false },
							{ triggerTurn: false },
						);
					});
				},
			],
		});
		let outgoing = "";
		harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		let stdout = "";
		const writer = ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
			stdout += String(chunk);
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
			expect(await runPrintMode(runtime, { mode, initialMessage: "synthetic-question" })).toBe(0);
			expect(stdout).toContain("synthetic-answer");
			if (mode === "json") {
				expect(stdout).toContain("synthetic-visible");
				expect(stdout).toContain("synthetic-hidden");
			} else {
				expect(stdout).not.toContain("synthetic-visible");
				expect(stdout).not.toContain("synthetic-hidden");
			}
			expect(stdout).not.toContain("synthetic-notification");
			expect(outgoing).toContain("synthetic-visible");
			expect(outgoing).toContain("synthetic-hidden");
			expect(outgoing).not.toContain("synthetic-notification");
			const file = manager.getSessionFile();
			if (!file) throw new Error("session file missing");
			const persisted = readFileSync(file, "utf8");
			expect(persisted).toContain("synthetic-visible");
			expect(persisted).toContain("synthetic-hidden");
			expect(persisted).not.toContain("synthetic-notification");
		} finally {
			spy.mockRestore();
			harness.cleanup();
		}
	});
}

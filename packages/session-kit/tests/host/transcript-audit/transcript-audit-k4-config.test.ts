import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import { createSessionKit } from "../../../src/index.ts";

test("malformed kit config appears in the TUI without entering the session or request", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k4-config-", onTestFinished);
	writeFileSync(join(root, "pi-session-kit.json"), "{synthetic-invalid");
	const manager = SessionManager.create(root, join(root, "sessions"));
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createSessionKit({ agentDir: root })],
	});
	try {
		expect(errors).not.toHaveBeenCalled();
		expect(host.viewport().join(" ").replace(/\s+/g, " ")).toContain("is not valid JSON");
		let request = "";
		host.harness.setResponses([
			(context) => {
				request = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		await host.submit("synthetic-question");
		expect(host.viewport().join(" ").replace(/\s+/g, " ")).toContain("is not valid JSON");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		expect(readFileSync(file, "utf8")).not.toContain("is not valid JSON");
		expect(request).not.toContain("is not valid JSON");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("is not valid JSON");
	} finally {
		await host.dispose();
		errors.mockRestore();
	}
});

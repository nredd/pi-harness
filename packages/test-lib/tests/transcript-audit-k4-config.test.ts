import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { createSessionKit } from "../../session-kit/src/index.ts";
import { fauxAssistantMessage } from "../src/harness.ts";
import { createInteractiveHarness } from "../src/interactive.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";

test("malformed kit config reports to stderr without adding the diagnostic to the session or request", async ({
	onTestFinished,
}) => {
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
		expect(errors.mock.calls.some((call) => String(call[0]).includes("is not valid JSON"))).toBe(true);
		let request = "";
		host.harness.setResponses([
			(context) => {
				request = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		await host.submit("synthetic-question");
		expect(host.viewport().join("\n")).not.toContain("is not valid JSON");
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

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { defaultConfig } from "../../../src/config.ts";
import { register } from "../../../src/titles/index.ts";

test("auto title is persisted but not added to model conversation", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k2-title-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		models: [{ id: "main" }, { id: "title" }],
		extensionFactories: [(pi) => register(pi, { ...defaultConfig(), titleModel: "faux/title" }, { agentDir: root })],
	});
	try {
		const requests: string[] = [];
		const dispatch = (context: unknown, _opts: unknown, _state: unknown, model: { id: string }) => {
			requests.push(JSON.stringify({ model: model.id, context }));
			return fauxAssistantMessage(model.id === "title" ? "Synthetic Audit Title" : "synthetic-answer");
		};
		host.harness.setResponses([dispatch, dispatch, dispatch]);
		await host.submit("synthetic-question");
		await host.settle();
		expect(host.harness.session.sessionName).toBe("Synthetic Audit Title");
		expect(host.viewport().join("\n")).toContain("synthetic-answer");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		expect(readFileSync(file, "utf8")).toContain("Synthetic Audit Title");
		await host.submit("synthetic-followup");
		expect(requests).toHaveLength(3);
		expect(requests[2]).not.toContain("Synthetic Audit Title");
		await host.harness.session.reload();
		expect(host.harness.session.sessionName).toBe("Synthetic Audit Title");
	} finally {
		await host.dispose();
	}
});

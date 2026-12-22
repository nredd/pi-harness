import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { register } from "../../../src/compaction/index.ts";

test("microcompaction changes outgoing context without rewriting session", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k2-compact-", onTestFinished);
	writeFileSync(join(root, "synthetic.txt"), `synthetic-bulk-marker ${"x".repeat(6000)}`);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		initialActiveToolNames: ["read"],
		extensionFactories: [(pi) => register(pi)],
	});
	try {
		host.harness.setResponses([toolCall("read", { path: "synthetic.txt" }), fauxAssistantMessage("synthetic-answer")]);
		await host.submit("read synthetic file");
		let outgoing = "";
		for (let i = 0; i < 7; i++) {
			host.harness.setResponses([
				(context) => {
					outgoing = JSON.stringify(context);
					return fauxAssistantMessage("synthetic-answer");
				},
			]);
			await host.submit(`synthetic followup ${i}`);
		}
		expect(outgoing).toContain("compacted tool output: read");
		expect(outgoing).not.toContain("synthetic-bulk-marker");
		expect(host.viewport().join("\n")).toContain("synthetic-answer");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		expect(readFileSync(file, "utf8")).toContain("synthetic-bulk-marker");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).toContain("synthetic-bulk-marker");
	} finally {
		await host.dispose();
	}
});

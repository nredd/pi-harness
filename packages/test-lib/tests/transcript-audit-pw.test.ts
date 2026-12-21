import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { fauxAssistantMessage } from "../src/harness.ts";
import { createInteractiveHarness } from "../src/interactive.ts";
import { sandboxAgentDir } from "../src/sandbox.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";

test("real web empty search diagnostics stay out of the next request", async ({ onTestFinished }) => {
	const sandbox = sandboxAgentDir();
	onTestFinished(() => sandbox.restore());
	writeFileSync(join(sandbox.dir, "web-search.json"), "{}\n");
	const { default: webAccess } = await import("../../web-access/src/index.ts");
	const root = makeTestTempDir("transcript-audit-pw-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({ cwd: root, sessionManager: manager, extensionFactories: [webAccess] });
	try {
		await host.submit("/search");
		expect(host.viewport().join("\n")).toContain("No stored search results");
		await host.submit("/search");
		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		await host.submit("synthetic-question");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		const persisted = readFileSync(file, "utf8");
		for (const diagnostic of ["No stored search results"]) {
			expect(persisted).not.toContain(diagnostic);
			expect(outgoing).not.toContain(diagnostic);
		}
		host.resize(100, 30);
		await host.settle();
		expect(host.viewport().join("\n")).toContain("synthetic-answer");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("No stored search results");
	} finally {
		await host.dispose();
	}
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import registerCompactTools from "../../src/index.ts";

test("compact command notifications survive repaint but do not enter session or request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-r1-compact-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [registerCompactTools],
	});
	let outgoing = "";
	host.harness.setResponses([
		(context) => {
			outgoing = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-answer");
		},
	]);
	try {
		await host.submit("/compact-tools group off");
		await host.submit("/compact-tools group off");
		expect(host.viewport().join("\n")).toContain("Grouping disabled");
		await host.submit("/compact-tools group invalid");
		expect(host.viewport().join("\n")).toContain("Usage: /compact-tools");
		await host.submit("synthetic-question");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		const persisted = readFileSync(file, "utf8");
		expect(persisted).not.toContain("Grouping disabled");
		expect(persisted).not.toContain("Usage: /compact-tools");
		expect(outgoing).not.toContain("Grouping disabled");
		expect(outgoing).not.toContain("Usage: /compact-tools");
		host.resize(100, 30);
		await host.settle();
		expect(host.viewport().join("\n")).toContain("synthetic-answer");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("Grouping disabled");
	} finally {
		await host.dispose();
	}
}, 30000);

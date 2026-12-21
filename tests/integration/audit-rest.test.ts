import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import registerCompactTools from "../../packages/compact-tools/src/index.ts";
import { createExpandedFooter } from "../../packages/preset/src/index.ts";

test("compact-tools command notification stays out of session and next request", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-compact-", onTestFinished);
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
			return fauxAssistantMessage("synthetic-compact-answer");
		},
	]);
	try {
		await host.submit("/compact-tools group off");
		expect(host.viewport().join("\n")).toContain("Grouping disabled");
		await host.submit("synthetic-compact-question");
		expect(host.viewport().join("\n")).toContain("synthetic-compact-answer");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		expect(readFileSync(file, "utf8")).not.toContain("Grouping disabled");
		expect(outgoing).not.toContain("Grouping disabled");
	} finally {
		await host.dispose();
	}
});

test("preset footer records request boundaries without adding them to the next request", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-rest-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createExpandedFooter()],
	});
	let outgoing = "";
	host.harness.setResponses([
		(context) => {
			outgoing = JSON.stringify(context);
			return fauxAssistantMessage("synthetic-footer-answer");
		},
	]);
	try {
		await host.submit("synthetic-footer-question");
		expect(host.viewport().join("\n")).toContain("synthetic-footer-answer");
		expect(host.viewport().join("\n")).not.toContain("preset:footer-request");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		expect(readFileSync(file, "utf8")).toContain("preset:footer-request");
		expect(outgoing).not.toContain("preset:footer-request");
		host.resize(100, 30);
		await host.settle();
		expect(host.viewport().join("\n")).toContain("synthetic-footer-answer");
		await host.harness.session.reload();
		expect(JSON.stringify(manager.getBranch())).toContain("preset:footer-request");
	} finally {
		await host.dispose();
	}
});

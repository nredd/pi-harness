import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";

test("stock TUI delivers a queued synthetic custom message on the next streaming turn", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-streaming-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	let extension: ExtensionAPI | undefined;
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			(pi) => {
				extension = pi;
			},
		],
	});
	const started = deferred();
	const release = deferred();
	let first = "";
	let second = "";
	host.harness.setResponses([
		async (context) => {
			first = JSON.stringify(context);
			started.resolve();
			await release.promise;
			return fauxAssistantMessage("first-answer");
		},
		(context) => {
			second = JSON.stringify(context);
			return fauxAssistantMessage("second-answer");
		},
	]);
	try {
		const turn = host.submit("initial-question");
		await started.promise;
		if (!extension) throw new Error("extension not loaded");
		extension.sendMessage(
			{ customType: "audit-queued", content: "queued-synthetic", display: true },
			{ triggerTurn: true, deliverAs: "followUp" },
		);
		release.resolve();
		await turn;
		expect(first).not.toContain("queued-synthetic");
		expect(second).toContain("queued-synthetic");
		expect(host.viewport().join("\n")).toContain("queued-synthetic");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		expect(readFileSync(file, "utf8")).toContain("queued-synthetic");
	} finally {
		release.resolve();
		await host.dispose();
	}
});

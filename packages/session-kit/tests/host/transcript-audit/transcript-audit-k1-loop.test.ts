import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { defaultConfig, FEATURES } from "../../../src/config.ts";
import { createSessionKit } from "../../../src/index.ts";

test("real loop notifications stay out of session and request", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-k1-loop-", onTestFinished);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "loop";
	const manager = SessionManager.create(root, join(root, "sessions"));
	const clock = new FakeClock();
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config, agentDir: root, clock })],
	});
	try {
		await host.submit("/loop list");
		await host.submit("/loop list");
		expect(host.viewport().join("\n")).toContain("no loops");
		host.resize(100, 30);
		await host.settle();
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
		expect(readFileSync(file, "utf8")).not.toContain("no loops");
		expect(outgoing).not.toContain("no loops");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("no loops");
	} finally {
		await host.dispose();
	}
});

test("loop tick sends a user message and finishes at its run cap", async ({ onTestFinished }) => {
	const root = makeTestTempDir("audit-k1-loop-tick-", onTestFinished);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "loop";
	const manager = SessionManager.create(root, join(root, "sessions"));
	const clock = new FakeClock();
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config, agentDir: root, clock })],
	});
	try {
		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-loop-answer");
			},
		]);
		await host.submit("/loop 30s synthetic-loop-prompt --max 1");
		clock.advance(30_000);
		await host.harness.session.waitForIdle();
		await host.settle();
		expect(outgoing).toContain("synthetic-loop-prompt");
		expect(host.viewport().join("\n")).toContain("loop 1 finished");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		const jsonl = readFileSync(file, "utf8");
		expect(jsonl).toContain("synthetic-loop-prompt");
		expect(jsonl).not.toContain("loop 1 finished");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).toContain("synthetic-loop-prompt");
	} finally {
		await host.dispose();
	}
});

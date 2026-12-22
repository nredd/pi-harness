import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { nextEvent } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { defaultConfig, FEATURES } from "../../../src/config.ts";
import { createSessionKit } from "../../../src/index.ts";

test("loop status is transient while its fired prompt enters the session and request", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k4-loop-", onTestFinished);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "loop";
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config, clock, agentDir: root })],
	});
	try {
		await host.submit("/loop 30s synthetic-loop-prompt --max 1");
		expect(host.viewport().join("\n")).toContain("loop 1: every 30s");
		let request = "";
		host.harness.setResponses([
			(context) => {
				request = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-loop-answer");
			},
		]);
		const settled = nextEvent(host.harness, "agent_settled");
		clock.advance(30_000);
		await settled;
		await host.settle();
		expect(host.viewport().join("\n")).toContain("synthetic-loop-prompt");
		expect(request).toContain("synthetic-loop-prompt");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		const log = readFileSync(file, "utf8");
		expect(log).toContain("synthetic-loop-prompt");
		expect(log).not.toContain("loop 1: every 30s");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).toContain("synthetic-loop-prompt");
		await host.submit("/loop list");
		expect(host.viewport().join("\n")).toContain("no loops");
	} finally {
		await host.dispose();
	}
});

test("loop tick during streaming is skipped rather than queued", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k4-loop-stream-", onTestFinished);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "loop";
	const clock = new FakeClock();
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config, clock, agentDir: root })],
	});
	const started = deferred();
	const release = deferred();
	try {
		await host.submit("/loop 30s synthetic-loop-prompt --max 1");
		let first = "";
		host.harness.setResponses([
			async (context) => {
				first = JSON.stringify(context);
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("synthetic-busy-answer");
			},
		]);
		const turn = host.submit("synthetic-busy-question");
		await started.promise;
		clock.advance(30_000);
		release.resolve();
		await turn;
		expect(first).not.toContain("synthetic-loop-prompt");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		expect(readFileSync(file, "utf8")).not.toContain("synthetic-loop-prompt");
		let second = "";
		host.harness.setResponses([
			(context) => {
				second = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-loop-answer");
			},
		]);
		const settled = nextEvent(host.harness, "agent_settled");
		clock.advance(30_000);
		await settled;
		expect(second).toContain("synthetic-loop-prompt");
		expect(readFileSync(file, "utf8")).toContain("synthetic-loop-prompt");
	} finally {
		release.resolve();
		await host.dispose();
	}
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { defaultConfig, FEATURES } from "../../session-kit/src/config.ts";
import { createSessionKit } from "../../session-kit/src/index.ts";
import { FakeClock } from "../src/clock.ts";
import { nextEvent } from "../src/faux.ts";
import { fauxAssistantMessage } from "../src/harness.ts";
import { createInteractiveHarness } from "../src/interactive.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";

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

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { nextEvent } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { defaultConfig, FEATURES } from "../../../src/config.ts";
import { createSessionKit } from "../../../src/index.ts";

test("title generation persists session metadata but not a conversation message", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k4-title-", onTestFinished);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "titles";
	config.titleModel = "faux/title";
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		models: [{ id: "main" }, { id: "title" }],
		extensionFactories: [createSessionKit({ config, agentDir: root })],
	});
	try {
		const requests: string[] = [];
		host.harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("synthetic-main-answer");
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("Synthetic Session Title");
			},
		]);
		const settled = nextEvent(host.harness, "agent_settled");
		await host.submit("synthetic-first-question");
		await settled;
		await host.settle();
		expect(host.harness.session.sessionName).toBe("Synthetic Session Title");
		expect(requests).toHaveLength(2);
		expect(requests[1]).toContain("synthetic-first-question");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		expect(readFileSync(file, "utf8")).toContain("Synthetic Session Title");
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("Synthetic Session Title");
		let next = "";
		host.harness.setResponses([
			(context) => {
				next = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-next-answer");
			},
		]);
		await host.submit("synthetic-next-question");
		expect(next).not.toContain("Synthetic Session Title");
		await host.harness.session.reload();
		expect(host.harness.session.sessionName).toBe("Synthetic Session Title");
	} finally {
		await host.dispose();
	}
});

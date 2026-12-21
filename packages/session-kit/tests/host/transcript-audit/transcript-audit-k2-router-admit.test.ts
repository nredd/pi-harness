import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { defaultConfig } from "../../../src/config.ts";
import { register } from "../../../src/titles/index.ts";

test("router admission denial suppresses title call without adding conversation", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k2-admit-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	let admissions = 0;
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		models: [{ id: "main" }, { id: "title" }],
		extensionFactories: [
			(pi) => register(pi, { ...defaultConfig(), titleModel: "faux/title" }, { agentDir: root }),
			(pi) => {
				pi.events.on("router:rpc:admit", (raw) => {
					const request = raw as { requestId: string };
					admissions++;
					pi.events.emit(`router:rpc:admit:reply:${request.requestId}`, { success: true, data: { ok: false } });
				});
			},
		],
	});
	try {
		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		await host.submit("synthetic-question");
		await host.settle();
		expect(admissions).toBe(1);
		expect(host.harness.session.sessionName).toBeUndefined();
		expect(host.viewport().join("\n")).toContain("synthetic-answer");
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-followup-answer");
			},
		]);
		await host.submit("synthetic-followup");
		expect(outgoing).not.toContain("router:rpc:admit");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		expect(readFileSync(file, "utf8")).not.toContain("router:rpc:admit");
		await host.harness.session.reload();
		expect(host.harness.session.sessionName).toBeUndefined();
	} finally {
		await host.dispose();
	}
});

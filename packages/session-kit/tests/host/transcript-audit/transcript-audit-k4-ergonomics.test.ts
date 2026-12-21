import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { defaultConfig, FEATURES } from "../../../src/config.ts";
import { createSessionKit } from "../../../src/index.ts";

test("btw overlay and usage warnings stay out of session and subsequent request", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k4-btw-", onTestFinished);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "ergonomics";
	const manager = SessionManager.create(root, join(root, "sessions"));
	let mounted!: () => void;
	const ready = new Promise<void>((resolve) => {
		mounted = resolve;
	});
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			createSessionKit({ config, agentDir: root }),
			(pi) => {
				pi.on("session_start", (_event, ctx) => {
					const custom = ctx.ui.custom.bind(ctx.ui);
					ctx.ui.custom = (factory, options) =>
						custom((...args) => {
							const component = factory(...args);
							mounted();
							return component;
						}, options);
				});
			},
		],
	});
	try {
		await host.submit("/btw");
		await host.submit("/btw");
		expect(host.viewport().join("\n")).toContain("usage: /btw <question>");
		let sideRequest = "";
		host.harness.setResponses([
			(context) => {
				sideRequest = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-side-answer");
			},
		]);
		const command = host.harness.session.prompt("/btw synthetic-side-question");
		await ready;
		await host.settle();
		expect(host.viewport().join("\n")).toContain("synthetic-side-answer");
		expect(sideRequest).toContain("synthetic-side-question");
		host.resize(100, 30);
		await host.settle();
		expect(host.viewport().join("\n")).toContain("synthetic-side-answer");
		host.input("q");
		await command;
		let request = "";
		host.harness.setResponses([
			(context) => {
				request = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-main-answer");
			},
		]);
		await host.submit("synthetic-main-question");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		const persisted = readFileSync(file, "utf8");
		for (const text of ["synthetic-side-question", "synthetic-side-answer", "usage: /btw"]) {
			expect(persisted).not.toContain(text);
			expect(request).not.toContain(text);
		}
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("synthetic-side-answer");
	} finally {
		await host.dispose();
	}
});

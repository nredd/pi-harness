import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { defaultConfig, FEATURES } from "../../../src/config.ts";
import { createSessionKit } from "../../../src/index.ts";

test("handoff cancellation and approval preserve the distinct source and new session", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k4-handoff-", onTestFinished);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "ergonomics";
	const manager = SessionManager.create(root, join(root, "sessions"));
	let notifyMounted: (() => void) | undefined;
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowNewSession: true,
		extensionFactories: [
			createSessionKit({ config, agentDir: root }),
			(pi) => {
				pi.on("session_start", (_event, ctx) => {
					const custom = ctx.ui.custom.bind(ctx.ui);
					ctx.ui.custom = (factory, options) =>
						custom((...args) => {
							const component = factory(...args);
							notifyMounted?.();
							return component;
						}, options);
				});
			},
		],
	});
	try {
		host.harness.setResponses([fauxAssistantMessage("synthetic-before-answer")]);
		await host.submit("synthetic-before-question");
		const source = manager.getSessionFile();
		if (!source) throw new Error("source session missing");
		for (const [key, answer] of [
			["q", "synthetic-cancel-brief"],
			["\r", "synthetic-approved-brief"],
		] as const) {
			let synthesis = "";
			host.harness.setResponses([
				(context) => {
					synthesis = JSON.stringify(context);
					return fauxAssistantMessage(answer);
				},
			]);
			const mounted = new Promise<void>((resolve) => {
				notifyMounted = resolve;
			});
			const command = host.harness.session.prompt("/handoff synthetic-focus");
			await mounted;
			await host.settle();
			expect(host.viewport().join("\n")).toContain(answer);
			expect(synthesis).toContain("synthetic-focus");
			host.input(key);
			await command;
			await host.settle();
			if (key === "q") expect(host.harness.session.sessionManager.getSessionFile()).toBe(source);
		}
		const next = host.harness.session.sessionManager.getSessionFile();
		if (!next) throw new Error("new session missing");
		expect(next).not.toBe(source);
		const oldLog = readFileSync(source, "utf8");
		expect(oldLog).not.toContain("synthetic-cancel-brief");
		expect(oldLog).not.toContain("synthetic-approved-brief");
		let request = "";
		host.harness.setResponses([
			(context) => {
				request = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-after-answer");
			},
		]);
		await host.submit("synthetic-after-question");
		const newLog = readFileSync(next, "utf8");
		expect(newLog).toContain("session-kit:handoff");
		expect(newLog).toContain("synthetic-approved-brief");
		expect(request).toContain("synthetic-approved-brief");
		expect(request).not.toContain("synthetic-cancel-brief");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).toContain("synthetic-approved-brief");
	} finally {
		await host.dispose();
	}
});

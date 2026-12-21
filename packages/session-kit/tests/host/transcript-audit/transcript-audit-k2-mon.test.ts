import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { registerMon } from "../../../src/mon/index.ts";

test("real mon overlay keeps synthetic samples out of session and next request", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k2-mon-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	let mounted!: () => void;
	const ready = new Promise<void>((resolve) => {
		mounted = resolve;
	});
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			(pi) =>
				registerMon(pi, {
					createSource: () => ({
						sample: async () => ({
							cpuPercent: 12,
							logicalCpus: 1,
							memoryUsedBytes: 1,
							memoryTotalBytes: 2,
							load: [],
							processes: [{ identity: "synthetic", pid: 123, name: "syntheticmon", cpuPercent: 12, rssBytes: 1 }],
							capturedAt: 0,
							sampledAtMs: 0,
							status: "live",
							cpuState: "available",
						}),
						dispose() {},
					}),
				}),
			(pi) =>
				pi.on("session_start", (_event, ctx) => {
					const custom = ctx.ui.custom.bind(ctx.ui);
					ctx.ui.custom = (factory, options) =>
						custom((...args) => {
							const component = factory(...args);
							mounted();
							return component;
						}, options);
				}),
		],
	});
	try {
		const command = host.harness.session.prompt("/mon");
		await ready;
		await host.settle();
		expect(host.viewport().join("\n")).toContain("syntheticmon");
		host.resize(100, 30);
		await host.settle();
		expect(host.viewport().join("\n")).toContain("syntheticmon");
		host.input("q");
		await command;
		const repeated = host.harness.session.prompt("/mon");
		await host.settle();
		expect(host.viewport().join("\n")).toContain("syntheticmon");
		host.input("q");
		await repeated;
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
		expect(readFileSync(file, "utf8")).not.toContain("syntheticmon");
		expect(outgoing).not.toContain("syntheticmon");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("syntheticmon");
	} finally {
		await host.dispose();
	}
});

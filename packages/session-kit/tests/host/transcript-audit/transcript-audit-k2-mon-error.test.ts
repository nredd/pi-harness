import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { registerMon } from "../../../src/mon/index.ts";

test("mon displays an empty failed sample without persisting its notice", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k2-mon-error-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	let sampled!: () => void;
	const ready = new Promise<void>((resolve) => {
		sampled = resolve;
	});
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			(pi) =>
				registerMon(pi, {
					createSource: () => ({
						sample: async () => {
							sampled();
							return {
								cpuPercent: null,
								logicalCpus: 1,
								memoryUsedBytes: null,
								memoryTotalBytes: 1,
								load: [],
								processes: [],
								capturedAt: 0,
								sampledAtMs: 0,
								status: "stale",
								cpuState: "unavailable",
								notice: "synthetic-sampling-error",
							};
						},
						dispose() {},
					}),
				}),
		],
	});
	try {
		const command = host.harness.session.prompt("/mon");
		await ready;
		await host.settle();
		expect(host.viewport().join("\n")).toContain("synthetic-sampling-error");
		host.input("q");
		await command;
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
		expect(readFileSync(file, "utf8")).not.toContain("synthetic-sampling-error");
		expect(outgoing).not.toContain("synthetic-sampling-error");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("synthetic-sampling-error");
	} finally {
		await host.dispose();
	}
});

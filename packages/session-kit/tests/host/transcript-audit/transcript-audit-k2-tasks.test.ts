import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { WAKEUP_ENQUEUE_EVENT } from "../../../src/contracts.ts";
import { register as registerTasks } from "../../../src/tasks/index.ts";

test("tasks wakeup is rendered, persisted and delivered to the model", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k2-tasks-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	let acknowledged = false;
	let outgoing = "";
	let requested!: () => void;
	const request = new Promise<void>((resolve) => {
		requested = resolve;
	});
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			(pi) => registerTasks(pi, { monitorRoot: join(root, "monitor"), coalesceMs: 0 }),
			(pi) =>
				pi.registerCommand("synthetic-wake", {
					description: "fixture",
					handler: async (_args, ctx) => {
						pi.events.emit(WAKEUP_ENQUEUE_EVENT, {
							notice: {
								version: 1,
								sessionId: ctx.sessionManager.getSessionId(),
								senderId: "synthetic-sender",
								kind: "schedule",
								timestamp: 0,
								content: "synthetic-wakeup",
							},
							handled: () => {
								acknowledged = true;
							},
						});
					},
				}),
		],
	});
	try {
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				requested();
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
		await host.harness.session.prompt("/synthetic-wake");
		await request;
		await host.settle();
		expect(acknowledged).toBe(true);
		expect(host.viewport().join("\n")).toContain("synthetic-sender");
		expect(outgoing).toContain("synthetic-wakeup");
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		expect(readFileSync(file, "utf8")).toContain("synthetic-wakeup");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).toContain("synthetic-wakeup");
	} finally {
		await host.dispose();
	}
});

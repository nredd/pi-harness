import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import { WAKEUP_ENQUEUE_EVENT } from "../../../src/contracts.ts";
import { register as registerTasks } from "../../../src/tasks/index.ts";

test("tasks wakeup is persisted and delivered to the model without a row", async ({ onTestFinished }) => {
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
		expect(host.viewport().join("\n")).toContain("synthetic-answer");
		expect(host.viewport().join("\n")).not.toContain("synthetic-sender");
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

test("a finished background bash wakes the model without a row", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k2-bash-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		initialActiveToolNames: ["bash"],
		extensionFactories: [(pi) => registerTasks(pi, { monitorRoot: join(root, "monitor"), coalesceMs: 0 })],
	});
	try {
		let wake: unknown;
		host.harness.setResponses([
			// The output is computed, so the text only the wake carries differs from the command on the tool row.
			toolCall("bash", { command: "sleep 1; echo BASH-OUTPUT-$((40 + 2))", waitMsBeforeAsync: 500 }),
			fauxAssistantMessage("sent-to-background"),
			(context) => {
				wake = context.messages.at(-1);
				return fauxAssistantMessage("handled-the-exit");
			},
		]);
		await host.submit("run it");
		expect(host.viewport().join("\n")).toContain("sent-to-background");
		await vi.waitFor(() => expect(wake).toBeDefined(), { timeout: 10_000 });
		await host.harness.session.waitForIdle();
		await host.settle();
		expect(JSON.stringify(wake)).toMatch(/exited with code 0\.\\nBASH-OUTPUT-42/);
		const screen = host.viewport().join("\n");
		expect(screen).toContain("handled-the-exit");
		expect(screen).not.toContain("BASH-OUTPUT-42");
		expect(screen).not.toContain("Wakeup");
	} finally {
		await host.dispose();
	}
});

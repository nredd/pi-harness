/**
 * #1933 slice SA evidence conversion: todo + plan-mode integration (T7, T15).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import planMode from "../../packages/plan-mode/src/plan-mode.ts";
import steps, { PLAN_APPROVED_EVENT } from "../../packages/todo/src/index.ts";

test("todo T7 + T15 with real plan-mode: plan active suppresses settle reminder; PLAN_APPROVED seeds steps", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("sa-more-todo-plan-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	let emitApproved: ((sessionId: string) => void) | undefined;
	const emitBridge: ExtensionFactory = (pi) => {
		emitApproved = (sessionId: string) => {
			pi.events.emit(PLAN_APPROVED_EVENT, {
				version: 1,
				sessionId,
				planId: "plan-synthetic-1",
				plan: "# Plan\n\n1. Seeded alpha step\n2. Seeded beta step\n",
			});
		};
	};
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		initialActiveToolNames: ["update_steps", "plan_mode_question", "plan_mode_complete"],
		allowedToolNames: ["update_steps", "plan_mode_question", "plan_mode_complete"],
		extensionFactories: [(pi) => planMode(pi, { readSettings: async () => ({ kind: "missing" }) }), steps, emitBridge],
	});
	const requests: string[] = [];
	try {
		// T7: PLAN_APPROVED_EVENT seeds pi-steps-state entry with no transcript row and no model request.
		const sessionId = manager.getSessionId();
		emitApproved?.(sessionId);
		await host.settle();
		const screenAfterSeed = host.viewport().join("\n");
		expect(screenAfterSeed).not.toContain("Seeded alpha step");

		await host.submit("/steps");
		expect(host.viewport().join("\n")).toContain("Seeded alpha step");
		expect(host.viewport().join("\n")).toContain("Seeded beta step");
		host.input("\x1b");
		await host.settle();
		expect(host.viewport().join("\n")).not.toContain("Seeded alpha step");

		// T15: Enter real Plan mode, mark a step in_progress, stop -> settle reminder must be suppressed.
		await host.submit("/plan start");
		host.harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage([
					fauxToolCall("update_steps", {
						steps: [{ title: "plan-active-step", status: "in_progress" }],
					}),
				]);
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("stopped-in-plan-mode");
			},
		]);
		await host.submit("work while planning");
		// Only 2 requests (tool call + final stop), NOT 3 (no settle continuation turn).
		expect(requests).toHaveLength(2);
		expect(requests.join("\n")).not.toContain("These steps are still marked");
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).toContain('"customType":"pi-steps-state"');
		expect(persisted).toContain("Seeded alpha step");
		expect(persisted).not.toContain("pi-steps-settle-reminder");
	} finally {
		await host.dispose();
	}
});

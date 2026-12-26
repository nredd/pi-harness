/**
 * #1933 slice SA, row S3 exposed #1951: verify that a delayed child reports inline in print/JSON.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { runStockPrint } from "@nredd/pi-test-lib/stock-rpc";
import { expect, test } from "vitest";
import { createSubagentsExtension } from "../../packages/subagents/src/index.ts";
import { IntegrationStack as GoalStack, tool } from "./support.ts";

for (const mode of ["text", "json"] as const) {
	test(`subagents S3 real-clock ${mode} mode: the parent relays the delayed child before exit`, async () => {
		const stack = await GoalStack.create();
		const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
		child?.setResponses([
			async () => {
				// A delay prevents the child from racing ahead of an incorrectly detached call.
				await sleep(150);
				return fauxAssistantMessage("REAL_CLOCK_BG_CHILD_DONE");
			},
		]);
		const cwd = join(stack.home.root, "repo");
		mkdirSync(cwd, { recursive: true });
		const manager = SessionManager.create(cwd, join(stack.home.root, "sessions"));
		const harness = await createHarness({
			cwd,
			sessionManager: manager,
			...stack.prepareModels(),
			useModelRuntimeStream: true,
			initialActiveToolNames: ["Agent"],
			allowedToolNames: ["Agent"],
			// Real system clock (no FakeClock passed to subagents).
			extensionFactories: [createSubagentsExtension({}), stack.router([{ provider: "kid", id: "child" }])],
		});
		try {
			harness.setResponses([
				tool("Agent", {
					subagent_type: "general-purpose",
					description: "real-clock-bg",
					prompt: "delay",
					model: "kid/child",
					run_in_background: true,
				}),
				(context) =>
					fauxAssistantMessage(
						context.messages.some(
							(message) =>
								message.role === "toolResult" &&
								message.content.some(
									(block) => block.type === "text" && block.text.includes("REAL_CLOCK_BG_CHILD_DONE"),
								),
						)
							? "PARENT_RELAY: REAL_CLOCK_BG_CHILD_DONE"
							: "PARENT_MISSING_CHILD",
					),
			]);

			const { exitCode, stdout } = await runStockPrint(harness, { mode, initialMessage: "launch bg child" });
			const file = manager.getSessionFile() as string;
			const persisted = existsSync(file) ? readFileSync(file, "utf8") : "";
			expect(exitCode).toBe(0);
			expect(stdout).toContain("PARENT_RELAY: REAL_CLOCK_BG_CHILD_DONE");
			expect(persisted).toContain('"customType":"subagents:record"');
			expect(persisted).not.toContain('"customType":"subagent-notification"');
		} finally {
			harness.cleanup();
			await stack.cleanup();
		}
	}, 15_000);
}

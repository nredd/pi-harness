/**
 * #1933 slice SA evidence conversion: unresolved row S3 (real-clock print/JSON when parent settles
 * before background child finishes).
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
	test(`subagents S3 real-clock ${mode} mode: runPrintMode returns at parent reply before background child completes`, async () => {
		const stack = await GoalStack.create();
		const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
		child?.setResponses([
			async () => {
				// Real-clock delay so parent settles first.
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
				fauxAssistantMessage("PARENT_SETTLED_BEFORE_CHILD"),
				fauxAssistantMessage("LATE_NOTICE_TURN"),
			]);

			const { stdout: stdoutAtReturn } = await runStockPrint(harness, { mode, initialMessage: "launch bg child" });
			const file = manager.getSessionFile() as string;
			const persistedAtReturn = existsSync(file) ? readFileSync(file, "utf8") : "";

			// At runPrintMode return (when CLI would exit), only parent reply was emitted;
			// no completion notification has fired yet.
			expect(stdoutAtReturn).toContain("PARENT_SETTLED_BEFORE_CHILD");
			expect(stdoutAtReturn).not.toContain("REAL_CLOCK_BG_CHILD_DONE");
			expect(persistedAtReturn).not.toContain('"customType":"subagent-notification"');

			// Wait for the real-clock child to complete (subagents:record status:completed) plus >2x NOTIFICATION_HOLD_MS (200ms).
			let lateStdout = "";
			const origWrite = process.stdout.write.bind(process.stdout);
			process.stdout.write = ((chunk: string | Uint8Array, a?: unknown, b?: unknown) => {
				lateStdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
				const done = typeof a === "function" ? a : b;
				if (typeof done === "function") done();
				return true;
			}) as typeof process.stdout.write;
			try {
				for (let i = 0; i < 30; i += 1) {
					const cur = existsSync(file) ? readFileSync(file, "utf8") : "";
					if (cur.includes("REAL_CLOCK_BG_CHILD_DONE")) break;
					await sleep(50);
				}
				await sleep(500);
			} finally {
				process.stdout.write = origWrite;
			}
			const stdout = stdoutAtReturn + lateStdout;
			const persistedAfterWait = existsSync(file) ? readFileSync(file, "utf8") : "";
			// Real-clock finding: subagents:record (completed) is persisted, but no subagent-notification
			// or follow-up turn fires after runPrintMode has already returned, and stdout stays clean.
			expect(persistedAfterWait).toContain('"customType":"subagents:record"');
			expect(persistedAfterWait).toContain("REAL_CLOCK_BG_CHILD_DONE");
			expect(persistedAfterWait).not.toContain('"customType":"subagent-notification"');
			expect(persistedAfterWait).not.toContain("LATE_NOTICE_TURN");
			expect(stdout).not.toContain("LATE_NOTICE_TURN");
			expect(stdout).not.toContain("REAL_CLOCK_BG_CHILD_DONE");
		} finally {
			harness.cleanup();
			await stack.cleanup();
		}
	}, 15_000);
}

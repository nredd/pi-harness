/**
 * #1933 slice SA evidence conversion: unresolved rows S3 (real-clock print/JSON when parent settles
 * before background child finishes) and S15 (detached --subagents-workflow-file completion).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type AgentSessionRuntime, runPrintMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { GoalStack, tool } from "../../packages/session-kit/tests/host/goal-support.ts";
import { createSubagentsExtension } from "../../packages/subagents/src/index.ts";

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
		let stdout = "";
		const origWrite = process.stdout.write.bind(process.stdout);
		process.stdout.write = ((chunk: string | Uint8Array, a?: unknown, b?: unknown) => {
			stdout += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			const done = typeof a === "function" ? a : b;
			if (typeof done === "function") done();
			return true;
		}) as typeof process.stdout.write;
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
			const runtime = {
				session: harness.session,
				setRebindSession() {},
				takeUnreportedDiagnostics: () => [],
				dispose: async () => {},
			} as unknown as AgentSessionRuntime;

			await runPrintMode(runtime, { mode, initialMessage: "launch bg child" });
			const stdoutAtReturn = stdout;
			const file = manager.getSessionFile() as string;
			const persistedAtReturn = existsSync(file) ? readFileSync(file, "utf8") : "";

			// At runPrintMode return (when CLI would exit), only parent reply was emitted;
			// no completion notification has fired yet.
			expect(stdoutAtReturn).toContain("PARENT_SETTLED_BEFORE_CHILD");
			expect(stdoutAtReturn).not.toContain("REAL_CLOCK_BG_CHILD_DONE");
			expect(persistedAtReturn).not.toContain('"customType":"subagent-notification"');

			// Wait for the real-clock child to complete (subagents:record status:completed) plus >2x NOTIFICATION_HOLD_MS (200ms).
			for (let i = 0; i < 30; i += 1) {
				const cur = existsSync(file) ? readFileSync(file, "utf8") : "";
				if (cur.includes("REAL_CLOCK_BG_CHILD_DONE")) break;
				await sleep(50);
			}
			await sleep(500);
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
			process.stdout.write = origWrite;
			harness.cleanup();
			await stack.cleanup();
		}
	}, 15_000);
}

test("subagents S15: detached --subagents-workflow-file persists workflow entry + display:false workflow-result and delivers to next request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("sa-more-s15-", onTestFinished);
	const cwd = join(root, "repo");
	const homeDir = join(root, "home");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	mkdirSync(homeDir, { recursive: true });
	writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify({ workflowsEnabled: true }));
	const wfFile = join(root, "detached.js");
	writeFileSync(
		wfFile,
		'export const meta = { name: "sa-detached", description: "audit probe" };\nreturn "DETACHED_WF_DONE_S15";\n',
	);
	const manager = SessionManager.create(cwd, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd,
		columns: 140,
		rows: 60,
		sessionManager: manager,
		extensionFactories: [
			(pi) => {
				const origGetFlag = pi.getFlag.bind(pi);
				pi.getFlag = (name: string) => (name === "subagents-workflow-file" ? wfFile : origGetFlag(name));
				createSubagentsExtension({ homeDir })(pi);
			},
		],
	});
	const requests: string[] = [];
	try {
		const initialScreen = host.viewport().join("\n");
		expect(initialScreen).toContain("Running workflow sa-detached");

		// Wait for detached workflow to complete and record its workflow entry in SessionManager
		// (SessionManager flushes the JSONL file to disk on the first assistant turn).
		for (let i = 0; i < 60; i += 1) {
			const entriesJson = JSON.stringify(manager.getEntries());
			if (entriesJson.includes("DETACHED_WF_DONE_S15")) break;
			await sleep(50);
		}
		const entriesBeforeTurn = JSON.stringify(manager.getEntries());
		expect(entriesBeforeTurn).toContain('"customType":"subagents:workflow"');
		expect(entriesBeforeTurn).not.toContain("Running workflow sa-detached");

		// Trigger next turn: deliverAs: "nextTurn" workflow-result enters the provider request,
		// while remaining display:false (absent from viewport).
		host.harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("ACK_DETACHED_WF");
			},
		]);
		await host.submit("check detached workflow");

		const finalScreen = host.viewport().join("\n");
		expect(finalScreen).toContain("ACK_DETACHED_WF");
		expect(finalScreen).not.toContain("DETACHED_WF_DONE_S15");

		const file = manager.getSessionFile() as string;
		const persisted = readFileSync(file, "utf8");
		expect(persisted).toContain('"customType":"subagents:workflow"');
		expect(persisted).toContain('"customType":"workflow-result"');
		expect(persisted).toContain('"display":false');
		expect(requests[0]).toContain("DETACHED_WF_DONE_S15");
		expect(requests[0]).toContain("<task-notification>");
		expect(requests[0]).not.toContain("Running workflow sa-detached");
	} finally {
		await host.dispose();
	}
}, 15_000);

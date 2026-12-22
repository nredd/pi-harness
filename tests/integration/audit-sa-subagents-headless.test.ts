/** #1933 slice SA: real subagents + subscription-router extensions in stock print/JSON modes. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { runStockPrint } from "@nredd/pi-test-lib/stock-rpc";
import { afterEach, expect, test } from "vitest";
import { IntegrationStack, tool } from "./support.ts";

let stack: IntegrationStack;
afterEach(async () => {
	await stack?.cleanup();
});

async function run(
	mode: "text" | "json",
	responses: (h: Awaited<ReturnType<typeof createHarness>>) => unknown[],
	prompt: string,
	childResponses: unknown[] = [],
	grace = 0,
	followUp?: string,
) {
	let nextRequest = "";
	stack = await IntegrationStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	child?.setResponses(childResponses as never);
	const root = join(stack.home.root, "repo");
	const manager = SessionManager.create(root, join(stack.home.root, "sessions"));
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		...stack.prepareModels(),
		useModelRuntimeStream: true,
		initialActiveToolNames: ["Agent", "get_subagent_result"],
		allowedToolNames: ["Agent", "get_subagent_result"],
		extensionFactories: [await stack.subagents(), stack.router([{ provider: "kid", id: "child" }])],
	});
	try {
		harness.setResponses(responses(harness) as never);

		const { exitCode: code, stdout, stderr } = await runStockPrint(harness, { mode, initialMessage: prompt });
		const stdoutAtReturn = stdout;
		const file = manager.getSessionFile() as string;
		// The outbox timer rides the stack's fake clock: wait for the background child to finish
		// and enqueue its completion before advancing the fake clock, then wait for the notice flush.
		if (grace > 0) {
			const completedDeadline = Date.now() + 10_000;
			while (Date.now() < completedDeadline) {
				if (existsSync(file) && readFileSync(file, "utf8").includes('"status":"completed"')) break;
				await sleep(20);
			}
			stack.clock.advance(grace);
			const noticeDeadline = Date.now() + 5_000;
			while (Date.now() < noticeDeadline) {
				if (existsSync(file) && readFileSync(file, "utf8").includes("subagent-notification")) break;
				await sleep(20);
			}
		}
		if (followUp) {
			harness.setResponses([
				(context: unknown) => {
					nextRequest = JSON.stringify(context);
					return fauxAssistantMessage("FOLLOW-UP-REPLY");
				},
			]);
			await harness.session.prompt(followUp);
		}
		const persisted = existsSync(file) ? readFileSync(file, "utf8") : "<no session file>";
		return { code, stdout: stdoutAtReturn, stdoutAfterGrace: stdout, stderr, persisted, nextRequest };
	} finally {
		harness.cleanup();
	}
}

for (const mode of ["text", "json"] as const) {
	test(`real subagents ${mode} mode: foreground Agent has no UI chrome; steer notice stays out of text stdout`, async () => {
		const out = await run(
			mode,
			() => [
				tool("Agent", {
					subagent_type: "general-purpose",
					description: "fg-child",
					prompt: "p",
					model: "kid/child",
					run_in_background: false,
				}),
				fauxAssistantMessage("PARENT-FINAL"),
			],
			"go",
			[fauxAssistantMessage("FG-CHILD-RESULT")],
		);
		expect(out.code).toBe(0);
		expect(out.stdout).toContain("PARENT-FINAL");
		// (b) no widget/status text in either stream
		expect(out.stdout + out.stderr).not.toContain("agents: 1 running");
		expect(out.stdout + out.stderr).not.toContain("● Agents");
		if (mode === "text") expect(out.stdout).not.toContain("FG-CHILD-RESULT");
		else expect(out.stdout).toContain("FG-CHILD-RESULT"); // the tool result event carries the child text
		expect(out.persisted).toContain("subagents:record");
	});
}

test("real subagents json mode: /agents roster writes one stderr record, never session or model context", async () => {
	const out = await run("json", () => [fauxAssistantMessage("never-used")], "/agents roster", [], 0, "after-roster");
	expect(out.code).toBe(0);
	expect(out.stderr).toContain('{"type":"extension_report","customType":"subagents-roster","level":"info"');
	expect(out.stderr).toContain("orchestrator");
	expect(out.stdout).not.toContain("subagents-roster");
	expect(out.stdout).not.toContain("never-used");
	expect(out.nextRequest).not.toContain('\\"agents\\"');
	expect(out.persisted).not.toContain("subagents-roster");
});

test("real subagents text mode: /agents roster prints the report; no session file is flushed yet", async () => {
	const out = await run("text", () => [fauxAssistantMessage("never-used")], "/agents roster");
	expect(out.stdout).not.toContain("never-used");
	expect(out.stdout).toContain('"orchestrator"');
	expect(out.stderr).toBe("");
	expect(out.persisted).toBe("<no session file>");
});

test("real subagents json mode: a notice landing after the parent settled is persisted but never streamed", {
	timeout: 20_000,
}, async () => {
	const out = await run(
		"json",
		() => [
			tool("Agent", {
				subagent_type: "general-purpose",
				description: "bg-child",
				prompt: "p",
				model: "kid/child",
				run_in_background: true,
			}),
			fauxAssistantMessage("PARENT-LAUNCHED"),
			fauxAssistantMessage("PARENT-AFTER-NOTICE"),
		],
		"go",
		[fauxAssistantMessage("BG-CHILD-RESULT")],
		5000,
	);
	expect(out.code).toBe(0);
	// The outbox debounce rides the stack's fake clock, so this fixture lands the notice after runPrintMode has
	// returned and unsubscribed: persisted to the session, never streamed on stdout. Whether the real-clock
	// background hold keeps the run open long enough is NOT established here (see the #1933 audit report, slice SA).
	expect(out.stdout).not.toContain("subagent-notification");
	expect(out.stdoutAfterGrace).not.toContain("subagent-notification");
	expect(out.stdoutAfterGrace).not.toContain("PARENT-AFTER-NOTICE");
	expect(out.persisted).toContain("subagent-notification");
});

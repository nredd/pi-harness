/** #1933 slice SA: real subagents extension in stock print/JSON modes. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type AgentSessionRuntime, runPrintMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { afterEach, expect, test, vi } from "vitest";
import { GoalStack, tool } from "../goal-support.ts";

let stack: GoalStack;
afterEach(async () => {
	vi.restoreAllMocks();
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
	stack = await GoalStack.create();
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

		let stdout = "";
		let stderr = "";
		vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array, a?: unknown, b?: unknown) => {
			stdout += String(chunk);
			const done = typeof a === "function" ? a : b;
			if (typeof done === "function") done();
			return true;
		}) as typeof process.stdout.write);
		vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array) => {
			stderr += String(chunk);
			return true;
		}) as typeof process.stderr.write);
		const runtime = {
			session: harness.session,
			setRebindSession() {},
			takeUnreportedDiagnostics: () => [],
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;
		const code = await runPrintMode(runtime, { mode, initialMessage: prompt });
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
		vi.restoreAllMocks();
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

test("real subagents json mode: /agents roster headless path streams the custom message; persisted once a turn flushes the file", async () => {
	const out = await run("json", () => [fauxAssistantMessage("never-used")], "/agents roster", [], 0, "after-roster");
	expect(out.code).toBe(0);
	expect(out.stdout).toContain("subagents-roster");
	expect(out.stdout).not.toContain("never-used");
	// (d) display:true custom messages are model context: the roster JSON rides the next request (#1930)
	expect(out.nextRequest).toContain("handle");
	expect(out.nextRequest).toContain("orchestrator");
	expect(out.persisted).toContain('"customType":"subagents-roster"');
	expect(out.persisted).toContain('"display":true');
});

test("real subagents text mode: /agents roster headless path prints nothing on stdout or stderr; no session file is flushed yet", async () => {
	const out = await run("text", () => [fauxAssistantMessage("never-used")], "/agents roster");
	expect(out.stdout).not.toContain("never-used");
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

/**
 * #1933 slice SA evidence conversion: S19 real PTY console.warn bleed,
 * S16 runWorkflowFlag / resolveWorkflowCollisions (TUI notify + headless stderr),
 * and S24 scheduler end-to-end fire.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { deferred, GoalStack, tool } from "../../packages/session-kit/tests/host/goal-support.ts";

const repoRoot = resolve(import.meta.dirname, "../..");

test("subagents S19: malformed subagents.json is shown in the TUI and no longer bleeds raw to the real PTY", ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("sa-more-s19-pty-", onTestFinished);
	mkdirSync(join(root, ".pi"), { recursive: true });
	writeFileSync(join(root, ".pi", "subagents.json"), "{synthetic-invalid-json");
	const extension = resolve(repoRoot, "packages/subagents/src/index.ts");
	const interactive = resolve(repoRoot, "packages/test-lib/src/interactive.ts");
	const program = `
import subagents from ${JSON.stringify(extension)};
import { createInteractiveHarness } from ${JSON.stringify(interactive)};
const root = ${JSON.stringify(root)};
const host = await createInteractiveHarness({
  cwd: root,
  extensionFactories: [(pi) => subagents(pi, { homeDir: root })],
});
try {
  const screen = host.viewport().join("\\n");
  console.log("SYNTHETIC_SCREEN_HAS_WARN=" + screen.includes("subagents.json"));
} finally {
  await host.dispose();
}
`;
	const ptyRunner = `
import os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execvp("bun", ["bun", "--eval", sys.argv[1]])
try:
    while True:
        data = os.read(fd, 65536)
        if not data:
            break
        sys.stdout.buffer.write(data)
except OSError:
    pass
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
`;
	const terminal = execFileSync("python3", ["-c", ptyRunner, program], {
		cwd: root,
		encoding: "utf8",
		timeout: 20_000,
	});
	// Diagnostics now route through the mode-aware helper: the warning is rendered in the TUI
	// (notify) and no longer bleeds raw onto the real terminal outside the viewport.
	expect(terminal).not.toContain("[pi-subagents]");
	expect(terminal).toContain("SYNTHETIC_SCREEN_HAS_WARN=true");
}, 25_000);

test("subagents S16: runWorkflowFlag reports via stderr headless when workflows are off; resolveWorkflowCollisions notifies in TUI", async ({
	onTestFinished,
}) => {
	// 1. Headless CLI with --subagents-workflow-file (invalid meta) -> console.warn to stderr, stdout clean.
	const root = makeTestTempDir("sa-more-s16-cli-", onTestFinished);
	const wfFile = join(root, "noop.js");
	writeFileSync(wfFile, 'export const meta = { name: "noop" }; return "ok";\n');
	const extension = resolve(repoRoot, "packages/subagents/src/index.ts");
	const piBin = resolve(repoRoot, "node_modules/.bin/pi");
	const { spawnSync } = await import("node:child_process");
	const spawned = spawnSync(
		piBin,
		["-p", "--no-extensions", "-e", extension, `--subagents-workflow-file=${wfFile}`, "--no-session", "/steps"],
		{
			cwd: root,
			env: { ...process.env, HOME: root, PI_CODING_AGENT_DIR: join(root, ".pi", "agent") },
			encoding: "utf8",
			timeout: 20_000,
		},
	);
	expect(spawned.stderr).toContain("[pi-subagents] `meta.description` is required");
	expect(spawned.stdout).not.toContain("meta.description");

	// 2. TUI resolveWorkflowCollisions: competing SubagentWorkflow tool -> transient notify warning in TUI.
	const stack = await GoalStack.create();
	const cwd = join(stack.home.root, "repo");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify({ workflowsEnabled: true }));
	const manager = SessionManager.create(cwd, join(stack.home.root, "sessions"));
	const host = await createInteractiveHarness({
		cwd,
		columns: 140,
		rows: 60,
		sessionManager: manager,
		...stack.prepareModels(),
		extensionFactories: [
			await stack.subagents(),
			(pi) => {
				// Register a competing SubagentWorkflow tool to trigger resolveWorkflowCollisions.
				pi.registerTool({
					name: "SubagentWorkflow",
					label: "CompetingWorkflow",
					description: "Synthetic competing workflow tool",
					parameters: { type: "object", properties: {} } as never,
					async execute() {
						return { content: [{ type: "text", text: "competing" }], details: {} };
					},
				});
			},
		],
	});
	const requests: string[] = [];
	try {
		const screen = host.viewport().join("\n");
		expect(screen).toMatch(/SubagentWorkflow|workflow|another extension|disabled/i);

		host.harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("AFTER_COLLISION_WARN");
			},
		]);
		await host.submit("check-after-collision");
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).not.toContain("another extension");
		expect(requests[0]).not.toContain("another extension");
	} finally {
		await host.dispose();
		await stack.cleanup();
	}
}, 30_000);

test("subagents S24: scheduled Agent fires on clock advance, persists S7 record and delivers S2 notice to next request", async () => {
	const stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	const completed = deferred<void>();
	child?.setResponses([fauxAssistantMessage("SCHEDULED_CHILD_RESULT_S24")]);
	const cwd = join(stack.home.root, "repo");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "subagents.json"), JSON.stringify({ schedulingEnabled: true }));
	const manager = SessionManager.create(cwd, join(stack.home.root, "sessions"));
	const host = await createInteractiveHarness({
		cwd,
		columns: 140,
		rows: 60,
		sessionManager: manager,
		...stack.prepareModels(),
		useModelRuntimeStream: true,
		initialActiveToolNames: ["Agent"],
		allowedToolNames: ["Agent"],
		extensionFactories: [
			await stack.subagents(),
			stack.router([{ provider: "kid", id: "child" }]),
			(pi) => {
				pi.events.on("subagents:completed", () => completed.resolve());
			},
		],
	});
	const requests: string[] = [];
	try {
		host.harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return tool("Agent", {
					subagent_type: "general-purpose",
					description: "sched-probe",
					prompt: "run scheduled probe",
					model: "kid/child",
					schedule: "+5s",
				});
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("SCHEDULED_REGISTERED");
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("SCHEDULED_NOTICE_RECEIVED");
			},
		]);
		await host.submit("schedule a child");
		expect(host.viewport().join("\n")).toContain("SCHEDULED_REGISTERED");

		// Advance fake clock past 5s so SubagentScheduler fires the job.
		stack.clock.advance(6_000);
		await completed.promise;
		await sleep(40);
		// Advance fake clock so completion outbox delivers S2 notice.
		stack.clock.advance(5_000);
		await sleep(150);
		await host.settle();

		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).toContain('"customType":"subagents:record"');
		expect(persisted).toContain("SCHEDULED_CHILD_RESULT_S24");
		expect(persisted).toContain('"customType":"subagent-notification"');
		expect(requests.at(-1) ?? "").toContain("SCHEDULED_CHILD_RESULT_S24");
	} finally {
		await host.dispose();
		await stack.cleanup();
	}
}, 20_000);

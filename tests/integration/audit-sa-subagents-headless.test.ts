/** #1933 slice SA: real subagents + subscription-router extensions in stock print/JSON modes. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
) {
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
		const file = manager.getSessionFile() as string;
		const persisted = existsSync(file) ? readFileSync(file, "utf8") : "<no session file>";
		return { code, stdout, stderr, persisted };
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

test("real subagents JSON mode: a background request returns an inline tool result instead of a notice", async () => {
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
			fauxAssistantMessage("PARENT-FINAL"),
		],
		"go",
		[fauxAssistantMessage("BG-CHILD-RESULT")],
	);
	expect(out.code).toBe(0);
	expect(out.stdout).toContain("BG-CHILD-RESULT");
	expect(out.stdout).toContain("PARENT-FINAL");
	expect(out.stdout).not.toContain("started in background");
	expect(out.stderr).not.toContain("Run ended with");
	expect(out.persisted).not.toContain("subagent-notification");
});

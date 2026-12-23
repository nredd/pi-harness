/** Background spend reaches stock Pi's painted footer and `/session` without another tool call. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { sandboxAgentDir } from "@nredd/pi-test-lib/sandbox";
import { afterEach, expect, it } from "vitest";
import { deferred, GoalStack } from "../../../session-kit/tests/host/goal-support.ts";

let stack: GoalStack;
let host: InteractiveHarness;
let agentSandbox: ReturnType<typeof sandboxAgentDir>;
const held = deferred<void>();
afterEach(async () => {
	held.resolve();
	try {
		await host?.dispose();
	} finally {
		agentSandbox?.restore();
		await stack?.cleanup();
	}
});

it("paints a background agent's spend while it is still running", async () => {
	stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("Missing child provider");
	const cwd = join(stack.home.root, "repo");
	mkdirSync(cwd, { recursive: true });
	agentSandbox = sandboxAgentDir();
	writeFileSync(join(agentSandbox.dir, "subagents.json"), JSON.stringify({ reportUsage: true }));
	host = await createInteractiveHarness({
		cwd,
		agentSandbox,
		...stack.prepareModels(),
		useModelRuntimeStream: true,
		initialActiveToolNames: ["read"],
		allowedToolNames: ["read", "Agent"],
		extensionFactories: [await stack.subagents(), stack.router([{ provider: "kid", id: "child" }])],
	});
	const { session } = host.harness;
	const first = deferred<void>();
	const second = deferred<void>();
	child.setResponses([
		async () => {
			await first.promise;
			return fauxAssistantMessage([fauxToolCall("read", { path: "missing" })], { stopReason: "toolUse" });
		},
		async () => {
			second.resolve();
			await held.promise;
			return fauxAssistantMessage("CHILD DONE");
		},
	]);
	host.harness.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall("Agent", {
					subagent_type: "general-purpose",
					description: "held child",
					prompt: "wait",
					model: "kid/child",
					run_in_background: true,
				}),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("PARENT IDLE"),
	]);
	await session.prompt("go");
	await host.settle();
	const footer = () => host.viewport().find((line) => /↑\S+ ↓\S+/.test(line));
	const spend = () => session.sessionManager.getEntries().filter((entry) => entry.type === "usage");
	const painted = footer();
	const before = session.getSessionStats();
	expect(painted).toBeDefined();
	expect(spend()).toEqual([]);

	// The parent is idle and the child is still running its second request.
	first.resolve();
	await second.promise;
	await host.settle();
	const [entry, ...rest] = spend();
	expect(rest).toEqual([]);
	expect(entry).toMatchObject({ kind: "subagent", provider: "kid", model: "child" });
	const after = session.getSessionStats();
	expect(after.toolResults).toBe(before.toolResults);
	expect(after.tokens.total - before.tokens.total).toBe(entry?.usage.totalTokens);
	expect(footer()).not.toBe(painted);

	host.input("/session");
	host.input("\r");
	await host.settle();
	expect(host.viewport().join("\n")).toContain(after.tokens.total.toLocaleString());
}, 15_000);

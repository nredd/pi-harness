/** Background spend reaches stock Pi's painted footer and `/session` without another tool call. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { sandboxAgentDir } from "@nredd/pi-test-lib/sandbox";
import { afterEach, expect, it, vi } from "vitest";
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

it("paints a settled background agent's spend without a tool call, on its own branch and across compaction", async () => {
	stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	if (!child) throw new Error("Missing child provider");
	const cwd = join(stack.home.root, "repo");
	mkdirSync(cwd, { recursive: true });
	agentSandbox = sandboxAgentDir();
	writeFileSync(join(agentSandbox.dir, "subagents.json"), JSON.stringify({ reportUsage: true }));
	// The child's provider: a router that names the concrete model and has no price for it.
	mkdirSync(join(agentSandbox.dir, "extensions"), { recursive: true });
	writeFileSync(
		join(agentSandbox.dir, "extensions/unpriced.js"),
		`export default (pi) => pi.on("message_end", ({ message }) => {
			if (message.role !== "assistant") return;
			const cost = { ...message.usage.cost, unpriced: true };
			return { message: { ...message, responseModel: "concrete", usage: { ...message.usage, cost } } };
		});`,
	);
	host = await createInteractiveHarness({
		cwd,
		sessionManager: SessionManager.create(cwd, join(stack.home.root, "sessions")),
		agentSandbox,
		...stack.prepareModels(),
		useModelRuntimeStream: true,
		initialActiveToolNames: ["read"],
		allowedToolNames: ["read", "Agent"],
		extensionFactories: [
			await stack.subagents(),
			stack.router([{ provider: "kid", id: "child" }]),
			(pi) => {
				pi.on("session_before_compact", ({ preparation }) => ({
					compaction: { summary: "summary", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: 100 },
				}));
			},
		],
	});
	const { session } = host.harness;
	const manager = session.sessionManager;
	const running = deferred<void>();
	child.setResponses([
		fauxAssistantMessage([fauxToolCall("read", { path: "missing" })], { stopReason: "toolUse" }),
		async () => {
			running.resolve();
			await held.promise;
			return fauxAssistantMessage("CHILD DONE");
		},
	]);
	host.harness.setResponses([
		fauxAssistantMessage("ROOT"),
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
	await session.prompt("root");
	const elsewhere = manager.getLeafId() as string;
	// Longer than the recent context compaction keeps, so there is something to compact.
	await session.prompt("go ".repeat(30_000));
	const owner = manager.getLeafId() as string;
	await running.promise;
	await host.settle();
	const footer = () => host.viewport().find((line) => /↑\S+ ↓\S+/.test(line));
	const spend = () => manager.getEntries().filter((entry) => entry.type === "usage");

	// The child already billed a message. Nothing may land on a branch only visited meanwhile.
	await session.navigateTree(elsewhere, {});
	await host.settle();
	expect(spend()).toEqual([]);
	await session.navigateTree(owner, {});
	const painted = footer();
	const before = session.getSessionStats();
	expect(painted).toBeDefined();

	held.resolve();
	await vi.waitFor(() => expect(spend()).toHaveLength(2));
	await host.settle();
	for (const entry of spend()) {
		expect(entry).toMatchObject({
			kind: "subagent",
			provider: "kid",
			model: "concrete",
			usage: { cost: { unpriced: true, unpricedCalls: 1 } },
		});
		expect(manager.getBranch(entry.id).map(({ id }) => id)).toContain(owner);
	}
	const after = session.getSessionStats();
	expect(after.toolResults).toBe(before.toolResults);
	const billed = spend().reduce((sum, entry) => sum + entry.usage.totalTokens, 0);
	expect(after.tokens.total - before.tokens.total).toBe(billed);
	expect(footer()).not.toBe(painted);

	// Compaction drops the entries from context, never from the totals.
	const kept = spend();
	const total = session.getSessionStats().tokens.total;
	await session.compact();
	expect(manager.getEntries().some((entry) => entry.type === "compaction")).toBe(true);
	const reopened = SessionManager.open(manager.getSessionFile() as string);
	expect(reopened.getEntries().filter((entry) => entry.type === "usage")).toEqual(kept);
	expect(session.getSessionStats().tokens.total).toBe(total);
	host.input("/session");
	host.input("\r");
	await host.settle();
	expect(host.viewport().join("\n")).toContain(total.toLocaleString());
}, 15_000);

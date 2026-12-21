/**
 * #1933 slice SA evidence conversion: Subagents RPC rows (S1, S5, S14) and S9 (/agents propose-tiers).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type AgentSessionRuntime, runPrintMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { deferred, GoalStack, tool } from "../../packages/session-kit/tests/host/goal-support.ts";
import { createSubagentsExtension } from "../../packages/subagents/src/index.ts";

const endCount = (o: { lines: Record<string, unknown>[] }) =>
	o.lines.filter((line) => line.type === "agent_end").length;

test("subagents S1 + S5 in stock RPC: Agent persists and enters next request; setStatus emitted, callback setWidget dropped", async () => {
	const stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	const release = deferred<void>();
	const completed = deferred<void>();
	child?.setResponses([
		fauxAssistantMessage("RPC_FG_CHILD_RESULT"),
		async () => {
			await release.promise;
			return fauxAssistantMessage("RPC_BG_CHILD_RESULT");
		},
	]);
	const root = join(stack.home.root, "repo");
	const manager = SessionManager.create(root, join(stack.home.root, "sessions"));
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		...stack.prepareModels(),
		useModelRuntimeStream: true,
		initialActiveToolNames: ["Agent", "SubagentWorkflow"],
		allowedToolNames: ["Agent", "SubagentWorkflow"],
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
		harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return tool("Agent", {
					subagent_type: "general-purpose",
					description: "rpc fg child",
					prompt: "say hello",
					model: "kid/child",
					run_in_background: false,
				});
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return tool("Agent", {
					subagent_type: "general-purpose",
					description: "rpc bg child",
					prompt: "hold",
					model: "kid/child",
					run_in_background: true,
				});
			},
			async (context) => {
				requests.push(JSON.stringify(context));
				await sleep(30);
				release.resolve();
				await completed.promise;
				return fauxAssistantMessage("rpc-parent-after-children");
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("rpc-parent-after-bg-notice");
			},
		]);
		const output = await runStockRpc(harness, [{ message: "run-children", settled: (o) => endCount(o) >= 1 }]);

		// S1: tool execution events emitted, foreground child result persisted and in next request.
		expect(output.lines.some((line) => line.type === "tool_execution_end" && line.toolName === "Agent")).toBe(true);
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).toContain('"customType":"subagents:record"');
		expect(persisted).toContain("RPC_FG_CHILD_RESULT");
		expect(requests.join("\n")).toContain("RPC_FG_CHILD_RESULT");

		// S5: setStatus frame emitted in RPC; callback-form setWidget("agents") is dropped by stock RPC.
		const uiRequests = output.lines.filter((line) => line.type === "extension_ui_request");
		expect(
			uiRequests.some((line) => line.method === "setStatus" && String(line.statusText ?? "").includes("running")),
		).toBe(true);
		expect(uiRequests.some((line) => line.method === "setWidget" && line.widgetKey === "agents")).toBe(false);
	} finally {
		harness.cleanup();
		await stack.cleanup();
	}
}, 15_000);

test("subagents S14 in stock RPC: SubagentWorkflow runs, persists, and delivers task-notification path in next request", async () => {
	const stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	child?.setResponses([fauxAssistantMessage("RPC_WF_CHILD_DONE")]);
	const root = join(stack.home.root, "repo");
	mkdirSync(join(root, ".pi"), { recursive: true });
	writeFileSync(join(root, ".pi", "subagents.json"), JSON.stringify({ workflowsEnabled: true }));
	const manager = SessionManager.create(root, join(stack.home.root, "sessions"));
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		...stack.prepareModels(),
		useModelRuntimeStream: true,
		initialActiveToolNames: ["Agent", "SubagentWorkflow"],
		allowedToolNames: ["Agent", "SubagentWorkflow"],
		extensionFactories: [await stack.subagents(), stack.router([{ provider: "kid", id: "child" }])],
	});
	const requests: string[] = [];
	const script =
		'export const meta = { name: "rpc-wf", description: "rpc audit" };\nreturn await agent("do it", { model: "kid/child" });\n';
	try {
		harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return tool("SubagentWorkflow", { script });
			},
			async (context) => {
				requests.push(JSON.stringify(context));
				for (let i = 0; i < 100 && !readFileSync(manager.getSessionFile() as string, "utf8").includes("rpc-wf"); i += 1)
					await sleep(50);
				stack.clock.advance(10_000);
				await sleep(300);
				return fauxAssistantMessage("rpc-wf-waiting");
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("rpc-wf-acknowledged");
			},
		]);
		const output = await runStockRpc(harness, [{ message: "start-wf", settled: (o) => endCount(o) >= 1 }]);
		expect(
			output.lines.some((line) => line.type === "tool_execution_end" && line.toolName === "SubagentWorkflow"),
		).toBe(true);
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).toContain("RPC_WF_CHILD_DONE");
		expect(requests.at(-1)).toContain("<task-notification>");
		expect(requests.at(-1)).toContain("tasks/wf_");
		expect(requests.at(-1)).toContain("RPC_WF_CHILD_DONE");
	} finally {
		harness.cleanup();
		await stack.cleanup();
	}
}, 15_000);

test("subagents S9 (/agents propose-tiers) TUI: notify row only, not persisted, not in next request", async ({
	onTestFinished,
}) => {
	const tuiRoot = makeTestTempDir("sa-more-s9-tui-", onTestFinished);
	const tuiManager = SessionManager.create(tuiRoot, join(tuiRoot, "sessions"));
	const host = await createInteractiveHarness({
		cwd: tuiRoot,
		sessionManager: tuiManager,
		extensionFactories: [createSubagentsExtension({ homeDir: join(tuiRoot, "home") })],
	});
	const tuiRequests: string[] = [];
	try {
		await host.submit("/agents propose-tiers");
		const screen = host.viewport().join("\n");
		expect(screen).toMatch(/tier|model|subagents|router|profile/i);

		host.harness.setResponses([
			(context) => {
				tuiRequests.push(JSON.stringify(context));
				return fauxAssistantMessage("after-propose-tiers");
			},
		]);
		await host.submit("check-after-propose");
		const persisted = readFileSync(tuiManager.getSessionFile() as string, "utf8");
		expect(persisted).not.toContain("Model tier proposal");
		expect(tuiRequests[0]).not.toContain("Model tier proposal");
	} finally {
		await host.dispose();
	}
});

test("subagents S9 (/agents propose-tiers) headless print: silent, no session entry", async ({ onTestFinished }) => {
	const printRoot = makeTestTempDir("sa-more-s9-print-", onTestFinished);
	const printManager = SessionManager.create(printRoot, join(printRoot, "sessions"));
	const printHarness = await createHarness({
		cwd: printRoot,
		sessionManager: printManager,
		extensionFactories: [createSubagentsExtension({ homeDir: join(printRoot, "home") })],
	});
	const chunks: string[] = [];
	const origWrite = process.stdout.write.bind(process.stdout);
	process.stdout.write = ((chunk: string | Uint8Array, a?: unknown, b?: unknown) => {
		chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
		const done = typeof a === "function" ? a : b;
		if (typeof done === "function") done();
		return true;
	}) as typeof process.stdout.write;
	try {
		const runtime = {
			session: printHarness.session,
			setRebindSession() {},
			takeUnreportedDiagnostics: () => [],
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;
		await runPrintMode(runtime, { mode: "text", initialMessage: "/agents propose-tiers" });
		expect(chunks.join("")).toBe("");
		expect(printManager.getEntries()).toHaveLength(0);
	} finally {
		process.stdout.write = origWrite;
		printHarness.cleanup();
	}
});

test("subagents S9 (/agents propose-tiers) stock RPC: notify frame only, absent from session and next request", async ({
	onTestFinished,
}) => {
	const rpcRoot = makeTestTempDir("sa-more-s9-rpc-", onTestFinished);
	const rpcManager = SessionManager.create(rpcRoot, join(rpcRoot, "sessions"));
	const rpcHarness = await createHarness({
		cwd: rpcRoot,
		sessionManager: rpcManager,
		extensionFactories: [createSubagentsExtension({ homeDir: join(rpcRoot, "home") })],
	});
	const rpcRequests: string[] = [];
	try {
		rpcHarness.setResponses([
			(context) => {
				rpcRequests.push(JSON.stringify(context));
				return fauxAssistantMessage("rpc-after-propose");
			},
		]);
		const output = await runStockRpc(rpcHarness, [
			{
				message: "/agents propose-tiers",
				settled: (o) => o.lines.some((line) => line.type === "extension_ui_request" && line.method === "notify"),
			},
			{ message: "after-rpc-propose", settled: (o) => endCount(o) >= 1 },
		]);
		const notify = output.lines.find((line) => line.type === "extension_ui_request" && line.method === "notify");
		expect(notify).toBeTruthy();
		expect(String(notify?.message ?? "")).toMatch(/tier|model|subagents|router|profile/i);
		const persisted = readFileSync(rpcManager.getSessionFile() as string, "utf8");
		expect(persisted).not.toContain(String(notify?.message ?? "NONEMPTY_SENTINEL"));
		expect(rpcRequests[0]).not.toContain(String(notify?.message ?? "NONEMPTY_SENTINEL"));
	} finally {
		rpcHarness.cleanup();
	}
}, 15_000);

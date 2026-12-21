/**
 * #1933 slice SA evidence conversion: control tools (S21), child session isolation (S27),
 * direct/steer/resume mention toasts (S12), and session_start model-scope warnings (S18).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { sandboxAgentDir } from "@nredd/pi-test-lib/sandbox";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { deferred, GoalStack, tool } from "../../packages/session-kit/tests/host/goal-support.ts";
import subagents from "../../packages/subagents/src/index.ts";

test("subagents S21: get_subagent_result, steer_subagent, stop_subagent render tool rows, persist, and enter next request", async () => {
	const stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	const gate = deferred<void>();
	child?.setResponses([
		async () => {
			await gate.promise;
			return fauxAssistantMessage("CHILD_NEVER_FINISHES_BEFORE_STOP");
		},
	]);
	const cwd = join(stack.home.root, "repo");
	mkdirSync(cwd, { recursive: true });
	const manager = SessionManager.create(cwd, join(stack.home.root, "sessions"));
	const host = await createInteractiveHarness({
		cwd,
		columns: 140,
		rows: 60,
		sessionManager: manager,
		...stack.prepareModels(),
		useModelRuntimeStream: true,
		initialActiveToolNames: ["Agent", "get_subagent_result", "steer_subagent", "stop_subagent"],
		allowedToolNames: ["Agent", "get_subagent_result", "steer_subagent", "stop_subagent"],
		extensionFactories: [await stack.subagents(), stack.router([{ provider: "kid", id: "child" }])],
	});
	const requests: string[] = [];
	let launchedId = "";
	try {
		host.harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return tool("Agent", {
					subagent_type: "general-purpose",
					description: "ctrl-target",
					prompt: "hold on",
					model: "kid/child",
					run_in_background: true,
				});
			},
			(context) => {
				const raw = JSON.stringify(context);
				requests.push(raw);
				const match = raw.match(/Agent ID:\s*([a-z0-9-]+)/i);
				launchedId = match?.[1] ?? "";
				return tool("get_subagent_result", { agent_id: launchedId, wait: false });
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return tool("steer_subagent", { agent_id: launchedId, message: "SYNTHETIC_STEER_MSG" });
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return tool("stop_subagent", { agent_id: launchedId });
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("CONTROL_TOOLS_DONE");
			},
		]);
		await host.submit("exercise control tools");
		gate.resolve();
		await sleep(50);
		await host.settle();

		expect(launchedId).not.toBe("");
		const screen = host.viewport().join("\n");
		expect(screen).toContain("CONTROL_TOOLS_DONE");
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).toContain("get_subagent_result");
		expect(persisted).toContain("steer_subagent");
		expect(persisted).toContain("stop_subagent");
		expect(persisted).toContain("SYNTHETIC_STEER_MSG");
		// Next request carries control tool results.
		const lastReq = requests.at(-1) ?? "";
		expect(lastReq).toContain("get_subagent_result");
		expect(lastReq).toContain("steer_subagent");
		expect(lastReq).toContain("stop_subagent");
	} finally {
		gate.resolve();
		await host.dispose();
		await stack.cleanup();
	}
}, 15_000);

test("subagents S27: child intermediate turns/thoughts stay in child session, never enter parent viewport, JSONL, or next request", async () => {
	const stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	child?.setResponses([
		fauxAssistantMessage([
			{ type: "thinking", thinking: "CHILD_SECRET_THINKING_S27" },
			{ type: "text", text: "CHILD_FINAL_ANSWER_S27" },
		]),
	]);
	const cwd = join(stack.home.root, "repo");
	mkdirSync(cwd, { recursive: true });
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
		extensionFactories: [await stack.subagents(), stack.router([{ provider: "kid", id: "child" }])],
	});
	const requests: string[] = [];
	try {
		host.harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return tool("Agent", {
					subagent_type: "general-purpose",
					description: "isolated-child",
					prompt: "think and reply",
					model: "kid/child",
					run_in_background: false,
				});
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("PARENT_GOT_CHILD_FINAL");
			},
		]);
		await host.submit("run isolated child");
		const screen = host.viewport().join("\n");
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		const lastReq = requests.at(-1) ?? "";

		expect(persisted).toContain("CHILD_FINAL_ANSWER_S27");
		expect(lastReq).toContain("CHILD_FINAL_ANSWER_S27");
		// Child's internal thinking stays isolated in the child session/output file.
		expect(screen).not.toContain("CHILD_SECRET_THINKING_S27");
		expect(persisted).not.toContain("CHILD_SECRET_THINKING_S27");
		expect(lastReq).not.toContain("CHILD_SECRET_THINKING_S27");
	} finally {
		await host.dispose();
		await stack.cleanup();
	}
}, 15_000);

test("subagents S12: direct mention Started, Sent to, and Resuming toasts are transient (not persisted, not in next request)", async () => {
	const stack = await GoalStack.create();
	const [child] = stack.registerPhysical([{ provider: "kid", id: "child" }]);
	const holdFirst = deferred<void>();
	const firstDone = deferred<void>();
	const secondDone = deferred<void>();
	let completions = 0;
	child?.setResponses([
		async () => {
			await holdFirst.promise;
			return fauxAssistantMessage("MENTION_CHILD_TURN_1");
		},
		fauxAssistantMessage("MENTION_CHILD_STEERED_TURN"),
		fauxAssistantMessage("MENTION_CHILD_RESUMED_TURN"),
	]);
	const cwd = join(stack.home.root, "repo");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(cwd, ".pi", "subagents.json"),
		JSON.stringify({ agentMentions: "direct", agentModels: { "general-purpose": "kid/child" } }),
	);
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
				pi.events.on("subagents:completed", () => {
					completions += 1;
					if (completions === 1) firstDone.resolve();
					if (completions === 2) secondDone.resolve();
				});
			},
		],
	});
	const requests: string[] = [];
	try {
		host.harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("PARENT_NOTICE_1");
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("PARENT_NOTICE_2");
			},
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("AFTER_MENTIONS");
			},
		]);
		// 1. Direct mention -> "Started @general-purpose"
		await host.submit("@general-purpose start synthetic work");
		const afterStart = host.viewport().join("\n");
		expect(afterStart).toContain("Started @general-purpose");

		// 2. While running -> "Sent to @general-purpose"
		await host.submit("@general-purpose steer while running");
		const afterSteer = host.viewport().join("\n");
		expect(afterSteer).toContain("Sent to @general-purpose");

		// Release first child and wait for it to finish.
		holdFirst.resolve();
		await firstDone.promise;
		await sleep(50);

		// 3. Mention completed agent -> "Resuming @general-purpose"
		await host.submit("@general-purpose resume synthetic work");
		const afterResume = host.viewport().join("\n");
		expect(afterResume).toContain("Resuming @general-purpose");
		await secondDone.promise;
		await sleep(50);

		// Verify none of the notify toast strings are persisted or sent to the provider.
		await host.submit("check-after-mentions");
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).not.toContain("Started @general-purpose");
		expect(persisted).not.toContain("Sent to @general-purpose");
		expect(persisted).not.toContain("Resuming @general-purpose");
		expect(requests.at(-1) ?? "").not.toContain("Started @general-purpose");
		expect(requests.at(-1) ?? "").not.toContain("Sent to @general-purpose");
		expect(requests.at(-1) ?? "").not.toContain("Resuming @general-purpose");
	} finally {
		holdFirst.resolve();
		await host.dispose();
		await stack.cleanup();
	}
}, 15_000);

test("subagents S18: session_start model-scope warning is a transient notify toast (not persisted, not in next request)", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("sa-more-s18-", onTestFinished);
	const cwd = join(root, "repo");
	mkdirSync(cwd, { recursive: true });
	const sandbox = sandboxAgentDir();
	onTestFinished(() => sandbox.restore());
	const agentsDir = join(sandbox.dir, "agents");
	mkdirSync(agentsDir, { recursive: true });
	writeFileSync(
		join(sandbox.dir, "subagents.json"),
		JSON.stringify({ modelResolution: { onUnmapped: "error", onUnavailable: "error" } }),
	);
	writeFileSync(
		join(agentsDir, "broken-probe.md"),
		"---\nname: broken-probe\ndescription: synthetic broken model probe\nmodel: '@absent'\n---\nSynthetic probe body.\n",
	);
	const manager = SessionManager.create(cwd, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd,
		agentSandbox: sandbox,
		columns: 140,
		rows: 60,
		sessionManager: manager,
		extensionFactories: [(pi) => subagents(pi)],
	});
	const requests: string[] = [];
	try {
		const initialScreen = host.viewport().join("\n");
		expect(initialScreen).toContain("Model configuration for broken-probe");

		host.harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("AFTER_SCOPE_WARN");
			},
		]);
		await host.submit("hello-after-scope");
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).not.toContain("Model configuration for broken-probe");
		expect(requests[0]).not.toContain("Model configuration for broken-probe");
	} finally {
		await host.dispose();
	}
}, 15_000);

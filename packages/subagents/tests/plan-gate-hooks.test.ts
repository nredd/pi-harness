/**
 * plan-gate-hooks.test.ts -- #437: the hooks a child session installs for a Plan gate, driven through the real
 * `runAgent` on a faux model with a hand-written policy. The same gate under the real pi-plan-mode runs in
 * `packages/plan-mode/tests/host/plan-mode-children.test.ts` (#867).
 */
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFauxModels } from "@nredd/pi-test-lib/faux-models";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { registerAgents } from "../src/agent-types.ts";
import { getChildMonitors } from "../src/child-monitors.ts";
import type { PlanGate } from "../src/plan-mode-children.ts";
import type { AgentConfig } from "../src/types.ts";
import { registerFauxProvider } from "./fixtures/pi-ai.ts";
import { runAgent } from "./fixtures/run-selected-agent.ts";

vi.setConfig({ testTimeout: 30_000 });

const ALPHA = fileURLToPath(new URL("./fixtures/ext-alpha.mjs", import.meta.url));

/** The two hooks a child session routes tool calls through, as the gate installs them. */
interface HookedSession {
	systemPrompt: string;
	agent: { beforeToolCall(call: unknown): Promise<unknown> };
	_beforeToolCall(call: unknown, parentCall: string): Promise<unknown>;
}
const notBlocked = (verdict: unknown): boolean => !(verdict as { block?: boolean } | undefined)?.block;

describe("the child's Plan gate (#437)", () => {
	let cwd: string | undefined;
	let faux: ReturnType<typeof registerFauxProvider> | undefined;
	afterEach(() => {
		vi.unstubAllEnvs();
		faux?.unregister();
	});

	it("vetoes model calls and nested executeTool calls, reads the gate per call, and briefs the child", async () => {
		cwd = makeTestTempDir("plan-gate-", onTestFinished);
		faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
		vi.stubEnv("PI_CODING_AGENT_DIR", join(cwd, "agent"));
		writeFauxModels([faux]);
		registerAgents(
			new Map([
				[
					"planner-child",
					{
						name: "planner-child",
						description: "plan gate",
						builtinToolNames: ["read", "write"],
						extensions: [ALPHA],
						skills: false,
						systemPrompt: "You are a child.",
						promptMode: "replace",
						isolated: false,
					} as AgentConfig,
				],
			]),
		);
		const model = faux.getModel();
		const modelRegistry = {
			find: () => model,
			getAll: () => [model],
			getAvailable: () => [model],
			hasConfiguredAuth: () => true,
			getRegisteredProviderConfig: () => undefined,
			getRegisteredNativeProvider: () => undefined,
			getProviderAuthStatus: () => ({ source: "stored" }),
			isUsingOAuth: () => false,
			getApiKeyAndHeaders: async () => ({ apiKey: "faux", headers: {} }),
			registerProvider: () => {},
			unregisterProvider: () => {},
		};
		const ctx = { cwd, getSystemPrompt: () => "PARENT", isProjectTrusted: () => true, model, modelRegistry };
		const seen: Array<{ toolName: string; cwd: string; source: string | undefined }> = [];
		const gate: PlanGate = {
			policy: ({ toolName, cwd: callCwd, tool }) => {
				seen.push({ toolName, cwd: callCwd, source: tool?.sourceInfo?.source });
				return toolName === "alpha_write" || toolName === "write" ? `Plan blocks ${toolName}` : undefined;
			},
		};
		let session: HookedSession | undefined;
		try {
			await runAgent(ctx as never, "planner-child", "go", {
				pi: { exec: async () => ({ code: 1, stdout: "", stderr: "" }) } as never,
				model,
				planGate: gate,
				onSessionCreated: (s) => {
					session = s as unknown as HookedSession;
				},
			});
		} catch {
			// The faux model has no scripted turn; the gate is installed before the prompt.
		}

		if (!session) throw new Error("the child session was never created");
		expect(session.systemPrompt).toContain("<plan_mode>");
		await expect(session.agent.beforeToolCall({ toolCall: { name: "write" }, args: {} })).resolves.toEqual({
			block: true,
			reason: "Plan blocks write",
		});
		expect(seen[0]).toEqual({ toolName: "write", cwd, source: "builtin" });
		await expect(session.agent.beforeToolCall({ toolCall: { name: "alpha_read" }, args: {} })).resolves.toSatisfy(
			notBlocked,
		);
		// Nested calls (codemode scripts) reach extensions' tool_call handlers only.
		await expect(
			session._beforeToolCall({ toolCall: { name: "alpha_write", id: "n1" }, args: {} }, "parent-call"),
		).resolves.toMatchObject({ block: true, reason: "Plan blocks alpha_write" });
		expect(getChildMonitors(session as never)?.admitToolCall("monitor_stop", {}, cwd)).toBe(
			"Plan mode blocks 'monitor_stop' in subagents.",
		);

		// A resume after the parent left Plan: same hooks, no policy.
		gate.policy = undefined;
		expect(getChildMonitors(session as never)?.admitToolCall("monitor_stop", {}, cwd)).toBeUndefined();
		await expect(
			session._beforeToolCall({ toolCall: { name: "alpha_write", id: "n2" }, args: {} }, "parent-call"),
		).resolves.toSatisfy(notBlocked);
		await expect(session.agent.beforeToolCall({ toolCall: { name: "write" }, args: {} })).resolves.toSatisfy(
			notBlocked,
		);
	});

	it("refuses a spawn whose required tool the Plan gate blocks, before the first prompt (#1535)", async () => {
		cwd = makeTestTempDir("plan-gate-required-", onTestFinished);
		faux = registerFauxProvider({ provider: "faux", models: [{ id: "faux-1", contextWindow: 200_000 }] });
		vi.stubEnv("PI_CODING_AGENT_DIR", join(cwd, "agent"));
		writeFauxModels([faux]);
		registerAgents(
			new Map([
				[
					"planner-child",
					{
						name: "planner-child",
						description: "plan gate",
						builtinToolNames: ["read", "write", "bash"],
						extensions: [ALPHA],
						skills: false,
						systemPrompt: "You are a child.",
						promptMode: "replace",
						isolated: false,
					} as AgentConfig,
				],
			]),
		);
		const model = faux.getModel();
		const modelRegistry = {
			find: () => model,
			getAll: () => [model],
			getAvailable: () => [model],
			hasConfiguredAuth: () => true,
			getRegisteredProviderConfig: () => undefined,
			getRegisteredNativeProvider: () => undefined,
			getProviderAuthStatus: () => ({ source: "stored" }),
			isUsingOAuth: () => false,
			getApiKeyAndHeaders: async () => ({ apiKey: "faux", headers: {} }),
			registerProvider: () => {},
			unregisterProvider: () => {},
		};
		const ctx = { cwd, getSystemPrompt: () => "PARENT", isProjectTrusted: () => true, model, modelRegistry };
		const gate: PlanGate = {
			policy: ({ toolName, input }) =>
				toolName === "alpha_write" || toolName === "write" || (toolName === "bash" && !input)
					? `Plan blocks ${toolName}`
					: undefined,
		};
		const spawn = (requiredTools: string[]) => {
			const created = vi.fn();
			const run = runAgent(ctx as never, "planner-child", "go", {
				pi: { exec: async () => ({ code: 1, stdout: "", stderr: "" }) } as never,
				model,
				planGate: gate,
				requiredTools,
				onSessionCreated: created,
			});
			return { run, created };
		};

		const refused = spawn(["read", "write", "alpha_write"]);
		await expect(refused.run).rejects.toThrow(
			'Refused to start agent "planner-child": Plan mode blocks required tools "write", "alpha_write" on every call.',
		);
		expect(refused.created).not.toHaveBeenCalled();

		// Shell tools are judged per command, so a required `bash` passes and stays gated per call.
		const admitted = spawn(["read", "bash", "alpha_read"]);
		await admitted.run.catch(() => undefined);
		expect(admitted.created).toHaveBeenCalled();
	});
});

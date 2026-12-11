/** Synthetic execution counters for child scope and Plan policy through real fork sessions. */
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { type ExtensionAPI, type ExtensionContext, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { toolCalls } from "@nredd/pi-test-lib/faux";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, it, onTestFinished, vi } from "vitest";
import { setGraceTurns, setRememberAgents } from "../src/agent-runner.ts";
import { registerAgents } from "../src/agent-types.ts";
import type { AgentConfig } from "../src/types.ts";
import { registerFauxProvider } from "./fixtures/pi-ai.ts";
import { runAgent } from "./fixtures/run-selected-agent.ts";

it.each(["scope", "narrow", "plan", "final"] as const)("characterizes child execution for %s", async (mode) => {
	const root = makeTestTempDir("counting-child-", onTestFinished);
	vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
	setRememberAgents(false);
	setGraceTurns(1);
	Reflect.set(globalThis, "__childReactivate", mode === "final");
	const counts = {
		count_allowed: 0,
		count_plan_denied: 0,
		count_scope_denied: 0,
		count_deferred: 0,
		count_hidden: 0,
		count_late: 0,
	};
	Reflect.set(globalThis, "__childToolCounts", counts);
	const faux = registerFauxProvider({ provider: "counting-faux", models: [{ id: "model" }] });
	Reflect.set(globalThis, "__childFixtureApi", faux.api);
	const registry = new ModelRegistry(
		await ModelRuntime.create({ authPath: join(root, "auth.json"), modelsPath: null, refreshOnCreate: false }),
	);
	registry.registerProvider("counting-faux", {
		api: faux.api,
		apiKey: "fixture-not-a-secret",
		baseUrl: "http://localhost:1",
		models: [
			{
				id: "model",
				name: "Model",
				reasoning: false,
				input: ["text"],
				contextWindow: 10000,
				maxTokens: 100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	});
	const config = {
		name: "counter",
		description: "counter",
		skills: false,
		isolated: false,
		promptMode: "replace",
		systemPrompt: "Counter",
		extensions: [fileURLToPath(new URL("./fixtures/counting-tools.mjs", import.meta.url))],
		extSelectors: [
			"ext:counting-tools.mjs/count_allowed",
			"ext:counting-tools.mjs/count_plan_denied",
			"ext:counting-tools.mjs/count_nested",
			...(mode === "narrow" ? [] : ["ext:counting-tools.mjs/count_deferred", "ext:counting-tools.mjs/count_late"]),
			"ext:counting-tools.mjs/count_hidden",
		],
	} as AgentConfig;
	registerAgents(new Map([[config.name, config]]));
	faux.setResponses(
		mode === "final"
			? [
					toolCalls({ name: "count_allowed", args: {} }),
					toolCalls({ name: "count_allowed", args: {} }),
					toolCalls({ name: "count_allowed", args: {} }),
				]
			: [
					toolCalls(
						...["count_allowed", "count_plan_denied", "count_scope_denied", "count_nested"].map((name) => ({
							name,
							args: {},
						})),
					),
					fauxAssistantMessage("done"),
				],
	);
	try {
		const model = faux.getModel();
		const ctx = {
			cwd: root,
			model,
			modelRegistry: registry,
			getSystemPrompt: () => "Parent",
			isProjectTrusted: () => false,
		} as unknown as ExtensionContext;
		const pi = {
			exec: async () => ({ code: 1, stdout: "", stderr: "" }),
			events: { emit: () => {} },
		} as unknown as ExtensionAPI;
		const result = await runAgent(ctx, config.name, "count", {
			pi,
			homeDir: root,
			...(mode === "final" ? { maxTurns: 1 } : {}),
			planGate: {
				policy: ({ toolName }) =>
					toolName === "count_plan_denied" || (mode === "plan" && ["count_deferred", "count_late"].includes(toolName))
						? "Plan denied"
						: undefined,
			},
			onSessionCreated: () => expect(Object.values(counts)).toEqual([0, 0, 0, 0, 0, 0]),
		});
		if (mode !== "final") {
			expect(result.responseText).toBe("done");
			expect(counts).toEqual({
				count_allowed: 2,
				count_plan_denied: 0,
				count_scope_denied: 0,
				count_deferred: mode === "scope" ? 1 : 0,
				count_hidden: 0,
				count_late: mode === "scope" ? 1 : 0,
			});
		} else {
			expect(faux.state.callCount).toBe(2);
			expect(counts.count_allowed).toBe(2);
			expect(result.aborted).toBe(true);
			expect(result.failure).toContain("without a complete report");
		}
		result.session.dispose();
	} finally {
		faux.unregister();
		registerAgents(new Map());
		setRememberAgents(true);
		setGraceTurns(5);
		Reflect.deleteProperty(globalThis, "__childReactivate");
		Reflect.deleteProperty(globalThis, "__childToolCounts");
		Reflect.deleteProperty(globalThis, "__childFixtureApi");
		vi.unstubAllEnvs();
	}
});

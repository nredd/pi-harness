/** Characterize fork child model ownership with synthetic providers and isolated credentials. */
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { type ExtensionAPI, type ExtensionContext, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, it, onTestFinished, vi } from "vitest";
import { setRememberAgents } from "../src/agent-runner.ts";
import { registerAgents } from "../src/agent-types.ts";
import { registerFauxProvider } from "./fixtures/pi-ai.ts";
import { runAgent } from "./fixtures/run-selected-agent.ts";

it.each(["shared", "unavailable"] as const)(
	"characterizes a parent-only fixture model when runtime is %s",
	async (mode) => {
		const root = makeTestTempDir("child-model-ownership-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
		setRememberAgents(false);
		const parent = registerFauxProvider({ provider: "parent-fixture", models: [{ id: "parent-only" }] });
		const other = registerFauxProvider({ provider: "other-fixture", models: [{ id: "other" }] });
		const runtime = await ModelRuntime.create({
			authPath: join(root, "parent-auth.json"),
			modelsPath: null,
			refreshOnCreate: false,
		});
		const registry = new ModelRegistry(runtime);
		for (const [name, fixture, id, key] of [
			["parent-fixture", parent, "parent-only", "parent-synthetic-key"],
			["other-fixture", other, "other", "other-synthetic-key"],
		] as const) {
			registry.registerProvider(name, {
				api: fixture.api,
				apiKey: key,
				baseUrl: "http://localhost:1",
				models: [
					{
						id,
						name: id,
						reasoning: false,
						input: ["text"],
						contextWindow: 10000,
						maxTokens: 100,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					},
				],
			});
		}
		const facade =
			mode === "shared"
				? registry
				: new Proxy(registry, {
						get(target, property) {
							if (property === "runtime") return undefined;
							const value: unknown = Reflect.get(target, property, target);
							return typeof value === "function" ? value.bind(target) : value;
						},
					});
		const seen: Array<{ model: string; credential: unknown }> = [];
		parent.setResponses([
			(_context, options, _state, requestModel) => {
				seen.push({ model: requestModel.id, credential: options?.apiKey });
				return fauxAssistantMessage("parent fixture response");
			},
		]);
		other.setResponses([fauxAssistantMessage("other fixture response")]);
		const model = parent.getModel();
		const ctx = {
			cwd: root,
			model,
			modelRegistry: facade,
			getSystemPrompt: () => "Parent",
			isProjectTrusted: () => false,
		} as unknown as ExtensionContext;
		const pi = {
			exec: async () => ({ code: 1, stdout: "", stderr: "" }),
			events: { emit: () => {} },
		} as unknown as ExtensionAPI;
		let child: import("@earendil-works/pi-coding-agent").AgentSession | undefined;
		try {
			const run = runAgent(ctx, "ownership-baseline", "work", {
				pi,
				homeDir: root,
				onSessionCreated: (session) => {
					child = session;
				},
			});
			await expect(run).rejects.toThrow("Child model 'parent-fixture/parent-only' is unavailable.");
			expect(child).toBeUndefined();
			expect(seen).toEqual([]);
			expect(other.state.callCount).toBe(0);
		} finally {
			child?.dispose();
			parent.unregister();
			other.unregister();
			registerAgents(new Map());
			setRememberAgents(true);
			vi.unstubAllEnvs();
		}
	},
);

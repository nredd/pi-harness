import { join } from "node:path";
import { createFauxCore } from "@earendil-works/pi-ai";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { vi } from "vitest";

/** The faux provider and model a model-runner entry point is pointed at. */
export const FAUX_MODEL = "fauxtest/faux-model";

/** A scripted stock model runtime for the `run-workflow-*` entry points. */
export interface FauxCli {
	core: ReturnType<typeof createFauxCore>;
	agentDir: string;
	/** Remove the mock and the scratch directory. */
	restore: () => void;
}

/**
 * Point `@earendil-works/pi-coding-agent`'s `ModelRuntime.create` at a runtime with one scripted faux
 * provider, so an entry point resolves `fauxtest/faux-model` through the real model registry, creates real
 * agent sessions and never reaches a network or a real credential. Call before `runCli`, which resets the
 * module registry; the runtime is built inside the mock factory so it shares the entry point's SDK copy.
 */
export function mockFauxModelRuntime(
	options: {
		configureSession?: (session: { prompt: (text: string) => Promise<void> }) => void;
		resolveCliModel?: () => unknown;
	} = {},
): FauxCli {
	const core = createFauxCore({
		provider: "fauxtest",
		models: [{ id: "faux-model", name: "Faux Model", contextWindow: 128000, maxTokens: 4096 }],
	});
	const { dir: agentDir, remove } = makeOwnedTempDir("pi-dw-faux-cli-");
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	vi.doMock("@earendil-works/pi-coding-agent", async () => {
		const actual = await vi.importActual<typeof import("@earendil-works/pi-coding-agent")>(
			"@earendil-works/pi-coding-agent",
		);
		const runtime = await actual.ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
		runtime.registerProvider("fauxtest", {
			name: "Faux Test",
			baseUrl: "http://127.0.0.1:9/faux",
			apiKey: "faux-dummy-key-not-used",
			api: core.api,
			streamSimple: core.streamSimple as never,
			models: core.models.map((model) => ({
				id: model.id,
				name: model.name ?? model.id,
				reasoning: false,
				input: ["text"] as ("text" | "image")[],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: model.contextWindow ?? 128000,
				maxTokens: model.maxTokens ?? 4096,
			})),
		});
		return {
			...actual,
			ModelRuntime: { create: async () => runtime },
			...(options.resolveCliModel ? { resolveCliModel: options.resolveCliModel } : {}),
			createAgentSession: async (...args: Parameters<typeof actual.createAgentSession>) => {
				const created = await actual.createAgentSession(...args);
				options.configureSession?.(created.session as never);
				return created;
			},
		};
	});
	return {
		core,
		agentDir,
		restore() {
			vi.doUnmock("@earendil-works/pi-coding-agent");
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			remove();
		},
	};
}

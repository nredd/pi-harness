/**
 * `models.json` content for faux providers, so a real child runtime and the parent both resolve them
 * from configuration. A parent-side `registerProvider` is a runtime registration, which the child
 * refuses by design (#1719): never use it to give a child a model.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InMemoryModelsStore } from "@earendil-works/pi-ai";
import type { FauxProviderRegistration } from "@earendil-works/pi-ai/compat";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";

/** One `models.json` provider entry per registration, keyed by provider id. */
export function fauxModelsJson(providers: readonly FauxProviderRegistration[]): { providers: Record<string, unknown> } {
	const entries: Record<string, { baseUrl: string; apiKey: string; api: string; models: unknown[] }> = {};
	for (const registration of providers) {
		for (const model of registration.models) {
			const entry = entries[model.provider] ?? {
				baseUrl: model.baseUrl,
				apiKey: "faux",
				api: registration.api,
				models: [],
			};
			entries[model.provider] = entry;
			entry.models.push({
				id: model.id,
				name: model.name,
				reasoning: model.reasoning,
				input: model.input,
				cost: model.cost,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
			});
		}
	}
	return { providers: entries };
}

/**
 * Write `models.json` into the agent dir a real child reads (`PI_CODING_AGENT_DIR`) and return a parent
 * registry built from that same file, so parent and child resolve the providers identically.
 */
export async function fauxModelRegistry(
	providers: readonly FauxProviderRegistration[],
	agentDir = process.env.PI_CODING_AGENT_DIR,
): Promise<ModelRegistry> {
	if (!agentDir) throw new Error("PI_CODING_AGENT_DIR must name the agent dir the child reads");
	mkdirSync(agentDir, { recursive: true });
	const modelsPath = join(agentDir, "models.json");
	writeFileSync(modelsPath, JSON.stringify(fauxModelsJson(providers)));
	const runtime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath,
		modelsStore: new InMemoryModelsStore(),
	});
	return new ModelRegistry(runtime);
}

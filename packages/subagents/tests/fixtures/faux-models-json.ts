/**
 * `models.json` content for faux providers, so a real child runtime and the parent both resolve them
 * from configuration. A parent-side `registerProvider` is a runtime registration, which the child
 * refuses by design (#1719): never use it to give a child a model.
 */
import type { FauxProviderRegistration } from "@earendil-works/pi-ai/compat";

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

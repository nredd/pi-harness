/** Synthetic catalog setup for fresh, independently owned child runtimes. */
import type { FauxProviderRegistration } from "@earendil-works/pi-ai/compat";
import { ModelRuntime, type VirtualModelDefinition } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";

/** Register just the fixture's transport and a literal test credential, not a parent's provider state. */
export function registerFixtureProvider(
	runtime: Pick<ModelRuntime, "registerProvider">,
	physical: FauxProviderRegistration,
	apiKey: string,
): void {
	const model = physical.getModel();
	runtime.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		apiKey,
		api: physical.api,
		models: physical.models,
	});
}

/** Seed every matching fresh runtime until the owning fixture shuts down its children. */
export function seedChildModelRuntime(
	modelsPath: string,
	physical: readonly FauxProviderRegistration[],
	routes: readonly (() => VirtualModelDefinition)[],
	apiKey: string,
): () => void {
	const create = ModelRuntime.create.bind(ModelRuntime);
	const spy = vi.spyOn(ModelRuntime, "create").mockImplementation(async (options) => {
		const runtime = await create(options);
		if (options?.modelsPath === modelsPath) {
			for (const provider of physical) registerFixtureProvider(runtime, provider, apiKey);
			for (const route of routes) runtime.registerVirtualModel(route());
		}
		return runtime;
	});
	return () => spy.mockRestore();
}

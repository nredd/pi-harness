import type { ExtensionContext, ModelRuntime } from "@earendil-works/pi-coding-agent";

/** Resolve only the selected model. Never let a stored child credential replace a CLI override. */
export async function childModelFor(
	parent: ExtensionContext["modelRegistry"],
	child: ModelRuntime,
	selected: ExtensionContext["model"],
) {
	const unavailable = () =>
		new Error(`Child model '${selected?.provider ?? "unknown"}/${selected?.id ?? "unknown"}' is unavailable.`);
	if (!selected) throw unavailable();
	const { provider, id } = selected;
	const model = child.getModel(provider, id);
	if (
		!model ||
		model.provider !== provider ||
		model.id !== id ||
		model.api !== selected.api ||
		model.baseUrl !== selected.baseUrl
	)
		throw unavailable();
	if (!parent.hasConfiguredAuth(selected)) throw unavailable();
	if (parent.getProviderAuthStatus(provider).source === "runtime") {
		const key = await parent.getApiKeyForProvider(provider);
		if (!key || parent.getProviderAuthStatus(provider).source !== "runtime") throw unavailable();
		try {
			await child.setRuntimeApiKey(provider, key);
		} catch {
			throw unavailable();
		}
		if (child.getProviderAuthStatus(provider).source !== "runtime") throw unavailable();
	}
	if (!child.hasConfiguredAuth(provider)) throw unavailable();
	return model;
}

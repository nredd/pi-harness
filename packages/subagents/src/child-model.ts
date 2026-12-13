import type {
	AgentSession,
	ExtensionContext,
	LoadExtensionsResult,
	ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { isVirtualModel } from "./model-resolver.ts";

type Selection = ExtensionContext["model"];

function matches(expected: NonNullable<Selection>, actual: Selection) {
	return (
		actual?.provider === expected.provider &&
		actual.id === expected.id &&
		actual.api === expected.api &&
		actual.baseUrl === expected.baseUrl
	);
}

/** One latch per child. A transient selection change invalidates even a restored session. */
export function childSelection(selected: Selection) {
	const expected = selected && { ...selected };
	let failed = false;
	let bound: AgentSession | undefined;
	const invalidate = () => {
		if (!failed && bound) void bound.abort().catch(() => {});
		failed = true;
	};
	function check() {
		if (bound && expected) {
			const runtime = bound.modelRuntime;
			const { provider, id } = expected;
			if (
				!matches(expected, bound.model) ||
				!matches(expected, runtime.getModel(provider, id)) ||
				runtime.getRegisteredNativeProvider(provider) ||
				runtime.getRegisteredProviderConfig(provider) ||
				!runtime.hasConfiguredAuth(provider)
			)
				invalidate();
		}
		if (failed) throw new Error("Child model selection or registration changed.");
	}
	return {
		expected,
		observe(model: Selection) {
			if (!expected || !matches(expected, model)) invalidate();
		},
		registrations(runtime: LoadExtensionsResult["runtime"]) {
			if (!expected) return;
			const { provider, id } = expected;
			const routes = runtime.pendingVirtualModelRegistrations.filter(
				({ definition }) => definition.provider === provider && definition.id === id,
			);
			if (
				runtime.pendingProviderRegistrations.some((item) => item.name === provider) ||
				runtime.pendingNativeProviderRegistrations.some((item) => item.provider.id === provider) ||
				routes.length > (bound ? 0 : 1)
			)
				invalidate();
			check();
		},
		bind(session: AgentSession) {
			bound = session;
			check();
		},
		check,
	};
}

/** Resolve only the selected model. Never let a stored child credential replace a CLI override. */
export async function childModelFor(
	parent: ExtensionContext["modelRegistry"],
	child: ModelRuntime,
	selected: ExtensionContext["model"],
) {
	// A virtual route is code owned by the extension that registered it, and stock exposes no
	// parent getter for that registrant. The child only has it when a selected extension (an
	// explicit `extensions:` entry, never an implicit autoload) registers it again.
	const unavailable = () =>
		new Error(
			`Child model '${selected?.provider ?? "unknown"}/${selected?.id ?? "unknown"}' is unavailable.${
				isVirtualModel(selected)
					? " It is a virtual route: select the extension that registers it with `extensions:`; the child does not inherit parent routes."
					: ""
			}`,
		);
	if (!selected) throw unavailable();
	const { provider, id } = selected;
	// A provider the parent registered at runtime is parent-process code a child cannot inherit: refuse,
	// naming it, rather than substituting a model or claiming the child's own copy is the same provider.
	if (parent.getRegisteredProviderConfig(provider) || parent.getRegisteredNativeProvider(provider))
		throw new Error(
			`Child model '${provider}/${id}' is unavailable: provider '${provider}' was registered at runtime in the parent (an extension or native provider), and a child does not inherit runtime registrations. Configure it in models.json instead.`,
		);
	const model = child.getModel(provider, id);
	if (!model || !matches(selected, model)) throw unavailable();
	if (!parent.hasConfiguredAuth(selected)) throw unavailable();
	if (parent.getProviderAuthStatus(provider).source === "runtime") {
		const key = await parent.getApiKeyForProvider(provider);
		if (!key || parent.getProviderAuthStatus(provider).source !== "runtime") throw unavailable();
		try {
			await child.setRuntimeApiKey(provider, key);
		} catch (cause) {
			throw new Error("Failed to set child runtime API key.", { cause });
		}
		if (child.getProviderAuthStatus(provider).source !== "runtime") throw unavailable();
	}
	if (!child.hasConfiguredAuth(provider)) throw unavailable();
	return model;
}

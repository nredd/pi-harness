/**
 * `models.json` and transport-bridge helpers for faux providers, so a real child runtime and the
 * parent both resolve them from configuration rather than runtime-only registrations.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryModelsStore } from "@earendil-works/pi-ai";
import { type FauxProviderRegistration, getApiProvider } from "@earendil-works/pi-ai/compat";
import { getAgentDir, ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { FAUX_BRIDGE_KEY } from "./faux-transport-bridge.js";

export { FAUX_BRIDGE_KEY };

/** One `models.json` provider entry per registration, keyed by provider id; `apiKeys` overrides a literal key. */
export function fauxModelsJson(
	providers: readonly FauxProviderRegistration[],
	apiKeys: Readonly<Record<string, string>> = {},
): { providers: Record<string, unknown> } {
	const entries: Record<string, { baseUrl: string; apiKey: string; api: string; models: unknown[] }> = {};
	for (const registration of providers) {
		for (const model of registration.models) {
			const entry = entries[model.provider] ?? {
				baseUrl: model.baseUrl,
				apiKey: apiKeys[model.provider] ?? "faux",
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

/** Write `models.json` into the agent dir a real child reads (`getAgentDir()`). Returns its path. */
export function writeFauxModels(providers: readonly FauxProviderRegistration[], agentDir = getAgentDir()): string {
	mkdirSync(agentDir, { recursive: true });
	const modelsPath = join(agentDir, "models.json");
	writeFileSync(modelsPath, JSON.stringify(fauxModelsJson(providers)));
	return modelsPath;
}

/** `writeFauxModels`, plus a parent registry built from the same file so parent and child resolve identically. */
export async function fauxModelRegistry(
	providers: readonly FauxProviderRegistration[],
	agentDir = getAgentDir(),
): Promise<ModelRegistry> {
	const modelsPath = writeFauxModels(providers, agentDir);
	const runtime = await ModelRuntime.create({
		authPath: join(dirname(modelsPath), "auth.json"),
		modelsPath,
		modelsStore: new InMemoryModelsStore(),
	});
	return new ModelRegistry(runtime);
}

/** Absolute path to the faux transport bridge extension matching this module's source or built format. */
export function fauxTransportBridgePath(): string {
	return fileURLToPath(import.meta.url.replace(/faux-models\.(ts|js)$/, "faux-transport-bridge.$1"));
}

/**
 * Publish faux transports to `FAUX_BRIDGE_KEY`, write `models.json`, and wire the transport bridge
 * extension into `settings.json` inside `agentDir`.
 */
export function configureFauxModels(
	providers: readonly FauxProviderRegistration[],
	agentDir: string,
): { modelsJson: ReturnType<typeof fauxModelsJson>; clearBridge: () => void } {
	const transports = new Map(
		providers.map((provider) => {
			const transport = getApiProvider(provider.api);
			if (!transport) throw new Error(`Missing faux transport '${provider.api}'`);
			return [provider.api, transport] as const;
		}),
	);
	mkdirSync(agentDir, { recursive: true });
	const modelsJson = fauxModelsJson(providers);
	writeFileSync(join(agentDir, "models.json"), JSON.stringify(modelsJson));
	const settingsPath = join(agentDir, "settings.json");
	const parsed: unknown = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : {};
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("settings.json must contain an object");
	}
	const settings = parsed as Record<string, unknown>;
	const extensions = Array.isArray(settings.extensions) ? (settings.extensions as unknown[]) : [];
	const bridge = fauxTransportBridgePath();
	settings.extensions = extensions.includes(bridge) ? extensions : [...extensions, bridge];
	writeFileSync(settingsPath, JSON.stringify(settings));
	Reflect.set(globalThis, FAUX_BRIDGE_KEY, transports);
	return {
		modelsJson,
		clearBridge: () => {
			Reflect.deleteProperty(globalThis, FAUX_BRIDGE_KEY);
		},
	};
}

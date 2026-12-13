/**
 * pi-ai.ts — single import point for the two test helpers that pi-ai ≥0.80
 * exports only from the `/compat` subpath (all lived on the package root in
 * ≤0.75.x). Upstream deletes `/compat` with its coding-agent ModelManager
 * migration; the replacement then is `fauxProvider()` + `createModels()`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";

export { getModel, streamSimple } from "@earendil-works/pi-ai/compat";
export { registerFauxProvider };

/** Give a real child its own on-disk catalog and synthetic credential. */
export function writeChildFauxModel(agentDir: string, faux: ReturnType<typeof registerFauxProvider>): void {
	const { provider, baseUrl } = faux.getModel();
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({ providers: { [provider]: { api: faux.api, apiKey: "faux", baseUrl, models: faux.models } } }),
	);
}

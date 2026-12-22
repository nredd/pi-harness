import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ApiProvider, getApiProvider, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { expect, test, vi } from "vitest";
import {
	configureFauxModels,
	FAUX_BRIDGE_KEY,
	fauxModelRegistry,
	fauxModelsJson,
	fauxTransportBridgePath,
	writeFauxModels,
} from "../src/faux-models.ts";
import fauxTransportBridge from "../src/faux-transport-bridge.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";

test("fauxModelsJson, writeFauxModels, and fauxModelRegistry build matching config", async ({ onTestFinished }) => {
	const dir = makeTestTempDir("faux-models-", onTestFinished);
	const faux = registerFauxProvider({
		provider: "synthetic-p",
		models: [{ id: "m1" }, { id: "m2" }],
	});
	onTestFinished(() => faux.unregister());

	const json = fauxModelsJson([faux], { "synthetic-p": "custom-key" });
	expect(json.providers["synthetic-p"]).toMatchObject({
		api: faux.api,
		apiKey: "custom-key",
	});

	const modelsPath = writeFauxModels([faux], dir);
	expect(JSON.parse(readFileSync(modelsPath, "utf8"))).toEqual(fauxModelsJson([faux]));

	const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(dir, "default-agent");
	try {
		const defaultPath = writeFauxModels([faux]);
		expect(defaultPath).toBe(join(dir, "default-agent", "models.json"));
		const registry = await fauxModelRegistry([faux]);
		expect(registry.find("synthetic-p", "m1")).toBeDefined();
	} finally {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	}
});

for (const settings of [null, [], "invalid"]) {
	test(`configureFauxModels rejects non-object settings: ${JSON.stringify(settings)}`, ({ onTestFinished }) => {
		const dir = makeTestTempDir("faux-invalid-settings-", onTestFinished);
		const faux = registerFauxProvider({ provider: "invalid-settings", models: [{ id: "m1" }] });
		onTestFinished(() => faux.unregister());
		writeFileSync(join(dir, "settings.json"), JSON.stringify(settings));
		const previous = new Map();
		Reflect.set(globalThis, FAUX_BRIDGE_KEY, previous);
		onTestFinished(() => {
			Reflect.deleteProperty(globalThis, FAUX_BRIDGE_KEY);
		});
		expect(() => configureFauxModels([faux], dir)).toThrow(/settings\.json.*object/);
		expect(Reflect.get(globalThis, FAUX_BRIDGE_KEY)).toBe(previous);
	});
}

test("configureFauxModels wires models.json, settings.json, and fauxTransportBridge", ({ onTestFinished }) => {
	const dir = makeTestTempDir("faux-bridge-", onTestFinished);
	const faux = registerFauxProvider({ provider: "bridge-p", models: [{ id: "m1" }] });
	onTestFinished(() => faux.unregister());

	// Early return when FAUX_BRIDGE_KEY is unset.
	Reflect.deleteProperty(globalThis, FAUX_BRIDGE_KEY);
	fauxTransportBridge();

	const first = configureFauxModels([faux], dir);
	onTestFinished(() => first.clearBridge());
	const bridgePath = fauxTransportBridgePath();
	expect(bridgePath).toMatch(/faux-transport-bridge\.(ts|js)$/);
	expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"))).toEqual({
		extensions: [bridgePath],
	});

	// Re-running with existing settings.json does not duplicate the bridge entry.
	const second = configureFauxModels([faux], dir);
	expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"))).toEqual({
		extensions: [bridgePath],
	});

	// Existing settings.json without an extensions array still appends cleanly.
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ theme: "dark" }));
	configureFauxModels([faux], dir);
	expect(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"))).toEqual({
		theme: "dark",
		extensions: [bridgePath],
	});
	second.clearBridge();

	// Missing transport throws a clear error.
	expect(() => configureFauxModels([{ ...faux, api: "missing-faux-api" }], dir)).toThrow(
		/Missing faux transport 'missing-faux-api'/,
	);

	// Forwarding bridge invokes both stream and streamSimple on the published transport.
	const stream = vi.fn(() => "stream-ok" as never);
	const streamSimple = vi.fn(() => "simple-ok" as never);
	const apiName = `faux-bridge-test-${Date.now()}`;
	Reflect.set(
		globalThis,
		FAUX_BRIDGE_KEY,
		new Map<string, ApiProvider>([[apiName, { api: apiName, stream, streamSimple } as unknown as ApiProvider]]),
	);
	try {
		fauxTransportBridge();
		const registered = getApiProvider(apiName);
		expect(registered).toBeDefined();
		const model = { ...faux.getModel(), api: apiName };
		const ctx = { messages: [] } as unknown as Parameters<ApiProvider["stream"]>[1];
		registered?.stream(model, ctx, undefined);
		registered?.streamSimple(model, ctx, undefined);
		expect(stream).toHaveBeenCalledWith(model, ctx, undefined);
		expect(streamSimple).toHaveBeenCalledWith(model, ctx, undefined);
	} finally {
		Reflect.deleteProperty(globalThis, FAUX_BRIDGE_KEY);
	}
});

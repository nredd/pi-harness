/** Selection policy through Pi's real credential-aware registry, never a resolver mock. */

import { EventEmitter } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ModelRegistry, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { explainModel, modelConfigurationWarnings } from "../src/model-explanation.ts";
import { setAgentModels, setModelAliases, setModelScopeProvider } from "../src/model-resolver.ts";
import { setScopeModelsEnabled } from "../src/model-scope.ts";
import {
	admitModelSelection,
	describeSelection,
	hasSessionRouterPin,
	type ModelSelection,
	selectModel,
} from "../src/model-selection.ts";
import { setModelTiers, setRouterTiers } from "../src/model-tiers.ts";
import { loadSettings } from "../src/settings.ts";

let dir: string;
let registry: ModelRegistry;
beforeEach(async ({ onTestFinished }) => {
	dir = makeTestTempDir("model-selection-", onTestFinished);
	const runtime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	registry = new ModelRegistry(runtime);
	registry.registerProvider("selection-test", {
		api: "openai-completions",
		baseUrl: "http://localhost:1",
		apiKey: "fixture-not-a-secret",
		models: ["parent", "definition", "wildcard", "typed", "explicit", "gpt-5-test", "gpt-6-test"].map((id) => ({
			id,
			name: id,
			reasoning: false,
			input: ["text"],
			contextWindow: 1000,
			maxTokens: 100,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		})),
	});
	registry.registerVirtualModel({
		provider: "router",
		id: "default",
		name: "Router default",
		route: () => {
			throw new Error("selection must not route or make a network request");
		},
	});
});
afterEach(() => {
	setAgentModels(undefined);
	setModelAliases(undefined);
	setModelScopeProvider(undefined);
	setScopeModelsEnabled(false);
	setModelTiers(undefined, undefined);
	vi.unstubAllEnvs();
});

const ref = (id: string) => `selection-test/${id}`;
function select(definitionModel?: string, paramModel?: string) {
	return selectModel({
		agentType: "Scout",
		definitionModel,
		paramModel,
		parentModel: registry.find("selection-test", "parent"),
		registry,
		cwd: dir,
	});
}

describe("selectModel", () => {
	it("does not assume a pin without an owning session", () => {
		expect(hasSessionRouterPin(undefined, "default")).toBe(false);
	});

	it("ignores invalid pin entries and respects an explicit unpin", () => {
		const manager = SessionManager.inMemory(dir);
		const sessionId = manager.getSessionId();
		manager.appendCustomEntry("router:pin", { sessionId, tier: "default", model: "fixture/chosen" });
		manager.appendCustomEntry("router:pin", { sessionId, tier: "default", model: 42 });
		expect(hasSessionRouterPin(manager, "default")).toBe(true);
		manager.appendCustomEntry("router:pin", { sessionId, tier: "default", model: null });
		expect(hasSessionRouterPin(manager, "default")).toBe(false);
	});

	it("keeps ordinary literal identity if a pin is removed before admission", async () => {
		const selection = selectModel({
			agentType: "Scout",
			paramModel: "router/default",
			parentModel: registry.find("selection-test", "parent"),
			registry,
			cwd: dir,
			hasRouterPin: () => true,
		});
		if (typeof selection === "string") throw new Error(selection);
		expect(selection).toHaveProperty("tierBinding");
		const bus = new EventEmitter();
		bus.on("router:rpc:admit", ({ requestId }: { requestId: string }) => {
			bus.emit(`router:rpc:admit:reply:${requestId}`, { success: true, data: { ok: true } });
		});
		await expect(
			admitModelSelection(selection, registry, {
				on(channel, handler) {
					bus.on(channel, handler);
					return () => {
						bus.off(channel, handler);
					};
				},
				emit: (channel, data) => {
					bus.emit(channel, data);
				},
			}),
		).resolves.toBeUndefined();
		expect(selection.model).toMatchObject({ provider: "router", id: "default" });
		expect(selection).not.toHaveProperty("tier");
	});

	it("checks injected-home scope while retaining trusted tier policy", async () => {
		vi.stubEnv("PI_CODING_AGENT_DIR", "");
		const homeDir = join(dir, "home");
		const agentDir = join(homeDir, ".pi", "agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ enabledModels: [ref("parent")] }));
		setScopeModelsEnabled(true);
		setModelTiers({ cheap: [ref("explicit")] }, undefined);
		const request = {
			homeDir,
			agentType: "Scout",
			parentModel: registry.find("selection-test", "parent"),
			registry,
			cwd: dir,
		};
		// Explicit physical choices are errors, but trusted tier choices warn and run.
		expect(selectModel({ ...request, paramModel: ref("explicit") })).toContain("Model not in scope");
		expect(selectModel({ ...request, paramModel: "@cheap" })).toMatchObject({
			requested: "@cheap",
			outcome: "resolved",
			model: { id: "explicit" },
			tierBinding: { kind: "static", tier: "cheap", members: [ref("explicit")] },
			scopeWarning: expect.stringContaining("out-of-scope"),
		});
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ enabledModels: [ref("explicit")] }));
		expect(selectModel({ ...request, paramModel: ref("explicit") })).toMatchObject({ model: { id: "explicit" } });
		expect(selectModel({ ...request, paramModel: "@cheap" })).not.toHaveProperty("scopeWarning");

		// Intersect @<tier> candidates with enabledModels: prefer first available in-scope member over earlier out-of-scope.
		setModelTiers(undefined, { routerTiers: true });
		setRouterTiers({ cheap: [{ model: ref("typed") }, { model: ref("explicit") }] });
		const intersected = selectModel({ ...request, paramModel: "@cheap" });
		expect(intersected).toMatchObject({
			requested: "@cheap",
			outcome: "resolved",
			model: { id: "explicit" },
		});
		expect(intersected).not.toHaveProperty("scopeWarning");
		// Admission preserves the in-scope choice even when the router preview points at the out-of-scope shadow.
		const admitEvents = {
			on: (_ch: string, _fn: (d: unknown) => void) => () => {},
			emit: (ch: string, data: any) => {
				if (ch === "router:rpc:admit") {
					data.reply?.(
						data.portable
							? { allowed: true, resolvedModel: ref("typed"), quotaSignal: true }
							: { allowed: true, quotaSignal: true },
					);
				}
			},
		};
		if (typeof intersected !== "string") {
			await admitModelSelection(intersected, registry, admitEvents);
			expect(intersected.model?.id).toBe("explicit");
			expect(intersected.tierScope).toBeUndefined();
		}

		// When router/<tier> itself is in enabledModels, any resolved member of @<tier> is authorized without warning.
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ enabledModels: ["router/default"] }));
		setRouterTiers({ default: [{ model: ref("typed") }] });
		const routedAuthorized = selectModel({ ...request, paramModel: "@default" });
		expect(routedAuthorized).toMatchObject({
			requested: "@default",
			outcome: "resolved",
			model: { id: "typed" },
		});
		expect(routedAuthorized).not.toHaveProperty("scopeWarning");
	});

	it("returns the original input and winning source at every precedence level", () => {
		setAgentModels({ scout: ref("typed"), "*": ref("wildcard") });
		expect(select(ref("definition"), ref("explicit"))).toMatchObject({
			requested: ref("explicit"),
			source: "param",
			model: { id: "explicit" },
			outcome: "resolved",
		});
		expect(select(ref("definition"))).toMatchObject({
			requested: ref("typed"),
			source: "agentModels:type",
			model: { id: "typed" },
		});
		setAgentModels({ "*": ref("wildcard") });
		expect(select(ref("definition"))).toMatchObject({
			requested: ref("wildcard"),
			source: "agentModels:*",
			model: { id: "wildcard" },
		});
		setAgentModels(undefined);
		expect(select(ref("definition"))).toMatchObject({
			requested: ref("definition"),
			source: "definition",
			model: { id: "definition" },
		});
		expect(select()).toMatchObject({ source: "parent", outcome: "inherited", model: { id: "parent" } });
	});

	it("retains fuzzy, alias, virtual and provider-retry behavior", () => {
		setModelAliases({ portable: [ref("explicit")] });
		expect(select(undefined, "portable")).toMatchObject({ model: { id: "explicit" } });
		expect(select(undefined, "gpt")).toMatchObject({ model: { id: "gpt-6-test" } });
		expect(select(undefined, "absent/explicit")).toMatchObject({
			model: { provider: "selection-test", id: "explicit" },
		});
		expect(select(undefined, "router/default")).toMatchObject({
			model: { api: "pi-virtual", provider: "router", id: "default" },
		});
	});

	it("treats a registered but unauthenticated pin as unavailable through the real registry", () => {
		registry.registerProvider("selection-unavailable", {
			api: "openai-completions",
			baseUrl: "http://localhost:1",
			models: [
				{
					id: "unavailable-pin",
					name: "Unavailable pin",
					reasoning: false,
					input: ["text"],
					contextWindow: 1000,
					maxTokens: 100,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
		});
		expect(registry.find("selection-unavailable", "unavailable-pin")).toBeDefined();
		expect(registry.getAvailable().some((model) => model.provider === "selection-unavailable")).toBe(false);
		expect(select("selection-unavailable/unavailable-pin")).toMatchObject({
			outcome: "fallback",
			model: { id: "parent" },
		});
		expect(select(undefined, "selection-unavailable/unavailable-pin")).toContain("Model not found");
	});

	it("uses dispatch scope for fuzzy resolution and unresolved explicit-model diagnostics", () => {
		let scopeContext: { cwd: string; homeDir?: string } | undefined;
		setModelScopeProvider((_registry, context) => {
			scopeContext = context;
			return context ? new Set([ref("parent"), ref("gpt-5-test")]) : new Set([ref("gpt-6-test")]);
		});
		const selected = select(undefined, "gpt");
		expect(selected).toMatchObject({ model: { id: "gpt-5-test" } });
		const result = select(undefined, "missing-model");
		expect(scopeContext).toEqual({ cwd: dir, homeDir: undefined });
		expect(result).toContain(`  ${ref("parent")}`);
		expect(result).not.toContain(ref("explicit"));
	});

	it("discloses an unresolved config without falling through to another config source", () => {
		setAgentModels({ scout: "does-not-exist", "*": ref("wildcard") });
		expect(select(ref("definition"))).toMatchObject({
			requested: "does-not-exist",
			source: "agentModels:type",
			outcome: "fallback",
			model: { id: "parent" },
			fallback: { input: "does-not-exist", used: "selection-test/parent" },
		});
		expect(select(undefined, "does-not-exist")).toContain('Model not found: "does-not-exist"');
	});
});

describe("effective model explanation", () => {
	it.each([
		["explicit", { scout: ref("typed"), "*": ref("wildcard") }, ref("definition"), "gpt", "param"],
		["type", { scout: ref("typed"), "*": ref("wildcard") }, ref("definition"), undefined, "agentModels:type"],
		["wildcard", { "*": ref("wildcard") }, ref("definition"), undefined, "agentModels:*"],
		["definition", {}, ref("definition"), undefined, "definition"],
		["parent", {}, undefined, undefined, "parent"],
		["missing", {}, "fixture/missing", undefined, "definition"],
		["unmapped", {}, "@missing", undefined, "definition"],
		["static", {}, "@cheap", undefined, "definition"],
		["routed", {}, "@review", undefined, "definition"],
		["alias", {}, "portable", undefined, "definition"],
		["unknown explicit", {}, undefined, "missing", "param"],
	] as const)("matches dispatch without admission: %s", (_name, overrides, definitionModel, paramModel, source) => {
		setAgentModels(overrides);
		setModelAliases({ portable: [ref("explicit")] });
		setModelTiers({ cheap: [ref("typed")], review: ["router/default"] }, undefined);
		const request = {
			agentType: "Scout",
			definitionModel,
			paramModel,
			parentModel: registry.find("selection-test", "parent"),
			registry,
			cwd: dir,
		};
		const selection = selectModel(request);
		const explanation = explainModel(request);
		expect(explanation.source).toBe(source);
		if (typeof selection === "string") {
			expect(explanation.outcome).toBe("error");
			expect(explanation.text).not.toContain("Available models:");
		} else {
			expect(explanation.outcome).toBe(selection.outcome);
			expect(explanation.selected).toBe(`${selection.model?.provider}/${selection.model?.id}`);
		}
		expect(explanation.text).toContain("Admitted physical model: unknown");
		expect(explanation.text).toContain("Answering model: unknown");
		expect(explanation.text).toContain("not a reservation");
		expect(explanation.text).not.toContain("localhost");
		if (source === "agentModels:type") expect(explanation.text).toContain(`Shadowed definition: ${ref("definition")}`);
		if (_name === "routed") {
			expect(explanation.virtual).toBe(true);
			expect(explanation.text).toContain("Exact binding: routed router/default");
		}
		if (_name === "static") expect(explanation.text).toContain(`Exact binding: static ${ref("typed")}`);
	});

	it.each(["error", "inherit"] as const)("reports configured failure policy truthfully: %s", (mode) => {
		setModelTiers({}, { onUnmapped: mode, onUnavailable: mode });
		const request = { agentType: "Scout", definitionModel: "@absent", parentModel: undefined, registry, cwd: dir };
		expect(explainModel(request).summary).toContain(mode === "error" ? "error; no dispatch" : "fallback: inherit");
		expect(explainModel(request).summary.includes("fallback: inherit")).toBe(mode === "inherit");
		expect(explainModel(request).text).toContain(`unmapped=${mode}; unavailable=${mode}`);
		expect(explainModel(request).text).toContain("Exact binding: unmapped");
		expect(explainModel(request).selected).toBeUndefined();
	});

	it("explains enterprise whole-field replacement rather than a merged personal binding", () => {
		const agentDir = join(dir, "agent");
		mkdirSync(agentDir);
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		writeFileSync(
			join(agentDir, "subagents.json"),
			JSON.stringify({
				agentModels: { scout: "@personal", "*": "@personal" },
				modelTiers: { personal: [ref("typed")] },
				modelResolution: { onUnmapped: "error", onUnavailable: "error" },
			}),
		);
		writeFileSync(
			join(agentDir, "enterprise.local.json"),
			JSON.stringify({
				version: 1,
				subagents: {
					agentModels: { "*": "@work" },
					modelTiers: { work: [ref("explicit")] },
					modelResolution: { onUnmapped: "inherit", onUnavailable: "inherit" },
				},
			}),
			{ mode: 0o600 },
		);
		const settings = loadSettings(dir);
		setAgentModels(settings.agentModels);
		setModelTiers(settings.modelTiers, settings.modelResolution);
		const request = {
			agentType: "Scout",
			definitionModel: ref("definition"),
			paramModel: "  ",
			parentModel: registry.find("selection-test", "parent"),
			registry,
			cwd: dir,
		};
		expect(selectModel(request)).toMatchObject({ source: "agentModels:*", model: { id: "explicit" } });
		const explanation = explainModel(request);
		expect(explanation).toMatchObject({ source: "agentModels:*", selected: ref("explicit"), outcome: "resolved" });
		expect(explanation.text).toContain(`Shadowed definition: ${ref("definition")}`);
		expect(explanation.text).not.toContain("personal");
		expect(explanation.text).toContain("unmapped=inherit; unavailable=inherit");
	});

	it("never discloses raw errors, unsafe requests, overlays or object parameters", () => {
		const request = {
			agentType: "Scout",
			paramModel: "!credential-command https://private.invalid",
			parentModel: undefined,
			registry,
			cwd: dir,
		};
		const explanation = explainModel(request);
		expect(explanation.text).toContain("[redacted]");
		expect(explanation.text).not.toMatch(/credential-command|private.invalid|Available models|fixture-not-a-secret/);
		expect(explainModel({ ...request, paramModel: registry.find("selection-test", "explicit") }).selected).toBe(
			ref("explicit"),
		);
		expect(explainModel({ ...request, paramModel: undefined }).text).toContain("Selected: unknown");
	});

	it("uses only registered metadata for startup diagnostics, not credential or quota availability", () => {
		setModelTiers({ cheap: [ref("typed")] }, { onUnavailable: "error", onUnmapped: "error" });
		const getAvailable = vi.spyOn(registry, "getAvailable").mockImplementation(() => {
			throw new Error("must not inspect credentials");
		});
		const request = { agentType: "Scout", definitionModel: "@cheap", parentModel: undefined, registry, cwd: dir };
		expect(modelConfigurationWarnings([request])).toEqual([]);
		expect(modelConfigurationWarnings([{ ...request, definitionModel: "@missing" }])).toEqual([
			expect.stringContaining("error; no dispatch"),
		]);
		expect(getAvailable).not.toHaveBeenCalled();
	});

	it("distinguishes a signed-out automatic tier from a configuration typo at startup", () => {
		setModelTiers(undefined, { routerTiers: true, onUnavailable: "error", onUnmapped: "error" });
		setRouterTiers({ cheap: [] });
		const request = { agentType: "Scout", definitionModel: "@cheap", parentModel: undefined, registry, cwd: dir };
		expect(modelConfigurationWarnings([request])).toEqual([]);
		// Admission still needs to check an owning-session pin even when discovery found no members.
		expect(selectModel(request)).toMatchObject({ model: undefined, tierBinding: { tier: "cheap", members: [] } });
		expect(modelConfigurationWarnings([{ ...request, definitionModel: "@typo" }])).toEqual([
			expect.stringContaining("@typo"),
		]);
		setRouterTiers({ cheap: [{ model: ref("typed") }] });
		expect(selectModel(request)).toMatchObject({ model: { id: "typed" } });
	});

	it("does not poison live scope availability with the registration-only snapshot", () => {
		vi.stubEnv("PI_CODING_AGENT_DIR", "");
		const homeDir = join(dir, "home");
		mkdirSync(join(homeDir, ".pi", "agent"), { recursive: true });
		registry.registerProvider("registered-only", {
			api: "openai-completions",
			baseUrl: "http://localhost:1",
			models: [
				{
					id: "unavailable",
					name: "Unavailable",
					reasoning: false,
					input: ["text"],
					contextWindow: 1000,
					maxTokens: 100,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
			],
		});
		writeFileSync(
			join(homeDir, ".pi", "agent", "settings.json"),
			JSON.stringify({ enabledModels: ["registered-only/unavailable"] }),
		);
		setScopeModelsEnabled(true);
		const request = {
			homeDir,
			agentType: "Scout",
			definitionModel: ref("typed"),
			parentModel: undefined,
			registry,
			cwd: dir,
		};
		expect(modelConfigurationWarnings([request])).toEqual([]);
		// Normal scope resolution matches no available models and remains a no-op.
		expect(selectModel({ ...request, paramModel: ref("explicit") })).toMatchObject({
			model: { id: "explicit" },
			outcome: "resolved",
		});
		expect(explainModel({ ...request, paramModel: ref("explicit") }).outcome).toBe("resolved");
	});

	it("keeps scope refusals private and trusted scope warnings visible", () => {
		vi.stubEnv("PI_CODING_AGENT_DIR", "");
		const homeDir = join(dir, "home");
		mkdirSync(join(homeDir, ".pi", "agent"), { recursive: true });
		writeFileSync(join(homeDir, ".pi", "agent", "settings.json"), JSON.stringify({ enabledModels: [ref("parent")] }));
		setScopeModelsEnabled(true);
		const request = { homeDir, agentType: "Scout", parentModel: undefined, registry, cwd: dir };
		expect(explainModel({ ...request, definitionModel: ref("typed") }).text).toContain("Scope warning:");
		expect(explainModel({ ...request, paramModel: ref("typed") }).outcome).toBe("error");
	});
});

describe("admitModelSelection", () => {
	const events = { on: (_channel: string, _handler: (data: unknown) => void) => () => {}, emit: () => {} };
	const bound = (members: string[]): ModelSelection => ({
		source: "param",
		model: undefined,
		outcome: "resolved",
		tierBinding: { kind: "static", tier: "cheap", members },
	});

	it("makes no admission for a selection without a prepared binding", async () => {
		const selection: ModelSelection = {
			source: "param",
			model: registry.find("selection-test", "parent"),
			outcome: "resolved",
		};
		expect(await admitModelSelection(selection, registry, events)).toBeUndefined();
		expect(selection.tierAdmitted).toBeUndefined();
	});

	it("returns the recorded block when an already-admitted selection was exhausted", async () => {
		const block = { model: "@cheap", wait: false };
		const selection: ModelSelection = {
			...bound([ref("explicit")]),
			tierAdmitted: true,
			tier: { kind: "exhausted", tier: "cheap", block, skipped: [] },
		};
		expect(await admitModelSelection(selection, registry, events)).toBe(block);
	});

	it("names the tier in the fallback when the selection carries no requested text", async () => {
		const parent = registry.find("selection-test", "parent");
		const selection = { ...bound(["ghost/absent"]), tierParent: parent };
		expect(await admitModelSelection(selection, registry, events)).toBeUndefined();
		expect(selection).toMatchObject({
			outcome: "fallback",
			model: parent,
			fallback: { input: "@cheap", used: ref("parent") },
		});
		expect(selection.tierBinding).toBeUndefined();
	});

	it("refuses to inherit when the policy says an unavailable tier is an error", async () => {
		setModelTiers({}, { onUnavailable: "error" });
		await expect(admitModelSelection(bound(["ghost/absent"]), registry, events)).rejects.toThrow(
			"Model tier @cheap is unavailable.",
		);
	});
});

describe("describeSelection", () => {
	it("labels an admitted model the registry does not know from its provider and id alone", () => {
		const selection: ModelSelection = {
			source: "param",
			model: registry.find("router", "default"),
			outcome: "resolved",
			tier: {
				kind: "routed",
				tier: "cheap",
				model: registry.find("router", "default")!,
				profile: "router/default",
				admitted: "ghost/absent",
			},
		};
		expect(describeSelection(selection, registry)).toMatchObject({ modelId: "ghost/absent" });
	});
});

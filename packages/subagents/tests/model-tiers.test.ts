/** Tier matching uses Pi's real credential-aware registry, never fuzzy registry doubles. */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeEvicted } from "../src/agent-manager.ts";
import { DEFAULT_AGENTS } from "../src/default-agents.ts";
import { setAgentModels, setModelAliases, setModelScopeProvider } from "../src/model-resolver.ts";
import { setScopeModelsEnabled } from "../src/model-scope.ts";
import { admitModelSelection, describeSelection, modelSelectionNote, selectModel } from "../src/model-selection.ts";
import {
	configuredTierNames,
	isTierDisclosure,
	orderTierRefs,
	parseTierBinding,
	resolveTier,
	setModelTiers,
	setRouterTiers,
	tierBinding,
	tierDisclosure,
	tierNote,
	tierThinking,
} from "../src/model-tiers.ts";
import { appendModelTierEntry } from "../src/output-file.ts";
import { loadSettings } from "../src/settings.ts";
import { AgentResultView } from "../src/ui/agent-row.ts";
import type { AgentDetails } from "../src/ui/agent-widget.ts";
import { fallbackFlag, fallbackFlagText } from "../src/ui/fallback-flag.ts";
import { appendJournal, readJournal, type WorkflowJournalEntry } from "../src/workflow/journal.ts";
import { runWorkflow } from "../src/workflow/runtime.ts";

let dir: string;
let registry: ModelRegistry;
const ref = (id: string) => `tier-test/${id}`;
const costs = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
beforeEach(async ({ onTestFinished }) => {
	dir = makeTestTempDir("model-tiers-", onTestFinished);
	const runtime = await ModelRuntime.create({
		authPath: join(dir, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	registry = new ModelRegistry(runtime);
	registry.registerProvider("tier-test", {
		api: "openai-completions",
		baseUrl: "http://localhost:1",
		apiKey: "fixture-not-a-secret",
		models: ["parent", "a", "b", "gpt-6-luna", "gpt-7-luna", "tier-unique-pin", "revision@20240620"].map((id) => ({
			id,
			name: id,
			reasoning: false,
			input: ["text"],
			contextWindow: 1000,
			maxTokens: 100,
			cost: costs,
		})),
	});
	registry.registerProvider("no-tier-credentials", {
		api: "openai-completions",
		baseUrl: "http://localhost:1",
		models: [
			{ id: "a", name: "a", reasoning: false, input: ["text"], contextWindow: 1000, maxTokens: 100, cost: costs },
		],
	});
});
afterEach(() => {
	setModelTiers(undefined, undefined);
	setAgentModels(undefined);
	setModelAliases(undefined);
	setModelScopeProvider(undefined);
	setScopeModelsEnabled(false);
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

function select(model: string) {
	return selectModel({
		agentType: "Scout",
		paramModel: model,
		parentModel: registry.find("tier-test", "parent"),
		registry,
		cwd: dir,
	});
}
const open = async () => ({ quotaSignal: false });

describe("exact model tiers", () => {
	it("takes fresh physical tiers only when enabled and keeps explicit bindings authoritative", async () => {
		const tiers = {
			cheap: [{ model: ref("b") }],
			deep: [{ model: ref("a") }, { model: ref("b"), thinking: "xhigh" }],
			default: [{ model: ref("b"), thinking: "medium" }],
			empty: [],
			mixed: [null],
			virtual: [{ model: "router/loop" }],
			invalid: "string",
		};
		setRouterTiers(tiers);
		expect(configuredTierNames()).toEqual([]);
		setModelTiers({ cheap: [ref("a")] }, { routerTiers: true });
		setRouterTiers(null);
		setRouterTiers("bad");
		setRouterTiers(tiers);
		expect(configuredTierNames()).toEqual(["cheap", "deep", "default", "empty"]);
		expect(select("@cheap")).toMatchObject({ model: { id: "a" } });
		expect(select("@deep")).toMatchObject({ model: { id: "a" } });
		const choice = await resolveTier("deep", {
			registry,
			admit: async (model) => (model === ref("a") ? { quotaSignal: true, block: { model } } : open()),
		});
		if (choice.kind !== "static") throw Error("expected physical choice");
		expect(choice.member).toBe(ref("b"));
		expect(tierThinking(tierBinding("deep"), choice.model)).toBe("xhigh");
		expect(tierThinking(tierBinding("default"), choice.model)).toBe("medium");
		expect(tierThinking(tierBinding("cheap"), choice.model)).toBeUndefined();
		expect(tierThinking(undefined, choice.model)).toBeUndefined();
		setRouterTiers({ deep: [] });
		expect(configuredTierNames()).toEqual(["cheap", "deep"]);
		setRouterTiers(tiers);
		setModelTiers({}, {});
		expect(configuredTierNames()).toEqual([]);
	});

	it("respects a fresh portable decision, refusal or missing member without crossing tiers", async () => {
		setModelTiers(undefined, { routerTiers: true });
		setRouterTiers({ cheap: [{ model: ref("a") }, { model: ref("b") }] });
		const admit = vi.fn(async () => ({ quotaSignal: true, resolvedModel: ref("b") }));
		expect(await resolveTier("cheap", { registry, admit })).toMatchObject({ kind: "static", member: ref("b") });
		expect(admit).toHaveBeenCalledExactlyOnceWith("router/cheap", true);
		for (const resolvedModel of [ref("parent"), undefined]) {
			expect(
				await resolveTier("cheap", { registry, admit: async () => ({ quotaSignal: true, resolvedModel }) }),
			).toMatchObject({ kind: "unavailable" });
		}
		const block = { model: "router/cheap", resetAt: 1234 };
		expect(await resolveTier("cheap", { registry, admit: async () => ({ quotaSignal: true, block }) })).toEqual({
			kind: "exhausted",
			tier: "cheap",
			block,
			skipped: [],
		});
	});

	it("binds built-in Explore to cheap and never overrides an explicit unavailable binding with the enterprise alias", () => {
		const request = {
			agentType: "Explore",
			definitionModel: DEFAULT_AGENTS.get("Explore")?.model,
			parentModel: registry.find("tier-test", "parent"),
			registry,
			cwd: dir,
		};
		expect(request.definitionModel).toBe("@cheap");
		setModelAliases({ "claude-haiku-4-5": [ref("b")] });
		setModelTiers({}, { onUnmapped: "error", onUnavailable: "error" });
		expect(selectModel(request)).toMatchObject({
			requested: "@cheap",
			tierBinding: { kind: "static", tier: "cheap", members: [ref("b")] },
		});
		setModelTiers({ cheap: ["no-tier-credentials/a"] }, { onUnavailable: "error" });
		expect(selectModel(request)).toBe("Model tier @cheap is unavailable.");
	});
	it("keeps a user-pinned legacy Explore definition exact without local aliases", async () => {
		registry.registerProvider("anthropic", {
			api: "anthropic-messages",
			baseUrl: "http://localhost:1",
			apiKey: "fixture-not-a-secret",
			models: ["claude-haiku-4-5", "claude-haiku-5-5"].map((id) => ({
				id,
				name: id,
				reasoning: false,
				input: ["text"],
				contextWindow: 1000,
				maxTokens: 100,
				cost: costs,
			})),
		});
		const request = {
			agentType: "Explore",
			definitionModel: "claude-haiku-4-5",
			parentModel: registry.find("tier-test", "parent"),
			registry,
			cwd: dir,
		};
		setModelTiers({}, { onUnavailable: "error" });
		expect(selectModel(request)).toMatchObject({
			source: "definition",
			outcome: "resolved",
			model: { provider: "anthropic", id: "claude-haiku-4-5" },
		});
		setModelAliases({ "claude-haiku-4-5": [ref("b")] });
		expect(selectModel(request)).toMatchObject({ tierBinding: { kind: "static", members: [ref("b")] } });
		setModelAliases(undefined);
		for (const definitionModel of ["claude-haiku-4.5", "constructor", "toString", "__proto__"]) {
			expect(selectModel({ ...request, definitionModel })).toContain("Model not found");
		}
	});
	it("reports a newer Haiku sibling as unavailable instead of silently upgrading Explore", () => {
		registry.registerProvider("anthropic", {
			api: "anthropic-messages",
			baseUrl: "http://localhost:1",
			apiKey: "fixture-not-a-secret",
			models: ["claude-haiku-5-5"].map((id) => ({
				id,
				name: id,
				reasoning: false,
				input: ["text"],
				contextWindow: 1000,
				maxTokens: 100,
				cost: costs,
			})),
		});
		const request = {
			agentType: "Explore",
			definitionModel: "claude-haiku-4-5",
			parentModel: registry.find("tier-test", "parent"),
			registry,
			cwd: dir,
		};
		setModelTiers({}, { onUnavailable: "inherit" });
		const inherited = selectModel(request);
		expect(inherited).toMatchObject({
			outcome: "fallback",
			model: { id: "parent" },
			tier: {
				kind: "unavailable",
				tier: "claude-haiku-4-5",
				tried: ["anthropic/claude-haiku-4-5"],
			},
		});
		if (typeof inherited === "string") throw new Error(inherited);
		expect(modelSelectionNote({ modelTier: inherited.tier, modelFallback: inherited.fallback })).toContain(
			"@claude-haiku-4-5 is unavailable",
		);
		expect(fallbackFlagText(1, { modelTier: inherited.tier })).toBe("[@claude-haiku-4-5 unavailable]");
		setModelTiers({}, { onUnavailable: "error" });
		expect(selectModel(request)).toBe("Model tier @claude-haiku-4-5 is unavailable.");
	});

	it.each(["cheap", "frontier"])(
		"selects the first credentialed static %s member and lists skips without a router",
		async (tier) => {
			setModelTiers({ [tier]: ["no-tier-credentials/a", ref("b")] }, {});
			const outcome = await resolveTier(tier, { registry, admit: open });
			expect(outcome).toMatchObject({
				kind: "static",
				tier,
				member: ref("b"),
				model: { id: "b" },
				skipped: [{ ref: "no-tier-credentials/a", why: "no-credentials" }],
				quotaSignal: false,
			});
		},
	);

	it("retains quota refusal reasons while admitting the next static member", async () => {
		setModelTiers({ cheap: [ref("a"), ref("b")] }, {});
		const admit = vi.fn(async (model: string) =>
			model === ref("a") ? { quotaSignal: true, block: { model, resetAt: 1234 } } : { quotaSignal: true },
		);
		expect(await resolveTier("cheap", { registry, admit })).toMatchObject({
			kind: "static",
			member: ref("b"),
			skipped: [{ ref: ref("a"), why: "quota" }],
			quotaSignal: true,
		});
		expect(admit.mock.calls.map(([model]) => model)).toEqual([ref("a"), ref("b")]);
	});

	it("returns exhausted rather than inheriting when all static members refuse", async () => {
		setModelTiers({ cheap: [ref("a"), ref("b")], default: [ref("parent")] }, {});
		const admit = vi.fn(async (model: string) => ({ quotaSignal: true, block: { model, resetAt: 1234, wait: false } }));
		expect(await resolveTier("cheap", { registry, admit })).toMatchObject({
			kind: "exhausted",
			tier: "cheap",
			block: { wait: false },
			skipped: [{ why: "quota" }, { why: "quota" }],
		});
		expect(admit.mock.calls.map(([model]) => model)).toEqual([ref("a"), ref("b")]);
	});

	it("accepts exact revision-qualified model ids without treating @ as tier nesting", async () => {
		const member = ref("revision@20240620");
		setModelTiers({ cheap: [member] }, {});
		expect(await resolveTier("cheap", { registry, admit: open })).toMatchObject({
			kind: "static",
			member,
			model: { id: "revision@20240620" },
		});
		setModelAliases({ enterprise: [member] });
		expect(select("enterprise")).toMatchObject({ model: { id: "revision@20240620" }, tierBinding: { kind: "static" } });
		expect(
			selectModel({
				agentType: "Scout",
				definitionModel: member,
				parentModel: registry.find("tier-test", "parent"),
				registry,
				cwd: dir,
			}),
		).toMatchObject({ outcome: "resolved", model: { id: "revision@20240620" } });
		expect(parseTierBinding("cheap", ["@other"])).toBeUndefined();
	});

	it("keeps fuzzy matching exclusive to explicit non-tier tool inputs", () => {
		expect(select("gpt")).toMatchObject({ model: { id: "gpt-7-luna" }, source: "param" });
		const request = { agentType: "Scout", parentModel: registry.find("tier-test", "parent"), registry, cwd: dir };
		expect(selectModel({ ...request, definitionModel: "gpt" })).toMatchObject({
			outcome: "fallback",
			model: { id: "parent" },
		});
		setAgentModels({ Scout: "missing-provider/gpt-6-luna" });
		expect(selectModel(request)).toMatchObject({ outcome: "fallback", model: { id: "parent" } });
		setModelTiers(undefined, { onUnavailable: "error" });
		expect(selectModel(request)).toContain("Model not found");
	});

	it("does not fuzzy match a missing entry or borrow a sibling/provider", async () => {
		setModelTiers({ cheap: ["missing/gpt-6-luna"] }, {});
		expect(await resolveTier("cheap", { registry, admit: open })).toEqual({
			kind: "unavailable",
			tier: "cheap",
			tried: ["missing/gpt-6-luna"],
		});
		setModelTiers({ cheap: [ref("gpt-6")] }, {});
		expect(await resolveTier("cheap", { registry, admit: open })).toMatchObject({ kind: "unavailable" });
		expect(registry.getAvailable().some((model) => model.id === "tier-unique-pin")).toBe(true);
		setModelTiers({ cheap: ["missing-provider/tier-unique"] }, {});
		expect(await resolveTier("cheap", { registry, admit: open })).toMatchObject({ kind: "unavailable" });
	});

	it("selects and admits an exact Google tier member and agent override", async () => {
		registry.registerProvider("google", {
			api: "google-generative-ai",
			baseUrl: "http://localhost:1",
			apiKey: "fixture-not-a-secret",
			models: ["gemini-3.8-flash", "gemini-4-carbon"].map((id) => ({
				id,
				name: id,
				reasoning: false,
				input: ["text"],
				contextWindow: 1000,
				maxTokens: 100,
				cost: costs,
			})),
		});
		const pinned = "google/gemini-3.8-flash";
		const model = { provider: "google", id: "gemini-3.8-flash" };
		setModelTiers({ cheap: [pinned] }, { onUnavailable: "error" });
		expect(select("@cheap")).toMatchObject({ requested: "@cheap", model });
		expect(await resolveTier("cheap", { registry, admit: open })).toMatchObject({ model });
		setAgentModels({ Scout: pinned });
		expect(
			selectModel({ agentType: "Scout", parentModel: registry.find("tier-test", "parent"), registry, cwd: dir }),
		).toMatchObject({
			model,
			source: "agentModels:type",
		});
	});

	it("ignores enabledModels and newer siblings even for an explicit tier", async () => {
		setModelTiers({ cheap: [ref("gpt-6-luna")] }, {});
		const before = await resolveTier("cheap", { registry, admit: open });
		registry.registerProvider("tier-test", {
			api: "openai-completions",
			baseUrl: "http://localhost:1",
			apiKey: "fixture-not-a-secret",
			models: ["parent", "gpt-6-luna", "gpt-7-luna", "gpt-8-luna"].map((id) => ({
				id,
				name: id,
				reasoning: false,
				input: ["text"],
				contextWindow: 1000,
				maxTokens: 100,
				cost: costs,
			})),
		});
		expect(registry.find("tier-test", "gpt-8-luna")).toBeDefined();
		setModelScopeProvider(() => new Set([ref("gpt-7-luna")]));
		mkdirSync(join(dir, ".pi"));
		writeFileSync(join(dir, ".pi", "settings.json"), JSON.stringify({ enabledModels: [ref("parent")] }));
		setScopeModelsEnabled(true);
		expect(await resolveTier("cheap", { registry, admit: open })).toEqual(before);
		expect(select("@cheap")).toMatchObject({ requested: "@cheap", model: { id: "gpt-6-luna" } });
	});

	it.each(["inherit", "error"] as const)(
		"honors unavailable policy after a registry change between preflight and admission (%s)",
		async (mode) => {
			setModelTiers({ cheap: [ref("b")] }, { onUnavailable: mode });
			const selection = select("@cheap");
			if (typeof selection === "string") throw new Error(selection);
			registry.unregisterProvider("tier-test");
			const events = { on: (_channel: string, _handler: (data: unknown) => void) => () => {}, emit: () => {} };
			const admission = admitModelSelection(selection, registry, events);
			if (mode === "error") await expect(admission).rejects.toThrow("Model tier @cheap is unavailable.");
			else {
				await admission;
				expect(selection).toMatchObject({
					outcome: "fallback",
					model: { id: "parent" },
					tier: { kind: "unavailable" },
				});
				expect(selection.tierBinding).toBeUndefined();
				expect(selection.tierParent).toBeUndefined();
			}
		},
	);

	it.each(["inherit", "error"] as const)("reports an absent router with policy %s", (mode) => {
		setModelTiers({ cheap: ["router/cheap"] }, { onUnavailable: mode });
		const selection = select("@cheap");
		if (mode === "error") expect(selection).toBe("Model tier @cheap is unavailable.");
		else {
			expect(selection).toMatchObject({ model: { id: "parent" }, tier: { kind: "unavailable", tier: "cheap" } });
			if (typeof selection !== "string")
				expect(modelSelectionNote({ modelTier: selection.tier })).toContain("unavailable");
		}
	});

	it.each(["inherit", "error"] as const)("reports an unmapped tier with policy %s", (mode) => {
		setModelTiers({}, { onUnmapped: mode });
		const selection = select("@cheap");
		if (mode === "error") expect(selection).toBe("Model tier @cheap is unmapped.");
		else expect(selection).toMatchObject({ model: { id: "parent" }, tier: { kind: "unmapped", tier: "cheap" } });
	});

	it("keeps legacy modelAliases as exact static tiers", async () => {
		setModelAliases({ "claude-haiku-4-5": ["no-tier-credentials/a", ref("b")] });
		const selection = select("claude-haiku-4-5");
		expect(typeof selection).not.toBe("string");
		if (typeof selection === "string") throw new Error(selection);
		const events = { on: (_channel: string, _handler: (data: unknown) => void) => () => {}, emit: () => {} };
		await admitModelSelection(selection, registry, events);
		expect(selection.tier).toMatchObject({ kind: "static", member: ref("b"), skipped: [{ why: "no-credentials" }] });
	});

	it("labels the admitted physical model without replacing the router virtual model", async () => {
		registry.registerVirtualModel({
			provider: "router",
			id: "cheap",
			name: "cheap",
			route: () => {
				throw new Error("not dispatched");
			},
		});
		setModelTiers({ cheap: ["router/cheap"] }, {});
		const outcome = await resolveTier("cheap", {
			registry,
			admit: async () => ({ quotaSignal: true, resolvedModel: ref("b") }),
		});
		expect(outcome).toMatchObject({
			kind: "routed",
			profile: "router/cheap",
			admitted: ref("b"),
			model: { api: "pi-virtual", id: "cheap" },
		});
		expect(
			describeSelection(
				{
					model: outcome.kind === "routed" ? outcome.model : undefined,
					tier: outcome,
					source: "param",
					outcome: "resolved",
				},
				registry,
			),
		).toEqual({ modelName: "b", modelId: ref("b") });
	});
});

describe("tier resolution edge cases", () => {
	it("reports a routed profile that is not a virtual model, or not registered, as unavailable", async () => {
		registry.registerProvider("router", {
			api: "openai-completions",
			baseUrl: "http://localhost:1",
			apiKey: "fixture-not-a-secret",
			models: [
				{
					id: "plain",
					name: "plain",
					reasoning: false,
					input: ["text"],
					contextWindow: 1000,
					maxTokens: 100,
					cost: costs,
				},
			],
		});
		const admit = vi.fn(open);
		for (const profile of ["router/plain", "router/missing"]) {
			setModelTiers({ cheap: [profile] }, {});
			expect(await resolveTier("cheap", { registry, admit }), profile).toEqual({
				kind: "unavailable",
				tier: "cheap",
				tried: [profile],
			});
		}
		expect(admit).not.toHaveBeenCalled();
	});

	it("leaves the reset unknown when no refusing member reports one", async () => {
		setModelTiers({ cheap: [ref("a"), ref("b")] }, {});
		const admit = async (model: string) => ({ quotaSignal: true, block: { model } });
		expect(await resolveTier("cheap", { registry, admit })).toMatchObject({
			kind: "exhausted",
			block: { model: "@cheap", wait: true, resetAt: undefined },
		});
	});

	it("takes the earliest reset among the refusals that report one", async () => {
		setModelTiers({ cheap: [ref("a"), ref("b")] }, {});
		const admit = async (model: string) => ({
			quotaSignal: true,
			block: model === ref("a") ? { model } : { model, resetAt: 99 },
		});
		expect(await resolveTier("cheap", { registry, admit })).toMatchObject({
			kind: "exhausted",
			block: { resetAt: 99 },
		});
	});
});

describe("isTierDisclosure", () => {
	const model = { provider: "tier-test", id: "b", name: "b", api: "openai-completions" };
	const routed = { kind: "routed", tier: "cheap", model, profile: "router/cheap" };

	it.each([[null], [undefined], ["text"], [5]])("rejects the non-object %j", (raw) => {
		expect(isTierDisclosure(raw)).toBe(false);
	});

	it("requires a string tier", () => {
		expect(isTierDisclosure({ kind: "unmapped", tier: 7 })).toBe(false);
		expect(isTierDisclosure({ kind: "unmapped" })).toBe(false);
	});

	it("validates an answered label and routed provenance", () => {
		expect(isTierDisclosure(routed)).toBe(true);
		expect(isTierDisclosure({ ...routed, admitted: "tier-test/b", answered: "tier-test/b" })).toBe(true);
		expect(isTierDisclosure({ ...routed, answered: 5 })).toBe(false);
		expect(isTierDisclosure({ ...routed, admitted: 5 })).toBe(false);
		expect(isTierDisclosure({ ...routed, profile: "tier-test/b" })).toBe(false);
		expect(isTierDisclosure({ ...routed, profile: 5 })).toBe(false);
	});
});

describe("tierNote for a routed tier", () => {
	const model = { provider: "tier-test", id: "b", name: "b", api: "openai-completions" } as never;
	const base = { kind: "routed", tier: "cheap", model, profile: "router/cheap" } as const;

	it("names the profile, the admitted model and a mid-tier switch", () => {
		expect(tierNote(base)).toBe("Model: @cheap -> router/cheap via router/cheap");
		expect(tierNote({ ...base, admitted: "p/a" })).toBe("Model: @cheap -> p/a via router/cheap");
		expect(tierNote({ ...base, admitted: "p/a", answered: "p/a" })).toBe("Model: @cheap -> p/a via router/cheap");
		expect(tierNote({ ...base, admitted: "p/a", answered: "p/b" })).toBe(
			"Model: @cheap -> p/b via router/cheap (switched from p/a within tier)",
		);
		expect(tierNote({ ...base, answered: "p/b" })).toBe("Model: @cheap -> p/b via router/cheap");
	});
});

describe("durable tier disclosure", () => {
	it.each(["unmapped", "unavailable"] as const)(
		"names %s tier inheritance in the collapsed leading flag",
		async (kind) => {
			setModelTiers(kind === "unavailable" ? { cheap: ["absent/model"] } : {}, {});
			const modelTier = await resolveTier("cheap", { registry, admit: open });
			expect(fallbackFlag({ fg: (_color, text) => text }, { modelTier })).toBe(`[@cheap ${kind}]`);
		},
	);
	it("retains outcomes and notes through journal replay and replay-of-replay", async () => {
		setModelTiers({ cheap: [ref("b")] }, {});
		const modelTier = tierDisclosure(await resolveTier("cheap", { registry, admit: open }));
		const modelNote = modelSelectionNote({ modelTier });
		const entries: WorkflowJournalEntry[] = [];
		const host = {
			spawnAgent: vi.fn(async () => ({ ok: true, text: `${modelNote}\n\nanswer`, modelNote, modelTier })),
			abortAgent: () => {},
		};
		const script =
			'export const meta = { name: "tiers", description: "Tier replay" }; return await agent("answer", { model: "@cheap" });';
		const first = await runWorkflow({ script, host, journal: { entries: [], append: (entry) => entries.push(entry) } });
		expect(first.status).toBe("completed");
		expect(entries[0]?.modelTier).toEqual(modelTier);
		const path = join(dir, "tiers.jsonl");
		for (const entry of entries) appendJournal(path, entry);
		expect(readJournal(path)[0]?.modelTier).toEqual(modelTier);
		const rewritten: WorkflowJournalEntry[] = [];
		const second = await runWorkflow({
			script,
			host,
			journal: { entries: readJournal(path), append: (entry) => rewritten.push(entry) },
		});
		expect(second.replayedCount).toBe(1);
		expect(second.progress).toContainEqual(
			expect.objectContaining({ type: "workflow_agent", cached: true, modelTier, modelNote }),
		);
		expect(rewritten[0]).toMatchObject({ modelTier: JSON.parse(JSON.stringify(modelTier)), modelNote });
		const third = await runWorkflow({ script, host, journal: { entries: rewritten } });
		expect(third.replayedCount).toBe(1);
		expect(third.value).toContain(modelNote);
		expect(host.spawnAgent).toHaveBeenCalledTimes(1);
	});

	it("never persists credential-bearing model headers or provider URLs", async () => {
		setModelTiers({ cheap: [ref("b")] }, {});
		const outcome = await resolveTier("cheap", { registry, admit: open });
		if (outcome.kind !== "static") throw new Error("Expected static tier");
		outcome.model.headers = { Authorization: "fixture-private-header" };
		outcome.model.baseUrl = "https://fixture-private-endpoint";
		const transcript = join(dir, "safe.output");
		const journal = join(dir, "safe.jsonl");
		appendModelTierEntry(transcript, "agent", outcome);
		appendJournal(journal, { index: 0, key: "safe", ok: true, modelTier: outcome });
		for (const path of [transcript, journal]) {
			const text = readFileSync(path, "utf-8");
			expect(text).not.toContain("fixture-private");
			expect(text).not.toContain("headers");
			expect(text).not.toContain("baseUrl");
			expect(text).toContain(ref("b"));
		}
	});

	it("rejects corrupt tier provenance in journals without dropping valid earlier entries", () => {
		const path = join(dir, "bad-tier.jsonl");
		appendJournal(path, { index: 0, key: "valid", ok: true, modelTier: { kind: "unmapped", tier: "cheap" } });
		writeFileSync(
			path,
			`${JSON.stringify({ index: 1, key: "bad", ok: true, modelTier: { kind: "invented", tier: "cheap" } })}\n`,
			{ flag: "a" },
		);
		writeFileSync(
			path,
			`${JSON.stringify({ index: 2, key: "missing-identity", ok: true, modelTier: { kind: "static", tier: "cheap", model: { provider: "tier-test", id: "b" }, member: ref("b"), skipped: [], quotaSignal: false } })}\n`,
			{ flag: "a" },
		);
		expect(readJournal(path).map((entry) => entry.key)).toEqual(["valid"]);
	});

	it("keeps tier provenance in evicted-id text and transcript JSONL", async () => {
		setModelTiers({ cheap: [ref("b")] }, {});
		const modelTier = tierDisclosure(await resolveTier("cheap", { registry, admit: open }));
		expect(
			describeEvicted({
				id: "evicted",
				type: "Scout",
				description: "test",
				status: "completed",
				evictedAfterMin: 10,
				modelTier,
			}),
		).toContain(`Model: @cheap -> ${ref("b")}`);
		const path = join(dir, "transcript.output");
		appendModelTierEntry(path, "agent", modelTier);
		const entry = JSON.parse(readFileSync(path, "utf-8"));
		expect(entry).toMatchObject({
			type: "model-tier",
			modelTier: JSON.parse(JSON.stringify(modelTier)),
			note: modelSelectionNote({ modelTier }),
		});
	});

	it.each([0, 1, 2, 4, 8, 12, 14, 15, 40, 80])(
		"shows a healthy tier flag whole or not at all at width %i",
		async (width) => {
			setModelTiers({ cheap: [ref("b")] }, {});
			const modelTier = tierDisclosure(await resolveTier("cheap", { registry, admit: open }));
			const details: AgentDetails = {
				displayName: "Scout",
				description: "a".repeat(200),
				subagentType: "Scout",
				toolUses: 0,
				tokens: "",
				durationMs: 0,
				status: "completed",
				modelTier,
				modelNote: modelSelectionNote({ modelTier }),
			};
			const view = new AgentResultView(
				details,
				"answer",
				false,
				{ getRecord: () => undefined, getActivity: () => undefined, showCost: () => false },
				{ fg: (_color, text) => text, bold: (text) => text },
			);
			const [line] = view.render(width);
			expect(visibleWidth(line!)).toBeLessThanOrEqual(width);
			// "✓ [@cheap] done" takes 15 columns. Below that the flag is dropped, so the verdict stays
			// whole, and it is never shortened to the `[fb]` or `!` of a fallback, which this route is not.
			if (width >= 15) expect(line).toMatch(/^✓ \[@cheap\] done/);
			else expect(line).not.toMatch(/\[@|\[fb\]|!/);
			if (width >= 6 && width < 15) expect(line).toMatch(/^✓ done/);
			if (width === 0) expect(line).toBe("");
		},
	);
});

describe("tier configuration boundary", () => {
	it("fuzzes every ASCII separator without case folding or whitespace normalization", () => {
		for (let code = 0; code < 128; code++) {
			const character = String.fromCharCode(code);
			const binding = parseTierBinding(`a${character}b`, [ref("a")]);
			expect(binding !== undefined, `ASCII ${code}`).toBe(/^[a-z0-9._-]$/.test(character));
		}
	});
	it.each(["", " ", "@", "@cheap", "Cheap", "a b", "../cheap", "a/b", "a\n", "💥", "a@b", "a:b"])(
		"rejects odd tier key %j",
		(tier) => {
			expect(parseTierBinding(tier, [ref("a")])).toBeUndefined();
		},
	);

	it.each([
		["@other"],
		["router/cheap", ref("a")],
		["router/a", "router/b"],
		["a"],
		[],
		["a/"],
		["/b"],
		[" a/b"],
		["a/b "],
		[123],
	])("rejects malformed or nested binding %j", (...members) => {
		expect(parseTierBinding("cheap", members)).toBeUndefined();
	});

	it("is case sensitive and treats @ alone as a visible unmapped request", () => {
		setModelTiers({ cheap: [ref("a")] }, {});
		for (const input of ["@Cheap", "@", "@ cheap", "@cheap "]) {
			const selection = select(input);
			// Surrounding whitespace is trimmed; whitespace inside a tier is not.
			expect(selection).toMatchObject(
				input === "@cheap " ? { tierBinding: { tier: "cheap" } } : { tier: { kind: "unmapped" } },
			);
		}
		expect(select("   ")).toMatchObject({ source: "parent", outcome: "inherited" });
	});

	it("ignores project tiers and policy, permits enterprise overrides and warns on invalid bindings", () => {
		vi.stubEnv("PI_CODING_AGENT_DIR", dir);
		const warn = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		writeFileSync(
			join(dir, "subagents.json"),
			JSON.stringify({
				modelTiers: { cheap: [ref("a")], bad: ["@cheap"] },
				modelResolution: { routerTiers: true, onUnmapped: "error" },
			}),
		);
		mkdirSync(join(dir, ".pi"));
		writeFileSync(
			join(dir, ".pi", "subagents.json"),
			JSON.stringify({
				modelTiers: { cheap: [ref("b")] },
				modelResolution: { routerTiers: false, onUnmapped: "inherit" },
			}),
		);
		expect(loadSettings(dir)).toMatchObject({
			modelTiers: { cheap: [ref("a")] },
			modelResolution: { routerTiers: true, onUnmapped: "error" },
		});
		expect(loadSettings(dir).modelTiers).not.toHaveProperty("bad");
		const manifest = join(dir, "enterprise.local.json");
		writeFileSync(manifest, JSON.stringify({ version: 1, subagents: { modelTiers: { cheap: [ref("b")] } } }));
		chmodSync(manifest, 0o600);
		expect(loadSettings(dir).modelTiers).toEqual({ cheap: [ref("b")] });
		expect(warn.mock.calls.flat().join("\n")).toContain("Ignoring invalid modelTiers");
		expect(warn.mock.calls.flat().join("\n")).toContain("project .pi/subagents.json");
	});

	it("orders in-scope tier candidates before out-of-scope fallbacks during static and portable resolution", async () => {
		expect(orderTierRefs([ref("a"), ref("b")])).toEqual([ref("a"), ref("b")]);
		expect(orderTierRefs([ref("a"), ref("b")], new Set())).toEqual([ref("a"), ref("b")]);
		expect(orderTierRefs([ref("a"), ref("b")], new Set([ref("b").toUpperCase().toLowerCase()]))).toEqual([
			ref("b"),
			ref("a"),
		]);

		// Static tier prefers in-scope member and falls back to out-of-scope when in-scope is quota-blocked.
		setModelTiers({ cheap: [ref("a"), ref("b")] }, {});
		const allowedB = new Set([ref("b")]);
		expect(await resolveTier("cheap", { registry, admit: open, allowed: allowedB })).toMatchObject({
			kind: "static",
			member: ref("b"),
		});
		expect(
			await resolveTier("cheap", {
				registry,
				allowed: allowedB,
				admit: async (candidate) =>
					candidate === ref("b") ? { block: { model: candidate }, quotaSignal: true } : { quotaSignal: true },
			}),
		).toMatchObject({
			kind: "static",
			member: ref("a"),
			skipped: [{ ref: ref("b"), why: "quota" }],
		});

		// Portable router:tiers: when router picks an out-of-scope shadow provider while an in-scope candidate is
		// available, fall through to admit the in-scope member; accept router's choice when in-scope or when no
		// individual candidate is in scope (e.g. router/<tier> authorization).
		setModelTiers(undefined, { routerTiers: true });
		setRouterTiers({ cheap: [{ model: ref("a") }, { model: ref("b") }] });
		const admittedRefs: string[] = [];
		expect(
			await resolveTier("cheap", {
				registry,
				allowed: allowedB,
				admit: async (candidate, portable) => {
					admittedRefs.push(`${candidate}:${Boolean(portable)}`);
					if (portable) return { resolvedModel: ref("a"), quotaSignal: true };
					return { quotaSignal: true };
				},
			}),
		).toMatchObject({ kind: "static", member: ref("b") });
		expect(admittedRefs).toEqual(["router/cheap:true", `${ref("b")}:false`]);

		expect(
			await resolveTier("cheap", {
				registry,
				allowed: allowedB,
				admit: async (_candidate, portable) =>
					portable ? { resolvedModel: ref("b"), quotaSignal: true } : { quotaSignal: false },
			}),
		).toMatchObject({ kind: "static", member: ref("b"), quotaSignal: true });

		expect(
			await resolveTier("cheap", {
				registry,
				allowed: new Set(["router/cheap"]),
				admit: async (_candidate, portable) =>
					portable ? { resolvedModel: ref("a"), quotaSignal: true } : { quotaSignal: false },
			}),
		).toMatchObject({ kind: "static", member: ref("a"), quotaSignal: true });
	});
});

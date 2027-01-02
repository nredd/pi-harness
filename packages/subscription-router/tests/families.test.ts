import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { parseConfigDocument } from "../src/config.ts";
import { automaticProfiles, resolveFamilies } from "../src/families.ts";

function catalog(refs: string[]) {
	const models = refs.map((ref) => {
		const [provider, id] = ref.split("/");
		return { provider, id, api: provider === "router" ? "pi-virtual" : "fixture" };
	});
	return {
		getAvailable: () => models,
	} as unknown as ExtensionContext["modelRegistry"];
}

const refs = [
	"anthropic/claude-haiku-4-5-20251001",
	"anthropic/claude-haiku-5-5",
	"anthropic/claude-sonnet-5-5",
	"anthropic/claude-opus-5-5",
	"anthropic/claude-fable-5-2",
	"openai-codex/gpt-6-luna",
	"openai-codex/gpt-6.1-terra",
	"openai-codex/gpt-6.2-sol",
	"openai-codex/gpt-6.2-astra",
	"google-ai-ultra/gemini-4-hydrogen",
	"google-ai-ultra/gemini-4-neon",
	"google-ai-ultra/gemini-4-carbon",
];

function resolved(models: string[], options: Record<string, unknown> = {}) {
	const config = parseConfigDocument({ auto: true, ...options });
	const automatic = automaticProfiles(config.profiles);
	resolveFamilies(automatic, catalog(models), config.providerOrder);
	return Object.fromEntries(
		automatic.map((p) => [
			p.id,
			p.chain.map(({ provider, id, thinking }) => [`${provider}/${id}`, thinking].filter(Boolean).join(":")),
		]),
	);
}

it("derives eight version-independent subscription tiers in provider order", () => {
	expect(resolved([...refs].reverse())).toEqual({
		cheap: ["google-ai-ultra/gemini-4-hydrogen", "anthropic/claude-haiku-5-5", "openai-codex/gpt-6-luna"],
		default: ["google-ai-ultra/gemini-4-neon:medium", "anthropic/claude-sonnet-5-5", "openai-codex/gpt-6.1-terra"],
		deep: ["google-ai-ultra/gemini-4-neon:xhigh", "anthropic/claude-opus-5-5", "openai-codex/gpt-6.2-sol"],
		frontier: ["google-ai-ultra/gemini-4-carbon", "anthropic/claude-fable-5-2", "openai-codex/gpt-6.2-astra"],
		review: ["google-ai-ultra/gemini-4-neon:xhigh", "anthropic/claude-sonnet-5-5", "openai-codex/gpt-6.2-sol"],
		"review-standards": [
			"google-ai-ultra/gemini-4-neon:xhigh",
			"anthropic/claude-sonnet-5-5",
			"openai-codex/gpt-6.2-sol",
		],
		"review-spec": ["google-ai-ultra/gemini-4-neon:xhigh", "anthropic/claude-sonnet-5-5", "openai-codex/gpt-6.2-sol"],
		"review-coherence": [
			"google-ai-ultra/gemini-4-neon:xhigh",
			"anthropic/claude-opus-5-5:high",
			"openai-codex/gpt-6.2-sol:xhigh",
		],
	});
	const profiles = automaticProfiles([]);
	expect(
		profiles.every(
			(p) =>
				p.policy?.kind === "diversity-balanced" &&
				// No margin of their own: the tiers take the default of `diversity-balanced`.
				!("switchMargin" in p.policy) &&
				p.policy.stickiness === "continuation",
		),
	).toBe(true);
	expect(profiles.every((p) => p.exhaustion?.policy === "wait")).toBe(true);
});

it("takes one newest release per family, excludes unrelated variants and never fills cheap with a different class", () => {
	const models = [
		"anthropic/claude-magnopus-10",
		"openai-codex/gpt-6.2-sol",
		"openai-codex/gpt-6.11-sol",
		"openai-codex/gpt-7-sol-healthcare",
		"openai-codex/gpt-5.6-sol",
		"openai-codex/solstice",
		"router/opus",
		"mirrored/claude-opus-10",
		"google-ai-ultra/gemini-5-neon",
	];
	for (const input of [models, [...models].reverse()]) {
		const actual = resolved(input);
		expect(actual.deep).toEqual(["google-ai-ultra/gemini-5-neon:xhigh", "openai-codex/gpt-6.11-sol"]);
		expect(actual.cheap).toEqual([]);
	}
});

it("honors explicit chains and provider precedence without mutating user config", () => {
	const explicit = parseConfigDocument({ profiles: { cheap: { chain: [{ model: "custom/a" }] } } }).profiles;
	const automatic = automaticProfiles(explicit);
	expect(automatic.map((p) => p.id)).not.toContain("cheap");
	expect(explicit.map((p) => p.id)).toEqual(["cheap"]);
	expect(resolved(refs, { providerOrder: ["openai-codex", "anthropic"] }).default).toEqual([
		"openai-codex/gpt-6.1-terra",
		"anthropic/claude-sonnet-5-5",
	]);
});

it("routes subscriptions and API models in the same chain without reading billing or credentials", () => {
	const models = ["openai/gpt-8-luna", "google/gemini-4-neon", "xai/grok-4.7", "antigravity/gemini-4-neon", ...refs];
	expect(resolved(models).default).toEqual([
		"google-ai-ultra/gemini-4-neon:medium",
		"anthropic/claude-sonnet-5-5",
		"openai-codex/gpt-6.1-terra",
		"xai/grok-4.7",
		"google/gemini-4-neon:medium",
	]);
	const scoped = resolved(models, { providerOrder: ["xai", "openai", "google"] });
	expect(scoped.default).toEqual(["xai/grok-4.7", "google/gemini-4-neon:medium"]);
	expect(scoped.cheap).toEqual(["openai/gpt-8-luna"]);
});

it("refreshes the same virtual profile on login, model upgrade and logout", () => {
	const profiles = automaticProfiles([]);
	const deep = profiles.find((p) => p.id === "deep");
	for (const id of ["claude-opus-5", "claude-opus-6"]) {
		resolveFamilies(profiles, catalog([`anthropic/${id}`]));
		expect(deep?.chain).toEqual([{ provider: "anthropic", id }]);
	}
	resolveFamilies(profiles, catalog([]));
	expect(deep?.chain).toEqual([]);
});

it("compares version numbers before trailing snapshot dates and prefers a current alias", () => {
	const ids = [
		"anthropic/claude-opus",
		"anthropic/claude-opus-4-20250514",
		"anthropic/claude-opus-4-6",
		"anthropic/claude-opus-4-6-20260201",
		"anthropic/claude-3-5-sonnet-20241022",
		"anthropic/claude-sonnet-4",
	];
	expect(resolved(["anthropic/claude-opus-4-20250514", "anthropic/claude-opus-4-20250721"]).deep).toEqual([
		"anthropic/claude-opus-4-20250721",
	]);
	for (const models of [ids, [...ids].reverse()]) {
		expect(resolved(models).deep).toEqual(["anthropic/claude-opus-4-6"]);
		expect(resolved(models).default).toEqual(["anthropic/claude-sonnet-4"]);
	}
});

it("resolves Pi 1.10.0 frontier releases, ranking gpt-6.3-astra above gpt-6.2-astra and excluding specialist variants", () => {
	const models = [
		"openai-codex/gpt-6.2-astra",
		"openai-codex/gpt-6.3-astra",
		"openai-codex/gpt-6.4-astra-healthcare",
		"anthropic/claude-fable-5-2",
		"anthropic/claude-fable-5-3-healthcare",
		"google-ai-ultra/gemini-4-carbon",
		"google-ai-ultra/gemini-5-carbon-healthcare",
	];
	for (const input of [models, [...models].reverse()]) {
		expect(resolved(input).frontier).toEqual([
			"google-ai-ultra/gemini-4-carbon",
			"anthropic/claude-fable-5-2",
			"openai-codex/gpt-6.3-astra",
		]);
	}
});

it("discovers github-copilot models and deduplicates same-group subscription OAuth entries while keeping API keys", () => {
	const models = [
		{ provider: "openai-codex", id: "gpt-6.1-terra", api: "fixture" },
		{ provider: "openai", id: "gpt-6.1-terra", api: "fixture" },
		{ provider: "github-copilot", id: "claude-sonnet-5-5", api: "fixture" },
	];
	// When both openai-codex and openai use subscription OAuth, they share the "chatgpt" quotaGroup and deduplicate.
	const subProfiles = automaticProfiles([]);
	resolveFamilies(subProfiles, {
		getAvailable: () => models,
		isUsingOAuth: () => true,
		getProvider: () => ({ auth: { oauth: { isSubscription: true } } }),
	} as unknown as ExtensionContext["modelRegistry"]);
	expect(subProfiles.find((p) => p.id === "default")?.chain.map((e) => `${e.provider}/${e.id}`)).toEqual([
		"openai-codex/gpt-6.1-terra",
		"github-copilot/claude-sonnet-5-5",
	]);

	// When openai uses an API key (not OAuth), it stays separate from openai-codex as a metered fallback.
	const mixedProfiles = automaticProfiles([]);
	resolveFamilies(mixedProfiles, {
		getAvailable: () => models,
		isUsingOAuth: (m: { provider: string }) => m.provider === "openai-codex" || m.provider === "github-copilot",
		getProvider: (id: string) =>
			id === "openai-codex" || id === "github-copilot" ? { auth: { oauth: { isSubscription: true } } } : undefined,
	} as unknown as ExtensionContext["modelRegistry"]);
	expect(mixedProfiles.find((p) => p.id === "default")?.chain.map((e) => `${e.provider}/${e.id}`)).toEqual([
		"openai-codex/gpt-6.1-terra",
		"openai/gpt-6.1-terra",
		"github-copilot/claude-sonnet-5-5",
	]);

	// Unknown providers in providerOrder are safely skipped.
	const unknownProfiles = automaticProfiles([]);
	resolveFamilies(unknownProfiles, { getAvailable: () => models } as unknown as ExtensionContext["modelRegistry"], [
		"unknown-vendor",
		"openai-codex",
	]);
	expect(unknownProfiles.find((p) => p.id === "default")?.chain.map((e) => e.provider)).toEqual(["openai-codex"]);

	// Multi-vendor github-copilot honors vendor preference order rather than comparing version numbers across vendors.
	const copilotProfiles = automaticProfiles([]);
	resolveFamilies(
		copilotProfiles,
		{
			getAvailable: () => [
				{ provider: "github-copilot", id: "claude-sonnet-4-6", api: "fixture" },
				{ provider: "github-copilot", id: "gpt-9.1-terra", api: "fixture" },
			],
		} as unknown as ExtensionContext["modelRegistry"],
		["github-copilot"],
	);
	expect(copilotProfiles.find((p) => p.id === "default")?.chain).toEqual([
		{ provider: "github-copilot", id: "claude-sonnet-4-6" },
	]);
});

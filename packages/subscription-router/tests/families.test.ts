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
	"antigravity/gemini-4-hydrogen",
	"antigravity/gemini-4-neon",
	"antigravity/gemini-4-carbon",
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
		cheap: ["anthropic/claude-haiku-5-5", "openai-codex/gpt-6-luna", "antigravity/gemini-4-hydrogen"],
		default: ["anthropic/claude-sonnet-5-5", "openai-codex/gpt-6.1-terra", "antigravity/gemini-4-neon:medium"],
		deep: ["anthropic/claude-opus-5-5", "openai-codex/gpt-6.2-sol", "antigravity/gemini-4-neon:xhigh"],
		frontier: ["anthropic/claude-fable-5-2", "openai-codex/gpt-6.2-astra", "antigravity/gemini-4-carbon"],
		review: ["anthropic/claude-sonnet-5-5", "openai-codex/gpt-6.2-sol", "antigravity/gemini-4-neon:xhigh"],
		"review-standards": ["anthropic/claude-sonnet-5-5", "openai-codex/gpt-6.2-sol", "antigravity/gemini-4-neon:xhigh"],
		"review-spec": ["anthropic/claude-sonnet-5-5", "openai-codex/gpt-6.2-sol", "antigravity/gemini-4-neon:xhigh"],
		"review-coherence": ["anthropic/claude-opus-5-5", "openai-codex/gpt-6.2-sol", "antigravity/gemini-4-neon:xhigh"],
	});
	const profiles = automaticProfiles([]);
	expect(profiles.every((p) => p.strategy === "balanced")).toBe(true);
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
		expect(actual.deep).toEqual(["openai-codex/gpt-6.11-sol", "google-ai-ultra/gemini-5-neon:xhigh"]);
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
	const models = ["openai/gpt-8-luna", "google/gemini-4-neon", "xai/grok-4.7", ...refs];
	expect(resolved(models).default).toEqual([
		"anthropic/claude-sonnet-5-5",
		"openai-codex/gpt-6.1-terra",
		"xai/grok-4.7",
		"antigravity/gemini-4-neon:medium",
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

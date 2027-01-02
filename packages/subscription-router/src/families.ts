/** Resolve the current Pi catalog at runtime. No model IDs are persisted. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	AUTOMATIC_TIERS,
	type AutomaticTier,
	type ChainEntry,
	type Profile,
	type ProviderConfig,
	resolveQuotaGroup,
} from "./config.ts";
import { modelMatchesFamily } from "./usage.ts";

const vendors = new Map<string, readonly string[]>([
	["google-ai-ultra", ["gemini"]],
	["anthropic", ["claude"]],
	["openai-codex", ["gpt"]],
	["openai", ["gpt"]],
	["xai", ["grok"]],
	["github-copilot", ["claude", "gpt", "gemini", "grok"]],
	["google-subscription", ["gemini"]],
	["google", ["gemini"]],
]);
type Rule = { family: string; thinking?: ChainEntry["thinking"] };
const neon = { family: "neon", thinking: "xhigh" } as const;
const rules: Record<AutomaticTier, Record<string, Rule>> = {
	cheap: { claude: { family: "haiku" }, gpt: { family: "luna" }, gemini: { family: "hydrogen" } },
	default: {
		claude: { family: "sonnet" },
		gpt: { family: "terra" },
		gemini: { family: "neon", thinking: "medium" },
		grok: { family: "grok" },
	},
	deep: { claude: { family: "opus" }, gpt: { family: "sol" }, gemini: neon },
	frontier: { claude: { family: "fable" }, gpt: { family: "astra" }, gemini: { family: "carbon" } },
	review: { claude: { family: "sonnet" }, gpt: { family: "sol" }, gemini: neon },
	"review-standards": { claude: { family: "sonnet" }, gpt: { family: "sol" }, gemini: neon },
	"review-spec": { claude: { family: "sonnet" }, gpt: { family: "sol" }, gemini: neon },
	"review-coherence": {
		claude: { family: "opus", thinking: "high" },
		gpt: { family: "sol", thinking: "xhigh" },
		gemini: neon,
	},
};

/** Fill only missing tier names and give each the diversity-balanced quota policy. */
export function automaticProfiles(
	explicit: readonly Profile[],
	tierCollectors: Readonly<Partial<Record<AutomaticTier, readonly string[]>>> = {},
): Profile[] {
	return AUTOMATIC_TIERS.filter((id) => !explicit.some((p) => p.id === id)).map((id) => {
		const consumerCollectors = tierCollectors[id];
		return {
			id,
			name: `Router ${id}`,
			policy: { version: 1, kind: "diversity-balanced", stickiness: "continuation" },
			exhaustion: { policy: "wait" },
			chain: [],
			...(consumerCollectors ? { consumerCollectors } : {}),
		};
	});
}

const releases = new Intl.Collator("en", { numeric: true });

/** Compare versions on either side of the family. A snapshot date never counts as a minor release. */
function compareReleases(a: string, b: string): number {
	const version = (id: string) =>
		id
			.replace(/-\d{8}$/, "")
			.match(/\d+/g)
			?.join(".") ?? "";
	const left = version(a);
	const right = version(b);
	return (
		releases.compare(left, right) || Number(/-\d{8}$/.test(b)) - Number(/-\d{8}$/.test(a)) || releases.compare(a, b)
	);
}

/** Return the set of providers whose available models currently authenticate via subscription OAuth. */
export function subscriptionOAuthProviders(
	registry:
		| (Pick<ExtensionContext["modelRegistry"], "getAvailable"> &
				Partial<Pick<ExtensionContext["modelRegistry"], "isUsingOAuth" | "getProvider">>)
		| undefined,
): Set<string> {
	const result = new Set<string>();
	if (!registry?.getAvailable) return result;
	for (const model of registry.getAvailable()) {
		if (
			registry.isUsingOAuth?.(model) === true &&
			registry.getProvider?.(model.provider)?.auth.oauth?.isSubscription === true
		) {
			result.add(model.provider);
		}
	}
	return result;
}

/** Keep the virtual profile identity stable across sign-in and registry changes. */
export function resolveFamilies(
	profiles: Profile[],
	registry: Pick<ExtensionContext["modelRegistry"], "getAvailable"> &
		Partial<Pick<ExtensionContext["modelRegistry"], "isUsingOAuth" | "getProvider">>,
	providerOrder?: readonly string[],
	declarations?: Readonly<Record<string, ProviderConfig>>,
): void {
	const available = registry.getAvailable().filter((m) => m.api !== "pi-virtual");
	const subscriptionOAuth = subscriptionOAuthProviders(registry);
	for (const profile of profiles) {
		profile.chain = [];
		const seenSubscriptionGroups = new Set<string>();
		for (const provider of providerOrder ?? vendors.keys()) {
			const providerVendors = vendors.get(provider);
			if (!providerVendors) continue;
			let newest: { id: string; thinking?: ChainEntry["thinking"] } | undefined;
			for (const vendor of providerVendors) {
				const rule = rules[profile.id as AutomaticTier]?.[vendor];
				if (!rule) continue;
				for (const model of available) {
					if (model.provider !== provider || !modelMatchesFamily(model.id, rule.family)) continue;
					// A specialist variant is not the general family. Keep only numeric version suffixes.
					const suffix = model.id.slice(model.id.toLowerCase().lastIndexOf(rule.family) + rule.family.length);
					if (!/^(?:[.-]\d+)*$/.test(suffix)) continue;
					if (!newest || compareReleases(model.id, newest.id) > 0) {
						newest = { id: model.id, thinking: rule.thinking };
					}
				}
				if (newest) break;
			}
			if (!newest) continue;
			if (subscriptionOAuth.has(provider)) {
				const group = resolveQuotaGroup(provider, declarations, subscriptionOAuth);
				if (seenSubscriptionGroups.has(group)) continue;
				seenSubscriptionGroups.add(group);
			}
			profile.chain.push({ provider, id: newest.id, ...(newest.thinking && { thinking: newest.thinking }) });
		}
	}
}

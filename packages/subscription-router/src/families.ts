/** Resolve the current Pi catalog at runtime. No model IDs are persisted. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ChainEntry, Profile } from "./config.ts";
import { modelMatchesFamily } from "./usage.ts";

const vendors = new Map([
	["anthropic", "claude"],
	["openai-codex", "gpt"],
	["openai", "gpt"],
	["xai", "grok"],
	["antigravity", "gemini"],
	["google-ai-ultra", "gemini"],
	["google-subscription", "gemini"],
	["google", "gemini"],
]);
type Rule = { family: string; thinking?: ChainEntry["thinking"] };
const neon = { family: "neon", thinking: "xhigh" } as const;
const rules: Record<string, Record<string, Rule>> = {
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
	"review-coherence": { claude: { family: "opus" }, gpt: { family: "sol" }, gemini: neon },
};

/** Fill only missing tier names and give each the reset-aware quota policy. */
export function automaticProfiles(explicit: readonly Profile[]): Profile[] {
	return Object.keys(rules)
		.filter((id) => !explicit.some((p) => p.id === id))
		.map((id) => ({
			id,
			name: `Router ${id}`,
			strategy: "balanced",
			exhaustion: { policy: "wait" },
			chain: [],
		}));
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

/** Keep the virtual profile identity stable across sign-in and registry changes. */
export function resolveFamilies(
	profiles: Profile[],
	registry: Pick<ExtensionContext["modelRegistry"], "getAvailable">,
	providerOrder?: readonly string[],
): void {
	const available = registry.getAvailable().filter((m) => m.api !== "pi-virtual");
	for (const profile of profiles) {
		profile.chain = [];
		for (const provider of providerOrder ?? vendors.keys()) {
			const vendor = vendors.get(provider);
			const rule = vendor && rules[profile.id]?.[vendor];
			if (!rule) continue;
			let newest: string | undefined;
			for (const model of available) {
				if (model.provider !== provider || !modelMatchesFamily(model.id, rule.family)) continue;
				// A specialist variant is not the general family. Keep only numeric version suffixes.
				const suffix = model.id.slice(model.id.toLowerCase().lastIndexOf(rule.family) + rule.family.length);
				if (!/^(?:[.-]\d+)*$/.test(suffix)) continue;
				if (!newest || compareReleases(model.id, newest) > 0) newest = model.id;
			}
			if (newest) profile.chain.push({ provider, id: newest, ...(rule.thinking && { thinking: rule.thinking }) });
		}
	}
}

/** Consent for the built-in collectors, which are off unless a profile names them (#1637). */
import { AUTOMATIC_TIERS, type Profile } from "../../src/config.ts";

export const CONSUMER_COLLECTORS: readonly string[] = ["anthropic", "openai-codex"];

/** `profile` with every built-in collector allowed for its chain. */
export function optedIn(profile: Profile): Profile {
	return { ...profile, consumerCollectors: CONSUMER_COLLECTORS };
}

/** For routers whose test routes nothing: the one profile that lets both built-in collectors read. */
export const COLLECTING: Profile = optedIn({
	id: "collecting",
	name: "Collecting",
	chain: [
		{ provider: "anthropic", id: "claude-sonnet-5-5" },
		{ provider: "openai-codex", id: "gpt-6.1-terra" },
	],
});

/** `tierCollectors` that lets every automatic tier use both built-in collectors. */
export const COLLECTING_TIERS = Object.fromEntries(AUTOMATIC_TIERS.map((id) => [id, CONSUMER_COLLECTORS]));

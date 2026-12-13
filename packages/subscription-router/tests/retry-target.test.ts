/** Requesterless retry target (#1720): plain module and plain objects only, no Pi host, fork or stock runtime. */
import { describe, expect, it } from "vitest";
import type { Profile } from "../src/config.ts";
import { assertRetainedTarget } from "../src/router.ts";

const profile: Profile = {
	id: "owned",
	name: "Owned",
	chain: [
		{ provider: "anthropic", id: "sonnet" },
		{ provider: "openai-codex", id: "terra" },
	],
};
const failedOn = (provider: string, id: string) => ({ failed: { model: { provider, id } } }) as never;

describe("assertRetainedTarget", () => {
	it("accepts any failed model of the profile", () => {
		expect(() => assertRetainedTarget(profile, failedOn("anthropic", "sonnet"))).not.toThrow();
		expect(() => assertRetainedTarget(profile, failedOn("openai-codex", "terra"))).not.toThrow();
	});

	it("refuses a retry with no failed model, one outside the profile, or one that only shares a provider", () => {
		const refused = /retry refused, its failed model is not known to profile 'owned'/;
		expect(() => assertRetainedTarget(profile, {})).toThrow(refused);
		expect(() => assertRetainedTarget(profile, failedOn("synthetic", "other"))).toThrow(refused);
		expect(() => assertRetainedTarget(profile, failedOn("anthropic", "opus"))).toThrow(refused);
	});
});

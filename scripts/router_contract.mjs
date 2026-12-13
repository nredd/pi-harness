/** Stock-Pi fixture: embed ONLY installed tarball code, never workspace sources or owner auth. */

import { createSubscriptionRouter } from "PACKED_ROUTER_INDEX";
import { UsageService } from "PACKED_ROUTER_USAGE";
import { writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";

const mode = "CONTRACT_MODE";
/** Where the packed run records each provider's usage read count (rewritten by `package_contracts.py`). */
const readsFile = "PACKED_ROUTER_READS";

/**
 * Synthetic subscription utilization the contract's usage collector reports.
 *
 * @param {string} scenario `fallback` exhausts both subscriptions, `recovery` exhausts anthropic from
 *   its second read on, a `retry-*` scenario leaves both idle (so anthropic, first in the chain, is
 *   picked and a retry has no usage reason to leave it), and any other scenario (`balanced`) leaves
 *   openai-codex the less used.
 * @param {string} provider `anthropic` or `openai-codex`.
 * @param {number} read 1-based count of this provider's usage reads.
 * @returns {number} Utilization percent, 0 to 100.
 */
export function syntheticUsedPercent(scenario, provider, read) {
	if (scenario === "fallback") return 100;
	if (scenario.startsWith("retry")) return 0;
	if (scenario === "recovery") return provider === "anthropic" && read > 1 ? 100 : 0;
	return provider === "anthropic" ? 90 : 20;
}

/**
 * Make the first routing attempt fail with a retryable error, as an outage in front of the router would.
 *
 * Stock names the failed routing attempt after the virtual model, so the retry that follows has no
 * physical failed model to report.
 *
 * @param {object} pi The extension API handed to the router.
 * @returns {object} `pi` whose `registerVirtualModel` wraps each route so its first call throws.
 */
export function withRoutingOutage(pi) {
	let failed = false;
	return new Proxy(pi, {
		get(target, key) {
			if (key === "registerVirtualModel") {
				return (model) =>
					target.registerVirtualModel({
						...model,
						route: async (...args) => {
							if (!failed) {
								failed = true;
								throw new Error("503 synthetic routing outage");
							}
							return model.route(...args);
						},
					});
			}
			const value = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/**
 * Register the packed router for one scenario.
 *
 * @param {object} pi The extension API.
 * @param {string} scenario Scenario name; `retry-unknown` also injects the routing outage.
 */
export async function configure(pi, scenario) {
	const reads = new Map();
	const usage = new UsageService({
		now: Date.now,
		getAccessToken: async () => "synthetic-contract-token",
		fetch: async (url) => {
			const provider = url.includes("anthropic") ? "anthropic" : "openai-codex";
			const count = (reads.get(provider) ?? 0) + 1;
			reads.set(provider, count);
			// Written on every read, so the record needs no shutdown hook. The guard asks whether a path was substituted
			// (an absolute one) and never repeats the placeholder, which `package_contracts.py` replaces everywhere.
			if (isAbsolute(readsFile)) writeFileSync(readsFile, JSON.stringify(Object.fromEntries(reads)));
			const used = syntheticUsedPercent(scenario, provider, count);
			return new Response(
				JSON.stringify(
					provider === "anthropic"
						? { five_hour: { utilization: used, resets_at: new Date(Date.now() + 3_600_000).toISOString() } }
						: { rate_limit: { primary_window: { used_percent: used, reset_at: (Date.now() + 3_600_000) / 1000 } } },
				),
			);
		},
	});
	// Prewarm before registration; failure confirmation still calls the real collector/cache.
	await usage.get({}, "anthropic");
	await usage.get({}, "openai-codex");
	await createSubscriptionRouter({
		config: {
			ok: true,
			profiles: [
				{
					id: "default",
					name: "Packed multi-provider",
					strategy: "balanced",
					chain: [
						{ provider: "anthropic", id: "m-a" },
						{ provider: "openai-codex", id: "m-b" },
						{ provider: "local", id: "m-c" },
					],
				},
			],
		},
		usage,
	})(scenario === "retry-unknown" ? withRoutingOutage(pi) : pi);
}

export default (pi) => configure(pi, mode);

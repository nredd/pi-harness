/**
 * Pieces of routing shared by the full extension (`index.ts`) and the route-only definition
 * (`route-only.ts`). Plain modules with no runtime import from the Pi host, so both are loadable
 * and testable without one.
 */

import type { ChainEntry, ProviderConfig } from "./config.ts";
import { confirmEvidence, FailureHistory, type UsageRead } from "./evidence.ts";
import type { ExhaustionTracker } from "./exhaustion.ts";
import type { RouteEnv } from "./router.ts";
import type { RegistryContext, UsageService } from "./usage.ts";

/** Process-global quota and denial evidence, created by the full extension. */
export const SHARED_KEY: unique symbol = Symbol.for("pi-subscription-router.shared");
const FAILURES_KEY: unique symbol = Symbol.for("pi-subscription-router.failures");

/**
 * Failure counts belong to the marks they can create: every router sharing a tracker, including
 * disk-loaded copies in in-process children, counts one model's failures together.
 */
export function failureHistory(tracker: ExhaustionTracker): FailureHistory {
	const host = globalThis as typeof globalThis & { [FAILURES_KEY]?: WeakMap<ExhaustionTracker, FailureHistory> };
	host[FAILURES_KEY] ??= new WeakMap();
	let history = host[FAILURES_KEY].get(tracker);
	if (!history) {
		history = new FailureHistory();
		host[FAILURES_KEY].set(tracker, history);
	}
	return history;
}

/** The id of the newest durable `model_change` entry: it detects manual pins and away-and-back. */
export function selectedModelChangeId(
	manager: { getBranch?: () => readonly { id: string; type: string }[] } | undefined,
): string | undefined {
	return manager
		?.getBranch?.()
		.filter((entry) => entry.type === "model_change")
		.at(-1)?.id;
}

/** How a failure is confirmed: the shared usage cache and failure counts, per provider declaration. */
export interface Confirmation {
	declarations: Readonly<Record<string, ProviderConfig>>;
	history: FailureHistory;
}

/**
 * `RouteEnv` backed by the shared usage cache and each provider's evidence chain. `resolve` names the
 * physical model of a chain entry; it defaults to the registry of `ctx`.
 */
export function routeEnv(
	ctx: RegistryContext,
	usage: Pick<UsageService, "get" | "decisionFor">,
	{ declarations, history }: Confirmation,
	resolve: RouteEnv["resolve"] = (entry: ChainEntry) => {
		const model = ctx.modelRegistry.find(entry.provider, entry.id);
		return model && ctx.modelRegistry.hasConfiguredAuth(model) ? model : undefined;
	},
): RouteEnv {
	const read: UsageRead = {
		get: (provider, options) => usage.get(ctx, provider, options),
		decisionFor: (model, snapshot) => usage.decisionFor(model, snapshot),
	};
	return {
		resolve,
		refresh: (model, signal, notBefore, failed) => {
			const declared = Object.hasOwn(declarations, model.provider) ? declarations[model.provider] : undefined;
			return confirmEvidence(
				read,
				history,
				declared,
			)({
				model,
				failedAt: notBefore,
				signal,
				message: failed,
			});
		},
	};
}

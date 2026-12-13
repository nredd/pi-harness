/**
 * Read-confirmed quota marks for a retry whose requester is unknown (#1720). Stock gives `route()` the
 * registering session's context and no requester, so a retry there cannot be allowed to switch models or
 * commit failure-inferred marks. A fresh authoritative usage read is different: its mark is shared provider
 * state that needs no requester (see `Router.confirm`), so it is kept, and the current retry still keeps the
 * model that failed. Plain module with no runtime import from the Pi host.
 *
 * Scope of a mark: the tracker and usage cache are process-wide and keyed by provider and quota family, not by
 * credential. The read uses the credentials of the session that loaded the router. That is the one credential
 * domain per provider this router has always assumed; it cannot tell which credential a given request used.
 */

import type { ModelRouteRequest } from "@earendil-works/pi-coding-agent";
import type { Profile, ProviderConfig } from "./config.ts";
import { confirmEvidence, FailureHistory, type UsageRead } from "./evidence.ts";
import { sameModel } from "./model-ref.ts";
import { isQuotaError, type RouteEnv, type Router } from "./router.ts";

/**
 * A `RouteEnv.refresh` that consults only a fresh usage read. The evidence chain is forced to `read`, so no
 * failure-inferred decision can exist, and it counts failures in a throwaway history, so the shared
 * `FailureHistory` never changes. The never-mark rules and the provider's other declarations still apply.
 */
export function readOnlyRefresh(
	read: UsageRead,
	declarations: Readonly<Record<string, ProviderConfig>>,
): RouteEnv["refresh"] {
	const history = new FailureHistory();
	return (model, signal, notBefore, failed) => {
		const declared = Object.hasOwn(declarations, model.provider) ? declarations[model.provider] : undefined;
		return confirmEvidence(read, history, { ...declared, evidence: ["read"] })({
			model,
			failedAt: notBefore,
			signal,
			message: failed,
		});
	};
}

/**
 * Record a read-confirmed block for the model that just failed with a quota error, when it belongs to `profile`.
 * Never switches models and never throws: a failed read leaves the retry exactly as it was.
 */
export async function markReadConfirmed(
	router: Pick<Router, "confirm">,
	profile: Profile,
	request: Pick<ModelRouteRequest, "failed" | "signal">,
	env: RouteEnv,
): Promise<void> {
	const { failed } = request;
	if (!failed || !isQuotaError(failed.message)) return;
	if (!profile.chain.some((entry) => sameModel(entry, failed.model))) return;
	try {
		await router.confirm(failed.model, env, request.signal, failed.message.timestamp, failed.message);
	} catch {
		// Evidence is best effort; the retry itself must not fail because a usage read did.
	}
}

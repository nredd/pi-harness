/**
 * Route-only router (#1720): the `VirtualModelDefinition` of one profile and its exact ordered
 * physical targets, for a host that registers the virtual model itself through the public
 * `ModelRuntime.registerVirtualModel` and loads no router extension (`extensions: false`).
 *
 * It adds nothing else: no tools, commands, RPC or event handlers, and no session writes. Route state
 * travels in the stock branch state (`request.state` and the returned state), never in a cache keyed by a
 * session. The only shared data is the process-global quota and denial evidence the full extension already
 * keeps. The caller's `host` is the whole credential and model boundary: it names the physical models
 * and API keys of this session, nothing from the session that spawned it.
 *
 * Plain module with no runtime import from the Pi host.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRoute, ModelRouteRequest, VirtualModelDefinition } from "@earendil-works/pi-coding-agent";
import { type ConfigResult, loadConfig, type Profile, ROUTER_PROVIDER, THINKING_LEVELS } from "./config.ts";
import type { ExhaustionTracker } from "./exhaustion.ts";
import { compilePolicy } from "./policy.ts";
import { type Confirmation, failureHistory, routeEnv, SHARED_KEY, selectedModelChangeId } from "./route-env.ts";
import { type RouteDecision, Router } from "./router.ts";
import type { UsageService } from "./usage.ts";

/** Decisions kept in the branch state: diagnostics only, bounded like the extension's in-memory log. */
const STATE_DECISIONS = 5;
/** Suffix of the definition's name. A full router registers the plain profile name, so a replacement is visible. */
export const ROUTE_ONLY_NAME_SUFFIX = " (route-only)";

/** One physical target of the profile chain. */
export interface RouteOnlyTarget {
	provider: string;
	id: string;
}

/** The authorized models and credentials of the requesting session. */
export interface RouteOnlyHost {
	/** The session's physical model with configured auth, or undefined. Never a substitute. */
	resolve(provider: string, id: string): Model<Api> | undefined;
	/** An API key for a provider of this profile's targets; never asked for another provider. */
	apiKey(provider: string): Promise<string | undefined>;
}

export interface RouteOnlyOptions {
	/** The profile id behind `router/<profile>`. */
	profile: string;
	/** Directory holding the router config, unless `config` is given. */
	agentDir?: string;
	config?: ConfigResult;
	host: RouteOnlyHost;
	/** The requesting session's own manager, which must exist before registration. */
	sessionManager: { getBranch(): readonly { id: string; type: string }[] };
	/** When set, the loaded profile chain must equal this, in order; for authoritative reload and resume. */
	expected?: readonly RouteOnlyTarget[];
}

export interface RouteOnly {
	definition: VirtualModelDefinition<RouteOnlyState>;
	/** Exact ordered physical targets; the caller validates each before registering. */
	targets: readonly RouteOnlyTarget[];
}

/** Router state stored on the session branch. */
export interface RouteOnlyState {
	v: 1;
	decisions: RouteDecision[];
}

type Shared = { usage: Pick<UsageService, "get" | "decisionFor"> & Partial<UsageService>; tracker: ExhaustionTracker };

/** Quota and denial evidence the full extension created in this process; absent means nothing to share. */
function sharedEvidence(): Shared | undefined {
	return (globalThis as typeof globalThis & { [SHARED_KEY]?: Shared })[SHARED_KEY];
}

/** Previous state, or undefined when it is absent or not ours (state is diagnostics, never authority). */
function priorDecisions(state: unknown): RouteDecision[] {
	const candidate = state as Partial<RouteOnlyState> | undefined;
	return candidate?.v === 1 && Array.isArray(candidate.decisions) ? candidate.decisions : [];
}

/** A key lookup that answers only for `providers`; anything else gets no key, never a lookup. */
export function scopedApiKeys(
	providers: Iterable<string>,
	apiKey: RouteOnlyHost["apiKey"],
): (provider: string) => Promise<string | undefined> {
	const authorized = new Set(providers);
	return async (provider) => (authorized.has(provider) ? apiKey(provider) : undefined);
}

/** Build the route-only definition, or throw: nothing is registered on any doubt. */
export async function createRouteOnly(options: RouteOnlyOptions): Promise<RouteOnly> {
	const config = options.config ?? (options.agentDir ? await loadConfig(options.agentDir) : undefined);
	if (!config) throw new Error("subscription-router: route-only needs `config` or `agentDir`");
	if (!config.ok) throw new Error(`subscription-router: route-only refused, config unusable. ${config.error}`);
	const profile: Profile | undefined = config.profiles.find((item) => item.id === options.profile);
	if (!profile || profile.chain.length === 0)
		throw new Error(`subscription-router: route-only refused, no usable profile '${options.profile}'`);
	const targets = profile.chain.map(({ provider, id }) => ({ provider, id }));
	if (
		options.expected &&
		(options.expected.length !== targets.length ||
			options.expected.some((want, i) => want.provider !== targets[i]?.provider || want.id !== targets[i]?.id))
	)
		throw new Error(
			`subscription-router: route-only refused, chain of '${profile.id}' differs from the expected targets`,
		);
	const evidence = sharedEvidence();
	if (!evidence) throw new Error("subscription-router: route-only refused, no shared quota evidence in this process");
	compilePolicy(profile);
	const { host, sessionManager } = options;
	const registry = {
		// Quota reads may ask for a key only for providers of this profile's targets.
		modelRegistry: {
			getApiKeyForProvider: scopedApiKeys(
				targets.map((target) => target.provider),
				host.apiKey,
			),
		},
	} as unknown as Parameters<typeof routeEnv>[0];
	const confirmation: Confirmation = {
		declarations: config.providers ?? {},
		history: failureHistory(evidence.tracker),
	};

	const definition: VirtualModelDefinition<RouteOnlyState> = {
		provider: ROUTER_PROVIDER,
		id: profile.id,
		name: `${profile.name}${ROUTE_ONLY_NAME_SUFFIX}`,
		thinkingLevels: THINKING_LEVELS,
		route: async (request: ModelRouteRequest<RouteOnlyState>): Promise<ModelRoute<RouteOnlyState>> => {
			// Strict: a target the session cannot use is an error, never a silent substitution.
			for (const target of targets) {
				if (!host.resolve(target.provider, target.id))
					throw new Error(`subscription-router: target ${target.provider}/${target.id} is unavailable`);
			}
			const selected = request.reason === "retry" ? selectedModelChangeId(sessionManager) : undefined;
			const assertCurrent = (): void => {
				request.signal?.throwIfAborted();
				if (request.reason !== "retry") return;
				let now: string | undefined;
				try {
					now = selectedModelChangeId(sessionManager);
				} catch {
					// A retained manager view can become stale during session replacement.
					throw new Error("subscription-router: request selection changed or was cancelled");
				}
				if (now !== selected) throw new Error("subscription-router: request selection changed or was cancelled");
			};
			const made: RouteDecision[] = [];
			const router = new Router(evidence.usage as never, evidence.tracker, Date.now, (decision) => made.push(decision));
			const env = {
				...routeEnv(registry, evidence.usage as never, confirmation, (entry) => host.resolve(entry.provider, entry.id)),
				assertCurrent,
			};
			const route = await router.route(profile, request, env);
			if (made.length === 0) return route;
			const decisions = [...priorDecisions(request.state), ...made].slice(-STATE_DECISIONS);
			return { ...route, state: { v: 1, decisions } };
		},
	};
	return { definition, targets };
}

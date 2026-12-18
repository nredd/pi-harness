/**
 * pi-subscription-router: `router/<profile>` virtual models that route across
 * available API and subscription models.
 *
 * Wiring only; the logic lives in `router.ts` (chain routing), `exhaustion.ts` (confirmed blocks) and `usage.ts` (collectors). Usage and exhaustion state are process-global so
 * every session in the process, including in-process subagent children that
 * load their own copy of this module, sees the same confirmed blocks.
 */

import { join } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { collectedProviders, collectorFor } from "./collectors.ts";
import {
	type ChainEntry,
	type ConfigResult,
	loadConfig,
	type Profile,
	type ProviderConfig,
	ROUTER_PROVIDER,
	THINKING_LEVELS,
} from "./config.ts";
import { AllowanceCooldown, PROVIDER_DENIED, ProviderDenialLatch } from "./exhaustion.ts";
import { isProviderDenied, parseAllowanceExhaustion } from "./failure.ts";
import { automaticProfiles, resolveFamilies } from "./families.ts";
import { parseAdmitRef, refKey } from "./model-ref.ts";
import { compilePolicy } from "./policy.ts";
import { type Admission, formatDecision, isoSeconds, type RouteDecision, type RouteEnv, Router } from "./router.ts";
import { formatScore } from "./selection.ts";
import { collectorIdFor, type RegistryContext, UsageService } from "./usage.ts";
import { bindViewStore, type ViewStore } from "./view-store.ts";

export {
	type Collector,
	type CollectorHandle,
	type CollectorReading,
	collectedProviders,
	collectorFor,
	registerCollector,
} from "./collectors.ts";

const SHARED_KEY: unique symbol = Symbol.for("pi-subscription-router.shared");
const DECISIONS_KEY: unique symbol = Symbol.for("pi-subscription-router.decisions");

const RPC_ADMIT = "router:rpc:admit";
const RPC_USAGE = "router:rpc:usage";
const EVENT_OUTCOME = "router:outcome";
const EVENT_SUBAGENTS_READY = "subagents:ready";
const ROUTER_SUBCOMMANDS = ["status", "explain", "refresh", "reset"] as const;
const PROMPT_SECTION = "subscription_usage";
const USAGE_GUIDANCE =
	"- Treat usage as decision support. Prefer cheaper models for bounded reconnaissance when capacity is low.";
const USAGE_TOOL_GUIDANCE =
	"- Before subagent fan-out, check current quota with subscription_usage when available; if deferred, discover it with the available tool-search facility first.";
/** Custom session entry type carrying one `RouteDecision`. */
const DECISION_ENTRY = "router:decision";
/** Decisions kept in memory for `/router status`; the session entries are the full record. */
const RECENT_DECISIONS = 5;

/** The usage cache surface consumed by the extension, including routing decisions. */
export type RouterUsage = Pick<UsageService, "get" | "peek" | "decisionFor" | "format" | "formatForPrompt"> &
	Partial<Pick<UsageService, "invalidate" | "configureCollectors" | "stopReads" | "setDenialGuard">>;

/** Explicit dependencies isolate embedded sessions from process-global quota and credentials. */
export interface SubscriptionRouterOptions {
	config: ConfigResult;
	usage: RouterUsage;
	tracker?: ProviderDenialLatch;
	cooldowns?: AllowanceCooldown;
	now?: () => number;
}

interface Shared {
	usage: RouterUsage;
	tracker: ProviderDenialLatch;
	cooldowns: AllowanceCooldown;
	view?: ViewStore;
}

/** Decisions of one requesting session, for `/router status` and persistence de-duplication. */
interface SessionDecisions {
	recent: RouteDecision[];
	persisted: Map<string, string>;
}

/** What a core with request-owned routing passes to `route` instead of the registrant's context. */
interface RequesterContext {
	session?: ExtensionContext;
	appendEntry?: (customType: string, data: unknown) => void;
}

/**
 * Weak session-owned diagnostics shared across disk-loaded copies of this extension, never a
 * model registry. Copies in sibling sessions then agree on what each requester has persisted.
 */
function sessionDecisions(manager: object | undefined): SessionDecisions {
	// A host context without a session manager has no durable owner to key diagnostics on.
	if (!manager) return { recent: [], persisted: new Map() };
	const host = globalThis as typeof globalThis & { [DECISIONS_KEY]?: WeakMap<object, SessionDecisions> };
	host[DECISIONS_KEY] ??= new WeakMap();
	let state = host[DECISIONS_KEY].get(manager);
	if (!state) {
		state = { recent: [], persisted: new Map() };
		host[DECISIONS_KEY].set(manager, state);
	}
	return state;
}

function shared(): Shared {
	const host = globalThis as typeof globalThis & { [SHARED_KEY]?: Partial<Shared> };
	if (!host[SHARED_KEY]) {
		const usage = new UsageService();
		const agentDir = getAgentDir();
		const tracker = new ProviderDenialLatch(join(agentDir, "router-state", "provider-denials"));
		const cooldowns = new AllowanceCooldown();
		host[SHARED_KEY] = { usage, tracker, cooldowns, view: bindViewStore(agentDir, usage) };
	}
	host[SHARED_KEY].cooldowns ??= new AllowanceCooldown();
	return host[SHARED_KEY] as Shared;
}

/** `RouteEnv` backed by the model registry. Retries never confirm evidence here (cuts R2-R4), so it has no `refresh`. */
function routeEnv(ctx: RegistryContext, declarations: Readonly<Record<string, ProviderConfig>>): RouteEnv {
	return {
		resolve: (entry: ChainEntry) => {
			const model = ctx.modelRegistry.find(entry.provider, entry.id);
			return model && ctx.modelRegistry.hasConfiguredAuth(model) ? model : undefined;
		},
		isUnmeasuredSubscription: (model) =>
			collectorFor(collectorIdFor(model.provider, declarations)) === undefined &&
			ctx.modelRegistry.isUsingOAuth?.(model) === true &&
			ctx.modelRegistry.getProvider?.(model.provider)?.auth.oauth?.isSubscription === true,
	};
}

/** Keep only providers a usage collector exists for; the rest have nothing to read or warm. */
function collectedOnly(providers: Iterable<string>, declarations: Readonly<Record<string, ProviderConfig>>): string[] {
	return [...new Set(providers)].filter(
		(provider) => collectorFor(collectorIdFor(provider, declarations)) !== undefined,
	);
}

/** All providers relevant to this session: chains, scoped models and the selection. */
function allSessionProviders(ctx: ExtensionContext, profiles: readonly Profile[]): Set<string> {
	const providers = new Set<string>(profiles.flatMap((profile) => profile.chain.map((entry) => entry.provider)));
	for (const { model } of ctx.scopedModels) providers.add(model.provider);
	if (ctx.model) providers.add(ctx.model.provider);
	return providers;
}

/** Collected providers relevant to this session: chains, scoped models and the selection. */
function sessionProviders(
	ctx: ExtensionContext,
	profiles: readonly Profile[],
	declarations: Readonly<Record<string, ProviderConfig>>,
): string[] {
	return collectedOnly(allSessionProviders(ctx, profiles), declarations);
}

/** Name the usage tool only when this session can call it or discover it through tool search. */
function usageGuidance(selectedTools: readonly string[]): string[] {
	const reachable = selectedTools.includes("subscription_usage") || selectedTools.includes("search_tools");
	return reachable ? [USAGE_GUIDANCE, USAGE_TOOL_GUIDANCE] : [USAGE_GUIDANCE];
}

/** `router:rpc:admit` reply: the admission plus the relative wait the RPC derives from `resetAt`. */
type AdmitReply = Admission & {
	/** Milliseconds until `resetAt`, so callers can arm live timers against elapsed time instead of wall subtraction. */
	waitMs?: number;
};

/** Collected providers that can affect admission for `ref` ("provider/id", "router/<profile>", or "@<profile>"). */
function admitProviders(
	ref: string,
	profiles: ReadonlyMap<string, Profile>,
	declarations: Readonly<Record<string, ProviderConfig>>,
): string[] {
	const parsed = parseAdmitRef(ref);
	if (!parsed) return [];
	const raw =
		parsed.provider === ROUTER_PROVIDER
			? (profiles.get(parsed.id)?.chain.map((entry) => entry.provider) ?? [])
			: [parsed.provider];
	return collectedOnly(raw, declarations);
}

/** Warm cold usage caches in the background; never awaited on the hot path. */
function warm(ctx: ExtensionContext, usage: RouterUsage, providers: readonly string[]): void {
	for (const provider of providers) {
		if (usage.peek(provider)?.status !== "available") void usage.get(ctx, provider);
	}
}

/** Reply on `${channel}:reply:${requestId}` with the pi-subagents RPC envelope. */
function handleRpc(
	pi: ExtensionAPI,
	channel: string,
	fn: (params: Record<string, unknown>) => unknown | Promise<unknown>,
): void {
	pi.events.on(channel, async (raw) => {
		const params = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
		const requestId = typeof params.requestId === "string" ? params.requestId : undefined;
		if (!requestId) return;
		try {
			pi.events.emit(`${channel}:reply:${requestId}`, { success: true, data: await fn(params) });
		} catch (error) {
			pi.events.emit(`${channel}:reply:${requestId}`, {
				success: false,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	});
}

/** Create an isolated router when dependencies are explicit; otherwise share state across real children. */
export function createSubscriptionRouter(options?: SubscriptionRouterOptions): ExtensionFactory {
	return async (pi: ExtensionAPI): Promise<void> => {
		const now = options?.now ?? Date.now;
		const state: Shared = options
			? {
					usage: options.usage,
					tracker: options.tracker ?? new ProviderDenialLatch(),
					cooldowns: options.cooldowns ?? new AllowanceCooldown(),
				}
			: shared();
		const { usage: cache, tracker, cooldowns } = state;
		cache.setDenialGuard?.((provider) => tracker.isDenied(provider));
		// All extension reads, including explicit tool/command/RPC refreshes, go through the same latch.
		const usage: RouterUsage = {
			get: (...args) => {
				const [, provider] = args;
				if (!tracker.isDenied(provider)) return cache.get(...args);
				cache.stopReads?.(provider);
				const at = now();
				return Promise.resolve({
					provider,
					status: "unavailable",
					message: PROVIDER_DENIED,
					windows: [],
					retrievedAt: at,
					expiresAt: at,
				});
			},
			peek: (provider) => (tracker.isDenied(provider) ? undefined : cache.peek(provider)),
			decisionFor: (...args) => cache.decisionFor(...args),
			format: (snapshot) => cache.format(snapshot),
			formatForPrompt: (snapshot) => cache.formatForPrompt(snapshot),
			invalidate: cache.invalidate?.bind(cache),
			configureCollectors: cache.configureCollectors?.bind(cache),
			stopReads: cache.stopReads?.bind(cache),
		};
		const registrantState: SessionDecisions = { recent: [], persisted: new Map() };
		/**
		 * Remember a decision for `/router status` and append it to the session log unless the profile
		 * already persisted that pick. Session entries are never pruned, so this slows growth but is
		 * not a bound (flapping appends).
		 */
		const log = (
			stateOf: () => SessionDecisions,
			append: (type: string, data: RouteDecision) => void,
			decision: RouteDecision,
		): void => {
			// Logging must never fail a route, including a stale requester whose state lookup throws.
			try {
				const state = stateOf();
				state.recent.push(decision);
				if (state.recent.length > RECENT_DECISIONS) state.recent.shift();
				if (state.persisted.get(decision.profile) === decision.chosen) return;
				state.persisted.set(decision.profile, decision.chosen);
				append(DECISION_ENTRY, decision);
			} catch {}
		};
		/** Older cores and raw runtime calls: the registrant logs, as before. */
		const record = (decision: RouteDecision): void =>
			log(
				() => registrantState,
				(type, data) => pi.appendEntry(type, data),
				decision,
			);
		/** Cores with request-owned routing log to the requester, never to a possibly disposed registrant. */
		const recordFor = (requester: Required<RequesterContext>, decision: RouteDecision): void =>
			log(() => sessionDecisions(requester.session.sessionManager), requester.appendEntry, decision);
		const router = new Router(usage, tracker, now, record, cooldowns);
		const config = options?.config ?? (await loadConfig(getAgentDir()));
		const explicit = config.ok ? config.profiles : [];
		const automatic = config.ok && config.auto ? automaticProfiles(explicit) : [];
		const profiles = [...explicit, ...automatic];
		const portable = new Map<string, Profile>();
		let lastBroadcastTiersJson: string | undefined;
		// Register virtual names before Pi selects the startup model. The catalog only
		// becomes available at session start and can change after login or reload.
		function refreshFamilies({ modelRegistry }: RegistryContext): void {
			if (config.ok && automatic.length) resolveFamilies(automatic, modelRegistry, config.providerOrder);
		}
		function refreshTiers(ctx: RegistryContext, forceEmit = false): void {
			refreshFamilies(ctx);
			const { modelRegistry } = ctx;
			if (!modelRegistry?.getRegisteredProviderConfig || !modelRegistry.getRegisteredNativeProvider) return;
			// Restricted children have no extension providers. Share only portable model
			// references, never the registry, credentials or provider configuration.
			const tiers = Object.fromEntries(
				profiles.map((profile) => {
					const chain = profile.chain.filter(
						({ provider }) =>
							!modelRegistry.getRegisteredProviderConfig(provider) &&
							!modelRegistry.getRegisteredNativeProvider(provider),
					);
					// Keep provider order for admission. A preview can go stale before dispatch.
					portable.set(profile.id, { ...profile, chain: [...chain] });
					if (chain.length > 1) {
						const pick = router.pick({ ...profile, chain }, routeEnv({ modelRegistry }, declarations));
						if (pick.ok) chain.unshift(...chain.splice(chain.indexOf(pick.entry), 1));
					}
					return [profile.id, chain.map((entry) => ({ model: refKey(entry), thinking: entry.thinking }))];
				}),
			);
			const serialized = JSON.stringify(tiers);
			if (forceEmit || serialized !== lastBroadcastTiersJson) {
				lastBroadcastTiersJson = serialized;
				pi.events.emit("router:tiers", tiers);
			}
		}
		const declarations = (config.ok ? config.providers : undefined) ?? {};
		usage.configureCollectors?.(declarations);
		const profileById = new Map(profiles.map((profile) => [profile.id, profile]));
		/**
		 * Child sessions share their parent's model runtime and each re-registers `router/*` into it,
		 * so a registered route can outlive this session and serve its siblings and parent. Its
		 * extension ctx dies with this session; the registry fronts the shared runtime and does not.
		 */
		let registry: RegistryContext | undefined;

		for (const profile of profiles) {
			compilePolicy(profile);
			pi.registerVirtualModel({
				provider: ROUTER_PROVIDER,
				id: profile.id,
				name: profile.name,
				thinkingLevels: THINKING_LEVELS,
				route: async (request, ctx) => {
					// Stock builds `ctx` for the session that REGISTERED the route, which may not be the asker (cuts R2-R4, #1720), so a
					// retry never confirms, marks or switches: `Router.route` retains or refuses it before consulting the requester.
					if (request.reason === "retry")
						return router.route(profile, request, routeEnv(registry ?? ctx, declarations));
					// The registering session and its event bus may already be disposed.
					refreshFamilies(registry ?? ctx);
					if (!profile.chain.length)
						throw new Error(
							`router/${profile.id}: no available model matches this tier. Check /login and /router status.`,
						);
					const { session, appendEntry } = ctx as RequesterContext;
					const env = routeEnv(registry ?? ctx, declarations);
					// `in`, not a read: a stale session's `sessionManager` getter throws. A partial host without one has no owner to key on.
					if (!session || !appendEntry || !("sessionManager" in session)) return router.route(profile, request, env);
					const requester = { session, appendEntry };
					return router.route(profile, request, env, (decision) => recordFor(requester, decision));
				},
			});
		}

		pi.on("session_start", (_event, ctx) => {
			registry = { modelRegistry: ctx.modelRegistry };
			refreshTiers(registry, true);
			// A new or resumed session has no durable decision yet; its first pick must persist.
			registrantState.persisted.clear();
			sessionDecisions(ctx.sessionManager).persisted.clear();
			if (!config.ok) ctx.ui.notify(`subscription-router: ignoring config. ${config.error}`, "error");
			if (automatic.length && !profiles.some((profile) => profile.chain.length)) {
				ctx.ui.notify("No available models match the router tiers. Use /login, then check /router status.", "info");
			}
			warm(ctx, usage, sessionProviders(ctx, profiles, declarations));
			void state.view?.schedule();
		});

		const resetSessionState = (_event: unknown, ctx: ExtensionContext): void => {
			registrantState.persisted.clear();
			sessionDecisions(ctx.sessionManager).persisted.clear();
			refreshTiers(ctx);
		};
		pi.on("session_tree", resetSessionState);
		pi.on("session_compact", resetSessionState);

		pi.events.on(EVENT_SUBAGENTS_READY, () => {
			if (registry) refreshTiers(registry, true);
		});

		// Cached data only: a slow usage endpoint must not delay the turn. Coarse
		// buckets keep the section stable so the prompt-cache prefix survives.
		pi.on("before_agent_start", (event, ctx) => {
			refreshTiers(ctx);
			const providers = sessionProviders(ctx, profiles, declarations);
			warm(ctx, usage, providers);
			if (providers.length === 0) return;
			const lines = providers.map((provider) => `- ${provider}: ${usage.formatForPrompt(usage.peek(provider))}`);
			event.systemPromptOptions.sections[PROMPT_SECTION] = [
				...lines,
				...usageGuidance(event.systemPromptOptions.selectedTools),
			].join("\n");
		});

		const observeOutcome = (
			message: { provider: string; model: string; stopReason: string; errorMessage?: string },
			ctx: RegistryContext,
		): boolean | undefined => {
			if (message.stopReason === "aborted") return undefined;
			if (message.stopReason === "error") {
				if (isProviderDenied(message.errorMessage)) return router.denyProvider(message.provider);
				if (collectorFor(collectorIdFor(message.provider, declarations)) === undefined) {
					const observedAt = now();
					const exhaustion = parseAllowanceExhaustion(message.errorMessage, observedAt);
					if (exhaustion) {
						const env = routeEnv(ctx, declarations);
						const model = env.resolve({ provider: message.provider, id: message.model });
						if (model && env.isUnmeasuredSubscription?.(model)) {
							cooldowns.record(message.provider, observedAt, exhaustion.resetAt);
						}
					}
				}
				return undefined;
			}
			const env = routeEnv(ctx, declarations);
			const model = env.resolve({ provider: message.provider, id: message.model });
			if (model && env.isUnmeasuredSubscription?.(model)) cooldowns.clear(message.provider);
			return undefined;
		};

		pi.on("message_end", (event, ctx) => {
			const { message } = event;
			if (message.role !== "assistant") return;
			const deniedFirst = observeOutcome(message, ctx);
			if (deniedFirst !== undefined) {
				// Replace before core checks retryability: arbitrary response text may match its retry pattern.
				return { message: { ...message, errorMessage: deniedFirst ? PROVIDER_DENIED : "Provider request stopped." } };
			}
		});

		pi.events.on(EVENT_OUTCOME, (raw) => {
			if (!registry || !raw || typeof raw !== "object") return;
			const event = raw as Record<string, unknown>;
			if (typeof event.provider !== "string" || typeof event.model !== "string" || typeof event.stopReason !== "string")
				return;
			observeOutcome(
				{
					provider: event.provider,
					model: event.model,
					stopReason: event.stopReason,
					errorMessage: typeof event.errorMessage === "string" ? event.errorMessage : undefined,
				},
				registry,
			);
		});

		pi.on("session_shutdown", async () => {
			await state.view?.flush();
		});

		// No `agent_before_settle` handler (owner-approved cut R1, #1720): a terminal quota error is never confirmed,
		// omitted or continued here, so the original error stands and only a fresh user request retries.

		pi.registerTool({
			name: "subscription_usage",
			label: "Subscription Usage",
			description:
				"Inspect subscription quota windows. Exhausted windows are skipped by router/* models until they reset.",
			promptSnippet: "Inspect subscription quota before expensive subagent fan-out",
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
			parameters: Type.Object({
				provider: Type.Optional(Type.String({ description: "Provider to inspect. Omit for every relevant provider." })),
				refresh: Type.Optional(Type.Boolean({ description: "Request a live refresh. Limited to once per minute." })),
			}),
			async execute(_id, params, signal, _update, ctx) {
				const providers = params.provider ? [params.provider] : sessionProviders(ctx, profiles, declarations);
				const snapshots = await Promise.all(
					providers.map((provider) => usage.get(ctx, provider, { force: params.refresh, signal })),
				);
				const lines = snapshots.map((snapshot) => `${snapshot.provider}: ${usage.format(snapshot)}`);
				return {
					content: [{ type: "text", text: lines.join("\n") || "No subscription providers in use." }],
					details: { snapshots },
				};
			},
		});

		pi.registerCommand("router", {
			description:
				"Subscription router: status, explain <profile> [--json], refresh, or reset LOCAL provider denials and cooldowns",
			getArgumentCompletions: (argumentPrefix) => {
				const firstSpace = argumentPrefix.indexOf(" ");
				if (firstSpace === -1) {
					const matches = ROUTER_SUBCOMMANDS.filter((cmd) => cmd.startsWith(argumentPrefix)).map((cmd) => ({
						value: cmd,
						label: cmd,
					}));
					return matches.length > 0 ? matches : null;
				}
				if (argumentPrefix.slice(0, firstSpace) !== "explain") return null;
				const rest = argumentPrefix.slice(firstSpace + 1);
				const secondSpace = rest.indexOf(" ");
				if (secondSpace === -1) {
					const matches = profiles
						.filter((profile) => profile.id.startsWith(rest))
						.map((profile) => ({ value: `explain ${profile.id}`, label: profile.id, description: profile.name }));
					return matches.length > 0 ? matches : null;
				}
				const id = rest.slice(0, secondSpace);
				const flagPrefix = rest.slice(secondSpace + 1);
				if (!profileById.has(id) || !"--json".startsWith(flagPrefix)) return null;
				return [{ value: `explain ${id} --json`, label: "--json" }];
			},
			handler: async (args, ctx) => {
				refreshTiers(ctx);
				const action = args.trim() || "status";
				if (action.split(/\s+/)[0] === "explain") {
					const [, rawId, ...flags] = action.split(/\s+/);
					if (!rawId || flags.length > 1 || (flags.length === 1 && flags[0] !== "--json")) {
						ctx.ui.notify("subscription-router: expected explain <profile> [--json]", "error");
						return;
					}
					const id = rawId.replace(/^(?:@|router\/)/, "");
					const profile = profileById.get(id);
					if (!profile) {
						ctx.ui.notify(`subscription-router: unknown profile '${id}'`, "error");
						return;
					}
					const evaluation = router.explain(profile, routeEnv(ctx, declarations));
					const json = JSON.stringify(evaluation, null, 2);
					ctx.ui.notify(
						flags.length
							? json
							: `Cached fresh-dispatch forecast router/${id} -> ${evaluation.chosen ?? "exhausted"}\n${json}`,
						"info",
					);
					return;
				}
				if (action === "reset") {
					tracker.clear();
					cooldowns.clear();
					ctx.ui.notify(
						"subscription-router: cleared LOCAL provider denials and cooldowns; provider state unchanged",
						"info",
					);
					return;
				}
				if (action !== "status" && action !== "refresh") {
					ctx.ui.notify(
						`subscription-router: unknown action "${action}" (status, explain <profile> [--json], refresh, reset)`,
						"error",
					);
					return;
				}
				const providers = sessionProviders(ctx, profiles, declarations);
				const snapshots =
					action === "refresh"
						? await Promise.all(providers.map((provider) => usage.get(ctx, provider, { force: true })))
						: providers.flatMap((provider) => {
								const snapshot = usage.peek(provider);
								return snapshot ? [snapshot] : [];
							});
				const env = routeEnv(ctx, declarations);
				const lines = snapshots.map((snapshot) => `${snapshot.provider}: ${usage.format(snapshot)}`);
				const deniedProviders = [...allSessionProviders(ctx, profiles)]
					.sort()
					.filter((provider) => tracker.isDenied(provider));
				if (deniedProviders.length > 0) {
					lines.push(`denied providers: ${deniedProviders.join(", ")}`);
				}
				const activeCooldowns = cooldowns.active(now());
				if (activeCooldowns.length > 0) {
					lines.push(
						"active cooldowns:",
						...activeCooldowns.map(
							({ provider, resetAt }) =>
								`  ${provider}: ${resetAt === undefined ? "default cooldown" : `until ${isoSeconds(resetAt)}`}`,
						),
					);
				}
				for (const profile of profiles) {
					if (!profile.chain.length) {
						lines.push(`router/${profile.id}: no available model matches this tier`);
						continue;
					}
					const picked = router.pick(profile, env);
					lines.push(
						`router/${profile.id} (${profile.policy?.kind ?? profile.strategy ?? "ordered"}) -> ${picked.ok ? refKey(picked.entry) : "exhausted"}`,
					);
					if (picked.ok) {
						for (const candidate of picked.candidates)
							lines.push(`  ${refKey(candidate.entry)}: ${formatScore(candidate.score)}`);
					}
					for (const block of picked.blocked) lines.push(`  ${refKey(block.entry)}: ${block.reason}`);
				}
				const own = sessionDecisions(ctx.sessionManager).recent;
				const decisions = own.length > 0 ? own : registrantState.recent;
				if (decisions.length > 0) {
					lines.push("last decisions (newest last):", ...decisions.map(formatDecision));
				}
				ctx.ui.notify(lines.join("\n"), "info");
			},
		});

		// `{ model: "provider/id", refresh?: boolean, portable?: boolean }` -> `Admission`.
		// Portable requests only consider providers available to a child without extensions.
		handleRpc(pi, RPC_ADMIT, async (params): Promise<AdmitReply> => {
			const ctx = registry;
			const ref = typeof params.model === "string" ? params.model : "";
			if (ctx) refreshTiers(ctx);
			const pool = params.portable === true ? portable : profileById;
			const denied = router.admitDenial(ref, pool);
			if (denied) return denied;
			if (!ctx) return { ok: true };
			if (params.refresh === true) {
				await Promise.all(admitProviders(ref, pool, declarations).map((provider) => usage.get(ctx, provider)));
			}
			const admission = router.admit(ref, pool, routeEnv(ctx, declarations));
			if (admission.ok || admission.resetAt === undefined) return admission;
			return { ...admission, waitMs: Math.max(0, admission.resetAt - now()) };
		});

		const rpcProviders = () => [...new Set([...collectedProviders(), ...Object.keys(declarations)])];
		handleRpc(pi, RPC_USAGE, async (params) => {
			const ctx = registry;
			if (params.refresh === true && ctx) {
				await Promise.all(rpcProviders().map((provider) => usage.get(ctx, provider)));
			}
			return {
				snapshots: rpcProviders().flatMap((provider) => {
					const snapshot = usage.peek(provider);
					return snapshot ? [snapshot] : [];
				}),
			};
		});
	};
}

export default createSubscriptionRouter();

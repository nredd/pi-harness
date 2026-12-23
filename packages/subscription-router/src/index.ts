/**
 * pi-subscription-router: `router/<profile>` virtual models that route across
 * available API and subscription models.
 *
 * Wiring only; the logic lives in `router.ts` (chain routing), `exhaustion.ts` (confirmed blocks) and `usage.ts` (collectors). Usage and exhaustion state are process-global so
 * every session in the process, including in-process subagent children that
 * load their own copy of this module, sees the same confirmed blocks.
 */

import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	buildSessionContext,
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
	resolveQuotaGroup,
	THINKING_LEVELS,
} from "./config.ts";
import { ConsumerCollectors } from "./consumer-collectors.ts";
import { DiversityQueue } from "./diversity.ts";
import { AllowanceCooldown, PROVIDER_DENIED, ProviderDenialLatch } from "./exhaustion.ts";
import {
	forecastOf,
	formatCause,
	formatDecision,
	formatLearned,
	formatProfile,
	formatUnobserved,
	isLearnedWindow,
} from "./explain.ts";
import { isProviderDenied, parseAllowanceExhaustion } from "./failure.ts";
import { automaticProfiles, resolveFamilies, subscriptionOAuthProviders } from "./families.ts";
import { type InspectorReport, openInspector } from "./inspector-client.ts";
import { parseAdmitRef, refKey } from "./model-ref.ts";
import { compilePolicy } from "./policy.ts";
import {
	type Admission,
	isoSeconds,
	lastAnswer,
	type PreviousResponse,
	type RouteDecision,
	type RouteEnv,
	Router,
} from "./router.ts";
import { cooldownRows, providerRows, type RouterSection, relativeReset, renderRouterSections } from "./status-view.ts";
import {
	collectorIdFor,
	type RegistryContext,
	UsageService,
	type UsageSnapshot,
	type UsageSpanSource,
	unmeasured,
} from "./usage.ts";
import type { ProviderDisplay } from "./view.ts";
import { bindViewStore, type ViewStore } from "./view-store.ts";
import { billableTokens, FileVirtualUsageStore, VirtualUsageLedger } from "./virtual-usage.ts";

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
const REPORT_STATUS_KEY = "subscription-router-inspector";
/** Shown when no session-kit inspector claims a TUI report, or the one that did fails to mount. */
const INSPECTOR_UNAVAILABLE = "Router report unavailable: the session-kit inspector did not open";
/** The TUI status for a failed refresh; the exception text may be long or span lines. */
const REFRESH_FAILED = "Router usage refresh failed";
const ROUTER_SUBCOMMANDS = ["status", "explain", "pin", "unpin", "refresh", "reset"] as const;
const PIN_ENTRY = "router:pin";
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
	virtualUsage?: VirtualUsageLedger;
	diversity?: DiversityQueue;
	/**
	 * The responses already ledgered, by message object. Sessions that report one response twice (a child's own
	 * `message_end` and its parent's forwarded `router:outcome`) must share one, as the sessions of a process do;
	 * each session gets its own when omitted.
	 */
	observedUsage?: WeakMap<object, { tokens: number; usd: number }>;
	now?: () => number;
}

interface Shared {
	usage: RouterUsage;
	tracker: ProviderDenialLatch;
	cooldowns: AllowanceCooldown;
	virtualUsage: VirtualUsageLedger;
	diversity: DiversityQueue;
	/** Usage already ledgered per observed message object, so a repeat adds only what it newly reports. */
	observedUsage: WeakMap<object, { tokens: number; usd: number }>;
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

const DEFAULT_VIRTUAL_DISPLAY: Readonly<Record<string, ProviderDisplay>> = Object.freeze({
	"google-ai-ultra": { full: "Google AI Ultra", compact: "Ultra" },
	xai: { full: "xAI", compact: "xAI" },
	"github-copilot": { full: "GitHub Copilot", compact: "Copilot" },
	openai: { full: "OpenAI", compact: "OAI" },
});

function shared(): Shared {
	const host = globalThis as typeof globalThis & { [SHARED_KEY]?: Partial<Shared> };
	if (!host[SHARED_KEY]) {
		const usage = new UsageService();
		const agentDir = getAgentDir();
		const tracker = new ProviderDenialLatch(join(agentDir, "router-state", "provider-denials"));
		const cooldowns = new AllowanceCooldown();
		const virtualUsage = new VirtualUsageLedger(new FileVirtualUsageStore(agentDir));
		const diversity = new DiversityQueue();
		const observedUsage: Shared["observedUsage"] = new WeakMap();
		host[SHARED_KEY] = {
			usage,
			tracker,
			cooldowns,
			virtualUsage,
			diversity,
			observedUsage,
			view: bindViewStore(agentDir, usage),
		};
	}
	host[SHARED_KEY].cooldowns ??= new AllowanceCooldown();
	host[SHARED_KEY].virtualUsage ??= new VirtualUsageLedger(new FileVirtualUsageStore(getAgentDir()));
	host[SHARED_KEY].diversity ??= new DiversityQueue();
	host[SHARED_KEY].observedUsage ??= new WeakMap();
	return host[SHARED_KEY] as Shared;
}

function isModelSubscriptionOAuth(ctx: RegistryContext, model: Model<Api>): boolean {
	return (
		ctx.modelRegistry?.isUsingOAuth?.(model) === true &&
		ctx.modelRegistry?.getProvider?.(model.provider)?.auth.oauth?.isSubscription === true
	);
}

/** `RouteEnv` backed by the model registry. Retries never confirm evidence here (cuts R2-R4), so it has no `refresh`. */
function routeEnv(ctx: RegistryContext, declarations: Readonly<Record<string, ProviderConfig>>): RouteEnv {
	return {
		resolve: (entry: ChainEntry) => {
			const model = ctx.modelRegistry?.find?.(entry.provider, entry.id);
			return model && ctx.modelRegistry.hasConfiguredAuth(model) ? model : undefined;
		},
		isSubscriptionOAuth: (model) => isModelSubscriptionOAuth(ctx, model),
		quotaGroup: (model) => {
			const subOAuth = isModelSubscriptionOAuth(ctx, model) ? new Set([model.provider]) : undefined;
			return resolveQuotaGroup(model.provider, declarations, subOAuth);
		},
	};
}

/** Resolve providers to the unique provider IDs whose collector may measure them (including `quotaGroup` peers). */
function collectedOnly(
	providers: Iterable<string>,
	collectors: ConsumerCollectors,
	subOAuth: ReadonlySet<string>,
): string[] {
	const resolved: string[] = [];
	const seen = new Set<string>();
	for (const provider of providers) {
		const target = collectors.resolve(provider, subOAuth).binding?.target;
		if (target && !seen.has(target)) {
			seen.add(target);
			resolved.push(target);
		}
	}
	return resolved;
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
	collectors: ConsumerCollectors,
): string[] {
	return collectedOnly(allSessionProviders(ctx, profiles), collectors, subscriptionOAuthProviders(ctx.modelRegistry));
}

/** Name the usage tool only when this session can call it or discover it through tool search. */
function usageGuidance(selectedTools: readonly string[]): string[] {
	const reachable = selectedTools.includes("subscription_usage") || selectedTools.includes("search_tools");
	return reachable ? [USAGE_GUIDANCE, USAGE_TOOL_GUIDANCE] : [USAGE_GUIDANCE];
}

/**
 * Physical model of the latest successful response in the session's projected context: what the host passes a
 * route as `previous`. The host reads the compaction-aware projection, not the raw branch, so a response a
 * compaction summarized away is no incumbent. Failed and aborted responses are skipped, and a model that is no
 * longer registered is no incumbent. Its clocks are the ones a route reads (`lastAnswer`, `router.ts`).
 */
function lastAnswered(ctx: ExtensionContext): PreviousResponse | undefined {
	const answer = lastAnswer(buildSessionContext(ctx.sessionManager.getBranch()).messages);
	if (!answer) return undefined;
	const { message, answeredAt, failedAt } = answer;
	return ctx.modelRegistry.find(message.provider, message.model)
		? { provider: message.provider, id: message.model, answeredAt, failedAt }
		: undefined;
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
	collectors: ConsumerCollectors,
	subOAuth: ReadonlySet<string>,
): string[] {
	const parsed = parseAdmitRef(ref);
	if (!parsed) return [];
	const raw =
		parsed.provider === ROUTER_PROVIDER
			? (profiles.get(parsed.id)?.chain.map((entry) => entry.provider) ?? [])
			: [parsed.provider];
	return collectedOnly(raw, collectors, subOAuth);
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
					virtualUsage: options.virtualUsage ?? new VirtualUsageLedger(undefined, now),
					diversity: options.diversity ?? new DiversityQueue(now),
					observedUsage: options.observedUsage ?? new WeakMap(),
				}
			: shared();
		const { usage: cache, tracker, cooldowns, virtualUsage, diversity } = state;
		const config = options?.config ?? (await loadConfig(getAgentDir()));
		const declarations = (config.ok ? config.providers : undefined) ?? {};
		const collectors = new ConsumerCollectors(declarations);
		const autoEnabled = config.ok && config.auto === true;
		let registry: RegistryContext | undefined;

		const groupHasCollector = (provider: string, subOAuth: ReadonlySet<string>): boolean =>
			collectors.resolve(provider, subOAuth).binding !== undefined;

		/**
		 * A subscription whose limit can only be learned from its refusals: ledgered (`auto`), measured by no
		 * collector, and with no declared windows, which would be the user's own statement of the limit.
		 */
		const learnsLimit = (provider: string, subOAuth: ReadonlySet<string>): boolean =>
			autoEnabled &&
			subOAuth.has(provider) &&
			declarations[provider]?.windows === undefined &&
			!groupHasCollector(provider, subOAuth);

		/** The ledger's reading of `provider` at `at`: a routing decision's instant, else a clock read. */
		const virtualSnapshotFor = (provider: string, at = now()): UsageSnapshot<UsageSpanSource> | undefined => {
			const subOAuth = subscriptionOAuthProviders(registry?.modelRegistry);
			const declaredWindows = declarations[provider]?.windows;
			if (declaredWindows === undefined && !subOAuth.has(provider)) return undefined;
			const group = resolveQuotaGroup(provider, declarations, subOAuth);
			return virtualUsage.snapshotFor({
				provider,
				quotaGroup: group,
				declaredWindows,
				learns: learnsLimit(provider, subOAuth),
				now: at,
			});
		};

		cache.setDenialGuard?.((provider) => tracker.isDenied(provider));
		// All extension reads, including explicit tool/command/RPC refreshes, go through the same latch and the same
		// collector consent: a collector no profile opted in to is never read, not even from the shared cache.
		const usage: RouterUsage = {
			get: (ctx, provider, options) => {
				const unavailable = (message: string): Promise<UsageSnapshot> => {
					const at = now();
					return Promise.resolve({
						provider,
						status: "unavailable",
						message,
						windows: [],
						retrievedAt: at,
						expiresAt: at,
					});
				};
				if (tracker.isDenied(provider)) {
					cache.stopReads?.(provider);
					return unavailable(PROVIDER_DENIED);
				}
				const { binding, withheld } = collectors.resolve(provider);
				if (withheld) return unavailable(collectors.offNotice(withheld));
				return binding
					? cache.get(ctx, binding.target, { ...options, registration: binding.registration })
					: Promise.resolve(unmeasured(provider, now()));
			},
			peek: (provider, at) => {
				if (tracker.isDenied(provider)) return undefined;
				const { binding } = collectors.resolve(provider);
				const reading = binding ? cache.peek(binding.target, at, binding.registration) : undefined;
				return reading ?? (virtualSnapshotFor(provider, at) as UsageSnapshot | undefined);
			},
			// The reading and its verdict are judged at one instant: the decision's `at`.
			decisionFor: (model, snapshot, at) => {
				const reading = snapshot ?? usage.peek(model.provider, at);
				// Without a reading the cache would look for its own, past this router's resolution.
				return reading ? cache.decisionFor(model, reading, at) : { block: false };
			},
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
		const router = new Router(usage, tracker, now, record, cooldowns, diversity);
		const explicit = config.ok ? config.profiles : [];
		const automatic = config.ok && config.auto ? automaticProfiles(explicit, config.tierCollectors) : [];
		const profiles = [...explicit, ...automatic];
		// Explicit chains are known before a session supplies sign-ins; `refreshFamilies` recomputes consent.
		collectors.refresh(profiles, new Set());
		const portable = new Map<string, Profile>();
		let lastBroadcastTiersJson: string | undefined;
		// Register virtual names before Pi selects the startup model. The catalog only
		// becomes available at session start and can change after login or reload.
		function refreshFamilies(ctx: RegistryContext): void {
			const subOAuth = subscriptionOAuthProviders(ctx.modelRegistry);
			if (config.ok && automatic.length)
				resolveFamilies(automatic, ctx.modelRegistry, config.providerOrder, declarations);
			collectors.refresh(profiles, subOAuth);
		}
		// The admission bus belongs to this extension instance's owning session.
		const pins = new Map<string, string>();
		const applyPin = (tier: string, model: string | null): void => {
			if (model === null) pins.delete(tier);
			else pins.set(tier, model);
		};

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
						const { chosen } = router.decide({ ...profile, chain }, routeEnv({ modelRegistry }, declarations));
						if (chosen) chain.unshift(...chain.splice(chain.indexOf(chosen.entry), 1));
					}
					return [profile.id, chain.map((entry) => ({ model: refKey(entry), thinking: entry.thinking }))];
				}),
			);
			// Retain removed pinned tiers as empty previews so dispatch can reach admission.
			for (const tier of pins.keys()) {
				if (!Object.hasOwn(tiers, tier)) Object.defineProperty(tiers, tier, { value: [], enumerable: true });
			}
			const serialized = JSON.stringify(tiers);
			if (forceEmit || serialized !== lastBroadcastTiersJson) {
				lastBroadcastTiersJson = serialized;
				pi.events.emit("router:tiers", tiers);
			}
		}
		usage.configureCollectors?.(declarations);
		const profileById = new Map(profiles.map((profile) => [profile.id, profile]));

		const pinRows = (tier: string, model: string, env: RouteEnv): string[] => {
			const bound = router.admitPin(tier, model, profileById.get(tier), env);
			const restricted = router.admitPin(tier, model, portable.get(tier), env);
			return [
				bound.refusal ?? `Pinned tier @${tier} -> ${model}: eligible.`,
				...(restricted.refusal && restricted.refusal !== bound.refusal ? [`Portable: ${restricted.refusal}`] : []),
			];
		};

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

		let stopReporting: (() => void) | undefined;
		pi.on("session_start", (event, ctx) => {
			pins.clear();
			if (event?.reason === "startup" || event?.reason === "resume" || event?.reason === "reload") {
				// A fork can copy custom entries; only the session that wrote them may replay them.
				const sessionId = ctx.sessionManager?.getSessionId?.();
				for (const entry of ctx.sessionManager?.getEntries?.() ?? []) {
					if (entry.type !== "custom" || entry.customType !== PIN_ENTRY) continue;
					const data = entry.data as { sessionId?: string; tier?: string; model?: string | null } | undefined;
					if (!data || !sessionId || data.sessionId !== sessionId || typeof data.tier !== "string") continue;
					if (data.model === null || typeof data.model === "string") applyPin(data.tier, data.model);
				}
			}
			stopReporting?.();
			stopReporting = tracker.reportTo((message) => {
				if (ctx.hasUI) ctx.ui.notify(message, "error");
				else process.stderr.write(`${message}\n`);
			});
			registry = { modelRegistry: ctx.modelRegistry };
			refreshTiers(registry, true);
			// A new or resumed session has no durable decision yet; its first pick must persist.
			registrantState.persisted.clear();
			sessionDecisions(ctx.sessionManager).persisted.clear();
			if (!config.ok) ctx.ui.notify(`subscription-router: ignoring config. ${config.error}`, "error");
			if (automatic.length && !profiles.some((profile) => profile.chain.length)) {
				ctx.ui.notify("No available models match the router tiers. Use /login, then check /router status.", "info");
			}
			warm(ctx, usage, sessionProviders(ctx, profiles, collectors));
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
			const providers = sessionProviders(ctx, profiles, collectors);
			warm(ctx, usage, providers);
			if (providers.length === 0) return;
			const lines = providers.map((provider) => `- ${provider}: ${usage.formatForPrompt(usage.peek(provider))}`);
			event.systemPromptOptions.sections[PROMPT_SECTION] = [
				...lines,
				...usageGuidance(event.systemPromptOptions.selectedTools),
			].join("\n");
		});

		/**
		 * Account one physical response. Every tracked request counts once with the usage it reports; a response
		 * that reports none counts as a request with nothing estimated (#1863). An aborted request counts only when
		 * it reports billable usage, and is never evidence that an allowance recovered. A repeat of the same
		 * `messageRef` adds only usage it newly reports, never another request.
		 */
		const observeOutcome = (
			message: {
				provider: string;
				model: string;
				stopReason: string;
				errorMessage?: string;
				usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };
				timestamp?: number;
				messageRef?: object;
			},
			ctx: RegistryContext,
		): boolean | undefined => {
			const failed = message.stopReason === "error";
			if (failed && isProviderDenied(message.errorMessage)) return router.denyProvider(message.provider);
			const aborted = message.stopReason === "aborted";
			const rawCost = message.usage?.cost?.total;
			let tokens = billableTokens(message.usage);
			let usd = typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost > 0 ? rawCost : 0;
			if (aborted && tokens === 0) return undefined;
			let requests = 1;
			if (message.messageRef) {
				const seen = state.observedUsage.get(message.messageRef);
				if (seen && (failed || (tokens <= seen.tokens && usd <= seen.usd))) return undefined;
				state.observedUsage.set(message.messageRef, {
					tokens: Math.max(tokens, seen?.tokens ?? 0),
					usd: Math.max(usd, seen?.usd ?? 0),
				});
				if (seen) {
					requests = 0;
					tokens = Math.max(0, tokens - seen.tokens);
					usd = Math.max(0, usd - seen.usd);
				}
			}
			const env = routeEnv(ctx, declarations);
			const resolved = env.resolve({ provider: message.provider, id: message.model });
			const subOAuth = resolved && env.isSubscriptionOAuth?.(resolved) === true;
			const oauth = new Set(subOAuth ? [message.provider] : []);
			const group = resolveQuotaGroup(message.provider, declarations, subOAuth ? oauth : undefined);
			const hasDeclaredWindows = declarations[message.provider]?.windows !== undefined;
			const learns = learnsLimit(message.provider, oauth);
			if (failed) {
				if (!groupHasCollector(message.provider, oauth)) {
					const observedAt = now();
					const exhaustion = parseAllowanceExhaustion(message.errorMessage, observedAt);
					if (exhaustion && (subOAuth || hasDeclaredWindows)) {
						cooldowns.record(group, observedAt, exhaustion.resetAt);
						virtualUsage.clamp(group, observedAt, exhaustion.resetAt);
						// A wording that names no period length teaches nothing: the clamp alone stands.
						if (learns && exhaustion.periodMs !== undefined)
							virtualUsage.learn(group, observedAt, exhaustion.periodMs, exhaustion.resetAt, exhaustion.unit);
					}
				}
				return undefined;
			}
			const isVirtualTracked =
				hasDeclaredWindows || (autoEnabled && subOAuth && !groupHasCollector(message.provider, oauth));
			if (!aborted && (subOAuth || hasDeclaredWindows)) {
				cooldowns.clear(group);
				virtualUsage.clearClamp(group);
			}
			if (isVirtualTracked) {
				const at =
					typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : now();
				virtualUsage.record({ quotaGroup: group, modelId: message.model, at, requests, tokens, usd, learns });
			}
			return undefined;
		};

		pi.on("message_end", (event, ctx) => {
			const { message } = event;
			if (message.role !== "assistant") return;
			const deniedFirst = observeOutcome(
				{
					provider: message.provider,
					model: message.model,
					stopReason: message.stopReason,
					errorMessage: message.errorMessage,
					usage: message.usage,
					timestamp: message.timestamp,
					messageRef: message,
				},
				ctx,
			);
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
			const rawUsage =
				event.usage && typeof event.usage === "object" && !Array.isArray(event.usage)
					? (event.usage as {
							input?: number;
							output?: number;
							cacheRead?: number;
							cacheWrite?: number;
							cost?: { total?: number };
						})
					: undefined;
			observeOutcome(
				{
					provider: event.provider,
					model: event.model,
					stopReason: event.stopReason,
					errorMessage: typeof event.errorMessage === "string" ? event.errorMessage : undefined,
					usage: rawUsage,
					timestamp: typeof event.timestamp === "number" ? event.timestamp : undefined,
					messageRef: event.messageRef && typeof event.messageRef === "object" ? event.messageRef : undefined,
				},
				registry,
			);
		});

		pi.on("session_shutdown", async () => {
			stopReporting?.();
			stopReporting = undefined;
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
				const providers = params.provider ? [params.provider] : sessionProviders(ctx, profiles, collectors);
				const snapshots = await Promise.all(
					providers.map((provider) => usage.get(ctx, provider, { force: params.refresh, signal })),
				);
				const lines = snapshots.map((snapshot) => `${snapshot.provider}: ${usage.format(snapshot)}`);
				return {
					content: [
						{
							type: "text",
							text:
								lines.join("\n") ||
								collectors.notices(allSessionProviders(ctx, profiles)).join("\n") ||
								"No subscription providers in use.",
						},
					],
					details: { snapshots },
				};
			},
		});

		const reportEpochs = new WeakMap<object, object>();
		pi.registerCommand("router", {
			description:
				"Subscription router: status, explain, pin, unpin, refresh, or reset LOCAL provider denials, cooldowns and learned limits",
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
				const session = ctx.sessionManager ?? ctx;
				const epoch = {};
				reportEpochs.set(session, epoch);
				refreshTiers(ctx);
				const tui = ctx.mode === "tui";
				if (tui) ctx.ui.setStatus(REPORT_STATUS_KEY, undefined);
				const superseded = (): boolean => reportEpochs.get(session) !== epoch;
				/** Without an inspector: a short status in the TUI, never chat; the full notice elsewhere. */
				const fallback = (
					body: string,
					level: "info" | "error",
					status = level === "error" ? body : INSPECTOR_UNAVAILABLE,
				): void => {
					if (tui) ctx.ui.setStatus(REPORT_STATUS_KEY, status);
					else ctx.ui.notify(body, level);
				};
				const deliver = (report: InspectorReport, level: "info" | "error", body = report.body): void => {
					const handle = openInspector(pi, ctx, report);
					if (!handle) fallback(body, level);
					else
						handle.onFailure?.(() => {
							if (!superseded()) fallback(body, level);
						});
				};
				const action = args.trim() || "status";
				const [verb, tier, model, ...extra] = action.split(/\s+/);
				if (verb === "pin" || verb === "unpin") {
					if (!tier || extra.length || (verb === "pin" ? !model : model !== undefined)) {
						ctx.ui.notify("Expected pin <tier> <provider/model> or unpin <tier>.", "error");
						return;
					}
					const id = tier.replace(/^(?:@|router\/)/, "");
					if (model && !profileById.get(id)?.chain.some((entry) => refKey(entry) === model)) {
						ctx.ui.notify(`${model} is not a chain member of tier @${id}.`, "error");
						return;
					}
					if (!model && !pins.has(id)) {
						ctx.ui.notify(`Tier @${id} is not pinned.`, "info");
						return;
					}
					pi.appendEntry(PIN_ENTRY, { sessionId: ctx.sessionManager.getSessionId(), tier: id, model: model ?? null });
					applyPin(id, model ?? null);
					refreshTiers(ctx);
					ctx.ui.notify(
						model ? pinRows(id, model, routeEnv(ctx, declarations)).join("\n") : `Unpinned tier @${id}.`,
						"info",
					);
					return;
				}
				if (verb === "explain") {
					const explainError = (body: string): void => deliver({ title: "Router explain", body }, "error");
					const [, rawId, ...flags] = action.split(/\s+/);
					if (!rawId || flags.length > 1 || (flags.length === 1 && flags[0] !== "--json")) {
						explainError("subscription-router: expected explain <profile> [--json]");
						return;
					}
					const id = rawId.replace(/^(?:@|router\/)/, "");
					const profile = profileById.get(id);
					const env = routeEnv(ctx, declarations);
					const pin = pins.get(id);
					const subagentPin = pin ? { model: pin, details: pinRows(id, pin, env) } : undefined;
					const pinDetails = subagentPin?.details ?? [];
					if (!profile) {
						if (subagentPin && flags.length) {
							const body = JSON.stringify({ subagentPin }, null, 2);
							deliver({ title: "Router explain", body, copyText: body }, "error");
						} else explainError(subagentPin ? pinDetails.join("\n") : `subscription-router: unknown profile '${id}'`);
						return;
					}
					const evaluation = router.explain(profile, env);
					const json = JSON.stringify(subagentPin ? { ...evaluation, subagentPin } : evaluation, null, 2);
					const body = flags.length
						? json
						: `Cached fresh-dispatch forecast router/${id} -> ${evaluation.chosen ?? "exhausted"} (${formatCause(evaluation.cause)})\n${[...pinDetails, json].join("\n")}`;
					const presentation =
						flags.length || ctx.mode !== "tui"
							? { body, copyText: flags.length ? json : body }
							: renderRouterSections(ctx.ui.theme, [
									{
										title: "FORECAST",
										lines: [
											`router/${id} → ${evaluation.chosen ?? "exhausted"}`,
											formatCause(evaluation.cause),
											...pinDetails,
										],
									},
									{
										title: "CANDIDATES",
										lines: evaluation.members.map(
											(member) =>
												`${member.model}  ·  ${member.eligible ? "eligible" : "blocked"}  ·  ${member.snapshot.status}`,
										),
									},
									{ title: "DETAILS", lines: [json] },
								]);
					deliver({ title: `Router explain ${id}`, ...presentation }, "info", body);
					return;
				}
				if (action === "reset") {
					tracker.clear();
					cooldowns.clear();
					virtualUsage.clearClamp();
					virtualUsage.forget();
					diversity.clear();
					ctx.ui.notify(
						"subscription-router: cleared LOCAL provider denials, cooldowns and learned limits; provider state unchanged",
						"info",
					);
					return;
				}
				if (action !== "status" && action !== "refresh") {
					const body = `subscription-router: unknown action "${action}" (status, explain, pin, unpin, refresh, reset)`;
					deliver({ title: "Router", body }, "error");
					return;
				}
				const providers = sessionProviders(ctx, profiles, collectors);
				const handle =
					action === "refresh"
						? openInspector(pi, ctx, { title: "Router refresh", body: "Refreshing usage..." })
						: undefined;
				let mountFailed = false;
				let showFallback: (() => void) | undefined;
				handle?.onFailure?.(() => {
					if (superseded()) return;
					mountFailed = true;
					showFallback?.();
				});
				const completeRefresh = (
					content: Omit<InspectorReport, "title">,
					...notice: Parameters<typeof fallback>
				): void => {
					showFallback = () => fallback(...notice);
					if (handle && !mountFailed) handle.update(content);
					else showFallback();
				};
				let snapshots: UsageSnapshot[];
				try {
					snapshots =
						action === "refresh"
							? await Promise.all(providers.map((provider) => usage.get(ctx, provider, { force: true })))
							: providers.flatMap((provider) => {
									const snapshot = usage.peek(provider);
									return snapshot ? [snapshot] : [];
								});
				} catch (error) {
					if (!handle && !tui) throw error;
					if (superseded()) return;
					const body = `subscription-router: refresh failed: ${error instanceof Error ? error.message : String(error)}`;
					completeRefresh({ body, copyText: body }, body, "error", REFRESH_FAILED);
					return;
				}
				if ((handle || tui) && superseded()) return;
				const env = routeEnv(ctx, declarations);
				const lines = snapshots.map((snapshot) => `${snapshot.provider}: ${usage.format(snapshot)}`);
				const notices = collectors.notices(allSessionProviders(ctx, profiles));
				// With every collector off a refresh would read nothing, so do not suggest one.
				const noneMeasured = notices.length > 0 && providers.length === 0;
				const sections: RouterSection[] = [
					{
						title: "PROVIDERS",
						tab: "Providers",
						lines: noneMeasured ? ["No measured providers."] : providerRows(snapshots, now()),
						...(noneMeasured ? {} : { copyLines: providerRows(snapshots) }),
					},
				];
				lines.push(...notices);
				if (notices.length) sections.push({ title: "CONSUMER COLLECTORS", tab: "Providers", lines: notices });
				// A subscription that states no limit: what the ledger learned from its refusals, or only what it was sent.
				const subOAuth = subscriptionOAuthProviders(ctx.modelRegistry);
				const learning = new Map<string, string>();
				for (const provider of [...allSessionProviders(ctx, profiles)].sort()) {
					const group = resolveQuotaGroup(provider, declarations, subOAuth);
					if (learning.has(group) || tracker.isDenied(provider) || !learnsLimit(provider, subOAuth)) continue;
					const learned = (virtualSnapshotFor(provider)?.windows ?? [])
						.filter(isLearnedWindow)
						.map((window) => formatLearned(window));
					const text = learned.length > 0 ? learned.join("; ") : formatUnobserved(virtualUsage.sent(group, now()));
					learning.set(group, `${provider}: ${text}`);
				}
				lines.push(...learning.values());
				if (learning.size) sections.push({ title: "LEARNED USAGE", tab: "Providers", lines: [...learning.values()] });
				const deniedProviders = [...allSessionProviders(ctx, profiles)]
					.sort()
					.filter((provider) => tracker.isDenied(provider));
				if (deniedProviders.length > 0) {
					lines.push(`denied providers: ${deniedProviders.join(", ")}`);
				}
				const activeAt = now();
				const mergedCooldowns = new Map<string, number | undefined>();
				for (const item of cooldowns.active(activeAt)) mergedCooldowns.set(item.provider, item.resetAt);
				for (const item of virtualUsage.activeClamps(activeAt)) {
					if (!mergedCooldowns.has(item.quotaGroup)) {
						mergedCooldowns.set(item.quotaGroup, item.hasReset ? item.resetAt : undefined);
					}
				}
				const activeCooldowns = [...mergedCooldowns.entries()]
					.sort(([a], [b]) => a.localeCompare(b))
					.map(([provider, resetAt]) => ({ provider, resetAt }));
				const absoluteCooldowns = cooldownRows(activeCooldowns, (resetAt) => `until ${isoSeconds(resetAt)}`);
				if (absoluteCooldowns.length > 0)
					lines.push("active cooldowns:", ...absoluteCooldowns.map((row) => `  ${row}`));
				const denials = deniedProviders.map((provider) => `${provider}: denied · explicit reset required`);
				const none = denials.length || activeCooldowns.length ? [] : ["None"];
				sections.push({
					title: "DENIALS & COOLDOWNS",
					tab: "Providers",
					lines: [...denials, ...cooldownRows(activeCooldowns, (resetAt) => relativeReset(resetAt, activeAt)), ...none],
					copyLines: [...denials, ...absoluteCooldowns, ...none],
				});
				const profileStart = lines.length;
				for (const profile of profiles) {
					if (!profile.chain.length) {
						lines.push(`router/${profile.id}: no available model matches this tier`);
						continue;
					}
					lines.push(...formatProfile(router.decide(profile, env)));
				}
				sections.push({ title: "PROFILE FORECASTS", tab: "Forecast", lines: lines.slice(profileStart) });
				if (pins.size) {
					const pinned = [...pins].flatMap(([tier, model]) => pinRows(tier, model, env));
					lines.push(...pinned);
					sections.push({ title: "SUBAGENT PINS", tab: "Forecast", lines: pinned });
				}
				const sessionStart = lines.length;
				// The profile lines above forecast a NEW session. A session that already has a response keeps its
				// model across continuations and within the switch margin, so say where ITS next request goes (#1861).
				const active = ctx.model?.provider === ROUTER_PROVIDER ? profileById.get(ctx.model.id) : undefined;
				const previous = active?.chain.length ? lastAnswered(ctx) : undefined;
				if (active && previous) {
					lines.push(
						`this session (router/${active.id}, last answered by ${refKey(previous)}; lines above forecast a new session):`,
						...(["user", "continuation"] as const).map((reason) => {
							const { chosen, why } = forecastOf(router.decide(active, env, { reason, previous }));
							return `  next ${reason === "user" ? "prompt" : "tool continuation"} -> ${chosen ?? "exhausted"} (${why})`;
						}),
					);
				}
				sections.push({
					title: "THIS SESSION",
					tab: "Forecast",
					lines: lines.length > sessionStart ? lines.slice(sessionStart) : ["No previous router response"],
				});
				const own = sessionDecisions(ctx.sessionManager).recent;
				const decisions = own.length > 0 ? own : registrantState.recent;
				if (decisions.length > 0) {
					lines.push("last decisions (newest last):", ...decisions.map(formatDecision));
				}
				sections.push({
					title: "LAST DECISIONS",
					tab: "Decisions",
					lines: decisions.length ? decisions.map(formatDecision) : ["None yet"],
				});
				const body = lines.join("\n");
				const presentation = tui ? renderRouterSections(ctx.ui.theme, sections) : { body, copyText: body };
				if (action === "refresh") completeRefresh(presentation, body, "info");
				else deliver({ title: "Router status", ...presentation }, "info", body);
			},
		});

		// `{ model: "provider/id", refresh?: boolean, portable?: boolean }` -> `Admission`.
		// Portable requests only consider providers available to a child without extensions.
		handleRpc(pi, RPC_ADMIT, async (params): Promise<AdmitReply> => {
			const ctx = registry;
			const ref = typeof params.model === "string" ? params.model : "";
			if (ctx) refreshTiers(ctx);
			const pool = params.portable === true ? portable : profileById;
			const requested = parseAdmitRef(ref);
			const tier = requested?.provider === ROUTER_PROVIDER ? requested.id : undefined;
			const pin = tier === undefined ? undefined : pins.get(tier);
			if (!pin) {
				const denied = router.admitDenial(ref, pool);
				if (denied) return denied;
			}
			if (!ctx) return { ok: true };
			if (tier !== undefined && pin !== undefined)
				pi.events.emit(`${RPC_ADMIT}:pin:${params.requestId}`, { tier, model: pin });
			if (params.refresh === true) {
				const subOAuth = subscriptionOAuthProviders(ctx.modelRegistry);
				await Promise.all(
					admitProviders(pin ?? ref, pool, collectors, subOAuth).map((provider) => usage.get(ctx, provider)),
				);
			}
			const env = routeEnv(ctx, declarations);
			const admission =
				tier !== undefined && pin !== undefined
					? router.admitPin(tier, pin, pool.get(tier), env)
					: router.admit(ref, pool, env);
			if (admission.ok) {
				if ((params.portable === true || admission.binding) && admission.resolvedModel) {
					const resolved = parseAdmitRef(admission.resolvedModel) as { provider: string; id: string };
					const subOAuth = subscriptionOAuthProviders(ctx.modelRegistry);
					const group = resolveQuotaGroup(resolved.provider, declarations, subOAuth);
					const admittedProfile = tier === undefined ? undefined : pool.get(tier);
					router.commit(admittedProfile, group, now());
				}
				return admission;
			}
			if (admission.resetAt === undefined) return admission;
			return { ...admission, waitMs: Math.max(0, admission.resetAt - now()) };
		});

		const rpcProviders = () => [...new Set([...collectedProviders(), ...Object.keys(declarations)])];
		const displayForProvider = (provider: string): ProviderDisplay => {
			const declared = declarations[provider]?.label;
			const collectorDisplay = collectorFor(collectorIdFor(provider, declarations))?.display;
			if (declared) return { ...declared, ...(collectorDisplay?.footer ? { footer: collectorDisplay.footer } : {}) };
			return collectorDisplay ?? DEFAULT_VIRTUAL_DISPLAY[provider] ?? { full: provider, compact: provider };
		};
		handleRpc(pi, RPC_USAGE, async (params) => {
			const ctx = registry;
			if (params.refresh === true && ctx) {
				await Promise.all(rpcProviders().map((provider) => usage.get(ctx, provider)));
			}
			const snapshots = rpcProviders().flatMap((provider) => {
				const snapshot = usage.peek(provider);
				return snapshot ? [snapshot] : [];
			});
			if (params.version !== 2) return { snapshots };
			const subOAuth = subscriptionOAuthProviders(ctx?.modelRegistry);
			const candidateProviders = [
				...new Set([
					...collectedProviders(),
					...Object.keys(declarations),
					...subOAuth,
					...profiles.flatMap((profile) => profile.chain.map((entry) => entry.provider)),
				]),
			];
			const seenGroups = new Set<string>();
			const views: {
				provider: string;
				display: ProviderDisplay;
				snapshot: UsageSnapshot<UsageSpanSource>;
				meters?: UsageSnapshot<UsageSpanSource>["meters"];
				pools?: UsageSnapshot<UsageSpanSource>["pools"];
			}[] = [];
			for (const provider of candidateProviders) {
				const group = resolveQuotaGroup(provider, declarations, subOAuth);
				if (seenGroups.has(group)) continue;
				const snapshot = usage.peek(provider);
				if (!snapshot) continue;
				seenGroups.add(group);
				views.push({
					provider,
					display: displayForProvider(provider),
					snapshot,
					...(snapshot.meters ? { meters: snapshot.meters } : {}),
					...(snapshot.pools ? { pools: snapshot.pools } : {}),
				});
			}
			return { version: 2 as const, snapshots, views };
		});
	};
}

export default createSubscriptionRouter();

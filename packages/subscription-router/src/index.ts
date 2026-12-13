/**
 * pi-subscription-router: `router/<profile>` virtual models that route across
 * included subscription quota.
 *
 * Wiring only; the logic lives in `router.ts` (chain routing), `evidence.ts` (what confirms a block),
 * `exhaustion.ts` (confirmed blocks) and `usage.ts` (collectors). Usage and exhaustion state are process-global
 * but owned per credential domain (`credential-domain.ts`): every session in the process, including in-process
 * subagent children that load their own copy of this module, sees the same confirmed blocks, and only for the
 * credential that earned them.
 */

import { join } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CODEX_PROVIDER } from "./codex-contract.ts";
import { showCodexResets } from "./codex-reset-command.ts";
import { CodexResets } from "./codex-resets.ts";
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
import { CredentialDomains, type DomainBundle, type DomainScope, type RouterUsage } from "./credential-domain.ts";
import { confirmEvidence, type UsageRead } from "./evidence.ts";
import { ExhaustionTracker, PROVIDER_DENIED } from "./exhaustion.ts";
import { classify } from "./failure.ts";
import { parseRef, refKey } from "./model-ref.ts";
import { compilePolicy } from "./policy.ts";
import { ResetView, refreshSchedules } from "./reset-view.ts";
import { formatResets } from "./resets.ts";
import {
	type Admission,
	admitDenialBy,
	formatDecision,
	type RouteDecision,
	type RouteEnv,
	Router,
} from "./router.ts";
import { formatScore } from "./selection.ts";
import { collectorIdFor, type RegistryContext } from "./usage.ts";
import { bindViewStore, type ViewStore } from "./view-store.ts";

export {
	type Collector,
	type CollectorHandle,
	type CollectorReading,
	collectedProviders,
	collectorFor,
	registerCollector,
} from "./collectors.ts";

/** `.v2`: the state shape changed from one provider-keyed pair to a credential-domain registry. */
const SHARED_KEY: unique symbol = Symbol.for("pi-subscription-router.shared.v2");
const DECISIONS_KEY: unique symbol = Symbol.for("pi-subscription-router.decisions");
const SELECTIONS_KEY: unique symbol = Symbol.for("pi-subscription-router.selections");

/** Selection epochs belong to the requester, even when a sibling registered its route. */
function selectionEpoch(manager: object | undefined): { generation: number } {
	// Partial legacy hosts have no session identity, just like sessionDecisions below.
	if (!manager) return { generation: 0 };
	const host = globalThis as typeof globalThis & { [SELECTIONS_KEY]?: WeakMap<object, { generation: number }> };
	host[SELECTIONS_KEY] ??= new WeakMap();
	let epoch = host[SELECTIONS_KEY].get(manager);
	if (!epoch) {
		epoch = { generation: 0 };
		host[SELECTIONS_KEY].set(manager, epoch);
	}
	return epoch;
}

/** Capture before awaiting evidence. Physical response metadata never changes this epoch. */
function captureSelection(ctx: ExtensionContext, signal: AbortSignal | undefined): () => boolean {
	const manager = ctx.sessionManager;
	const epoch = selectionEpoch(manager);
	const generation = epoch.generation;
	// A runtime may serve a requester that never loaded this extension. Its durable
	// model-change identity still detects manual pins and ABA without an event listener.
	const selectionId = () =>
		manager
			?.getBranch?.()
			.filter((entry) => entry.type === "model_change")
			.at(-1)?.id;
	const selected = selectionId();
	return () => {
		if (signal?.aborted || epoch.generation !== generation) return false;
		try {
			return selectionId() === selected;
		} catch {
			// A retained manager view can become stale during session replacement.
			return false;
		}
	};
}
const RPC_ADMIT = "router:rpc:admit";
const RPC_USAGE = "router:rpc:usage";
const PROMPT_SECTION = "subscription_usage";
const USAGE_GUIDANCE =
	"- Treat usage as decision support. Prefer cheaper models for bounded reconnaissance when capacity is low.";
const USAGE_TOOL_GUIDANCE =
	"- Before subagent fan-out, check current quota with subscription_usage when available; if deferred, discover it with the available tool-search facility first.";
/** Custom session entry type carrying one `RouteDecision`. */
const DECISION_ENTRY = "router:decision";
/** Decisions kept in memory for `/router status`; the session entries are the full record. */
const RECENT_DECISIONS = 5;

export type { RouterUsage } from "./credential-domain.ts";

/**
 * Explicit dependencies isolate embedded sessions from process-global quota and credentials. The injected
 * `usage` and `tracker` are one embedder-owned domain: the embedder guarantees the credentials behind them.
 */
export interface SubscriptionRouterOptions {
	config: ConfigResult;
	usage: RouterUsage;
	tracker?: ExhaustionTracker;
	now?: () => number;
	codexResets?: Pick<CodexResets, "inspect" | "redeem">;
}

interface Shared {
	domains: CredentialDomains;
	/** One reset coordinator per credential domain. */
	codex: Map<string, CodexResets>;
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
	const host = globalThis as typeof globalThis & { [SHARED_KEY]?: Shared };
	if (!host[SHARED_KEY]) {
		const agentDir = getAgentDir();
		const domains = new CredentialDomains({
			now: Date.now,
			denialRoot: join(agentDir, "router-state", "provider-denials"),
		});
		host[SHARED_KEY] = {
			domains,
			codex: new Map(),
			view: bindViewStore(agentDir, domains.usageView, domains.trackerView),
		};
	}
	return host[SHARED_KEY];
}

/** `RouteEnv` backed by the model registry, the credential domains in `scope` and each provider's evidence chain. */
function routeEnv(
	ctx: RegistryContext,
	scope: DomainScope,
	declarations: Readonly<Record<string, ProviderConfig>>,
): RouteEnv {
	const read: UsageRead = {
		get: (provider, options) => scope.usage.get(ctx, provider, options),
		decisionFor: (model, snapshot) => scope.usage.decisionFor(model, snapshot),
	};
	return {
		resolve: (entry: ChainEntry) => {
			const model = ctx.modelRegistry.find(entry.provider, entry.id);
			return model && ctx.modelRegistry.hasConfiguredAuth(model) ? model : undefined;
		},
		refresh: (model, signal, notBefore, failed) => {
			const declared = Object.hasOwn(declarations, model.provider) ? declarations[model.provider] : undefined;
			return confirmEvidence(
				read,
				scope.history(model.provider),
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

/** Keep only providers a usage collector exists for; the rest have nothing to read or warm. */
function collectedOnly(providers: Iterable<string>, declarations: Readonly<Record<string, ProviderConfig>>): string[] {
	return [...new Set(providers)].filter(
		(provider) => collectorFor(collectorIdFor(provider, declarations)) !== undefined,
	);
}

/** Collected providers relevant to this session: chains, scoped models and the selection. */
function sessionProviders(
	ctx: ExtensionContext,
	profiles: readonly Profile[],
	declarations: Readonly<Record<string, ProviderConfig>>,
): string[] {
	const providers = new Set<string>(profiles.flatMap((profile) => profile.chain.map((entry) => entry.provider)));
	for (const { model } of ctx.scopedModels) providers.add(model.provider);
	if (ctx.model) providers.add(ctx.model.provider);
	return collectedOnly(providers, declarations);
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

/** Collected providers that can affect admission for `ref` ("provider/id" or "router/<profile>"). */
function admitProviders(
	ref: string,
	profiles: ReadonlyMap<string, Profile>,
	declarations: Readonly<Record<string, ProviderConfig>>,
): string[] {
	const parsed = parseRef(ref);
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

/** Every provider a ref can dispatch to: the provider itself, or each distinct provider of a profile chain. */
function refProviders(ref: string, profiles: ReadonlyMap<string, Profile>): string[] {
	const parsed = parseRef(ref);
	if (!parsed) return [];
	if (parsed.provider !== ROUTER_PROVIDER) return [parsed.provider];
	return [...new Set(profiles.get(parsed.id)?.chain.map((entry) => entry.provider) ?? [])];
}

/** Create an isolated router when dependencies are explicit; otherwise share state across real children. */
export function createSubscriptionRouter(options?: SubscriptionRouterOptions): ExtensionFactory {
	return async (pi: ExtensionAPI): Promise<void> => {
		const now = options?.now ?? Date.now;
		const state = options ? undefined : shared();
		const domains = options
			? CredentialDomains.fixed(options.usage, options.tracker ?? new ExhaustionTracker(now), now)
			: shared().domains;
		const codexByDomain = state?.codex ?? new Map<string, CodexResets>();
		/**
		 * Resolve the credential domains of `providers`, then run `fn` on their scope. Embedded routers have one
		 * fixed scope and stay synchronous; otherwise Pi's credential lookup decides which domain owns each provider.
		 */
		const withScope = <T>(
			ctx: RegistryContext,
			providers: Iterable<string>,
			fn: (scope: DomainScope) => T | Promise<T>,
		): T | Promise<T> =>
			domains.fixedScope ? fn(domains.fixedScope) : domains.scopeFor(ctx, providers).then(fn);
		/** One reset coordinator per credential domain; an injected one is the embedder's. */
		const codexFor = (bundle: DomainBundle): Pick<CodexResets, "inspect" | "redeem"> => {
			if (options?.codexResets) return options.codexResets;
			let codex = codexByDomain.get(bundle.id);
			if (!codex) {
				codex = new CodexResets({
					root: join(getAgentDir(), "router-codex-resets"),
					usage: bundle.usage,
					tracker: bundle.tracker,
					now,
				});
				codexByDomain.set(bundle.id, codex);
			}
			return codex;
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
		/** Routing is stateless over requests, so each call routes through the domains it resolved. */
		const routerFor = (scope: DomainScope): Router => new Router(scope.usage, scope.tracker, now, record);
		const config = options?.config ?? (await loadConfig(getAgentDir()));
		const profiles = config.ok ? config.profiles : [];
		const declarations = (config.ok ? config.providers : undefined) ?? {};
		domains.configure(declarations);
		const profileById = new Map(profiles.map((profile) => [profile.id, profile]));
		/** Every provider any profile can route to, collected or not: all of them can be denied or blocked. */
		const chainProviders = [...new Set(profiles.flatMap((profile) => profile.chain.map((entry) => entry.provider)))];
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
					const { session, appendEntry } = ctx as RequesterContext;
					const providers = profile.chain.map((entry) => entry.provider);
					// `in`, not a read: a stale session's `sessionManager` getter throws. A partial host without one has no owner to key on.
					if (!session || !appendEntry || !("sessionManager" in session)) {
						// Registrant context: `ctx` only serves the gap before session_start, when this session cannot have been disposed.
						const registrant = registry ?? ctx;
						return withScope(registrant, providers, (scope) =>
							routerFor(scope).route(profile, request, routeEnv(registrant, scope, declarations)),
						);
					}
					const requester = { session, appendEntry };
					// Capture before any await: selection must be judged from the moment this request began.
					const current = request.reason === "retry" ? captureSelection(session, request.signal) : () => true;
					const assertCurrent = (): void => {
						if (!current()) throw new Error("subscription-router: request selection changed or was cancelled");
					};
					const owner = registry ?? ctx;
					// Shared confirmation may finish, but only its original requester can commit a route.
					return withScope(owner, providers, (scope) =>
						routerFor(scope).route(
							profile,
							request,
							{ ...routeEnv(owner, scope, declarations), assertCurrent },
							(decision) => recordFor(requester, decision),
						),
					);
				},
			});
		}

		pi.on("session_start", (_event, ctx) => {
			selectionEpoch(ctx.sessionManager).generation++;
			registry = { modelRegistry: ctx.modelRegistry };
			// A new or resumed session has no durable decision yet; its first pick must persist.
			registrantState.persisted.clear();
			sessionDecisions(ctx.sessionManager).persisted.clear();
			if (!config.ok) ctx.ui.notify(`subscription-router: ignoring config. ${config.error}`, "error");
			const providers = sessionProviders(ctx, profiles, declarations);
			void Promise.resolve(withScope(ctx, providers, (scope) => warm(ctx, scope.usage, providers))).catch(() => {});
			void state?.view?.schedule();
		});

		// Cached data only: a slow usage endpoint must not delay the turn. Coarse
		// buckets keep the section stable so the prompt-cache prefix survives.
		pi.on("before_agent_start", (event, ctx) => {
			const providers = sessionProviders(ctx, profiles, declarations);
			if (providers.length === 0) return;
			return withScope(ctx, providers, (scope) => {
				warm(ctx, scope.usage, providers);
				const lines = providers.map(
					(provider) => `- ${provider}: ${scope.usage.formatForPrompt(scope.usage.peek(provider))}`,
				);
				event.systemPromptOptions.sections[PROMPT_SECTION] = [
					...lines,
					...usageGuidance(event.systemPromptOptions.selectedTools),
				].join("\n");
			});
		});

		pi.on("message_end", (event, ctx) => {
			const { message } = event;
			if (message.role !== "assistant" || message.stopReason === "aborted") return;
			const denied =
				message.stopReason === "error" && classify(message.errorMessage, message.timestamp).class === "provider-denied";
			if (message.stopReason === "error" && !denied) return;
			// Both outcomes belong to the credential that served this response.
			return withScope(ctx, [message.provider], (scope) => {
				if (!denied) {
					// A success between two ambiguous quota failures means they were not one exhaustion.
					scope
						.history(message.provider)
						.succeeded({ provider: message.provider, id: message.model }, message.timestamp);
					return;
				}
				const first = routerFor(scope).denyProvider(message.provider);
				// Replace before core checks retryability: arbitrary response text may match its retry pattern.
				return { message: { ...message, errorMessage: first ? PROVIDER_DENIED : "Provider request stopped." } };
			});
		});

		pi.on("model_select", (_event, ctx) => {
			selectionEpoch(ctx.sessionManager).generation++;
		});
		pi.on("session_shutdown", async (_event, ctx) => {
			selectionEpoch(ctx.sessionManager).generation++;
			await state?.view?.flush();
		});

		// No `agent_before_settle` handler (owner-approved cut R1, #1720): a terminal quota error is never confirmed,
		// omitted or continued here, so the original error stands and only a fresh user request retries.

		/** Providers a status surface covers: the session's collected ones plus every chain provider. */
		const relevantProviders = (ctx: ExtensionContext, extra: readonly string[] = []): string[] => [
			...new Set([...sessionProviders(ctx, profiles, declarations), ...chainProviders, ...extra]),
		];

		pi.registerTool({
			name: "subscription_usage",
			label: "Subscription Usage",
			description:
				"Inspect subscription quota windows and the router's confirmed exhaustion blocks. Exhausted families are skipped by router/* models until they reset.",
			promptSnippet: "Inspect subscription quota before expensive subagent fan-out",
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
			parameters: Type.Object({
				provider: Type.Optional(Type.String({ description: "Provider to inspect. Omit for every relevant provider." })),
				refresh: Type.Optional(Type.Boolean({ description: "Request a live refresh. Limited to once per minute." })),
			}),
			async execute(_id, params, signal, _update, ctx) {
				const providers = params.provider ? [params.provider] : sessionProviders(ctx, profiles, declarations);
				// Blocks cover the same domains: the current credential of each relevant provider, never another's.
				const covered = domains.fixedScope ? [] : relevantProviders(ctx, providers);
				return withScope(ctx, covered, async (scope) => {
					const snapshots = await Promise.all(
						providers.map((provider) => scope.usage.get(ctx, provider, { force: params.refresh, signal })),
					);
					const lines = snapshots.map((snapshot) => `${snapshot.provider}: ${scope.usage.format(snapshot)}`);
					const blocks = scope.tracker.active();
					for (const mark of blocks) {
						const scoped = mark.families ? `${mark.provider} ${mark.families.join(",")}` : mark.provider;
						lines.push(`blocked ${scoped}: ${mark.window} until ${new Date(mark.until).toISOString()}`);
					}
					return {
						content: [{ type: "text" as const, text: lines.join("\n") || "No subscription providers in use." }],
						details: { snapshots, blocks },
					};
				});
			},
		});

		pi.registerCommand("router", {
			description:
				"Subscription router: status, explain <profile> [--json], resets [refresh|codex], refresh, or reset LOCAL blocks and provider denials",
			handler: async (args, ctx) => {
				const action = args.trim() || "status";
				if (action.split(/\s+/)[0] === "explain") {
					const [, id, ...flags] = action.split(/\s+/);
					if (!id || flags.length > 1 || (flags.length === 1 && flags[0] !== "--json")) {
						ctx.ui.notify("subscription-router: expected explain <profile> [--json]", "error");
						return;
					}
					const profile = profileById.get(id);
					if (!profile) {
						ctx.ui.notify(`subscription-router: unknown profile '${id}'`, "error");
						return;
					}
					const evaluation = await withScope(
						ctx,
						profile.chain.map((entry) => entry.provider),
						(scope) => routerFor(scope).explain(profile, routeEnv(ctx, scope, declarations)),
					);
					const json = JSON.stringify(evaluation, null, 2);
					ctx.ui.notify(
						flags.length
							? json
							: `Cached fresh-dispatch forecast router/${id} -> ${evaluation.chosen ?? "exhausted"}\n${json}`,
						"info",
					);
					return;
				}
				if (action === "resets codex") {
					const scope = await withScope(ctx, [CODEX_PROVIDER], (resolved) => resolved);
					if (scope.tracker.isDenied(CODEX_PROVIDER)) {
						ctx.ui.notify(PROVIDER_DENIED, "error");
						return;
					}
					await showCodexResets(pi, ctx, codexFor(scope.bundle(CODEX_PROVIDER)), now);
					return;
				}
				if (action.split(/\s+/)[0] === "resets") {
					if (action !== "resets" && action !== "resets refresh") {
						ctx.ui.notify("subscription-router: expected resets [refresh|codex]", "error");
						return;
					}
					const providers = sessionProviders(ctx, profiles, declarations);
					let refresh = action === "resets refresh";
					do {
						// Resolve again each round: the credential can rotate while the screen is open.
						const { usage } = await withScope(ctx, providers, (resolved) => resolved);
						const results = refresh ? await refreshSchedules(ctx, usage, providers) : [];
						const text = formatResets(
							providers,
							(provider) => {
								const result = results.find((snapshot) => snapshot.provider === provider);
								const cached = usage.peek(provider);
								// A cancelled/deadline-limited caller must not erase last-known windows.
								return result && result.windows.length === 0 && cached?.windows.length
									? { ...cached, status: "stale", message: result.message }
									: (result ?? cached);
							},
							now(),
						);
						if (ctx.mode !== "tui") {
							pi.sendMessage({ customType: "router:resets", content: text, display: true }, { triggerTurn: false });
							return;
						}
						refresh = await ctx.ui.custom<boolean>(
							(tui, _theme, _kb, done) =>
								new ResetView(
									text,
									() => tui.terminal.rows,
									() => tui.requestRender(),
									done,
								),
						);
					} while (refresh);
					return;
				}
				if (action === "reset") {
					domains.clearAll();
					ctx.ui.notify(
						"subscription-router: cleared LOCAL blocks and provider denials for every credential; provider state unchanged",
						"info",
					);
					return;
				}
				if (action !== "status" && action !== "refresh") {
					ctx.ui.notify(
						`subscription-router: unknown action "${action}" (status, resets [refresh|codex], refresh, reset)`,
						"error",
					);
					return;
				}
				const providers = sessionProviders(ctx, profiles, declarations);
				const scope = await withScope(ctx, relevantProviders(ctx), (resolved) => resolved);
				const { usage } = scope;
				const snapshots =
					action === "refresh"
						? await Promise.all(providers.map((provider) => usage.get(ctx, provider, { force: true })))
						: providers.flatMap((provider) => {
								const snapshot = usage.peek(provider);
								return snapshot ? [snapshot] : [];
							});
				const env = routeEnv(ctx, scope, declarations);
				const lines = snapshots.map((snapshot) => `${snapshot.provider}: ${usage.format(snapshot)}`);
				const router = routerFor(scope);
				for (const profile of profiles) {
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

		// `{ model: "provider/id", refresh?: boolean }` -> `Admission`. Before the first
		// session_start there is no registry to resolve a credential through, so quota cannot be attributed to a
		// domain and is not consulted, but a denial in ANY domain still refuses (fail closed). Embedded routers
		// keep their fixed domain.
		handleRpc(pi, RPC_ADMIT, async (params): Promise<AdmitReply> => {
			const ctx = registry;
			const ref = typeof params.model === "string" ? params.model : "";
			const scope =
				domains.fixedScope ?? (ctx ? await domains.scopeFor(ctx, refProviders(ref, profileById)) : undefined);
			if (!scope) {
				return admitDenialBy(ref, profileById, (provider) => domains.deniedAnywhere(provider)) ?? { ok: true };
			}
			const router = routerFor(scope);
			const denied = router.admitDenial(ref, profileById);
			if (denied) return denied;
			if (!ctx) return { ok: true };
			if (params.refresh === true) {
				await Promise.all(
					admitProviders(ref, profileById, declarations).map((provider) => scope.usage.get(ctx, provider)),
				);
			}
			const admission = router.admit(ref, profileById, routeEnv(ctx, scope, declarations));
			if (admission.ok || admission.resetAt === undefined) return admission;
			return { ...admission, waitMs: Math.max(0, admission.resetAt - now()) };
		});

		const rpcProviders = () => [...new Set([...collectedProviders(), ...Object.keys(declarations)])];
		handleRpc(pi, RPC_USAGE, async (params) => {
			const ctx = registry;
			const providers = rpcProviders();
			const scope = domains.fixedScope ?? (ctx ? await domains.scopeFor(ctx, providers) : undefined);
			if (!scope) return { snapshots: [], blocks: [] };
			if (params.refresh === true && ctx) {
				await Promise.all(providers.map((provider) => scope.usage.get(ctx, provider)));
			}
			return {
				snapshots: providers.flatMap((provider) => {
					const snapshot = scope.usage.peek(provider);
					return snapshot ? [snapshot] : [];
				}),
				blocks: scope.tracker.active(),
			};
		});
	};
}

export default createSubscriptionRouter();

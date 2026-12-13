/**
 * pi-subscription-router: `router/<profile>` virtual models that route across
 * included subscription quota.
 *
 * Wiring only; the logic lives in `router.ts` (chain routing), `evidence.ts` (what confirms a block),
 * `exhaustion.ts` (confirmed blocks) and `usage.ts` (collectors). Usage and exhaustion state are process-global so
 * every session in the process, including in-process subagent children that
 * load their own copy of this module, sees the same confirmed blocks.
 */

import { join } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	getAgentDir,
	type ModelRoute,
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
import { historyFromBranch, nextHistory } from "./decision-state.ts";
import { confirmEvidence, FailureHistory, type UsageRead } from "./evidence.ts";
import { ExhaustionTracker, PROVIDER_DENIED } from "./exhaustion.ts";
import { classify } from "./failure.ts";
import { parseRef, refKey } from "./model-ref.ts";
import { compilePolicy } from "./policy.ts";
import { markReadConfirmed, readOnlyRefresh } from "./read-confirm.ts";
import { ResetView, refreshSchedules } from "./reset-view.ts";
import { formatResets } from "./resets.ts";
import { type Admission, formatDecision, type RouteDecision, type RouteEnv, Router } from "./router.ts";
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
const SELECTIONS_KEY: unique symbol = Symbol.for("pi-subscription-router.selections");
const FAILURES_KEY: unique symbol = Symbol.for("pi-subscription-router.failures");

/**
 * Failure counts belong to the marks they can create: every router sharing a tracker, including
 * disk-loaded copies in in-process children, counts one model's failures together.
 */
function failureHistory(tracker: ExhaustionTracker): FailureHistory {
	const host = globalThis as typeof globalThis & { [FAILURES_KEY]?: WeakMap<ExhaustionTracker, FailureHistory> };
	host[FAILURES_KEY] ??= new WeakMap();
	let history = host[FAILURES_KEY].get(tracker);
	if (!history) {
		history = new FailureHistory();
		host[FAILURES_KEY].set(tracker, history);
	}
	return history;
}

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

/** The usage cache surface consumed by the extension, including routing decisions. */
export type RouterUsage = Pick<
	UsageService,
	"get" | "peek" | "decisionFor" | "observeResets" | "format" | "formatForPrompt"
> &
	Partial<Pick<UsageService, "invalidate" | "configureCollectors" | "stopReads" | "setDenialGuard">>;

/** Explicit dependencies isolate embedded sessions from process-global quota and credentials. */
export interface SubscriptionRouterOptions {
	config: ConfigResult;
	usage: RouterUsage;
	tracker?: ExhaustionTracker;
	now?: () => number;
	codexResets?: Pick<CodexResets, "inspect" | "redeem">;
}

interface Shared {
	usage: RouterUsage;
	tracker: ExhaustionTracker;
	codex?: CodexResets;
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
		const usage = new UsageService();
		const agentDir = getAgentDir();
		const tracker = new ExhaustionTracker(Date.now, undefined, join(agentDir, "router-state", "provider-denials"));
		host[SHARED_KEY] = { usage, tracker, view: bindViewStore(agentDir, usage, tracker) };
	}
	return host[SHARED_KEY];
}

/** How a failure is confirmed: the shared usage cache and failure counts, per provider declaration. */
interface Confirmation {
	declarations: Readonly<Record<string, ProviderConfig>>;
	history: FailureHistory;
}

/** Fresh usage reads through `ctx`'s credentials, and the per-model decision on them. */
function usageRead(ctx: RegistryContext, usage: RouterUsage): UsageRead {
	return {
		get: (provider, options) => usage.get(ctx, provider, options),
		decisionFor: (model, snapshot) => usage.decisionFor(model, snapshot),
	};
}

/** `RouteEnv` backed by the model registry, the shared usage cache and each provider's evidence chain. */
function routeEnv(ctx: RegistryContext, usage: RouterUsage, { declarations, history }: Confirmation): RouteEnv {
	const read = usageRead(ctx, usage);
	return {
		resolve: (entry: ChainEntry) => {
			const model = ctx.modelRegistry.find(entry.provider, entry.id);
			return model && ctx.modelRegistry.hasConfiguredAuth(model) ? model : undefined;
		},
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

/** Create an isolated router when dependencies are explicit; otherwise share state across real children. */
export function createSubscriptionRouter(options?: SubscriptionRouterOptions): ExtensionFactory {
	return async (pi: ExtensionAPI): Promise<void> => {
		const now = options?.now ?? Date.now;
		const state: Shared = options
			? { usage: options.usage, tracker: options.tracker ?? new ExhaustionTracker(now) }
			: shared();
		const { usage: cache, tracker } = state;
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
			observeResets: (provider) => cache.observeResets(provider),
			format: (snapshot) => cache.format(snapshot),
			formatForPrompt: (snapshot) => cache.formatForPrompt(snapshot),
			invalidate: cache.invalidate?.bind(cache),
			configureCollectors: cache.configureCollectors?.bind(cache),
			stopReads: cache.stopReads?.bind(cache),
		};
		let codexResets = options?.codexResets;
		if (!codexResets) {
			state.codex ??= new CodexResets({ root: join(getAgentDir(), "router-codex-resets"), usage, tracker, now });
			codexResets = state.codex;
		}
		const registrantState: SessionDecisions = { recent: [], persisted: new Map() };
		/**
		 * Remember a decision for `/router status` and append it to the session log unless the profile
		 * already persisted that pick. Session entries are never pruned, so this slows growth but is
		 * not a bound (flapping appends).
		 */
		const log = (
			stateOf: () => SessionDecisions,
			append: ((type: string, data: RouteDecision) => void) | undefined,
			decision: RouteDecision,
		): void => {
			// Logging must never fail a route, including a stale requester whose state lookup throws.
			try {
				const state = stateOf();
				state.recent.push(decision);
				if (state.recent.length > RECENT_DECISIONS) state.recent.shift();
				// Nothing to write for an unowned route: its history lives in the branch route state instead.
				if (!append || state.persisted.get(decision.profile) === decision.chosen) return;
				state.persisted.set(decision.profile, decision.chosen);
				append(DECISION_ENTRY, decision);
			} catch {}
		};
		/**
		 * A route with no requester context has no provable owner: the registrant may be disposed or serving
		 * a sibling. Keep the decision in memory for `/router status` and write to no session (#1720).
		 */
		const record = (decision: RouteDecision): void => log(() => registrantState, undefined, decision);
		/** Cores with request-owned routing log to the requester, never to a possibly disposed registrant. */
		const recordFor = (requester: Required<RequesterContext>, decision: RouteDecision): void =>
			log(() => sessionDecisions(requester.session.sessionManager), requester.appendEntry, decision);
		const router = new Router(usage, tracker, now, record);
		const config = options?.config ?? (await loadConfig(getAgentDir()));
		const profiles = config.ok ? config.profiles : [];
		const declarations = (config.ok ? config.providers : undefined) ?? {};
		usage.configureCollectors?.(declarations);
		const history = failureHistory(tracker);
		const confirmation: Confirmation = { declarations, history };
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
					// Decisions of this request, kept in the branch's stock route state besides the in-memory log.
					const made: RouteDecision[] = [];
					const stored = (route: ModelRoute): ModelRoute => {
						const state = nextHistory(request.state, made);
						return state ? { ...route, state } : route;
					};
					const { session, appendEntry } = ctx as RequesterContext;
					// `in`, not a read: a stale session's `sessionManager` getter throws. A partial host without one has no owner to key on.
					if (!session || !appendEntry || !("sessionManager" in session)) {
						// No requester in the context: stock builds `ctx` per request for the session that REGISTERED the route,
						// which may not be the one asking, so ownership is unproven and the registrant is never treated as the requester.
						// A retry here therefore keeps the model that just failed: no failure-inferred mark, no switch. Denial
						// still throws (it needs no ownership). A fresh usage read may still record a shared read-confirmed
						// block after the route is chosen. The partial-output refusal needs a confirmed block on the switching
						// path, so it cannot fire here: a partial failure is replayed on the same model by the host's retry.
						const env = routeEnv(registry ?? ctx, usage, confirmation);
						const onDecision = (decision: RouteDecision): void => {
							record(decision);
							made.push(decision);
						};
						const unowned = request.reason === "retry" ? { ...env, refresh: async () => undefined } : env;
						const route = await router.route(profile, request, unowned, onDecision);
						if (request.reason === "retry")
							await markReadConfirmed(router, profile, request, {
								...env,
								refresh: readOnlyRefresh(usageRead(registry ?? ctx, usage), declarations),
							});
						return stored(route);
					}
					const requester = { session, appendEntry };
					const current = request.reason === "retry" ? captureSelection(session, request.signal) : () => true;
					const assertCurrent = (): void => {
						if (!current()) throw new Error("subscription-router: request selection changed or was cancelled");
					};
					// Shared confirmation may finish, but only its original requester can commit a route.
					return stored(
						await router.route(
							profile,
							request,
							{ ...routeEnv(registry ?? ctx, usage, confirmation), assertCurrent },
							(decision) => {
								recordFor(requester, decision);
								made.push(decision);
							},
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
			warm(ctx, usage, sessionProviders(ctx, profiles, declarations));
			void state.view?.schedule();
		});

		// Cached data only: a slow usage endpoint must not delay the turn. Coarse
		// buckets keep the section stable so the prompt-cache prefix survives.
		pi.on("before_agent_start", (event, ctx) => {
			const providers = sessionProviders(ctx, profiles, declarations);
			warm(ctx, usage, providers);
			if (providers.length === 0) return;
			const lines = providers.map((provider) => `- ${provider}: ${usage.formatForPrompt(usage.peek(provider))}`);
			event.systemPromptOptions.sections[PROMPT_SECTION] = [
				...lines,
				...usageGuidance(event.systemPromptOptions.selectedTools),
			].join("\n");
		});

		pi.on("message_end", (event) => {
			const { message } = event;
			if (message.role !== "assistant" || message.stopReason === "aborted") return;
			if (message.stopReason === "error") {
				if (classify(message.errorMessage, message.timestamp).class !== "provider-denied") return;
				const first = router.denyProvider(message.provider);
				// Replace before core checks retryability: arbitrary response text may match its retry pattern.
				return { message: { ...message, errorMessage: first ? PROVIDER_DENIED : "Provider request stopped." } };
			}
			// A success between two ambiguous quota failures means they were not one exhaustion.
			history.succeeded({ provider: message.provider, id: message.model }, message.timestamp);
		});

		pi.on("model_select", (_event, ctx) => {
			selectionEpoch(ctx.sessionManager).generation++;
		});
		pi.on("session_shutdown", async (_event, ctx) => {
			selectionEpoch(ctx.sessionManager).generation++;
			await state.view?.flush();
		});

		// Fail closed (#1720): recovery would confirm quota asynchronously and then write drafts and request a
		// continuation, which is only safe once cancellation and requester ownership are proven on the host.
		// Until then no handler is registered: the original error stands and only a fresh user request retries.
		// The removed handler is at commit 3a0df3a9 (see README).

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
				const snapshots = await Promise.all(
					providers.map((provider) => usage.get(ctx, provider, { force: params.refresh, signal })),
				);
				const lines = snapshots.map((snapshot) => `${snapshot.provider}: ${usage.format(snapshot)}`);
				for (const mark of tracker.active()) {
					const scope = mark.families ? `${mark.provider} ${mark.families.join(",")}` : mark.provider;
					lines.push(`blocked ${scope}: ${mark.window} until ${new Date(mark.until).toISOString()}`);
				}
				return {
					content: [{ type: "text", text: lines.join("\n") || "No subscription providers in use." }],
					details: { snapshots, blocks: tracker.active() },
				};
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
					const evaluation = router.explain(profile, routeEnv(ctx, usage, confirmation));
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
					if (tracker.isDenied(CODEX_PROVIDER)) {
						ctx.ui.notify(PROVIDER_DENIED, "error");
						return;
					}
					await showCodexResets(pi, ctx, codexResets, now);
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
					tracker.clear();
					history.clear();
					ctx.ui.notify(
						"subscription-router: cleared LOCAL blocks and provider denials; provider state unchanged",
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
				const snapshots =
					action === "refresh"
						? await Promise.all(providers.map((provider) => usage.get(ctx, provider, { force: true })))
						: providers.flatMap((provider) => {
								const snapshot = usage.peek(provider);
								return snapshot ? [snapshot] : [];
							});
				const env = routeEnv(ctx, usage, confirmation);
				const lines = snapshots.map((snapshot) => `${snapshot.provider}: ${usage.format(snapshot)}`);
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
				// A session shows its own live log, else only the history stored on its branch: the registrant's log may hold
				// another session's routes on a shared runtime. Contexts with no session manager (raw hosts) have no branch to ask.
				const decisions =
					own.length > 0
						? own
						: ctx.sessionManager
							? historyFromBranch(ctx.sessionManager.getBranch?.(), ROUTER_PROVIDER)
							: registrantState.recent;
				if (decisions.length > 0) {
					lines.push("last decisions (newest last):", ...decisions.map(formatDecision));
				}
				ctx.ui.notify(lines.join("\n"), "info");
			},
		});

		// `{ model: "provider/id", refresh?: boolean }` -> `Admission`. Before the first
		// session_start there is no context to read usage through, so everything is admitted.
		handleRpc(pi, RPC_ADMIT, async (params): Promise<AdmitReply> => {
			const ctx = registry;
			const ref = typeof params.model === "string" ? params.model : "";
			const denied = router.admitDenial(ref, profileById);
			if (denied) return denied;
			if (!ctx) return { ok: true };
			if (params.refresh === true) {
				await Promise.all(admitProviders(ref, profileById, declarations).map((provider) => usage.get(ctx, provider)));
			}
			const admission = router.admit(ref, profileById, routeEnv(ctx, usage, confirmation));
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
				blocks: tracker.active(),
			};
		});
	};
}

export default createSubscriptionRouter();

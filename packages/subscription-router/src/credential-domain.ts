/**
 * Credential domains: every piece of quota state is owned by one `(provider, collector, effective
 * credential)` domain, never by the provider alone.
 *
 * A domain owns its usage cache, in-flight reads, failure backoff, confirmed marks, failure counts and
 * durable denial latches. Two accounts of one provider therefore never see each other's quota, marks or
 * denials, and a credential change moves routing to a different domain instead of reusing stale state.
 *
 * The domain id is a SHA-256 of the provider, the collector id and the credential's effective identity,
 * resolved through Pi's own `getApiKeyForProvider` (the same lookup a collector uses). The identity is the
 * ChatGPT principal and account for Codex (stable across OAuth refresh) and the resolved token otherwise.
 * Only the digest is stored or persisted; the token never leaves the lookup. Limitation: Pi exposes no
 * stable account identity for other providers, so a rotated OAuth access token starts a fresh domain. Its
 * predecessor is left behind, never shared, and the new domain's first read re-derives read-confirmed state.
 *
 * Resolution is asynchronous, routing is synchronous: callers resolve a `DomainScope` for the providers
 * they touch, then hand its facades to the synchronous router. A provider whose credential cannot be
 * resolved lands in a per-provider in-memory `unresolved` domain that never reads, never records marks and
 * never feeds a resolved domain.
 */

import { createHash } from "node:crypto";
import { type Dirent, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { CODEX_PROVIDER, codexIdentity } from "./codex-contract.ts";
import { isCollectorId } from "./collectors.ts";
import type { ProviderConfig } from "./config.ts";
import { FailureHistory } from "./evidence.ts";
import { ExhaustionTracker, PROVIDER_DENIED } from "./exhaustion.ts";
import type { RouterTracker } from "./router.ts";
import { collectorIdFor, type RegistryContext, UsageService, type UsageTransport } from "./usage.ts";
import type { ViewMarks, ViewUsage } from "./view-store.ts";

/** The usage cache surface consumed by the extension, including routing decisions. */
export type RouterUsage = Pick<
	UsageService,
	"get" | "peek" | "decisionFor" | "observeResets" | "format" | "formatForPrompt"
> &
	Partial<Pick<UsageService, "invalidate" | "configureCollectors" | "stopReads" | "setDenialGuard">>;

/** How long to wait for Pi's credential owner (it may refresh an OAuth token) before treating a domain as unresolved. */
const LOOKUP_TIMEOUT_MS = 10_000;
/** Resolved domains kept per provider (rotation leaves predecessors behind). Durable denials outlive eviction on disk. */
const MAX_DOMAINS_PER_PROVIDER = 8;
const FAILURES_KEY: unique symbol = Symbol.for("pi-subscription-router.failures");

/** Everything one credential domain owns. */
export interface DomainBundle {
	/** Hex digest; the only credential-derived value that is stored or persisted. `embedded` for injected state. */
	readonly id: string;
	/** False for the per-provider unresolved domain: no reads, no recorded marks. */
	readonly resolved: boolean;
	/** Usage reads gated by this domain's denial latch. */
	readonly usage: RouterUsage;
	readonly tracker: ExhaustionTracker;
	readonly history: FailureHistory;
	/** The concrete service behind `usage`, absent for injected usage. Feeds the `/stats` view. */
	readonly service?: UsageService;
}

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

/** Wrap `cache` so a denied provider is never read, whichever caller asks. */
export function guardUsage(cache: RouterUsage, tracker: ExhaustionTracker, now: () => number): RouterUsage {
	cache.setDenialGuard?.((provider) => tracker.isDenied(provider));
	return {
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
}

/** What of a credential identifies its owner across refresh: the Codex principal and account, else the token. */
function subject(provider: string, token: string): readonly string[] {
	if (provider === CODEX_PROVIDER) {
		try {
			return ["codex-principal", codexIdentity(token).fingerprint];
		} catch {
			// A token without the expected claims is identified by the token itself.
		}
	}
	return ["token", token];
}

/** Digest of the domain a `(provider, collector, credential)` triple belongs to. Never reversible to the token. */
export function domainId(provider: string, collectorId: string, token: string): string {
	return createHash("sha256")
		.update(JSON.stringify([provider, collectorId, ...subject(provider, token)]))
		.digest("hex");
}

/** Pi's resolved credential for `provider`, or undefined when absent, failing or slow. Never rejects. */
async function lookupToken(ctx: RegistryContext, provider: string, timeoutMs: number): Promise<string | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const token = await Promise.race([
			ctx.modelRegistry.getApiKeyForProvider(provider),
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), timeoutMs);
			}),
		]);
		return token || undefined;
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

/** Marks and denials as routing sees them: each call goes to the domain that owns the provider. */
export type ScopedTracker = RouterTracker & Pick<ExhaustionTracker, "active">;

/**
 * Facades over the domains resolved for one set of providers, for synchronous consumers. A provider outside
 * the set resolves to its unresolved domain, so a stray lookup can never read another credential's state.
 */
export class DomainScope {
	readonly usage: RouterUsage;
	readonly tracker: ScopedTracker;

	constructor(
		private readonly byProvider: ReadonlyMap<string, DomainBundle>,
		private readonly fallback: (provider: string) => DomainBundle,
		private readonly only?: DomainBundle,
	) {
		this.usage = {
			get: (ctx, provider, options) => this.bundle(provider).usage.get(ctx, provider, options),
			peek: (provider) => this.bundle(provider).usage.peek(provider),
			decisionFor: (model, snapshot) => this.bundle(model.provider).usage.decisionFor(model, snapshot),
			observeResets: (provider) => this.bundle(provider).usage.observeResets(provider),
			format: (snapshot) => this.bundle(snapshot?.provider).usage.format(snapshot),
			formatForPrompt: (snapshot) => this.bundle(snapshot?.provider).usage.formatForPrompt(snapshot),
			invalidate: (provider) => this.bundle(provider).usage.invalidate?.(provider),
			stopReads: (provider) => this.bundle(provider).usage.stopReads?.(provider),
		};
		this.tracker = {
			isDenied: (provider) => this.bundle(provider).tracker.isDenied(provider),
			deny: (provider) => this.bundle(provider).tracker.deny(provider),
			blocking: (model) => this.bundle(model.provider).tracker.blocking(model),
			// Without an established credential there is nothing to attribute a mark to.
			record: (model, decision) => {
				const owner = this.bundle(model.provider);
				return owner.resolved ? owner.tracker.record(model, decision) : undefined;
			},
			active: () => this.bundles().flatMap((owner) => owner.tracker.active()),
		};
	}

	/** The domain owning `provider` in this scope; a missing provider reads the first domain's formatting only. */
	bundle(provider?: string): DomainBundle {
		if (this.only) return this.only;
		if (provider === undefined) return [...this.byProvider.values()][0] ?? this.fallback("");
		return this.byProvider.get(provider) ?? this.fallback(provider);
	}

	/** Failure counts of the domain owning `provider`. */
	history(provider: string): FailureHistory {
		return this.bundle(provider).history;
	}

	/** Distinct domains resolved for this scope. */
	bundles(): DomainBundle[] {
		return this.only ? [this.only] : [...new Set(this.byProvider.values())];
	}
}

/** Construction options for the process-wide registry. */
export interface CredentialDomainsOptions {
	now: () => number;
	/** Durable denial markers live at `<root>/<domain id>/`. Absent: in memory only. */
	denialRoot?: string;
	/** Test seam: build the usage service for a domain around its credential-checked transport. */
	createUsage?: (transport: UsageTransport) => UsageService;
	lookupTimeoutMs?: number;
}

interface Registered {
	bundle: DomainBundle;
	provider: string;
	collectorId: string;
	dispose: () => void;
}

/** Registry of credential domains, shared by every router in the process. */
export class CredentialDomains {
	/** Set for embedded routers, whose injected usage and tracker are one embedder-owned domain. */
	readonly fixedScope?: DomainScope;
	private readonly domains = new Map<string, Registered>();
	private readonly current = new Map<string, DomainBundle>();
	private readonly unresolvedByProvider = new Map<string, DomainBundle>();
	private readonly listeners = new Set<() => void>();
	private declarations: Readonly<Record<string, ProviderConfig>> = {};

	/** `/stats` input: the usage of each provider's current domain. */
	readonly usageView: ViewUsage = {
		cachedSnapshots: () => [...this.current.values()].flatMap((bundle) => bundle.service?.cachedSnapshots() ?? []),
		displayForSnapshot: (snapshot) => {
			for (const bundle of this.current.values()) {
				const display = bundle.service?.displayForSnapshot(snapshot);
				if (display) return display;
			}
			return undefined;
		},
		subscribe: (listener) => this.subscribe(listener),
	};
	/** `/stats` input: the marks of each provider's current domain. */
	readonly trackerView: ViewMarks = {
		active: () => [...this.current.values()].flatMap((bundle) => bundle.tracker.active()),
		subscribe: (listener) => this.subscribe(listener),
	};

	constructor(
		private readonly options: CredentialDomainsOptions,
		private readonly fixedBundle?: DomainBundle,
	) {
		this.fixedScope = fixedBundle && new DomainScope(new Map(), () => fixedBundle, fixedBundle);
	}

	/** Embedded routers inject their own usage and tracker; the embedder owns the credentials behind them. */
	static fixed(usage: RouterUsage, tracker: ExhaustionTracker, now: () => number): CredentialDomains {
		return new CredentialDomains(
			{ now },
			{
				id: "embedded",
				resolved: true,
				usage: guardUsage(usage, tracker, now),
				tracker,
				history: failureHistory(tracker),
			},
		);
	}

	/**
	 * Apply provider declarations. A domain whose collector id changed no longer matches its identity and is
	 * dropped; the rest are reconfigured.
	 */
	configure(declarations: Readonly<Record<string, ProviderConfig>> = {}): void {
		this.declarations = declarations;
		this.fixedBundle?.usage.configureCollectors?.(declarations);
		for (const [id, entry] of [...this.domains]) {
			if (entry.collectorId === collectorIdFor(entry.provider, declarations)) {
				entry.bundle.usage.configureCollectors?.(declarations);
			} else {
				this.evict(id);
			}
		}
	}

	/** Resolve the domains of `providers` through Pi's credential lookup. Never rejects. */
	async scopeFor(ctx: RegistryContext, providers: Iterable<string>): Promise<DomainScope> {
		const entries = await Promise.all(
			[...new Set(providers)].map(async (provider) => [provider, await this.resolve(ctx, provider)] as const),
		);
		return new DomainScope(new Map(entries), (provider) => this.unresolved(provider));
	}

	/**
	 * Whether any credential's domain denies `provider`: loaded domains and every durable marker, legacy ones
	 * included. Only for the cold window before a session registry can resolve a credential, where it fails
	 * closed rather than guess which account a request would use. An unreadable store also denies.
	 */
	deniedAnywhere(provider: string): boolean {
		const loaded = [...this.domains.values()].map((entry) => entry.bundle);
		loaded.push(...this.unresolvedByProvider.values());
		if (loaded.some((bundle) => bundle.tracker.isDenied(provider))) return true;
		const { denialRoot } = this.options;
		if (!denialRoot) return false;
		const marker = createHash("sha256").update(provider).digest("hex");
		try {
			const inDomain = (entry: Dirent): boolean =>
				statSync(join(denialRoot, entry.name, marker), { throwIfNoEntry: false }) !== undefined;
			const marked = (entry: Dirent): boolean =>
				entry.isFile() ? entry.name === marker : entry.isDirectory() && inDomain(entry);
			return readdirSync(denialRoot, { withFileTypes: true }).some(marked);
		} catch (error) {
			return (error as NodeJS.ErrnoException).code !== "ENOENT";
		}
	}

	/** Explicit owner reset: every loaded domain and every durable marker, including unattributable legacy ones. */
	clearAll(): void {
		const loaded = [...this.domains.values()].map((entry) => entry.bundle);
		const extra = [...this.unresolvedByProvider.values(), ...(this.fixedBundle ? [this.fixedBundle] : [])];
		for (const bundle of [...loaded, ...extra]) {
			bundle.tracker.clear();
			bundle.history.clear();
		}
		if (this.options.denialRoot) rmSync(this.options.denialRoot, { recursive: true, force: true });
	}

	private subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => void this.listeners.delete(listener);
	}

	private notify(): void {
		for (const listener of this.listeners) listener();
	}

	private async resolve(ctx: RegistryContext, provider: string): Promise<DomainBundle> {
		if (!isCollectorId(provider)) return this.unresolved(provider);
		const token = await lookupToken(ctx, provider, this.options.lookupTimeoutMs ?? LOOKUP_TIMEOUT_MS);
		if (token === undefined) return this.unresolved(provider);
		const collectorId = collectorIdFor(provider, this.declarations);
		const id = domainId(provider, collectorId, token);
		const bundle =
			this.domains.get(id)?.bundle ??
			this.create(id, provider, collectorId, (candidate) => domainId(provider, collectorId, candidate) === id);
		this.current.set(provider, bundle);
		return bundle;
	}

	/** A domain admits a credential only if it still resolves to its identity; a rotated one fails the read. */
	private create(id: string, provider: string, collectorId: string, owns: (token: string) => boolean): DomainBundle {
		const { denialRoot } = this.options;
		const bundle = this.build(id, true, provider, owns, denialRoot && join(denialRoot, id));
		this.domains.set(id, {
			bundle,
			provider,
			collectorId,
			dispose: this.watch(bundle),
		});
		const siblings = [...this.domains].filter(([, entry]) => entry.provider === provider);
		for (const [oldest] of siblings.slice(0, Math.max(0, siblings.length - MAX_DOMAINS_PER_PROVIDER)))
			this.evict(oldest);
		return bundle;
	}

	private unresolved(provider: string): DomainBundle {
		let bundle = this.unresolvedByProvider.get(provider);
		if (!bundle) {
			bundle = this.build(`unresolved:${provider}`, false, provider, () => false, undefined);
			this.unresolvedByProvider.set(provider, bundle);
		}
		return bundle;
	}

	private build(
		id: string,
		resolved: boolean,
		provider: string,
		owns: (token: string) => boolean,
		denialDir: string | undefined,
	): DomainBundle {
		const { now } = this.options;
		const getAccessToken: UsageTransport["getAccessToken"] = async (ctx, requested) => {
			const token = await ctx.modelRegistry.getApiKeyForProvider(requested);
			if (token === undefined) return undefined;
			// The collector credential must be this domain's, or a read could be cached under the wrong owner.
			if (requested !== provider || !owns(token)) throw new Error("credential no longer belongs to this domain");
			return token;
		};
		const transport: UsageTransport = {
			fetch: (input, init) => fetch(input, init),
			now,
			getAccessToken,
		};
		const service = this.options.createUsage?.(transport) ?? new UsageService(transport);
		service.configureCollectors(this.declarations);
		const tracker = new ExhaustionTracker(now, undefined, denialDir, this.options.denialRoot);
		return {
			id,
			resolved,
			usage: guardUsage(service, tracker, now),
			tracker,
			history: new FailureHistory(),
			service,
		};
	}

	/** Forward a domain's changes to the view subscribers. */
	private watch(bundle: DomainBundle): () => void {
		const notify = () => this.notify();
		const stops = [bundle.service?.subscribe(notify), bundle.tracker.subscribe(notify)];
		return () => {
			for (const stop of stops) stop?.();
		};
	}

	private evict(id: string): void {
		const entry = this.domains.get(id);
		if (!entry) return;
		entry.dispose();
		this.domains.delete(id);
		if (this.current.get(entry.provider) === entry.bundle) this.current.delete(entry.provider);
		this.notify();
	}
}

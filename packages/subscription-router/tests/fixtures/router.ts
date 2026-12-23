/** Real router/session composition with isolated, credential-free usage and faux physical providers. */
import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import {
	createHarness,
	createTestUiContext,
	type FauxProviderRegistration,
	type Harness,
	registerFauxProvider,
} from "@nredd/pi-test-lib/harness";
import type { Profile } from "../../src/config.ts";
import { ProviderDenialLatch } from "../../src/exhaustion.ts";
import { createSubscriptionRouter, type SubscriptionRouterOptions } from "../../src/index.ts";
import { type UsageGetOptions, UsageService, type UsageSnapshot } from "../../src/usage.ts";
import { measure } from "./measured.ts";

/** Fixed quota time; core retry timing is separately disabled with `baseDelayMs: 0`. */
export class Clock extends FakeClock {
	constructor() {
		super(Date.parse("2030-01-01T00:00:00Z"));
	}
}

/** Mutable cached snapshots, using production eligibility/formatting but never credentials or fetch. */
export class CachedUsage extends UsageService {
	readonly snapshots = new Map<string, UsageSnapshot>();
	readonly reads: { provider: string; options: UsageGetOptions }[] = [];
	onRefresh?: (provider: string) => void | Promise<void>;

	constructor(readonly clock: Clock) {
		super({
			now: clock.now,
			fetch: async () => {
				throw new Error("Scenario must not fetch usage");
			},
			getAccessToken: async () => {
				throw new Error("Scenario must not read credentials");
			},
		});
	}

	/** Set one source-fixture window with the same reset/duration for every provider. */
	set(provider: string, usedPercent: number, status: UsageSnapshot["status"] = "available", ageMs = 0): void {
		measure(provider);
		this.snapshots.set(provider, {
			provider,
			status,
			windows: [
				{
					name: "weekly",
					usedPercent,
					scope: "provider",
					resetAt: this.clock.now() + 3_600_000,
					durationMs: 3_600_000,
				},
			],
			retrievedAt: this.clock.now() - ageMs,
			expiresAt: ageMs > 0 || status === "stale" ? this.clock.now() : this.clock.now() + 60_000,
		});
	}

	override peek(provider: string): UsageSnapshot | undefined {
		return this.snapshots.get(provider);
	}

	override cachedSnapshots(): UsageSnapshot[] {
		return [...this.snapshots.values()];
	}

	override async get(_ctx: ExtensionContext, provider: string, options: UsageGetOptions = {}): Promise<UsageSnapshot> {
		this.reads.push({ provider, options });
		if (options.fresh) await this.onRefresh?.(provider);
		const snapshot = this.peek(provider) ?? {
			provider,
			status: "unavailable" as const,
			windows: [],
			retrievedAt: this.clock.now(),
			expiresAt: this.clock.now(),
		};
		return { ...snapshot, retrievedAt: this.clock.now() };
	}
}

const PHYSICAL = [
	["spike-a", "sonnet-a"],
	["spike-b", "terra-b"],
	["spike-c", "third-c"],
] as const;

type Three = readonly [FauxProviderRegistration, FauxProviderRegistration, FauxProviderRegistration];

/** One isolated router session and its physical provider scripts, in the order they were named. */
export interface RouterScenario<P extends readonly FauxProviderRegistration[] = Three> {
	harness: Harness;
	providers: P;
	tracker: ProviderDenialLatch;
	notifications: string[];
	cleanup(): void;
}

/** What one session replaces in `startRouter`: its physical providers and the router's own dependencies. */
export interface RouterSetup extends Pick<SubscriptionRouterOptions, "virtualUsage" | "cooldowns" | "diversity"> {
	/**
	 * The whole chain, in order, instead of the `spike-*` providers. A `subscription` one registers a stock OAuth
	 * login marked `isSubscription` and stores an OAuth credential for it, in place of an API key.
	 */
	physical: readonly { provider: string; id: string; subscription?: boolean }[];
	/** The config's `auto`: ledger a subscription that has no collector. */
	auto?: boolean;
}

type HarnessSettings = NonNullable<Parameters<typeof createHarness>[0]>["settings"];

/** A stored login that never expires and is never refreshed. */
const LOGIN = { access: "faux", refresh: "faux", expires: Number.MAX_SAFE_INTEGER };

/** Bind the real factory and three authenticated faux providers in one session, with no shared-symbol edits. */
export async function startRouter(
	usage: CachedUsage,
	strategy?: Profile["strategy"] | Profile["policy"],
	extensions?: ExtensionFactory[],
	settings?: HarnessSettings,
): Promise<RouterScenario>;
/** The same session over the providers `setup` names: as many scripts as it names, all of them in the chain. */
export async function startRouter(
	usage: CachedUsage,
	strategy: Profile["strategy"] | Profile["policy"],
	extensions: ExtensionFactory[],
	settings: HarnessSettings,
	setup: RouterSetup,
): Promise<RouterScenario<readonly FauxProviderRegistration[]>>;
export async function startRouter(
	usage: CachedUsage,
	strategy: Profile["strategy"] | Profile["policy"] = "ordered",
	extensions: ExtensionFactory[] = [],
	settings: HarnessSettings = {},
	setup?: RouterSetup,
): Promise<RouterScenario<readonly FauxProviderRegistration[]>> {
	const physical = setup?.physical ?? PHYSICAL.map(([provider, id]) => ({ provider, id }));
	const subscriptions = new Set(setup?.physical.flatMap((entry) => (entry.subscription ? [entry.provider] : [])));
	const providers = physical.map(({ provider, id }) => registerFauxProvider({ provider, models: [{ id }] }));
	const tracker = new ProviderDenialLatch();
	const notifications: string[] = [];
	const profile: Profile = {
		id: "spike",
		name: "Router spike",
		...(typeof strategy === "object" ? { policy: strategy } : { strategy }),
		chain: physical
			.slice(0, setup || strategy === "balanced" || typeof strategy === "object" ? undefined : 2)
			.map(({ provider, id }) => ({ provider, id })),
	};
	let harness: Harness | undefined;
	try {
		harness = await createHarness({
			useModelRuntimeStream: true,
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 0 }, ...settings },
			extensionFactories: [
				...extensions,
				createSubscriptionRouter({
					config: {
						ok: true,
						...(setup?.auto ? { auto: true } : {}),
						profiles: [profile, { ...profile, id: "other", name: "Other profile" }],
					},
					usage,
					tracker,
					...(setup?.virtualUsage ? { virtualUsage: setup.virtualUsage } : {}),
					...(setup?.cooldowns ? { cooldowns: setup.cooldowns } : {}),
					...(setup?.diversity ? { diversity: setup.diversity } : {}),
					now: usage.clock.now,
				}),
			],
		});
		for (const provider of providers) {
			const model = provider.getModel();
			const subscription = subscriptions.has(model.provider);
			if (subscription) await harness.credentials.modify(model.provider, async () => ({ type: "oauth", ...LOGIN }));
			harness.session.modelRuntime.registerProvider(model.provider, {
				baseUrl: model.baseUrl,
				api: provider.api,
				models: provider.models,
				...(subscription
					? {
							oauth: {
								name: model.provider,
								isSubscription: true,
								login: async () => LOGIN,
								refreshToken: async () => LOGIN,
								getApiKey: (login) => login.access,
							},
						}
					: { apiKey: "faux" }),
			});
		}
		// The runtime reads a stored login in its availability pass; nothing reaches the network.
		if (subscriptions.size > 0) await harness.session.modelRuntime.refresh({ allowNetwork: false });
		await harness.session.bindExtensions({
			mode: "rpc",
			uiContext: createTestUiContext({
				notify: (message) => {
					notifications.push(message);
				},
			}),
		});
		const model = harness.session.modelRuntime.getModel("router", "spike");
		if (!model) throw new Error("Real router factory did not register router/spike");
		await harness.session.setModel(model);
		const bound = harness;
		return {
			harness: bound,
			providers,
			tracker,
			notifications,
			cleanup: () => {
				bound.cleanup();
				for (const provider of providers) provider.unregister();
			},
		};
	} catch (error) {
		harness?.cleanup();
		for (const provider of providers) provider.unregister();
		throw error;
	}
}

/** Assistant completions for one prompt, including failed attempts (never silently discard errors). */
export async function prompt(
	scenario: RouterScenario<readonly FauxProviderRegistration[]>,
): Promise<{ provider: string; stopReason: string; errorMessage?: string }[]> {
	const { harness } = scenario;
	const before = harness.events.length;
	await harness.session.prompt("exercise routing");
	return harness.events
		.slice(before)
		.flatMap((event) => (event.type === "message_end" && event.message.role === "assistant" ? [event.message] : []));
}

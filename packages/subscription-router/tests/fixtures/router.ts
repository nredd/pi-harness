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
import { ExhaustionTracker } from "../../src/exhaustion.ts";
import { createSubscriptionRouter } from "../../src/index.ts";
import { type FailureBoundary, type UsageGetOptions, UsageService, type UsageSnapshot } from "../../src/usage.ts";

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
	/** Every `get` is a new read begun after the caller captured its boundary. */
	private readonly served = new WeakSet<UsageSnapshot>();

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
		const served = { ...snapshot, retrievedAt: this.clock.now() };
		this.served.add(served);
		return served;
	}

	override followsBoundary(snapshot: UsageSnapshot, _boundary: FailureBoundary): boolean {
		return this.served.has(snapshot);
	}
}

const PHYSICAL = [
	["spike-a", "sonnet-a"],
	["spike-b", "terra-b"],
	["spike-c", "third-c"],
] as const;

/** One isolated router session and its physical provider scripts. */
export interface RouterScenario {
	harness: Harness;
	providers: readonly [FauxProviderRegistration, FauxProviderRegistration, FauxProviderRegistration];
	tracker: ExhaustionTracker;
	notifications: string[];
	cleanup(): void;
}

/** Bind the real factory and three authenticated faux providers in one session, with no shared-symbol edits. */
export async function startRouter(
	usage: CachedUsage,
	strategy: Profile["strategy"] | Profile["policy"] = "ordered",
	extensions: ExtensionFactory[] = [],
	settings: NonNullable<Parameters<typeof createHarness>[0]>["settings"] = {},
): Promise<RouterScenario> {
	const register = ([provider, id]: (typeof PHYSICAL)[number]): FauxProviderRegistration =>
		registerFauxProvider({ provider, models: [{ id }] });
	const providers = [register(PHYSICAL[0]), register(PHYSICAL[1]), register(PHYSICAL[2])] as const;
	const tracker = new ExhaustionTracker(usage.clock.now);
	const notifications: string[] = [];
	const profile: Profile = {
		id: "spike",
		name: "Router spike",
		...(typeof strategy === "object" ? { policy: strategy } : { strategy }),
		chain: PHYSICAL.slice(0, strategy === "balanced" || typeof strategy === "object" ? 3 : 2).map(([provider, id]) => ({
			provider,
			id,
		})),
	};
	let harness: Harness | undefined;
	try {
		harness = await createHarness({
			useModelRuntimeStream: true,
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 0 }, ...settings },
			extensionFactories: [
				...extensions,
				createSubscriptionRouter({
					config: { ok: true, profiles: [profile, { ...profile, id: "other", name: "Other profile" }] },
					usage,
					tracker,
					now: usage.clock.now,
				}),
			],
		});
		for (const provider of providers) {
			const model = provider.getModel();
			harness.session.modelRuntime.registerProvider(model.provider, {
				baseUrl: model.baseUrl,
				apiKey: "faux",
				api: provider.api,
				models: provider.models,
			});
		}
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
	scenario: RouterScenario,
): Promise<{ provider: string; stopReason: string; errorMessage?: string }[]> {
	const { harness } = scenario;
	const before = harness.events.length;
	await harness.session.prompt("exercise routing");
	return harness.events
		.slice(before)
		.flatMap((event) => (event.type === "message_end" && event.message.role === "assistant" ? [event.message] : []));
}

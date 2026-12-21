/** Self-contained multi-package integration stack using only public test-lib helpers and package sources. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { configureFauxModels } from "@nredd/pi-test-lib/faux-models";
import {
	createHarness,
	createTestUiContext,
	type FauxProviderRegistration,
	type Harness,
	type HarnessOptions,
	registerFauxProvider,
} from "@nredd/pi-test-lib/harness";
import { isolatedHomeEnv } from "@nredd/pi-test-lib/isolated-home";
import { freezeNativeTimers } from "@nredd/pi-test-lib/native-timers";
import { runStockPrint } from "@nredd/pi-test-lib/stock-rpc";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { defaultConfig, FEATURES, type Feature, type KitConfig } from "../../packages/session-kit/src/config.ts";
import { createSessionKit } from "../../packages/session-kit/src/index.ts";
import type { Profile } from "../../packages/subscription-router/src/config.ts";
import { ProviderDenialLatch } from "../../packages/subscription-router/src/exhaustion.ts";
import { createSubscriptionRouter } from "../../packages/subscription-router/src/index.ts";
import {
	type UsageGetOptions,
	UsageService,
	type UsageSnapshot,
} from "../../packages/subscription-router/src/usage.ts";

export { deferred } from "@nredd/pi-test-lib/deferred";
export { toolCall as tool } from "@nredd/pi-test-lib/faux";

export function onlyFeatures(...enabled: Feature[]): KitConfig {
	const set = new Set<Feature>(enabled);
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = set.has(feature);
	return config;
}

export const runPrintCapture = (harness: Harness, mode: "text" | "json", initialMessage: string) =>
	runStockPrint(harness, { mode, initialMessage });

class StackUsage extends UsageService {
	readonly snapshots = new Map<string, UsageSnapshot>();

	constructor(readonly clock: FakeClock) {
		super({
			now: () => clock.now(),
			fetch: async () => {
				throw new Error("No network in integration stack");
			},
			getAccessToken: async () => {
				throw new Error("No credentials in integration stack");
			},
		});
	}

	set(provider: string, usedPercent: number): void {
		this.snapshots.set(provider, {
			provider,
			status: "available",
			windows: [
				{
					name: "weekly",
					usedPercent,
					scope: "provider",
					resetAt: this.clock.now() + 3_600_000,
					durationMs: 3_600_000,
				},
			],
			retrievedAt: this.clock.now(),
			expiresAt: this.clock.now() + 3_600_000,
		});
	}

	override peek(provider: string): UsageSnapshot | undefined {
		return this.snapshots.get(provider);
	}

	override async get(_ctx: ExtensionContext, provider: string, _options: UsageGetOptions = {}): Promise<UsageSnapshot> {
		const snapshot = this.peek(provider);
		if (!snapshot) throw new Error(`Missing usage for '${provider}'`);
		return { ...snapshot, retrievedAt: this.clock.now() };
	}
}

function isolateHome() {
	const { dir: root, remove } = makeOwnedTempDir("pi-integration-");
	const env = isolatedHomeEnv(root);
	env.PI_CODING_AGENT_DIR = join(root, "agent");
	env.PI_SUBAGENTS_CONFIG_DIR = join(root, "agent");
	const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
	Object.assign(process.env, env);
	return {
		root,
		cleanup() {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			remove();
		},
	};
}

export class IntegrationStack {
	private readonly restoreTimers = freezeNativeTimers();
	readonly clock = new FakeClock();
	readonly usage = new StackUsage(this.clock);
	readonly tracker = new ProviderDenialLatch();
	readonly notifications: string[] = [];
	private readonly live: Harness[] = [];
	private readonly physical: FauxProviderRegistration[] = [];
	private readonly main = registerFauxProvider();
	private clearBridge: (() => void) | undefined;
	private serial = 0;

	private constructor(readonly home: ReturnType<typeof isolateHome>) {}

	static async create(): Promise<IntegrationStack> {
		return new IntegrationStack(isolateHome());
	}

	registerPhysical(chain: Profile["chain"], usedPercent = 0): FauxProviderRegistration[] {
		return chain.map(({ provider, id }) => {
			this.usage.set(provider, usedPercent);
			const registration = registerFauxProvider({ provider, models: [{ id }] });
			this.physical.push(registration);
			return registration;
		});
	}

	prepareModels() {
		const configured = configureFauxModels([this.main, ...this.physical], join(this.home.root, "agent"));
		this.clearBridge = configured.clearBridge;
		return { modelsJson: configured.modelsJson, fauxProvider: this.main, withConfiguredAuth: false };
	}

	async subagents(): Promise<ExtensionFactory> {
		const { createSubagentsExtension } = await import("../../packages/subagents/src/index.ts");
		return createSubagentsExtension({ clock: this.clock });
	}

	kit(...features: Feature[]): ExtensionFactory {
		return createSessionKit({
			config: onlyFeatures(...(features.length ? features : (["goal", "loop"] as const))),
			agentDir: join(this.home.root, "agent"),
			monitorRoot: join(this.home.root, "monitors"),
			clock: this.clock,
		});
	}

	router(chain: Profile["chain"], extra: Partial<Profile> = {}): ExtensionFactory {
		return createSubscriptionRouter({
			config: { ok: true, profiles: [{ id: "spike", name: "Spike", strategy: "ordered", chain, ...extra }] },
			usage: this.usage,
			tracker: this.tracker,
			now: () => this.clock.now(),
		});
	}

	async start(
		factories: ExtensionFactory[],
		options: Pick<HarnessOptions, "settings" | "sessionManager" | "useModelRuntimeStream"> = {},
	): Promise<Harness> {
		const cwd = join(this.home.root, `work-${++this.serial}`);
		mkdirSync(cwd, { recursive: true });
		const h = await createHarness({
			cwd,
			extensionFactories: factories,
			...this.prepareModels(),
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
			...options,
		});
		try {
			await h.session.bindExtensions({
				mode: "print",
				uiContext: createTestUiContext({ notify: (text) => this.notifications.push(text) }),
			});
		} catch (error) {
			h.cleanup();
			throw error;
		}
		this.live.push(h);
		return h;
	}

	async cleanup(): Promise<void> {
		try {
			for (const h of this.live.splice(0).reverse()) {
				try {
					await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				} finally {
					h.cleanup();
				}
			}
		} finally {
			try {
				this.clearBridge?.();
				this.main.unregister();
				for (const p of this.physical.splice(0)) p.unregister();
				this.home.cleanup();
			} finally {
				this.restoreTimers();
			}
		}
	}
}

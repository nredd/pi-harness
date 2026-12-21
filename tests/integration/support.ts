/** Self-contained multi-package integration stack using only public test-lib helpers and package sources. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getApiProvider } from "@earendil-works/pi-ai/compat";
import {
	type AgentSessionRuntime,
	type ExtensionContext,
	type ExtensionFactory,
	runPrintMode,
} from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import {
	createHarness,
	createTestUiContext,
	type FauxProviderRegistration,
	type Harness,
	type HarnessOptions,
	registerFauxProvider,
} from "@nredd/pi-test-lib/harness";
import { isolatedHomeEnv } from "@nredd/pi-test-lib/isolated-home";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { vi } from "vitest";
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

export async function runPrintCapture(
	harness: Harness,
	mode: "text" | "json",
	initialMessage: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	let stdout = "";
	let stderr = "";
	const makeWriter = (append: (chunk: string) => void) =>
		((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
			append(String(chunk));
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") done();
			return true;
		}) as typeof process.stdout.write;
	const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(
		makeWriter((s) => {
			stdout += s;
		}),
	);
	const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(
		makeWriter((s) => {
			stderr += s;
		}),
	);
	const runtime = {
		session: harness.session,
		setRebindSession() {},
		dispose: async () => {},
	} as unknown as AgentSessionRuntime;
	try {
		const exitCode = await runPrintMode(runtime, { mode, initialMessage });
		return { exitCode, stdout, stderr };
	} finally {
		outSpy.mockRestore();
		errSpy.mockRestore();
	}
}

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

function fauxModelsJson(providers: readonly FauxProviderRegistration[]) {
	const out: Record<
		string,
		{ baseUrl: string; apiKey: string; api: string; models: FauxProviderRegistration["models"] }
	> = {};
	for (const provider of providers) {
		const model = provider.getModel();
		out[model.provider] = {
			baseUrl: model.baseUrl,
			apiKey: "faux",
			api: provider.api,
			models: provider.models,
		};
	}
	return { providers: out };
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

let nextTimerId = -1;

class InertTimer {
	readonly id = nextTimerId--;
	private referenced = true;
	ref(): this {
		this.referenced = true;
		return this;
	}
	unref(): this {
		this.referenced = false;
		return this;
	}
	hasRef(): boolean {
		return this.referenced;
	}
	refresh(): this {
		return this;
	}
	close(): this {
		this.unref();
		return this;
	}
	[Symbol.toPrimitive](): number {
		return this.id;
	}
	[Symbol.dispose](): void {
		this.close();
	}
}

function freezeNativeTimers() {
	const { setTimeout, setInterval } = globalThis;
	globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) =>
		Number(args[1]) > 0 ? new InertTimer() : setTimeout(...args)) as typeof setTimeout;
	globalThis.setInterval = ((...args: Parameters<typeof setInterval>) =>
		Number(args[1]) > 0 ? new InertTimer() : setInterval(...args)) as typeof setInterval;
	return () => Object.assign(globalThis, { setTimeout, setInterval });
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
		const providers = [this.main, ...this.physical];
		const transports = new Map(
			providers.map((provider) => {
				const transport = getApiProvider(provider.api);
				if (!transport) throw new Error(`Missing faux transport '${provider.api}'`);
				return [provider.api, transport] as const;
			}),
		);
		Reflect.set(globalThis, Symbol.for("pi-subagents:test-faux-bridge"), transports);
		const agentDir = join(this.home.root, "agent");
		mkdirSync(agentDir, { recursive: true });
		const modelsJson = fauxModelsJson(providers);
		writeFileSync(join(agentDir, "models.json"), JSON.stringify(modelsJson));
		const settingsPath = join(agentDir, "settings.json");
		const settings = existsSync(settingsPath)
			? (JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>)
			: {};
		const extensions = Array.isArray(settings.extensions) ? settings.extensions : [];
		settings.extensions = [...extensions, fileURLToPath(new URL("./faux-transport-bridge.mjs", import.meta.url))];
		writeFileSync(settingsPath, JSON.stringify(settings));
		return { modelsJson, fauxProvider: this.main, withConfiguredAuth: false };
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
				Reflect.deleteProperty(globalThis, Symbol.for("pi-subagents:test-faux-bridge"));
				this.main.unregister();
				for (const p of this.physical.splice(0)) p.unregister();
				this.home.cleanup();
			} finally {
				this.restoreTimers();
			}
		}
	}
}

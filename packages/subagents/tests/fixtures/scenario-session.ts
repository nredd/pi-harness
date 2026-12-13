/** Real parent/child sessions with explicit homes, provider barriers and one extension clock. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
	type FauxProviderRegistration,
	type FauxResponseStep,
	getApiProvider,
	registerApiProvider,
	registerFauxProvider,
	unregisterApiProviders,
} from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { text } from "@nredd/pi-test-lib/faux";
import { createHarness, fauxAssistantMessage, type Harness, type HarnessOptions } from "@nredd/pi-test-lib/harness";
import { sandboxAgentDir } from "@nredd/pi-test-lib/sandbox";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { createSubagentsExtension } from "../../src/index.ts";
import type { AgentRecord } from "../../src/types.ts";
import type { InteractiveHarness } from "./scenario-terminal.ts";

export { fauxAssistantMessage as answer } from "@nredd/pi-test-lib/harness";

/** Default child spawn; callers override only the scenario's distinguishing arguments. */
export function spawn(description: string, extra: Record<string, unknown> = {}) {
	return {
		name: "Agent",
		args: {
			subagent_type: "general-purpose",
			description,
			prompt: "work",
			model: "kid/child",
			run_in_background: true,
			...extra,
		},
	};
}

/** Completion notices as actually delivered to the parent transcript. */
export function notices(h: Harness) {
	return h.session.messages.filter((m) => m.role === "custom" && m.customType === "subagent-notification").map(text);
}

/** Own the global-discovery inputs until every child has settled and shut down. */
export class ScenarioSession {
	private cleanupRoot?: () => void;
	readonly root = makeTestTempDir("subagent-scenarios-", (cleanup) => {
		this.cleanupRoot = cleanup;
	});
	readonly cwd = join(this.root, "work");
	private readonly agentSandbox = sandboxAgentDir(this.root);
	readonly agentDir = this.agentSandbox.dir;
	readonly clock = new FakeClock();
	readonly providers: FauxProviderRegistration[] = [];
	readonly admission = deferred();
	private readonly previousCwd = process.cwd();
	/** Stock Pi reads `process.env.HOME` and ignores an injected home, so the injected home must be the process home. */
	private readonly previousHome = process.env.HOME;
	private h?: Harness;
	host?: InteractiveHarness;
	pi?: ExtensionAPI;
	private releases: (() => void)[] = [];
	private readonly transports = new Map<string, NonNullable<ReturnType<typeof getApiProvider>>>();

	constructor(settings: Record<string, unknown> = {}) {
		mkdirSync(this.cwd, { recursive: true });
		process.chdir(this.cwd);
		process.env.HOME = this.root;
		this.settings(settings);
	}

	/** Persist complete per-test settings, independent of machine defaults. */
	settings(extra: Record<string, unknown>) {
		writeFileSync(
			join(this.agentDir, "subagents.json"),
			JSON.stringify({
				outputTranscript: true,
				rememberAgents: false,
				defaultJoinMode: "async",
				showModel: true,
				widgetMode: "off",
				...extra,
			}),
		);
	}

	/** Register an explicit, credential-free physical transport before host construction. */
	physical(provider = "kid", id = "child", responses: FauxResponseStep[] = [], reasoning = false) {
		const p = registerFauxProvider({ provider, models: [{ id, reasoning }] });
		p.setResponses(responses);
		this.providers.push(p);
		const transport = getApiProvider(p.api);
		if (!transport) throw new Error(`Missing transport ${p.api}`);
		this.transports.set(p.api, transport);
		if (this.h) this.installProvider(this.h, p);
		return p;
	}

	/** Hold an open provider stream with start already visible to the production observer. */
	holdStream(p: FauxProviderRegistration) {
		const entered = deferred();
		const release = deferred();
		const delegate = getApiProvider(p.api);
		if (!delegate) throw new Error(`Missing transport ${p.api}`);
		/** Options of the latest request; read only after `entered` resolves. */
		const seen: { options?: Parameters<typeof delegate.streamSimple>[2] } = {};
		const stream: typeof delegate.streamSimple = (model, context, options) => {
			seen.options = options;
			const output = createAssistantMessageEventStream();
			output.push({
				type: "start",
				partial: { ...fauxAssistantMessage(""), provider: model.provider, model: model.id, api: model.api },
			});
			entered.resolve();
			void release.promise
				.then(async () => {
					const inner = delegate.streamSimple(model, context, options);
					for await (const event of inner) output.push(event);
					output.end(await inner.result());
				})
				.catch((cause: unknown) => {
					const error = {
						...fauxAssistantMessage([], {
							stopReason: "error",
							errorMessage: cause instanceof Error ? cause.message : String(cause),
						}),
						api: model.api,
						provider: model.provider,
						model: model.id,
					};
					output.push({ type: "error", reason: "error", error });
					output.end(error);
				});
			return output;
		};
		registerApiProvider({ ...delegate, stream, streamSimple: stream }, this.root);
		this.releases.push(() => release.resolve());
		return { entered: entered.promise, release: () => release.resolve(), seen };
	}

	/** Install a tool held by a promise in both the parent and real disk-discovered child. */
	heldTool() {
		const entered = deferred();
		const release = deferred();
		const execute = async () => {
			entered.resolve();
			await release.promise;
			return { content: [{ type: "text" as const, text: "SLEPT" }], details: undefined };
		};
		Reflect.set(globalThis, "__subagentScenarioHold", execute);
		const extensions = join(this.cwd, ".pi", "extensions");
		mkdirSync(extensions, { recursive: true });
		writeFileSync(
			join(extensions, "hold.ts"),
			'import { Type } from "typebox";\nexport default pi => pi.registerTool({ name: "hold", label: "hold", description: "Promise barrier", parameters: Type.Object({}), execute: globalThis.__subagentScenarioHold });\n',
		);
		this.releases.push(() => release.resolve());
		const factory: ExtensionFactory = (pi) => {
			pi.registerTool({
				name: "hold",
				label: "hold",
				description: "Promise barrier",
				parameters: { type: "object", properties: {} },
				execute,
			});
		};
		return { entered: entered.promise, release: () => release.resolve(), factory };
	}

	/** Bind the actual extension; admission replies are an optional advisory-service double. */
	async start(
		options: {
			terminal?: boolean;
			noRouter?: boolean;
			factories?: NonNullable<HarnessOptions["extensionFactories"]>;
			harness?: HarnessOptions;
		} = {},
	) {
		const observer: ExtensionFactory = (pi) => {
			this.pi = pi;
			pi.events.on("router:rpc:admit", (raw) => {
				this.admission.resolve();
				if (!options.noRouter) {
					const { requestId } = raw as { requestId: string };
					pi.events.emit(`router:rpc:admit:reply:${requestId}`, { success: true, data: { ok: true } });
				}
			});
		};
		const config: HarnessOptions = {
			cwd: this.cwd,
			settings: {
				retry: { enabled: false },
				compaction: { enabled: false },
				fullscreenWheelScrollLines: 3,
				fullscreenScrollbar: "hidden",
			},
			extensionFactories: [
				createSubagentsExtension({ clock: this.clock, homeDir: this.root }),
				observer,
				...(options.factories ?? []),
			],
			...options.harness,
		};
		if (options.terminal) {
			// Keep the terminal adapter and xterm out of the headless graph.
			const { createInteractiveHarness } = await import("./scenario-terminal.ts");
			this.host = await createInteractiveHarness({
				...config,
				agentSandbox: this.agentSandbox,
				initialActiveToolNames: config.initialActiveToolNames ??
					config.allowedToolNames ?? ["Agent", "get_subagent_result"],
				columns: 160,
				rows: 40,
			});
			this.h = this.host.harness;
		} else {
			this.h = await createHarness(config);
			await this.h.session.bindExtensions({ mode: "print" });
		}
		for (const p of this.providers) this.installProvider(this.h, p);
		return this.h;
	}

	/** Core reload clears global transports; restore owned doubles, never a live credential provider. */
	restoreProviders(h: Harness) {
		for (const transport of this.transports.values()) registerApiProvider(transport, this.root);
		for (const p of this.providers) this.installProvider(h, p);
	}

	/** Get the public manager registry's actual record after a real Agent result. */
	record(id: string): AgentRecord {
		const manager = Reflect.get(globalThis, Symbol.for("pi-subagents:manager")) as {
			getRecord(id: string): AgentRecord | undefined;
		};
		const record = manager.getRecord(id);
		if (!record) throw new Error(`No record ${id}`);
		return record;
	}

	/** Await the lifecycle event rather than racing its completion callback. */
	completion() {
		const done = deferred();
		if (!this.pi) throw new Error("Host not started");
		const off = this.pi.events.on("subagents:completed", () => {
			off();
			done.resolve();
		});
		return done.promise;
	}

	/** Release every held producer before disposing sessions or restoring discovery paths. */
	async dispose() {
		try {
			for (const release of this.releases) release();
			const manager = Reflect.get(globalThis, Symbol.for("pi-subagents:manager")) as
				| { waitForAll(): Promise<void> }
				| undefined;
			const childrenDone = manager?.waitForAll();
			if (this.host) await this.host.dispose(childrenDone);
			else {
				await childrenDone;
				if (this.h) {
					await this.h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
					this.h.cleanup();
				}
			}
		} finally {
			unregisterApiProviders(this.root);
			for (const p of this.providers) p.unregister();
			Reflect.deleteProperty(globalThis, "__subagentScenarioHold");
			process.chdir(this.previousCwd);
			if (this.previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = this.previousHome;
			this.agentSandbox.restore();
			this.cleanupRoot?.();
		}
	}

	private installProvider(h: Harness, p: FauxProviderRegistration) {
		const model = p.getModel();
		h.session.modelRuntime.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			apiKey: "faux",
			api: p.api,
			models: p.models,
		});
	}
}

import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { Type } from "typebox";
import { afterEach, test, vi } from "vitest";
import {
	type AgentUsage,
	extractValidated,
	filterProviderMiddlewareExtensions,
	installHostCreateAgentSession,
	isProviderMiddlewareExtensionPath,
	listAvailableModels,
	resetFallbackRegistry,
	resolveAgentModelSpec,
	throwIfProviderLimit,
	WorkflowAgent,
} from "../src/agent.js";
import { WorkflowError, WorkflowErrorCode } from "../src/errors.js";
import { withFakeHomeAsync } from "./fixtures/fake-home.js";

const hooks = vi.hoisted(() => ({
	discoverAuthStorage: undefined as undefined | ((dir: string) => Promise<unknown>),
}));

// Delegates every export to the real SDK; `discoverAuthStorage` (omp-only) is scriptable per test.
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
	return {
		...actual,
		get discoverAuthStorage() {
			return hooks.discoverAuthStorage;
		},
	};
});

afterEach(() => {
	hooks.discoverAuthStorage = undefined;
	installHostCreateAgentSession(createAgentSession);
});

// ----------------------------------------------------------------------------- fixtures

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
const ZERO_STATS = { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 };

function modelOf(id: string, provider = "fx") {
	return {
		provider,
		id,
		name: id,
		api: "faux",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
}

/** A registry with no backing runtime, i.e. the shape that takes the `modelRegistry` session option. */
function plainRegistry(models = [modelOf("known")]) {
	return { getAll: () => models, getAvailable: () => models, find: () => undefined } as unknown as ModelRegistry;
}

function assistant(content: unknown[], extra: Record<string, unknown> = {}) {
	return {
		role: "assistant",
		content,
		stopReason: "stop",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...ZERO_COST } },
		...extra,
	};
}

interface FakeSessionScript {
	onPrompt?: (session: FakeSession, text: string) => Promise<void> | void;
	stats?: typeof ZERO_STATS;
	bindError?: unknown;
	model?: unknown;
}

interface FakeSession {
	messages: unknown[];
	model: unknown;
	disposed: number;
	aborts: number;
	prompts: string[];
	emit(event: unknown): void;
	[key: string]: unknown;
}

function makeSession(script: FakeSessionScript = {}): FakeSession {
	const listeners = new Set<(event: unknown) => void>();
	const session: FakeSession = {
		messages: [],
		model: script.model,
		disposed: 0,
		aborts: 0,
		prompts: [],
		emit(event) {
			for (const listener of listeners) listener(event);
		},
		extensionRunner: { emit: async () => {} },
		bindExtensions: async () => {
			if (script.bindError !== undefined) throw script.bindError;
		},
		getSessionStats: () => script.stats ?? ZERO_STATS,
		subscribe(listener: (event: unknown) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		setActiveToolsByName() {},
		async abort() {
			session.aborts++;
		},
		dispose() {
			session.disposed++;
		},
		async prompt(text: string) {
			session.prompts.push(text);
			await script.onPrompt?.(session, text);
		},
	};
	return session;
}

/** Session script that answers with `text` through a message_end event. */
const answers =
	(text: string) =>
	(session: FakeSession): void =>
		session.emit({ type: "message_end", message: assistant([{ type: "text", text }]) });

interface Installed {
	options: Record<string, any>[];
}

function installSession(session: FakeSession): Installed {
	const installed: Installed = { options: [] };
	installHostCreateAgentSession((async (options: Record<string, any>) => {
		installed.options.push(options);
		return { session };
	}) as never);
	return installed;
}

/** A WorkflowAgent whose children are `session`; the injected loader skips the real disk reload. */
function agentWith(options: ConstructorParameters<typeof WorkflowAgent>[0] = {}) {
	return new WorkflowAgent({ session: { resourceLoader: {} as never }, ...options });
}

async function withEnv<T>(fn: (home: string, cwd: string) => Promise<T>): Promise<T> {
	const home = makeOwnedTempDir("pi-dw-agent-cov-home-").dir;
	const cwd = makeOwnedTempDir("pi-dw-agent-cov-cwd-").dir;
	try {
		return await withFakeHomeAsync(home, () => fn(home, cwd));
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(cwd, { recursive: true, force: true });
	}
}

// ----------------------------------------------------------------------------- pure helpers

test("extractValidated finds a bare array and refuses unterminated JSON", () => {
	assert.deepEqual(extractValidated("answer: [1, 2, 3] done", Type.Array(Type.Number())), [1, 2, 3]);
	assert.equal(extractValidated('{ "a": 1', Type.Object({ a: Type.Number() })), undefined);
	assert.equal(extractValidated("[1, 2", Type.Array(Type.Number())), undefined);
	// Balanced but not JSON.
	assert.equal(extractValidated("{a: 1}", Type.Object({ a: Type.Number() })), undefined);
});

test("throwIfProviderLimit rejects a quota turn with its own message and reset hint", () => {
	assert.throws(
		() =>
			throwIfProviderLimit(
				[{ role: "assistant", stopReason: "error", errorMessage: "Usage limit reached. Resets in 3h" }],
				"scan",
			),
		(error) =>
			error instanceof WorkflowError &&
			error.code === WorkflowErrorCode.PROVIDER_USAGE_LIMIT &&
			error.message === "Usage limit reached. Resets in 3h" &&
			error.resetHint === "Resets in 3h" &&
			error.agentLabel === "scan",
	);
});

test("resolveAgentModelSpec reads the global tier file by default", async () => {
	await withEnv(async (home) => {
		const dir = join(home, ".pi", "agent", "workflows");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "model-tiers.json"), JSON.stringify({ tiers: { medium: "fx/medium-model" } }));
		assert.equal(resolveAgentModelSpec({}, undefined), "fx/medium-model");
		assert.equal(resolveAgentModelSpec({ tier: "medium" }, undefined), "fx/medium-model");
	});
});

test("provider middleware path identities handle empty and partial paths and package sources", () => {
	// No path segments at all: there is nothing to allow, and nothing recursive to reject.
	assert.equal(isProviderMiddlewareExtensionPath("", ["x"]), false);
	assert.equal(isProviderMiddlewareExtensionPath("/", ["x"]), false);
	// A scoped package directory with no package name below the scope.
	assert.equal(isProviderMiddlewareExtensionPath("/home/<user>/node_modules/@scope", ["@scope/ext"]), false);
	assert.equal(
		isProviderMiddlewareExtensionPath("/home/<user>/node_modules/@scope/ext/index.js", ["@scope/ext"]),
		true,
	);
	// A package source that normalizes to nothing contributes no identity.
	assert.equal(isProviderMiddlewareExtensionPath("/p/ext.js", ["ext"], "?query"), true);
	assert.equal(isProviderMiddlewareExtensionPath("/p/other.js", ["ext"], "?query"), false);
	// A recursive package source is rejected even when the file name is allowlisted.
	assert.equal(isProviderMiddlewareExtensionPath("/p/ext.js", ["ext"], "npm:pi-subagents@1.0.0"), false);
	assert.equal(
		isProviderMiddlewareExtensionPath("/p/ext.js", ["ext"], "git:https://h/org/pi-dynamic-workflows.git"),
		false,
	);
});

test("filterProviderMiddlewareExtensions works without package sources", () => {
	const base = {
		extensions: [{ path: "/p/keep.js" }, { path: "/p/drop.js" }],
		errors: [],
		runtime: {},
	} as never;
	const filtered = filterProviderMiddlewareExtensions(base, ["keep"]);
	assert.deepEqual(
		filtered.extensions.map((e: { path: string }) => e.path),
		["/p/keep.js"],
	);
});

test("listAvailableModels returns nothing when the registry throws", () => {
	const broken = {
		getAvailable() {
			throw new Error("registry offline");
		},
	} as unknown as ModelRegistry;
	assert.deepEqual(listAvailableModels(broken), []);
});

// ----------------------------------------------------------------------------- fallback registry host shapes

/** The agent module and the SDK it sees, with the process-wide fallback registry cleared. */
async function freshAgentModule() {
	resetFallbackRegistry();
	const agent = await import("../src/agent.js");
	const sdk = await import("@earendil-works/pi-coding-agent");
	return { agent, sdk };
}

function authDir() {
	const dir = makeOwnedTempDir("pi-dw-agent-cov-auth-").dir;
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("the fallback registry prefers omp's discoverAuthStorage when the host exports it", async () => {
	const { dir, cleanup } = authDir();
	try {
		await withEnv(async () => {
			const { agent, sdk } = await freshAgentModule();
			const seen: string[] = [];
			hooks.discoverAuthStorage = async (agentDir) => {
				seen.push(agentDir);
				return sdk.ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
			};
			const registry = await (new agent.WorkflowAgent({ cwd: dir }) as any).getRegistry();
			assert.equal(typeof registry.getAvailable, "function");
			assert.equal(seen.length, 1);
		});
	} finally {
		cleanup();
	}
});

test("the fallback registry falls back to a legacy static ModelRegistry.create", async () => {
	const { dir, cleanup } = authDir();
	try {
		await withEnv(async () => {
			const { agent, sdk } = await freshAgentModule();
			const runtime = await sdk.ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
			const legacy = new sdk.ModelRegistry(runtime);
			const target = sdk.ModelRegistry as unknown as { create?: unknown };
			target.create = async () => legacy;
			try {
				const registry = await (new agent.WorkflowAgent({ cwd: dir }) as any).getRegistry();
				assert.equal(registry, legacy);
			} finally {
				delete target.create;
			}
		});
	} finally {
		cleanup();
	}
});

test("a host with no construction path rejects, is not cached, and recovers once one appears", async () => {
	await withEnv(async (_home, cwd) => {
		const { agent, sdk } = await freshAgentModule();
		const runtime = sdk.ModelRuntime as unknown as { create?: unknown };
		const original = runtime.create;
		runtime.create = undefined;
		try {
			await assert.rejects(
				(new agent.WorkflowAgent({ cwd }) as any).getRegistry(),
				/no ModelRegistry construction path/,
			);
			// listAvailableModels kicks the build off in the background and swallows its failure.
			assert.deepEqual(agent.listAvailableModels(), []);
			await new Promise((resolve) => setImmediate(resolve));
		} finally {
			runtime.create = original;
		}
		const registry = await (new agent.WorkflowAgent({ cwd }) as any).getRegistry();
		assert.equal(typeof registry.getAvailable, "function", "the rejection did not wedge the fallback");
	});
});

// ----------------------------------------------------------------------------- runs through a scripted session

test("an unconfigured tier warns once per process and falls back to the main model", async () => {
	await withEnv(async (_home, cwd) => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		installSession(makeSession({ onPrompt: answers("done") }));
		const agent = agentWith({ cwd, modelRegistry: plainRegistry(), mainModel: "fx/known" });
		await agent.run("one", { tier: "small" });
		await agent.run("two", { tier: "small" });
		const notices = warn.mock.calls.filter(([message]) => /model-tiers/i.test(String(message)));
		assert.equal(notices.length, 1, "the unconfigured-tier notice is emitted exactly once");
	});
});

test("a runtime-less registry is handed to the session as `modelRegistry`", async () => {
	await withEnv(async (_home, cwd) => {
		const session = makeSession({ onPrompt: answers("ok") });
		const installed = installSession(session);
		const registry = plainRegistry();
		await agentWith({ cwd, modelRegistry: registry }).run("task", { model: "fx/known" });
		assert.equal(installed.options[0].modelRegistry, registry);
		assert.equal("modelRuntime" in installed.options[0], false);
		assert.equal(session.disposed, 1);
	});
});

test("an unknown id on a known provider runs as a custom model with a warning", async () => {
	await withEnv(async (_home, cwd) => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const resolved: string[] = [];
		installSession(makeSession({ onPrompt: answers("ok") }));
		await agentWith({ cwd, modelRegistry: plainRegistry() }).run("task", {
			model: "fx/brand-new",
			onModelResolved: (spec) => resolved.push(spec),
		});
		assert.ok(warn.mock.calls.some(([message]) => /not found for provider "fx"/.test(String(message))));
		assert.deepEqual(resolved, ["fx/brand-new"]);
	});
});

test("a requested thinking level is appended to a resolved spec that carries none", async () => {
	await withEnv(async (_home, cwd) => {
		const resolved: string[] = [];
		installSession(makeSession({ onPrompt: answers("ok") }));
		await agentWith({ cwd, modelRegistry: plainRegistry() }).run("task", {
			model: "fx/known",
			thinking: "high",
			onModelResolved: (spec) => resolved.push(spec),
		});
		assert.deepEqual(resolved, ["fx/known:high"]);
	});
});

test("an explicit model that cannot be resolved fails with the resolver's own message", async () => {
	await withEnv(async (_home, cwd) => {
		installSession(makeSession());
		await assert.rejects(
			agentWith({ cwd, modelRegistry: plainRegistry([]) }).run("task", { model: "fx/known" }),
			(error) => error instanceof WorkflowError && /No models available/.test(error.message),
		);
	});
});

test("a schema without a type is rejected naming the missing type", async () => {
	await withEnv(async (_home, cwd) => {
		await assert.rejects(
			agentWith({ cwd, modelRegistry: plainRegistry() }).run("task", { schema: { properties: {} } as never }),
			/got type: undefined/,
		);
	});
});

test("two concurrent turns on one named thread are rejected", async () => {
	await withEnv(async (_home, cwd) => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		installSession(
			makeSession({
				async onPrompt(session) {
					await gate;
					answers("first")(session);
				},
			}),
		);
		const agent = agentWith({ cwd, modelRegistry: plainRegistry() });
		const first = agent.run("a", { thread: "t", model: "fx/known" });
		await assert.rejects(
			agent.run("b", { thread: "t", model: "fx/known", label: "second" }),
			(error) =>
				error instanceof WorkflowError && /already running/.test(error.message) && error.agentLabel === "second",
		);
		release();
		assert.match(await first, /first/);
	});
});

test("a failing session factory restores a named thread's leaf, and plain runs just rethrow", async () => {
	await withEnv(async (_home, cwd) => {
		installHostCreateAgentSession((async () => {
			throw new Error("factory down");
		}) as never);
		const agent = agentWith({ cwd, modelRegistry: plainRegistry() });
		await assert.rejects(agent.run("a", { thread: "t", model: "fx/known" }), /factory down/);
		await assert.rejects(agent.run("b", { model: "fx/known" }), /factory down/);
	});
});

test("a session that fails to bind extensions is disposed and the error is rethrown", async () => {
	await withEnv(async (_home, cwd) => {
		const session = makeSession({ bindError: new Error("bind refused") });
		installSession(session);
		const agent = agentWith({ cwd, modelRegistry: plainRegistry() });
		await assert.rejects(agent.run("a", { thread: "t", model: "fx/known" }), /bind refused/);
		await assert.rejects(agent.run("b", { model: "fx/known" }), /bind refused/);
		assert.equal(session.disposed, 2);
	});
});

test("a terminal provider error with no message becomes a recoverable execution error", async () => {
	await withEnv(async (_home, cwd) => {
		installSession(
			makeSession({
				onPrompt: (session) =>
					session.emit({ type: "message_end", message: assistant([], { stopReason: "error", errorMessage: "" }) }),
			}),
		);
		await assert.rejects(
			agentWith({ cwd, modelRegistry: plainRegistry() }).run("a", { model: "fx/known" }),
			(error) =>
				error instanceof WorkflowError &&
				error.code === WorkflowErrorCode.AGENT_EXECUTION_ERROR &&
				error.recoverable === true &&
				error.message === "Provider ended the assistant turn with an error",
		);
	});
});

test("a signal aborted before or during the turn stops the run", async () => {
	await withEnv(async (_home, cwd) => {
		const before = new AbortController();
		before.abort();
		const idle = makeSession({ onPrompt: answers("never") });
		installSession(idle);
		await assert.rejects(
			agentWith({ cwd, modelRegistry: plainRegistry() }).run("a", { model: "fx/known", signal: before.signal }),
			/Subagent was aborted/,
		);
		assert.deepEqual(idle.prompts, [], "a pre-aborted run never prompts");

		const during = new AbortController();
		const busy = makeSession({
			onPrompt: async (session) => {
				during.abort();
				// The abort listener asks the session to stop.
				await new Promise((resolve) => setImmediate(resolve));
				assert.equal(session.aborts, 1);
			},
		});
		installSession(busy);
		await assert.rejects(
			agentWith({ cwd, modelRegistry: plainRegistry() }).run("b", { model: "fx/known", signal: during.signal }),
			/Subagent was aborted/,
		);
	});
});

test("history-only observers do not need a usage callback", async () => {
	await withEnv(async (_home, cwd) => {
		installSession(
			makeSession({
				onPrompt: (session) => {
					session.emit({ type: "message_update", message: assistant([{ type: "text", text: "hi" }]) });
					answers("hi")(session);
				},
			}),
		);
		const snapshots: unknown[] = [];
		await agentWith({ cwd, modelRegistry: plainRegistry() }).run("a", {
			model: "fx/known",
			onHistory: (history) => snapshots.push(history),
		});
		assert.ok(snapshots.length >= 1);
	});
});

test("unmetered streaming output is estimated from characters, tagged as an estimate", async () => {
	await withEnv(async (_home, cwd) => {
		const progress: AgentUsage[] = [];
		const message = (content: unknown[], type = "message_end") => ({ type, message: assistant(content) });
		installSession(
			makeSession({
				onPrompt: (session) => {
					// Nothing streamed yet: no usage to report.
					session.emit(message([], "message_update"));
					session.emit(message([{ type: "text", text: "a".repeat(40) }]));
					session.emit(message([{ type: "thinking", thinking: "b".repeat(80) }]));
					session.emit(message([{ type: "toolCall", name: "bash", arguments: { cmd: "c".repeat(100) } }]));
					// Content that is neither text, thinking nor a tool call adds nothing.
					session.emit(message([{ type: "image" }]));
					// Provider-reported usage wins over the heuristic.
					session.emit({
						type: "message_end",
						message: assistant([{ type: "text", text: "z" }], {
							usage: {
								input: 7,
								output: 3,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 10,
								cost: { ...ZERO_COST, total: 0.5 },
							},
						}),
					});
					// Non-assistant messages and other events are ignored.
					session.emit({ type: "message_end", message: { role: "user", content: [] } });
					session.emit({ type: "agent_start" });
					answers("done")(session);
				},
			}),
		);
		await agentWith({ cwd, modelRegistry: plainRegistry() }).run("a", {
			model: "fx/known",
			onUsageProgress: (usage) => progress.push(usage),
		});
		assert.deepEqual(
			progress.map((usage) => [usage.output, usage.estimated === true]),
			[
				[10, true],
				[20, true],
				[28, true],
				[3, false],
				[1, true],
			],
		);
	});
});

test("onUsage is skipped when the provider reported nothing", async () => {
	await withEnv(async (_home, cwd) => {
		installSession(makeSession({ onPrompt: answers("ok") }));
		const seen: AgentUsage[] = [];
		await agentWith({ cwd, modelRegistry: plainRegistry() }).run("a", {
			model: "fx/known",
			onUsage: (usage) => seen.push(usage),
		});
		assert.deepEqual(seen, []);
	});
});

test("a persisted child session is named after the run when a session name is given", async () => {
	await withEnv(async (_home, cwd) => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		installSession(makeSession({ onPrompt: answers("ok") }));
		const names: string[] = [];
		const agent = new WorkflowAgent({
			cwd,
			modelRegistry: plainRegistry(),
			persistAgentSessions: true,
			session: { resourceLoader: {} as never },
		});
		const created = vi.spyOn(SessionManager.prototype, "appendSessionInfo").mockImplementation((name: string) => {
			names.push(name);
			return "id";
		});
		await agent.run("a", { model: "fx/known", sessionName: "workflow:r1 scan" });
		assert.deepEqual(names, ["workflow:r1 scan"]);
		created.mockRestore();
	});
});

test("a persisted session that cannot be created degrades to memory and reports a non-Error cause", async () => {
	await withEnv(async (_home, cwd) => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		installHostCreateAgentSession(
			(async () => ({ session: makeSession() })) as never,
			{
				SessionManager: {
					create() {
						throw "disk gone";
					},
					inMemory: () => SessionManager.inMemory(),
				},
				SettingsManager,
				DefaultResourceLoader,
			} as never,
		);
		const manager = (new WorkflowAgent({ cwd, persistAgentSessions: true }) as any).createSessionManager();
		assert.equal(manager.isPersisted(), false);
		assert.ok(warn.mock.calls.some(([message]) => /could not persist.*disk gone/.test(String(message))));
	});
});

test("a failed resource-loader build is not memoized for a non-shared (middleware) agent", async () => {
	await withEnv(async (_home, cwd) => {
		const original = DefaultResourceLoader.prototype.reload;
		DefaultResourceLoader.prototype.reload = async () => {
			throw new Error("loader reload failed");
		};
		try {
			const agent = new WorkflowAgent({ cwd, providerMiddlewareExtensions: ["mw"] }) as any;
			await assert.rejects(agent.getSharedResourceLoader(join(cwd, "agent"), cwd), /loader reload failed/);
			assert.equal(agent.resourceLoaders.size, 0, "non-shared loaders are never memoized");
		} finally {
			DefaultResourceLoader.prototype.reload = original;
		}
	});
});

test("a real stock runtime registry still resolves the omp fallback shape check", async () => {
	// Guards the fixture assumptions above: ModelRuntime.create exists and yields a usable registry.
	const { dir, cleanup } = authDir();
	try {
		const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
		assert.equal(typeof new ModelRegistry(runtime).getAvailable, "function");
	} finally {
		cleanup();
	}
});

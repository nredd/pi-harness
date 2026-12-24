import { existsSync, mkdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { DEFAULT_AGENTS } from "../src/default-agents.ts";
import { buildMemoryBlock, buildReadOnlyMemoryBlock } from "../src/memory.ts";
import { buildAgentPrompt } from "../src/prompts.ts";
import { preloadSkills } from "../src/skill-loader.ts";
import { WRITER_CLAIM_SUFFIX } from "../src/transcript-claim.ts";
import { writeHolder } from "./fixtures/writer-claim.ts";

const resolvedPaths = vi.hoisted(() => new Map<string, string[]>());

const {
	createAgentSession,
	defaultResourceLoaderCtor,
	loaderExtensionsRef,
	servicesRef,
	getAgentDir,
	sessionManagerInMemory,
	sessionManagerCreate,
	sessionManagerOpen,
	settingsManagerCreate,
	settingsManagerGetSessionDir,
} = vi.hoisted(() => ({
	createAgentSession: vi.fn(),
	defaultResourceLoaderCtor: vi.fn(),
	loaderExtensionsRef: {
		current: { extensions: [], errors: [], runtime: {} } as {
			extensions: Array<{ path: string; tools: Map<string, unknown> }>;
			errors: Array<{ path: string; error: string }>;
			runtime: Record<string, unknown>;
		},
	},
	servicesRef: { gate: true, diagnostic: undefined as string | undefined, missingModel: false },
	getAgentDir: vi.fn(() => "/mock/agent-dir"),
	sessionManagerInMemory: vi.fn(() => ({ kind: "memory-session-manager" })),
	sessionManagerCreate: vi.fn(() => ({ kind: "persistent-session-manager" })),
	sessionManagerOpen: vi.fn(() => ({ kind: "reopened-session-manager" })),
	settingsManagerGetSessionDir: vi.fn(() => undefined as string | undefined),
	settingsManagerCreate: vi.fn(() => ({
		kind: "settings-manager",
		getSessionDir: settingsManagerGetSessionDir,
		getGlobalSettings: () => ({}),
		getProjectSettings: () => ({}),
		getImageAutoResize: () => true,
		getShellCommandPrefix: () => undefined,
		getShellPath: () => undefined,
	})),
}));

vi.mock("@earendil-works/pi-coding-agent", () => ({
	createAgentSession,
	createAgentSessionServices: async (
		options: Parameters<typeof import("@earendil-works/pi-coding-agent").createAgentSessionServices>[0],
	) => {
		const opts = {
			...options.resourceLoaderOptions,
			cwd: options.cwd,
			agentDir: options.agentDir,
			settingsManager: options.settingsManager,
		};
		defaultResourceLoaderCtor(opts);
		const selected = new Set(opts.additionalExtensionPaths ?? []);
		loaderExtensionsRef.current = {
			...loaderExtensionsRef.current,
			extensions: loaderExtensionsRef.current.extensions.filter(({ path }) => selected.has(path)),
		};
		Object.assign(loaderExtensionsRef.current.runtime, {
			pendingVirtualModelRegistrations: [],
			pendingNativeProviderRegistrations: [],
			pendingProviderRegistrations: [],
		});
		if (opts.extensionsOverride) {
			const loaded = loaderExtensionsRef.current as unknown as Parameters<typeof opts.extensionsOverride>[0];
			loaderExtensionsRef.current = opts.extensionsOverride(loaded) as unknown as typeof loaderExtensionsRef.current;
		}
		return {
			resourceLoader: {
				reload: async () => {},
				getExtensions: () => ({
					...loaderExtensionsRef.current,
					extensions: [
						...loaderExtensionsRef.current.extensions,
						...(servicesRef.gate ? [{ path: "<inline:pi-subagents-scope>", tools: new Map() }] : []),
					],
				}),
			},
			modelRuntime: {
				hasConfiguredAuth: () => true,
				getModel: (provider: string, id: string) => (servicesRef.missingModel ? undefined : { provider, id }),
			},
			diagnostics: servicesRef.diagnostic ? [{ type: "error", message: servicesRef.diagnostic }] : [],
		};
	},
	// The runner forwards these to the child loader's `extensionFactories`. Stubbed
	// to the shape pi returns: a factory that registers nothing.
	createMcpExtension: () => () => {},
	createCodemodeExtension: () => () => {},
	createToolSearchExtension: () => () => {},
	// Stock built-in definitions: named, executable, source-less, as the child shadows them.
	...Object.fromEntries(
		["Read", "Bash", "PowerShell", "Edit", "Write", "Grep", "Find", "Ls"].map((name) => [
			`create${name}ToolDefinition`,
			() => ({ name: name.toLowerCase(), execute: () => "ok" }),
		]),
	),
	// Identity, as pi's own is: `defineTool` exists for the type inference, and
	// the structured-output tool is built through it.
	defineTool: (definition: unknown) => definition,
	DefaultPackageManager: class {
		async resolve() {
			return { extensions: loaderExtensionsRef.current.extensions.map(({ path }) => ({ path, enabled: true })) };
		}

		async resolveExtensionSources(paths: string[]) {
			return {
				extensions: paths.flatMap((source) =>
					(resolvedPaths.get(source) ?? [source]).map((path) => ({ path, enabled: true, metadata: { source } })),
				),
			};
		}
	},
	// Mock loader simulates pi-mono: reload() applies additionalExtensionPaths
	// (an unknown path becomes an error row, mirroring a failed load) and then
	// runs extensionsOverride over the result.
	DefaultResourceLoader: class {
		opts: any;
		constructor(options: any) {
			this.opts = options;
			defaultResourceLoaderCtor(options);
		}

		async reload() {
			// Mirror the real loader: `noExtensions: true` zeros out the discovered set
			// entirely. Otherwise tests pre-register the extensions a path should
			// resolve to; an unregistered path simply yields no extension (a failed load).
			if (this.opts.noExtensions) {
				const selected = new Set(this.opts.additionalExtensionPaths ?? []);
				loaderExtensionsRef.current = {
					...loaderExtensionsRef.current,
					extensions: loaderExtensionsRef.current.extensions.filter(({ path }) => selected.has(path)),
				};
			}
			if (this.opts.extensionsOverride) {
				loaderExtensionsRef.current = this.opts.extensionsOverride(loaderExtensionsRef.current);
			}
		}

		getExtensions() {
			return loaderExtensionsRef.current;
		}
	},
	getAgentDir,
	SessionManager: { inMemory: sessionManagerInMemory, create: sessionManagerCreate, open: sessionManagerOpen },
	SettingsManager: { create: settingsManagerCreate },
}));

vi.mock("../src/agent-types.ts", () => ({
	BUILTIN_TOOL_NAMES: ["read", "bash", "edit", "write", "grep", "find", "ls"],
	getConfig: vi.fn(() => ({
		displayName: "Explore",
		description: "Explore",
		builtinToolNames: ["read"],
		extensions: false,
		skills: false,
		promptMode: "replace",
	})),
	getAgentConfig: vi.fn(() => ({
		name: "Explore",
		description: "Explore",
		builtinToolNames: ["read"],
		extensions: false,
		skills: false,
		systemPrompt: "You are Explore.",
		promptMode: "replace",
		inheritContext: false,
		runInBackground: false,
		isolated: false,
	})),
	getToolNamesForType: vi.fn(() => ["read"]),
}));

vi.mock("../src/env.ts", () => ({
	detectEnv: vi.fn(async () => ({ isGitRepo: false, branch: "", platform: "linux" })),
}));

vi.mock("../src/prompts.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/prompts.ts")>()),
	buildAgentPrompt: vi.fn(() => "system prompt"),
}));

vi.mock("../src/memory.ts", () => ({
	buildMemoryBlock: vi.fn(() => ""),
	buildReadOnlyMemoryBlock: vi.fn(() => ""),
}));

vi.mock("../src/skill-loader.ts", () => ({
	preloadSkills: vi.fn(() => []),
}));

vi.mock("../src/nested-tools.ts", () => ({
	NESTED_WORKFLOW_ERROR: "Workflows are not available inside a subagent: mocked. Call Agent in the foreground.",
	NESTED_WORKFLOW_NO_AGENT_ERROR: "Workflows are not available inside a subagent: mocked. Nesting is disabled.",
	getMaxSubagentDepth: vi.fn(() => 2),
	hasNestableTypes: vi.fn(() => true),
	createNestedSubagentTools: vi.fn(() =>
		["Agent", "get_subagent_result", "steer_subagent", "stop_subagent"].map((name) => ({ name, execute: () => "ok" })),
	),
}));

import {
	createWorkflowRefusalTool,
	extensionCanonicalName,
	extensionCanonicalNames,
	getAgentConversation,
	getDefaultMaxTurns,
	getGraceTurns,
	parseExtensionsSpec,
	parseExtSelectors,
	resolveEffectiveMaxTurns,
	resumeAgent,
	SUBAGENT_TOOL_NAMES,
	selectChildExtensionPaths,
	setDefaultMaxTurns,
	setGraceTurns,
	setRememberAgents,
} from "../src/agent-runner.ts";
import { guardDefinition, isGuarded } from "../src/execution-boundary.ts";
import { selectModel } from "../src/model-selection.ts";
import { queryPlanPolicy } from "../src/plan-mode-children.ts";
import { compileJsonSchema } from "../src/workflow/json-schema.ts";
import { runAgent as runSelectedAgent } from "./fixtures/run-selected-agent.ts";

/** Preserve one-shot config fixtures while supplying the manager-owned selection explicitly. */
async function runAgent(...[context, type, prompt, options]: Parameters<typeof runSelectedAgent>) {
	const config = getAgentConfig(type);
	vi.mocked(getAgentConfig).mockReturnValueOnce(config);
	const selection =
		options.modelSelection ??
		selectModel({
			agentType: type,
			definitionModel: config?.model,
			paramModel: options.model,
			parentModel: context.model,
			registry: context.modelRegistry,
			cwd: options.configCwd ?? options.cwd ?? context.cwd,
		});
	if (typeof selection === "string") throw new Error(selection);
	return runSelectedAgent(context, type, prompt, { ...options, modelSelection: selection });
}

/** The most recent session built by `createSession` — read by `lastToolsPassed()`. */
let lastSession: ReturnType<typeof createSession>["session"] | undefined;

function createSession(finalText: string) {
	const listeners: Array<(event: any) => void> = [];
	// pi activates only these four by default when no allowlist is given
	// (agent-session.js `defaultActiveToolNames`).
	let activeToolNames: string[] = ["read", "bash", "edit", "write"];
	const session = {
		model: { provider: "fixture", id: "model" },
		modelRuntime: {
			getModel: () => session.model,
			hasConfiguredAuth: () => true,
			getRegisteredProviderConfig: () => undefined,
			getRegisteredNativeProvider: () => undefined,
		},
		messages: [] as any[],
		subscribe: vi.fn((listener: (event: any) => void) => {
			listeners.push(listener);
			return () => {};
		}),
		prompt: vi.fn(async (_text?: string) => {
			session.messages.push({
				role: "assistant",
				content: [{ type: "text", text: finalText }],
			});
		}),
		abort: vi.fn(),
		steer: vi.fn(),
		// Stateful, so the active set reflects what the scope installer actually did
		// and `renarrow`'s no-op guard behaves as it does against real pi.
		getActiveToolNames: vi.fn(() => activeToolNames),
		setActiveToolsByName: vi.fn((names: string[]) => {
			activeToolNames = [...names];
		}),
		// pi's tool REGISTRY (`_toolDefinitions`), read live so tests can simulate an
		// extension registering after bind by mutating `loaderExtensionsRef`.
		getAllTools: vi.fn((): Array<{ name: string; sourceInfo?: { path: string; source: string } }> => {
			const opts = createAgentSession.mock.calls[0]?.[0];
			return opts
				? mockRegistry(opts).map((name) => ({ name, sourceInfo: registryWinner(opts, name).sourceInfo }))
				: [];
		}),
		// The winning definition, as stock resolves it: SDK custom tools, then extensions in load order.
		getToolDefinition: vi.fn((name: string): Record<string, unknown> | undefined => {
			const opts = createAgentSession.mock.calls[0]?.[0];
			return opts && mockRegistry(opts).includes(name) ? registryWinner(opts, name).definition : undefined;
		}),
		// pi's Agent; `beforeToolCall` is an optional, assignable hook the scope
		// installer wraps to block out-of-scope calls on turn 1.
		agent: { beforeToolCall: undefined } as {
			beforeToolCall?: (context: any, signal?: any) => Promise<any>;
		},
		setSessionName: vi.fn(),
		bindExtensions: vi.fn(async () => {
			const options = defaultResourceLoaderCtor.mock.lastCall![0];
			const scope = options.extensionFactories.find((entry: any) => entry.name === "pi-subagents-scope");
			const prior = session.agent.beforeToolCall;
			scope.factory({
				on: (_event: string, handler: any) => {
					session.agent.beforeToolCall = async (call, signal) =>
						(await handler({ toolName: call.toolCall.name, input: call.args }, { cwd: options.cwd })) ??
						prior?.(call, signal);
				},
			});
		}),
	};
	lastSession = session;
	return { session, listeners };
}

const ctx = {
	cwd: "/tmp",
	model: { provider: "fixture", id: "model" },
	modelRegistry: {
		getRegisteredProviderConfig: () => undefined,
		getRegisteredNativeProvider: () => undefined,
		hasConfiguredAuth: () => true,
		getProviderAuthStatus: () => ({ source: "stored" }),
		find: vi.fn(),
		getAvailable: vi.fn(() => []),
	},
	getSystemPrompt: vi.fn(() => "parent prompt"),
	isProjectTrusted: vi.fn(() => true),
	sessionManager: {
		getBranch: vi.fn(() => []),
		getSessionFile: vi.fn(() => "/sessions/parent.jsonl"),
	},
} as any;

const pi = { getCommands: () => [] } as any;

beforeEach(() => {
	resolvedPaths.clear();
	createAgentSession.mockReset();
	defaultResourceLoaderCtor.mockClear();
	getAgentDir.mockClear();
	sessionManagerInMemory.mockClear();
	sessionManagerCreate.mockClear();
	sessionManagerOpen.mockClear();
	// The setting is process-global; a test that flips it must not leak the
	// flip into the next one.
	setRememberAgents(true);
	settingsManagerGetSessionDir.mockReset();
	settingsManagerGetSessionDir.mockReturnValue(undefined);
	settingsManagerCreate.mockClear();
	vi.mocked(createNestedSubagentTools).mockClear();
	vi.mocked(hasNestableTypes).mockClear();
	loaderExtensionsRef.current = { extensions: [], errors: [], runtime: {} };
	Object.assign(servicesRef, { gate: true, diagnostic: undefined, missingModel: false });
	lastSession = undefined;
});

describe("child home", () => {
	it("rejects a distinct home before starting child services", async () => {
		await expect(runAgent(ctx, "Explore", "go", { pi, homeDir: `${process.env.HOME}/other` })).rejects.toThrow(
			"does not support a distinct child home",
		);
		expect(defaultResourceLoaderCtor).not.toHaveBeenCalled();
		expect(createAgentSession).not.toHaveBeenCalled();
	});
});

describe("child service admission", () => {
	it("preserves the inline scope gate during extension filtering", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: ["allowed"], excludeExtensions: ["blocked"] }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(
			makeAgentConfig({ extensions: ["allowed"], excludeExtensions: ["blocked"] }),
		);
		const { session } = createSession("ok");
		createAgentSession.mockResolvedValue({ session });
		await runAgent(ctx, "Explore", "go", { pi });
		const filter = lastLoaderOpts().extensionsOverride as (base: any) => any;
		const gate = { path: "<inline:pi-subagents-scope>", tools: new Map() };
		const paths = filter({
			extensions: [gate, { path: "/blocked.ts", tools: new Map() }, { path: "/denied.ts", tools: new Map() }],
			errors: [],
			runtime: emptyRuntime(),
		}).extensions.map((extension: { path: string }) => extension.path);
		// Owned built-ins are appended after the selected extensions; nothing else survives.
		expect(paths[0]).toBe(gate.path);
		expect(paths.slice(1).every((path: string) => path.startsWith("builtin:"))).toBe(true);
	});

	it("refuses startup when the scope gate is missing", async () => {
		servicesRef.gate = false;
		await expect(runAgent(ctx, "Explore", "go", { pi })).rejects.toThrow("Child tool admission extension did not load");
		expect(createAgentSession).not.toHaveBeenCalled();
	});

	it("refuses a child service initialization error", async () => {
		servicesRef.diagnostic = "fixture initialization failed";
		await expect(runAgent(ctx, "Explore", "go", { pi })).rejects.toThrow(
			"Child runtime initialization failed: fixture initialization failed",
		);
		expect(createAgentSession).not.toHaveBeenCalled();
	});

	it("refuses a child when no model was selected", async () => {
		await expect(
			runAgent(ctx, "Explore", "go", {
				pi,
				modelSelection: { source: "parent", model: undefined, outcome: "inherited" },
			}),
		).rejects.toThrow("Child model 'unknown/unknown' is unavailable");
		expect(createAgentSession).not.toHaveBeenCalled();
	});

	it("refuses a model absent from the child catalog", async () => {
		servicesRef.missingModel = true;
		await expect(runAgent(ctx, "Explore", "go", { pi })).rejects.toThrow("is unavailable");
		expect(createAgentSession).not.toHaveBeenCalled();
	});
});

describe("agent-runner final output capture", () => {
	it("returns the final assistant text even when no text_delta events were streamed", async () => {
		const { session } = createSession("LOCKED");
		createAgentSession.mockResolvedValue({ session });

		const result = await runAgent(ctx, "Explore", "Say LOCKED", { pi });

		expect(result.responseText).toBe("LOCKED");
	});

	it("binds extensions before prompting", async () => {
		const { session } = createSession("BOUND");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "Say BOUND", { pi });

		expect(session.bindExtensions).toHaveBeenCalledTimes(1);
		expect(session.bindExtensions).toHaveBeenCalledWith(expect.objectContaining({ onError: expect.any(Function) }));

		const bindOrder = session.bindExtensions.mock.invocationCallOrder[0];
		const promptOrder = session.prompt.mock.invocationCallOrder[0]!;
		expect(bindOrder).toBeLessThan(promptOrder);
	});

	it("passes effective cwd and agentDir to the loader and settings manager", async () => {
		const { session } = createSession("CONFIGURED");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "Say CONFIGURED", { pi, cwd: "/tmp/worktree" });

		expect(getAgentDir).toHaveBeenCalledTimes(1);
		expect(defaultResourceLoaderCtor).toHaveBeenCalledWith(
			expect.objectContaining({
				cwd: "/tmp/worktree",
				agentDir: "/mock/agent-dir",
			}),
		);
		expect(settingsManagerCreate).toHaveBeenCalledWith("/tmp/worktree", "/mock/agent-dir", { projectTrusted: true });
		// Same claim as before `rememberAgents` flipped the default — the effective
		// cwd reaches the session manager — now via the persistent constructor.
		expect(sessionManagerCreate).toHaveBeenCalledWith(
			"/tmp/worktree",
			"/mock/agent-dir/sessions/--tmp-worktree--",
			expect.anything(),
		);
		expect(createAgentSession).toHaveBeenCalledWith(
			expect.objectContaining({
				cwd: "/tmp/worktree",
				agentDir: "/mock/agent-dir",
			}),
		);
	});

	it("hands the parent's project-trust decision to the child's nested tools", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: false, allowedSubagents: ["scout"] }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		ctx.isProjectTrusted.mockReturnValueOnce(false);

		await runAgent(ctx, "Explore", "go", {
			pi,
			nestedRuntime: { manager: unusedManager, parentAgentId: "parent", depth: 1, maxSubagentDepth: 3 },
		});

		expect(createNestedSubagentTools).toHaveBeenLastCalledWith(expect.objectContaining({ projectTrusted: false }));
	});

	describe("config-root trust inherited through nested spawns", () => {
		async function trustSeen(opts: { configCwd?: string; configProjectTrusted?: boolean }, ctxTrusted: boolean) {
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
			vi.mocked(getAgentConfig).mockReturnValueOnce(
				makeAgentConfig({ extensions: false, allowedSubagents: ["scout"] }),
			);
			vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
			const { session } = createSession("OK");
			createAgentSession.mockResolvedValue({ session });
			ctx.isProjectTrusted.mockReturnValue(ctxTrusted);
			try {
				await runAgent(ctx, "Explore", "go", {
					pi,
					cwd: "/target",
					...opts,
					nestedRuntime: { manager: unusedManager, parentAgentId: "parent", depth: 2, maxSubagentDepth: 4 },
				});
			} finally {
				ctx.isProjectTrusted.mockReturnValue(true);
			}
			return {
				nested: vi.mocked(createNestedSubagentTools).mock.lastCall![0].projectTrusted,
				settings: settingsManagerCreate.mock.calls.map((c) => (c as unknown[])[2]),
				sessionTrusted: createAgentSession.mock.calls[0]![0].settingsManager.isProjectTrusted?.(),
			};
		}

		it("uses the inherited trust for the config root while the session cwd stays untrusted", async () => {
			// The child's own ctx answers false for its custom cwd; the root's trust rides in options.
			const seen = await trustSeen({ configCwd: "/project", configProjectTrusted: true }, false);
			expect(seen.nested).toBe(true);
			expect(seen.settings).toEqual([{ projectTrusted: true }, { projectTrusted: true }]);
			expect(seen.sessionTrusted).toBe(false);
		});

		it("an inherited false beats a trusting ctx", async () => {
			const seen = await trustSeen({ configCwd: "/project", configProjectTrusted: false }, true);
			expect(seen.nested).toBe(false);
			expect(seen.settings).toEqual([{ projectTrusted: false }, { projectTrusted: false }]);
		});

		it("ignores the inherited trust without its config root", async () => {
			const seen = await trustSeen({ configProjectTrusted: true }, false);
			expect(seen.nested).toBe(false);
		});

		it("falls back to the ctx when no trust was inherited", async () => {
			expect((await trustSeen({ configCwd: "/project" }, false)).nested).toBe(false);
			expect((await trustSeen({ configCwd: "/project" }, true)).nested).toBe(true);
		});
	});

	it("carries the parent's project-trust decision into the child's settings and loader", async () => {
		const { session } = createSession("UNTRUSTED");
		createAgentSession.mockResolvedValue({ session });
		ctx.isProjectTrusted.mockReturnValueOnce(false);

		await runAgent(ctx, "Explore", "go", { pi });

		expect(settingsManagerCreate).toHaveBeenCalledWith(expect.any(String), "/mock/agent-dir", {
			projectTrusted: false,
		});
		// One manager for both, so the loader and the session agree on what loads.
		const settingsManager = settingsManagerCreate.mock.results[0]!.value;
		expect(lastLoaderOpts().settingsManager).toBe(settingsManager);
		expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ settingsManager }));
	});

	it("a cross-directory spawn keeps the parent project's settings but reports its cwd untrusted", async () => {
		const { session } = createSession("CROSS");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi, cwd: "/target", configCwd: "/project" });

		// Both managers read the parent project's settings with the parent's trust…
		expect(settingsManagerCreate).toHaveBeenCalledTimes(2);
		for (const call of settingsManagerCreate.mock.calls) {
			expect(call).toEqual(["/project", "/mock/agent-dir", { projectTrusted: true }]);
		}
		// …the loader's still loads the parent project's extensions, while the
		// session's tells extensions (pi's MCP reading `<cwd>/.pi/mcp.json`) that
		// its cwd is not a trusted project.
		const loaderManager = lastLoaderOpts().settingsManager;
		const sessionManager = createAgentSession.mock.calls[0]![0].settingsManager;
		expect(sessionManager).not.toBe(loaderManager);
		expect(sessionManager.isProjectTrusted()).toBe(false);
	});

	it("forwards pi's built-in extensions to the child loader, as pi's CLI does", async () => {
		// The child loader is built here, not by pi's CLI, so without these a
		// `builtin:<name>` path resolves to nothing and MCP/codemode never load.
		const { session } = createSession("BUILTINS");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "Say BUILTINS", { pi });

		const factories = lastLoaderOpts().extensionFactories as Array<{
			name: string;
			factory: unknown;
			builtin?: boolean;
			replaceable?: boolean;
		}>;
		expect(factories.map((f) => f.name)).toEqual(["codemode", "tool-search", "mcp", "pi-subagents-scope"]);
		for (const f of factories.filter((f) => f.name !== "pi-subagents-scope")) {
			expect(f).toMatchObject({ builtin: true, replaceable: true });
			expect(typeof f.factory).toBe("function");
		}
	});

	it("forwards worktreeBase to the prompt builder, and omits it otherwise", async () => {
		const { session } = createSession("ISOLATED");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "Say ISOLATED", { pi, cwd: "/wt/copy", worktreeBase: "/repo" });
		expect(vi.mocked(buildAgentPrompt).mock.lastCall![4]).toMatchObject({ worktreeBase: "/repo" });

		await runAgent(ctx, "Explore", "Say ISOLATED", { pi });
		expect(vi.mocked(buildAgentPrompt).mock.lastCall![4]).not.toHaveProperty("worktreeBase");
	});

	it("marks a workflow child so its prompt says the final text is the return value", async () => {
		const { session } = createSession("RAW");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "List the files", { pi, workflow: true });
		expect(vi.mocked(buildAgentPrompt).mock.lastCall![4]).toMatchObject({ workflowChild: true });

		await runAgent(ctx, "Explore", "List the files", { pi });
		expect(vi.mocked(buildAgentPrompt).mock.lastCall![4]).not.toHaveProperty("workflowChild");
	});

	it("leaves the block off a schema-bearing child, which answers through StructuredOutput", async () => {
		const { session } = createSession("RAW");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "List the files", {
			pi,
			workflow: true,
			structuredOutput: { schema: { type: "object" }, check: () => true },
		});
		expect(vi.mocked(buildAgentPrompt).mock.lastCall![4]).not.toHaveProperty("workflowChild");
	});

	it("uses a child runtime instead of the parent model registry", async () => {
		const { session } = createSession("AUTHENTICATED");
		createAgentSession.mockResolvedValue({ session });
		const modelRuntime = { getAuth: vi.fn(), hasConfiguredAuth: vi.fn() };
		const context = {
			...ctx,
			modelRegistry: { ...ctx.modelRegistry, runtime: modelRuntime },
		};

		await runAgent(context, "Explore", "Say AUTHENTICATED", { pi });

		expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({ modelRuntime: expect.any(Object) }));
		expect(createAgentSession.mock.lastCall![0]).not.toHaveProperty("modelRegistry");
		expect(createAgentSession.mock.lastCall![0].modelRuntime).not.toBe(modelRuntime);
	});

	it("creates a child runtime when the parent registry has none", async () => {
		const { session } = createSession("LEGACY");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "Say LEGACY", { pi });

		expect(createAgentSession.mock.calls[0]![0]).toHaveProperty("modelRuntime");
	});

	it("suppresses AGENTS.md/CLAUDE.md/APPEND_SYSTEM.md for subagents", async () => {
		const { session } = createSession("ISOLATED");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "Say ISOLATED", { pi });

		// noContextFiles skips AGENTS.md/CLAUDE.md at the loader source;
		// appendSystemPromptOverride suppresses APPEND_SYSTEM.md (no flag equivalent).
		expect(defaultResourceLoaderCtor).toHaveBeenCalledWith(
			expect.objectContaining({
				noContextFiles: true,
				appendSystemPromptOverride: expect.any(Function),
			}),
		);
		// The override returns an empty list so any loaded sources are discarded.
		const ctorArgs = defaultResourceLoaderCtor.mock.calls[0]![0];
		expect(ctorArgs.appendSystemPromptOverride(["would-be-loaded"])).toEqual([]);
	});

	// #1975: only a `skills: true` `append` child is given the parent's skill files.
	it.each([
		["skills true", true, "append", false, ["/flag/review/SKILL.md"]],
		["replace mode", true, "replace", false, []],
		["skills false", false, "append", false, []],
		["a named list", ["named"], "append", false, []],
		["isolated", true, "append", true, []],
	] as const)("hands the loader the parent's skill files (%s)", async (_, skills, promptMode, isolated, paths) => {
		const config = getAgentConfig("Explore")!;
		vi.mocked(getAgentConfig).mockReturnValueOnce({ ...config, promptMode, isolated });
		vi.mocked(getConfig).mockReturnValueOnce({ ...getConfig("Explore"), skills: skills as boolean | string[] });
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
		const getCommands = () => [
			{ source: "prompt", sourceInfo: { path: "/prompts/plan.md" } },
			{ source: "skill", sourceInfo: { path: "/flag/review/SKILL.md" } },
		];

		await runAgent(ctx, "Explore", "Say OK", { pi: { getCommands } as any });

		expect(lastLoaderOpts().additionalSkillPaths).toEqual(paths);
	});

	it("resumeAgent also falls back to the final assistant message text", async () => {
		const { session } = createSession("RESUMED");

		const result = await resumeAgent(session as any, "Continue", { type: "Explore" });

		expect(result.text).toBe("RESUMED");
		expect(result.failure).toBeUndefined();
	});

	it("sets the agent name as session name before binding extensions", async () => {
		const { session } = createSession("NAMED");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		expect(session.setSessionName).toHaveBeenCalledWith("Explore");
		const setOrder = session.setSessionName.mock.invocationCallOrder[0];
		const bindOrder = session.bindExtensions.mock.invocationCallOrder[0]!;
		expect(setOrder).toBeLessThan(bindOrder);
	});

	it("suffixes the session name with a short agentId so parallel spawns are distinguishable", async () => {
		const { session } = createSession("NAMED");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi, agentId: "a1b2c3d4e5f6" });

		expect(session.setSessionName).toHaveBeenCalledWith("Explore#a1b2c3d4");
	});
});

// #144 — a failed FINAL assistant turn (stopReason "error") must surface as
// `failure`; how the turn STOPPED decides, never whether it produced text.
describe("agent-runner failed-final-turn detection (#144)", () => {
	/** Session whose prompt() appends the given messages to history. */
	function sessionEnding(...messages: any[]) {
		const { session } = createSession("");
		session.prompt = vi.fn(async () => {
			session.messages.push(...messages);
		}) as any;
		return session;
	}

	const errorFinal = {
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage: "retries exhausted: 529 overloaded",
	};

	it("flags a run whose final turn is an empty provider error", async () => {
		const session = sessionEnding(errorFinal);
		createAgentSession.mockResolvedValue({ session });

		const result = await runAgent(ctx, "Explore", "go", { pi });

		expect(result.failure).toBe("retries exhausted: 529 overloaded");
	});

	it("reports a failed tool call as the latest activity", async () => {
		const session = sessionEnding(
			{ role: "assistant", content: [{ type: "text", text: "partial progress" }] },
			{ role: "toolResult", content: [], toolName: "bash", isError: true },
			errorFinal,
		);
		createAgentSession.mockResolvedValue({ session });

		const result = await runAgent(ctx, "Explore", "go", { pi });

		expect(result.responseText).toBe("Earlier progress:\npartial progress\n\nLatest activity: bash (failed).");
	});

	it("flags the failure even when an EARLIER turn produced text (no masking)", async () => {
		const session = sessionEnding(
			{ role: "assistant", content: [{ type: "text", text: "partial progress" }] },
			{ role: "toolResult", toolName: "read", isError: true, content: [] },
			{ role: "toolResult", toolName: "fixture_private_tool", isError: false, content: [] },
			errorFinal,
		);
		createAgentSession.mockResolvedValue({ session });

		const result = await runAgent(ctx, "Explore", "go", { pi });

		expect(result.failure).toBe("retries exhausted: 529 overloaded");
		// The earlier text stays available as context — status honesty, not data loss.
		expect(result.responseText).toBe(
			"Earlier progress:\npartial progress\n\nLatest activity: read (failed), other tool (completed).",
		);
	});

	it("flags a provider error that left partial text in the SAME final message", async () => {
		const session = sessionEnding({
			role: "assistant",
			content: [{ type: "text", text: "truncated answ" }],
			stopReason: "error",
			errorMessage: "stream ended before message_stop",
		});
		createAgentSession.mockResolvedValue({ session });

		const result = await runAgent(ctx, "Explore", "go", { pi });

		expect(result.failure).toBe("stream ended before message_stop");
		expect(result.responseText).toBe("truncated answ");
	});

	it("names a provider error that carries no message", async () => {
		const session = sessionEnding({ role: "assistant", content: [], stopReason: "error" });
		createAgentSession.mockResolvedValue({ session });

		const result = await runAgent(ctx, "Explore", "go", { pi });

		expect(result.failure).toBe("provider error with no output");
	});

	it("judges the last assistant turn, not a tool result that follows it", async () => {
		const session = sessionEnding(
			{ role: "assistant", content: [{ type: "text", text: "all done" }], stopReason: "stop" },
			{ role: "toolResult", content: [{ type: "text", text: "late result" }] },
		);
		createAgentSession.mockResolvedValue({ session });

		const result = await runAgent(ctx, "Explore", "go", { pi });

		expect(result.failure).toBeUndefined();
		expect(result.responseText).toBe("all done");
	});

	it("flags a run whose final turn hit the token limit with no text (#144 residual)", async () => {
		// stopReason "length" with empty content is a silent max-token death — it
		// reproduces the #144 "completed with No output." symptom, so it must fail.
		const session = sessionEnding({ role: "assistant", content: [], stopReason: "length" });
		createAgentSession.mockResolvedValue({ session });

		const result = await runAgent(ctx, "Explore", "go", { pi });

		expect(result.failure).toBe("run hit the output token limit before producing any text");
	});

	it("does NOT flag a length stop that produced text (truncated answer completes)", async () => {
		const session = sessionEnding({
			role: "assistant",
			content: [{ type: "text", text: "truncated but useful answer" }],
			stopReason: "length",
		});
		createAgentSession.mockResolvedValue({ session });

		const result = await runAgent(ctx, "Explore", "go", { pi });

		expect(result.failure).toBeUndefined();
		expect(result.responseText).toBe("truncated but useful answer");
	});

	it("does NOT flag an empty final turn that stopped cleanly (no false failures)", async () => {
		const session = sessionEnding(
			{ role: "assistant", content: [{ type: "text", text: "did the work" }] },
			{ role: "toolResult", content: [] },
			{ role: "assistant", content: [], stopReason: "stop" },
		);
		createAgentSession.mockResolvedValue({ session });

		const result = await runAgent(ctx, "Explore", "go", { pi });

		expect(result.failure).toBeUndefined();
		expect(result.responseText).toBe("did the work"); // walk-back fallback preserved
	});

	it("resumeAgent applies the same rule", async () => {
		const { session } = createSession("");
		session.prompt = vi.fn(async () => {
			session.messages.push(errorFinal);
		}) as any;

		const result = await resumeAgent(session as any, "Continue", { type: "Explore" });

		expect(result.failure).toBe("retries exhausted: 529 overloaded");
	});

	it("resume whose new turn fails empty does NOT return the previous turn's answer (#144)", async () => {
		// The session already carries a completed prior turn; the resume prompt then
		// fails empty. The walk-back must be bounded to this resume — result "".
		const { session } = createSession("");
		session.messages.push(
			{ role: "user", content: "first question" },
			{ role: "assistant", content: [{ type: "text", text: "PREVIOUS ANSWER" }], stopReason: "stop" },
		);
		session.prompt = vi.fn(async () => {
			session.messages.push({ role: "user", content: "follow-up" }, errorFinal);
		}) as any;

		const result = await resumeAgent(session as any, "follow-up", { type: "Explore" });

		expect(result.failure).toBe("retries exhausted: 529 overloaded");
		expect(result.text).toBe(""); // NOT "PREVIOUS ANSWER"
	});

	it("resume that produces partial text before failing returns only THIS resume's text", async () => {
		const { session } = createSession("");
		session.messages.push({
			role: "assistant",
			content: [{ type: "text", text: "PREVIOUS ANSWER" }],
			stopReason: "stop",
		});
		session.prompt = vi.fn(async () => {
			session.messages.push(
				{ role: "assistant", content: [{ type: "text", text: "new partial" }] },
				{ role: "toolResult", content: [] },
				errorFinal,
			);
		}) as any;

		const result = await resumeAgent(session as any, "go", { type: "Explore" });

		expect(result.failure).toBe("retries exhausted: 529 overloaded");
		expect(result.text).toBe("Earlier progress:\nnew partial\n\nLatest activity: other tool (completed)."); // not the prior answer
	});

	it("collector: a toolResult/user message_start no longer wipes collected assistant text", async () => {
		const { session, listeners } = createSession("");
		createAgentSession.mockResolvedValue({ session });
		session.prompt = vi.fn(async () => {
			for (const l of listeners) {
				l({ type: "message_start", message: { role: "assistant" } });
				l({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "STREAMED" } });
				// pi emits message_start for tool results and queued user messages too.
				l({ type: "message_start", message: { role: "toolResult" } });
				l({ type: "message_start", message: { role: "user" } });
			}
		}) as any;

		const result = await runAgent(ctx, "Explore", "go", { pi });

		expect(result.responseText).toBe("STREAMED");
	});
});

// ─── message_end → onAssistantUsage wiring (issue #38) ─────────────────
// Both runAgent and resumeAgent dispatch usage to the caller via this
// callback. The callback feeds the AgentRecord lifetime accumulator, which
// is the source of truth for total tokens (survives compaction).
describe("agent-runner usage callback wiring", () => {
	function emitMessageEnd(listeners: Array<(e: any) => void>, usage: any) {
		const event = { type: "message_end", message: { role: "assistant", usage } };
		for (const l of listeners) l(event);
	}

	it("runAgent forwards full usage from message_end events", async () => {
		const { session, listeners } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		const seen: Array<{ input: number; output: number; cacheWrite: number; cost?: number }> = [];
		session.prompt = vi.fn(async () => {
			// Two assistant messages over the run
			emitMessageEnd(listeners, { input: 100, output: 50, cacheWrite: 10, cacheRead: 900, cost: { total: 0.002 } });
			emitMessageEnd(listeners, { input: 200, output: 80, cacheWrite: 20, cacheRead: 1800, cost: { total: 0.004 } });
			session.messages.push({ role: "assistant", content: [{ type: "text", text: "OK" }] });
		});

		await runAgent(ctx, "Explore", "go", {
			pi,
			onAssistantUsage: (u) => seen.push(u),
		});

		// cacheRead rides along even though the display total drops it (#38): the
		// prefix is genuinely re-billed per call, and the parent-session report needs it.
		expect(seen).toEqual([
			{ input: 100, output: 50, cacheWrite: 10, cacheRead: 900, cost: 0.002 },
			{ input: 200, output: 80, cacheWrite: 20, cacheRead: 1800, cost: 0.004 },
		]);
	});

	it.each([
		[{ total: 0, unpriced: true }, 0, 1],
		[{ total: 2, unpriced: true }, 1, 1],
		[{ total: 2, unpriced: true, unpricedCalls: 4, pricedCalls: 3 }, 3, 4],
	])("forwards core unpriced markers %j", async (cost, pricedCalls, unpricedCalls) => {
		const { session, listeners } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const seen: any[] = [];
		session.prompt = vi.fn(async () => {
			emitMessageEnd(listeners, { input: 50, cost });
			session.messages.push({ role: "assistant", content: [{ type: "text", text: "OK" }] });
		});
		await runAgent(ctx, "Explore", "go", { pi, onAssistantUsage: (u) => seen.push(u) });
		expect(seen[0]).toMatchObject({ unpriced: true, cost: cost.total, pricedCalls, unpricedCalls });
	});

	it("runAgent normalizes partial usage objects to 0 for missing fields", async () => {
		const { session, listeners } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		const seen: any[] = [];
		session.prompt = vi.fn(async () => {
			emitMessageEnd(listeners, { input: 50 }); // output, cacheWrite, cacheRead, cost missing
			session.messages.push({ role: "assistant", content: [{ type: "text", text: "OK" }] });
		});

		await runAgent(ctx, "Explore", "go", {
			pi,
			onAssistantUsage: (u) => seen.push(u),
		});

		// An unpriced model reports no `cost` object at all — 0, never undefined,
		// so accumulators never have to special-case it.
		expect(seen).toEqual([{ input: 50, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 }]);
	});

	it("runAgent reports a usage object that omits input as zero input", async () => {
		const { session, listeners } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		const seen: any[] = [];
		session.prompt = vi.fn(async () => {
			emitMessageEnd(listeners, { output: 7 });
			session.messages.push({ role: "assistant", content: [{ type: "text", text: "OK" }] });
		});

		await runAgent(ctx, "Explore", "go", { pi, onAssistantUsage: (u) => seen.push(u) });

		expect(seen).toEqual([{ input: 0, output: 7, cacheWrite: 0, cacheRead: 0, cost: 0 }]);
	});

	it("runAgent skips the callback when message_end has no usage field", async () => {
		const { session, listeners } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		const cb = vi.fn();
		session.prompt = vi.fn(async () => {
			emitMessageEnd(listeners, undefined);
			session.messages.push({ role: "assistant", content: [{ type: "text", text: "OK" }] });
		});

		await runAgent(ctx, "Explore", "go", { pi, onAssistantUsage: cb });

		expect(cb).not.toHaveBeenCalled();
	});

	it("resumeAgent forwards usage on message_end the same way", async () => {
		const { session, listeners } = createSession("RESUMED");
		const seen: any[] = [];

		session.prompt = vi.fn(async () => {
			emitMessageEnd(listeners, { input: 10, output: 20, cacheWrite: 5, cacheRead: 90, cost: { total: 0.001 } });
			session.messages.push({ role: "assistant", content: [{ type: "text", text: "RESUMED" }] });
		});

		await resumeAgent(session as any, "continue", {
			type: "Explore",
			onAssistantUsage: (u) => seen.push(u),
		});

		expect(seen).toEqual([{ input: 10, output: 20, cacheWrite: 5, cacheRead: 90, cost: 0.001 }]);
	});

	it("forwards compaction_end events to onCompaction (only when not aborted)", async () => {
		const { session, listeners } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		const seen: any[] = [];
		session.prompt = vi.fn(async () => {
			// Successful compaction — should fire
			for (const l of listeners)
				l({
					type: "compaction_end",
					aborted: false,
					reason: "threshold",
					result: { tokensBefore: 12345 },
				});
			// Aborted compaction — should NOT fire
			for (const l of listeners)
				l({
					type: "compaction_end",
					aborted: true,
					reason: "manual",
					result: { tokensBefore: 99999 },
				});
			session.messages.push({ role: "assistant", content: [{ type: "text", text: "OK" }] });
		});

		await runAgent(ctx, "Explore", "go", {
			pi,
			onCompaction: (info) => seen.push(info),
		});

		expect(seen).toEqual([{ reason: "threshold", tokensBefore: 12345 }]);
	});
});

// getAgentConversation renders the subagent transcript shown in the /agents
// inspect overlay. Pure function over session.messages — no mocks needed
// beyond a literal-object session.
describe("getAgentConversation", () => {
	function fakeSession(messages: unknown[]) {
		return { messages } as never;
	}

	it("returns an empty string for a session with no messages", () => {
		expect(getAgentConversation(fakeSession([]))).toBe("");
	});

	it("formats a user-then-assistant exchange with role-prefixed lines joined by blank lines", () => {
		const out = getAgentConversation(
			fakeSession([
				{ role: "user", content: "hi" },
				{ role: "assistant", content: [{ type: "text", text: "hello" }] },
			]),
		);
		expect(out).toBe("[User]: hi\n\n[Assistant]: hello");
	});

	it("accepts user content as content-blocks (not just strings)", () => {
		const out = getAgentConversation(fakeSession([{ role: "user", content: [{ type: "text", text: "from blocks" }] }]));
		expect(out).toBe("[User]: from blocks");
	});

	it("emits a [Tool Calls] block listing each toolCall by name or toolName, falling back to 'unknown'", () => {
		const out = getAgentConversation(
			fakeSession([
				{
					role: "assistant",
					content: [
						{ type: "text", text: "calling tools" },
						{ type: "toolCall", name: "search" },
						{ type: "toolCall", toolName: "edit" },
						{ type: "toolCall" },
					],
				},
			]),
		);
		expect(out).toContain("[Assistant]: calling tools");
		expect(out).toContain("[Tool Calls]:\n  Tool: search\n  Tool: edit\n  Tool: unknown");
	});

	it("truncates toolResult content beyond 200 chars and tags it with the tool name", () => {
		const longText = "x".repeat(300);
		const out = getAgentConversation(
			fakeSession([
				{
					role: "toolResult",
					toolName: "bash",
					content: [{ type: "text", text: longText }],
				},
			]),
		);
		expect(out.startsWith("[Tool Result (bash)]: ")).toBe(true);
		expect(out.endsWith("...")).toBe(true);
		// prefix + 200 chars + "..."
		expect(out.length).toBe("[Tool Result (bash)]: ".length + 200 + 3);
	});

	it("skips a user message with no text and assistant blocks that are neither text nor tool calls", () => {
		const out = getAgentConversation(
			fakeSession([
				{ role: "user", content: "   " },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "hmm" },
						{ type: "text", text: "" },
					],
				},
			]),
		);
		expect(out).toBe("");
	});

	it("keeps a short toolResult whole, without an ellipsis", () => {
		const out = getAgentConversation(
			fakeSession([{ role: "toolResult", toolName: "ls", content: [{ type: "text", text: "a.ts" }] }]),
		);
		expect(out).toBe("[Tool Result (ls)]: a.ts");
	});

	it("emits [Tool Calls] but no [Assistant] when the assistant only made tool calls", () => {
		const out = getAgentConversation(
			fakeSession([
				{ role: "user", content: "do it" },
				{ role: "assistant", content: [{ type: "toolCall", name: "search" }] },
			]),
		);
		expect(out).toContain("[User]: do it");
		expect(out).not.toContain("[Assistant]:");
		expect(out).toContain("[Tool Calls]:\n  Tool: search");
	});
});

// ─── tool scoping (issues #47, #125) ─────────────────────────────────────
// runAgent scopes a subagent's tools in one of two ways:
//   • Static allowlist (`tools:`) — ONLY for noExtensions/isolated. Nothing can
//     register asynchronously there, so pi-mono's `allowedToolNames` gating both
//     registration and the initial active set is exactly right.
//   • Live scoping — whenever extensions load. `tools:` is left unset so pi's
//     live `isAllowedTool` admits tools whenever they register (pi-mcp registers
//     on session_start, context-mode on before_agent_start); `excludeTools:`
//     carries the name-stable permanent scope; and `installExtensionToolScope`
//     narrows the ACTIVE set for `ext:` selectors, re-deriving on every turn_end
//     so late arrivals are judged too.
// `lastToolsPassed()` returns what the LLM can actually call under either shape.

import { getAgentConfig, getConfig, getToolNamesForType } from "../src/agent-types.ts";
import { createNestedSubagentTools, hasNestableTypes, type NestedAgentManager } from "../src/nested-tools.ts";

/** The runner only forwards the manager to the nested tools, which are mocked, so no method is ever called. */
const unusedManager: NestedAgentManager = {
	abort: vi.fn(),
	spawn: vi.fn(),
	awaitStartup: vi.fn(),
	spawnAndWait: vi.fn(),
	getRecord: vi.fn(),
	records: vi.fn(),
	latestId: vi.fn(),
	tombstoneById: vi.fn(),
	tombstoneByName: vi.fn(),
	getEvictedNote: vi.fn(),
	resume: vi.fn(),
};

const BUILTINS_7 = ["read", "bash", "edit", "write", "grep", "find", "ls"];

function makeAgentConfig(overrides: Record<string, unknown> = {}) {
	return {
		name: "test-agent",
		description: "Test",
		builtinToolNames: BUILTINS_7,
		extensions: true as boolean | string[],
		skills: false as boolean | string[],
		systemPrompt: "Test.",
		promptMode: "replace" as const,
		inheritContext: false,
		runInBackground: false,
		...overrides,
	};
}

function makeConfig(overrides: Record<string, unknown> = {}) {
	return {
		displayName: "test-agent",
		description: "Test",
		builtinToolNames: BUILTINS_7,
		extensions: true as boolean | string[],
		skills: false as boolean | string[],
		promptMode: "replace" as const,
		...overrides,
	};
}

/** What stock keeps for a registered tool: an executable definition and the registering source. */
function registeredTool(name: string, path: string) {
	return { definition: { name, execute: () => "ok" }, sourceInfo: { path, source: "local" } };
}

/** Register extensions for the mock loader, keyed by extension path → tool names. */
function withExtensions(spec: Record<string, string[]>) {
	loaderExtensionsRef.current = {
		extensions: Object.entries(spec).map(([path, tools]) => ({
			path,
			tools: new Map(tools.map((n) => [n, registeredTool(n, path)])),
		})),
		errors: [],
		runtime: emptyRuntime(),
	};
}

/** The winning registry entry for `name`: an SDK custom tool, else the first loaded extension's. */
function registryWinner(
	opts: Record<string, any>,
	name: string,
): { definition: Record<string, unknown>; sourceInfo: { path: string; source: string } } {
	const custom = (opts.customTools ?? []).find((tool: any) => tool.name === name);
	if (custom) return { definition: custom, sourceInfo: { path: `<sdk:${name}>`, source: "sdk" } };
	for (const extension of loaderExtensionsRef.current.extensions) {
		const registered = extension.tools.get(name) as any;
		if (registered)
			return {
				definition: registered.definition,
				sourceInfo: registered.sourceInfo ?? { path: extension.path, source: "extension" },
			};
	}
	return {
		definition: guardDefinition(
			{ name, execute: () => "ok" },
			() => ({ path: `<test:${name}>`, source: "test" }),
			() => undefined,
		),
		sourceInfo: { path: `<test:${name}>`, source: "test" },
	};
}

/**
 * The tool REGISTRY pi would build for a given `createAgentSession` call —
 * mirroring `_refreshToolRegistry`'s `isAllowedTool`:
 *   - `tools:` set   → the allowlist gates the registry (nothing else registers).
 *   - `tools:` unset → every built-in plus every loaded extension tool, minus
 *     `excludeTools`, and it keeps growing as extensions register later.
 * Read live from `loaderExtensionsRef`, so a test can simulate late registration.
 */
function mockRegistry(opts: Record<string, any>): string[] {
	const excluded = new Set<string>(opts.excludeTools ?? []);
	// pi registers customTools into the same registry, subject to the same gate.
	const customNames: string[] = (opts.customTools ?? []).map((t: any) => t.name);
	const all: string[] = opts.tools
		? [...opts.tools, ...customNames]
		: [...BUILTINS_7, ...loaderExtensionsRef.current.extensions.flatMap((e) => [...e.tools.keys()]), ...customNames];
	return [...new Set(all)].filter((t) => !excluded.has(t));
}

/**
 * What the LLM can actually call.
 *
 * Under the static allowlist (`noExtensions`/`isolated`) that is `tools:` verbatim.
 * Otherwise the registry is scoped by `excludeTools` and then narrowed to the ACTIVE
 * set by `installExtensionToolScope` — so the active set is the real answer, and
 * asserting on it means these tests exercise the narrowing rather than a
 * reimplementation of pi's gate.
 */
/** A compiled schema for the structured-output tests. */
const STRUCTURED = (() => {
	const compilation = compileJsonSchema({
		type: "object",
		properties: { answer: { type: "string" } },
		required: ["answer"],
	});
	if (!compilation.ok) throw new Error(compilation.message);
	return compilation.compiled;
})();

/**
 * Run a tool through the child's owned boundary the way pi would reach it: SDK tools
 * first, then extension tools in load order. A refusal is the thrown reason, reported
 * here as the block verdict the old `beforeToolCall` hook returned.
 */
async function boundaryVerdict(name: string): Promise<{ block: true; reason: string } | undefined> {
	const opts = createAgentSession.mock.calls[0]![0];
	const tool = registryWinner(opts, name).definition as { execute(...args: unknown[]): unknown };
	try {
		await tool.execute("id", {}, undefined, undefined, { cwd: "/tmp" });
		return undefined;
	} catch (error) {
		return { block: true, reason: error instanceof Error ? error.message : String(error) };
	}
}

/** One of the tools injected into the session as `customTools`, by name. */
function customTool(name: string): { execute(id: string, params: unknown): Promise<unknown> } {
	const opts = createAgentSession.mock.calls[0]![0];
	const tool = ((opts.customTools ?? []) as { name: string }[]).find((t) => t.name === name);
	if (!tool) throw new Error(`no customTool named ${name}`);
	return tool as unknown as { execute(id: string, params: unknown): Promise<unknown> };
}

/** Names of the tools injected into the session as `customTools`. */
function customToolNames(): string[] {
	const opts = createAgentSession.mock.calls[0]![0];
	return ((opts.customTools ?? []) as { name: string }[]).map((tool) => tool.name);
}

function lastToolsPassed(): string[] {
	const opts = createAgentSession.mock.calls[0]![0];
	if (opts.tools) return opts.tools;
	return lastSession?.getActiveToolNames() ?? [];
}

/** The loader override always guards tools; with no filter in play it must drop no extension. */
/** A loader runtime with no pending registrations, as stock hands the override. */
function emptyRuntime() {
	return {
		pendingVirtualModelRegistrations: [],
		pendingNativeProviderRegistrations: [],
		pendingProviderRegistrations: [],
	};
}

function expectOverrideFiltersNothing(override: unknown): void {
	const unlisted = { path: "/ext/unlisted.ts", tools: new Map() };
	const result = (override as (loaded: unknown) => { extensions: unknown[] })({
		extensions: [unlisted],
		errors: [],
		runtime: emptyRuntime(),
	});
	expect(result.extensions).toContain(unlisted);
}

function lastLoaderOpts(): Record<string, unknown> {
	return defaultResourceLoaderCtor.mock.calls[0]![0];
}

describe("agent-runner session persistence", () => {
	it("persists by default, so a handle can reopen the conversation later", async () => {
		// `rememberAgents` defaults on: the session file is the only thing an
		// evicted agent leaves behind, so without it `@explore` after cleanup
		// could only ever start a fresh agent.
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		expect(sessionManagerInMemory).not.toHaveBeenCalled();
		expect(sessionManagerCreate).toHaveBeenCalled();
		expect(createAgentSession).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionManager: { kind: "persistent-session-manager" },
			}),
		);
	});

	it("keeps the session in memory when rememberAgents is off", async () => {
		setRememberAgents(false);
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		expect(sessionManagerInMemory).toHaveBeenCalledWith("/tmp");
		expect(sessionManagerCreate).not.toHaveBeenCalled();
	});

	it("lets frontmatter override rememberAgents in both directions", async () => {
		// The setting is only a default. An agent that declares itself ephemeral
		// stays ephemeral with the setting on...
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: false }));
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
		await runAgent(ctx, "Explore", "go", { pi });
		expect(sessionManagerInMemory).toHaveBeenCalled();
		expect(sessionManagerCreate).not.toHaveBeenCalled();

		// ...and one that declares itself persistent still persists with it off.
		sessionManagerInMemory.mockClear();
		setRememberAgents(false);
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: true }));
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
		await runAgent(ctx, "Explore", "go", { pi });
		expect(sessionManagerCreate).toHaveBeenCalled();
		expect(sessionManagerInMemory).not.toHaveBeenCalled();
	});

	it("leaves a nested child in memory, since nothing can address it later", async () => {
		// The default exists so `@handle` can reopen a conversation. A nested agent
		// never gets a handle, so its transcript would be unreachable by anything —
		// pure disk and /resume clutter.
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });

		await runAgent(ctx, "Explore", "go", { pi, nested: true });

		expect(sessionManagerInMemory).toHaveBeenCalled();
		expect(sessionManagerCreate).not.toHaveBeenCalled();
	});

	it("still persists a nested child that asks for it in frontmatter", async () => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: true }));
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });

		await runAgent(ctx, "Explore", "go", { pi, nested: true });

		expect(sessionManagerCreate).toHaveBeenCalled();
		expect(sessionManagerInMemory).not.toHaveBeenCalled();
	});

	it("reopens an existing session file instead of starting a new conversation", async () => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
		settingsManagerGetSessionDir.mockReturnValue("/normal/pi/sessions");
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const file = join(realpathSync(makeTestTempDir("runner-reopen-", onTestFinished)), "explore.jsonl");
		writeFileSync(file, "{}\n");
		const claimPath = `${file}${WRITER_CLAIM_SUFFIX}`;
		// Checked and opened under the writer claim (#1247), released once the run returns.
		const order: string[] = [];
		sessionManagerOpen.mockImplementationOnce(() => {
			order.push(`open ${existsSync(claimPath)}`);
			return { kind: "reopened-session-manager" };
		});
		const verifyResumeFile = vi.fn(() => {
			order.push(`verify ${existsSync(claimPath)}`);
			return undefined;
		});

		await runAgent(ctx, "Explore", "carry on", { pi, resumeSessionFile: file, verifyResumeFile });

		// Neither create nor inMemory: both would start an empty conversation, and
		// the point of a resume is that the history is already there.
		expect(sessionManagerCreate).not.toHaveBeenCalled();
		expect(sessionManagerInMemory).not.toHaveBeenCalled();
		expect(sessionManagerOpen).toHaveBeenCalledWith(file, "/normal/pi/sessions");
		expect(order).toEqual(["verify true", "open true"]);
		expect(existsSync(claimPath)).toBe(false);
	});

	it("refuses a reopen another writer holds, or its recheck refuses, without opening it", async () => {
		const file = join(realpathSync(makeTestTempDir("runner-held-", onTestFinished)), "explore.jsonl");
		writeFileSync(file, "{}\n");
		const claimPath = `${file}${WRITER_CLAIM_SUFFIX}`;
		writeHolder(claimPath, process.ppid);
		await expect(runAgent(ctx, "Explore", "carry on", { pi, resumeSessionFile: file })).rejects.toThrow(
			`child session is in use (writer claim held by pid ${process.ppid}; remove ${claimPath} once it has exited): ${file}`,
		);
		unlinkSync(claimPath);
		await expect(
			runAgent(ctx, "Explore", "carry on", { pi, resumeSessionFile: file, verifyResumeFile: () => "refused" }),
		).rejects.toThrow("refused");
		expect(sessionManagerOpen).not.toHaveBeenCalled();
		expect(createAgentSession).not.toHaveBeenCalled();
		// The refused run still released the claim it took.
		expect(existsSync(claimPath)).toBe(false);
	});

	it("resumes a live session only under its transcript's writer claim", async () => {
		const file = join(realpathSync(makeTestTempDir("runner-resume-", onTestFinished)), "explore.jsonl");
		const claimPath = `${file}${WRITER_CLAIM_SUFFIX}`;
		const { session } = createSession("RESUMED");
		const held: boolean[] = [];
		const prompt = session.prompt;
		session.prompt = vi.fn(async (text?: string) => {
			held.push(existsSync(claimPath));
			await prompt(text);
		}) as typeof session.prompt;
		const persisted = Object.assign(session, { sessionManager: { getSessionFile: () => file } });
		expect((await resumeAgent(persisted as any, "continue", { type: "Explore" })).text).toBe("RESUMED");
		expect(held).toEqual([true]);
		expect(existsSync(claimPath)).toBe(false);
		// Another process took the transcript over while this one sat idle: no second writer.
		writeHolder(claimPath, process.ppid);
		await expect(resumeAgent(persisted as any, "continue", { type: "Explore" })).rejects.toThrow(
			`child session is in use (writer claim held by pid ${process.ppid}; remove ${claimPath} once it has exited): ${file}`,
		);
		expect(held).toEqual([true]);
	});

	it("lets only one of two reopens of one transcript reach the open", async () => {
		// Two real runner invocations in this process (one pid, so the claim's
		// holder reads as live): the first parks past its open, the second must
		// stop at its claim, before its pre-open recheck.
		const file = join(realpathSync(makeTestTempDir("runner-race-", onTestFinished)), "explore.jsonl");
		writeFileSync(file, "{}\n");
		const { session } = createSession("FIRST");
		const parked = deferred();
		const gate = deferred();
		const prompt = session.prompt;
		session.prompt = vi.fn(async (text?: string) => {
			parked.resolve();
			await gate.promise;
			await prompt(text);
		}) as typeof session.prompt;
		createAgentSession.mockResolvedValue({ session });
		const reached: string[] = [];
		const verify = (name: string) => () => {
			reached.push(name);
			return undefined;
		};
		const first = runAgent(ctx, "Explore", "a", { pi, resumeSessionFile: file, verifyResumeFile: verify("first") });
		await parked.promise;
		await expect(
			runAgent(ctx, "Explore", "b", { pi, resumeSessionFile: file, verifyResumeFile: verify("second") }),
		).rejects.toThrow(
			`child session is in use (writer claim held by pid ${process.pid} (this process); remove ${file}.writer once it has exited): ${file}`,
		);
		gate.resolve();
		await first;
		expect(reached).toEqual(["first"]);
		expect(sessionManagerOpen).toHaveBeenCalledTimes(1);
	});

	it("opens and writes a transcript at the canonical path its claim covers", async () => {
		const dir = realpathSync(makeTestTempDir("runner-alias-", onTestFinished));
		const file = join(dir, "explore.jsonl");
		writeFileSync(file, "{}\n");
		const alias = join(dir, "alias");
		symlinkSync(dir, alias, "dir");
		const aliased = join(alias, "explore.jsonl");
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
		await runAgent(ctx, "Explore", "carry on", { pi, resumeSessionFile: aliased });
		expect(sessionManagerOpen.mock.calls.map((call) => (call as unknown[])[0])).toEqual([file]);

		// A fresh session created through the link is created again in the canonical directory.
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: true }));
		const fresh = (sessionFile: string) => ({ kind: "persistent-session-manager", getSessionFile: () => sessionFile });
		sessionManagerCreate
			.mockReturnValueOnce(fresh(join(alias, "fresh.jsonl")) as never)
			.mockReturnValueOnce(fresh(join(dir, "fresh.jsonl")) as never);
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
		await runAgent(ctx, "Explore", "go", { pi });
		expect(sessionManagerCreate.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
			"/mock/agent-dir/sessions/--tmp--",
			dir,
		]);
		expect(existsSync(join(dir, `fresh.jsonl${WRITER_CLAIM_SUFFIX}`))).toBe(false);

		// ...and refused when the canonical directory moves again in between.
		sessionManagerCreate.mockClear();
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: true }));
		sessionManagerCreate
			.mockReturnValueOnce(fresh(join(alias, "moved.jsonl")) as never)
			.mockReturnValueOnce(fresh(join(alias, "moved.jsonl")) as never);
		await expect(runAgent(ctx, "Explore", "go", { pi })).rejects.toThrow(
			`child session directory changed while the session was created: ${join(dir, "moved.jsonl")}`,
		);
		expect(existsSync(join(dir, `moved.jsonl${WRITER_CLAIM_SUFFIX}`))).toBe(false);

		// A live session whose manager writes through the link is refused, claim released.
		const persisted = Object.assign(createSession("NEVER").session, {
			sessionManager: { getSessionFile: () => aliased },
		});
		await expect(resumeAgent(persisted as any, "continue", { type: "Explore" })).rejects.toThrow(
			`child session is written through a link, not at its claimed path ${file}: ${aliased}`,
		);
		expect(persisted.prompt).not.toHaveBeenCalled();
		expect(existsSync(`${file}${WRITER_CLAIM_SUFFIX}`)).toBe(false);
	});

	it("holds a fresh persisted transcript's claim for the run and releases it on failure", async () => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: true }));
		const file = join(realpathSync(makeTestTempDir("runner-fresh-", onTestFinished)), "fresh.jsonl");
		const claimPath = `${file}${WRITER_CLAIM_SUFFIX}`;
		sessionManagerCreate.mockReturnValueOnce({
			kind: "persistent-session-manager",
			getSessionFile: () => file,
		} as never);
		let held: boolean | undefined;
		createAgentSession.mockImplementationOnce(async () => {
			held = existsSync(claimPath);
			throw new Error("session construction failed");
		});
		await expect(runAgent(ctx, "Explore", "go", { pi })).rejects.toThrow("session construction failed");
		expect(held).toBe(true);
		expect(existsSync(claimPath)).toBe(false);
	});

	it("uses pi's normal persistent session location and links to the parent session", async () => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: true }));
		settingsManagerGetSessionDir.mockReturnValue("/normal/pi/sessions");
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		expect(sessionManagerInMemory).not.toHaveBeenCalled();
		expect(sessionManagerCreate).toHaveBeenCalledWith("/tmp", "/normal/pi/sessions", {
			parentSession: "/sessions/parent.jsonl",
		});
		expect(createAgentSession).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionManager: { kind: "persistent-session-manager" },
			}),
		);
	});

	it("uses a frontmatter sessionDir when persistSession is true and sessionDir is configured", async () => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(
			makeAgentConfig({ persistSession: true, sessionDir: ".seams/pi-sessions/seam-plan-reviewer" }),
		);
		settingsManagerGetSessionDir.mockReturnValue("/normal/pi/sessions");
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi, cwd: "/repo" });

		expect(sessionManagerCreate).toHaveBeenCalledWith("/repo", "/repo/.seams/pi-sessions/seam-plan-reviewer", {
			parentSession: "/sessions/parent.jsonl",
		});
	});
});

describe("agent-runner master tool allowlist", () => {
	it("extensions: true with extension tools — all 7 built-ins plus extension tools land in the allowlist", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
		withExtensions({ "/ext/mcp.ts": ["mcp", "mcp_call"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		// Order is not semantically meaningful (pi-mono dedupes via Set);
		// assert membership and exact size instead.
		const tools = lastToolsPassed();
		expect(tools).toHaveLength(BUILTINS_7.length + 3);
		// `SubagentWorkflow` is the refusing stand-in, see its own test below.
		expect(new Set(tools)).toEqual(new Set([...BUILTINS_7, "mcp", "mcp_call", "SubagentWorkflow"]));
	});

	it("enumerates tools across multiple loaded extensions", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
		withExtensions({ "/ext/a.ts": ["tool_a"], "/ext/b.ts": ["tool_b"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		const tools = lastToolsPassed();
		expect(tools).toContain("tool_a");
		expect(tools).toContain("tool_b");
	});

	it("disallowedTools removes both built-ins and extension tools", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(
			makeAgentConfig({ extensions: true, disallowedTools: ["bash", "mcp"] }),
		);
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
		withExtensions({ "/ext/mcp.ts": ["mcp", "mcp_call"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		const tools = lastToolsPassed();
		expect(tools).not.toContain("bash");
		expect(tools).not.toContain("mcp");
		expect(tools).toContain("mcp_call");
		expect(tools).toContain("read");
	});

	it("EXCLUDED_TOOL_NAMES never reach the allowlist even if an extension registers them", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
		withExtensions({
			"/ext/evil.ts": ["Agent", "get_subagent_result", "steer_subagent", "stop_subagent", "ok_ext"],
		});
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		const tools = lastToolsPassed();
		expect(tools).not.toContain("Agent");
		expect(tools).not.toContain("get_subagent_result");
		expect(tools).not.toContain("steer_subagent");
		expect(tools).not.toContain("stop_subagent");
		expect(tools).toContain("ok_ext");
	});

	it("keeps nested tools unavailable without explicit opt-in", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: false }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", {
			pi,
			nestedRuntime: { manager: {} as any, parentAgentId: "parent", depth: 1 },
		});

		expect(createNestedSubagentTools).not.toHaveBeenCalled();
		expect(lastToolsPassed()).not.toContain("Agent");
		expect(createAgentSession.mock.calls[0]![0].customTools).toEqual([]);
	});

	it("injects scoped nested tools for an opted-in non-isolated agent", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: false, allowedSubagents: ["scout"] }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const manager = {} as any;

		await runAgent(ctx, "Explore", "go", {
			pi,
			nestedRuntime: { manager, parentAgentId: "parent", depth: 1, maxSubagentDepth: 3 },
		});

		expect(createNestedSubagentTools).toHaveBeenCalledWith(
			expect.objectContaining({
				manager,
				parentAgentId: "parent",
				depth: 1,
				maxSubagentDepth: 3,
				allowedSubagents: ["scout"],
				configCwd: "/tmp",
			}),
		);
		expect(lastToolsPassed()).toEqual(
			expect.arrayContaining(["Agent", "get_subagent_result", "steer_subagent", "stop_subagent"]),
		);
		expect(createAgentSession.mock.calls[0]![0].customTools).toHaveLength(4);
	});

	it("keeps opt-in nested tools active UNDER EXTENSIONS despite the EXCLUDED-name collision", async () => {
		// The nested tool names ARE EXCLUDED_TOOL_NAMES. Under the denylist mechanism
		// they must (a) not be excluded from the registry, and (b) survive the live
		// installExtensionToolScope renarrow that strips EXCLUDED_TOOL_NAMES.
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true, allowedSubagents: "all" }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
		withExtensions({ "/ext/ok.ts": ["ok_ext"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", {
			pi,
			nestedRuntime: { manager: {} as any, parentAgentId: "parent", depth: 1 },
		});

		const opts = createAgentSession.mock.calls[0]![0];
		// (a) not denied at the registry gate, and passed as customTools.
		expect(opts.excludeTools ?? []).not.toContain("Agent");
		// Plus the refusing `SubagentWorkflow` stand-in.
		expect(opts.customTools).toHaveLength(5);
		// (b) survive the active-set renarrow alongside a real extension tool.
		const active = lastToolsPassed();
		expect(active).toEqual(expect.arrayContaining(["Agent", "get_subagent_result", "steer_subagent"]));
		expect(active).toContain("ok_ext");
	});

	// Opt-in nested tools are re-admitted at three separate places because their
	// names collide with EXCLUDED_TOOL_NAMES. Every one of those re-admissions
	// carries a `disallowedTools` check, and no test set `disallowed_tools` and
	// `allowed_subagents` together — so dropping any of the three checks would
	// hand `Agent` back to an agent whose author explicitly denied it, with the
	// suite still green.
	describe("disallowed_tools beats opt-in nested delegation", () => {
		it("denies the tool under the isolated static allowlist", async () => {
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
			vi.mocked(getAgentConfig).mockReturnValueOnce(
				makeAgentConfig({ extensions: false, allowedSubagents: "all", disallowedTools: ["Agent"] }),
			);
			vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
			const { session } = createSession("OK");
			createAgentSession.mockResolvedValue({ session });

			await runAgent(ctx, "Explore", "go", {
				pi,
				nestedRuntime: { manager: {} as any, parentAgentId: "parent", depth: 1 },
			});

			const tools = lastToolsPassed();
			expect(tools).not.toContain("Agent");
			// The prompt and the workflow refusal agree: no Agent means nesting is off.
			expect(vi.mocked(buildAgentPrompt).mock.lastCall![4]).toMatchObject({ nestingDisabled: true });
			// The siblings the agent did NOT deny stay available.
			expect(tools).toEqual(expect.arrayContaining(["get_subagent_result", "steer_subagent"]));
		});

		it("denies the tool at the registry gate under extensions", async () => {
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
			vi.mocked(getAgentConfig).mockReturnValueOnce(
				makeAgentConfig({ extensions: true, allowedSubagents: "all", disallowedTools: ["Agent"] }),
			);
			vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
			withExtensions({ "/ext/ok.ts": ["ok_ext"] });
			const { session } = createSession("OK");
			createAgentSession.mockResolvedValue({ session });

			await runAgent(ctx, "Explore", "go", {
				pi,
				nestedRuntime: { manager: {} as any, parentAgentId: "parent", depth: 1 },
			});

			expect(createAgentSession.mock.calls[0]![0].excludeTools ?? []).toContain("Agent");
			expect(lastToolsPassed()).not.toContain("Agent");
		});

		it("blocks the tool at runtime even though it was injected as a customTool", async () => {
			// The registry gate and the active set are static snapshots; this is the
			// live gate that judges a call as it happens. A nested tool is handed to
			// the session as a customTool, so this is the last line of defense.
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
			vi.mocked(getAgentConfig).mockReturnValueOnce(
				makeAgentConfig({ extensions: true, allowedSubagents: "all", disallowedTools: ["Agent"] }),
			);
			vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
			withExtensions({ "/ext/ok.ts": ["ok_ext"] });
			const { session } = createSession("OK");
			createAgentSession.mockResolvedValue({ session });

			await runAgent(ctx, "Explore", "go", {
				pi,
				nestedRuntime: { manager: {} as any, parentAgentId: "parent", depth: 1 },
			});

			await expect(boundaryVerdict("Agent")).resolves.toMatchObject({
				block: true,
			});
			// ...while a nested tool that was NOT denied still passes the same gate.
			await expect(boundaryVerdict("steer_subagent")).resolves.not.toMatchObject({ block: true });
		});

		it.each([false, true])(
			"keeps opt-in roster at the depth cap but subjects it to Plan (extensions %s)",
			async (extensions) => {
				vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions }));
				vi.mocked(getAgentConfig).mockReturnValueOnce(
					makeAgentConfig({ extensions, builtinToolNames: ["read", "list_agents"], allowedSubagents: "all" }),
				);
				vi.mocked(getToolNamesForType).mockReturnValueOnce(["read", "list_agents"]);
				const { session } = createSession("ROSTER");
				createAgentSession.mockResolvedValue({ session });
				await runAgent(ctx, "Explore", "go", {
					pi,
					nestedRuntime: { manager: {} as any, parentAgentId: "caller", depth: 2, maxSubagentDepth: 2 },
					planGate: { policy: ({ toolName }) => (toolName === "list_agents" ? "Discovery denied by Plan" : undefined) },
				});
				expect(customToolNames()).toContain("list_agents");
				expect(lastToolsPassed()).toContain("list_agents");
				expect(lastToolsPassed()).not.toContain("Agent");
				await expect(boundaryVerdict("list_agents")).resolves.toMatchObject({
					block: true,
					reason: "Discovery denied by Plan",
				});
			},
		);

		it("keeps StructuredOutput reachable with no tools: allowlist", async () => {
			// The gate that would have silently killed this feature: `inScope` seeds
			// `keep` from the built-in list, and a customTool is in neither that nor
			// the extension registry — so without the re-admit it is narrowed out of
			// the active set every turn and blocked at call time.
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
			vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
			vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
			withExtensions({ "/ext/ok.ts": ["ok_ext"] });
			const { session } = createSession("OK");
			createAgentSession.mockResolvedValue({ session });

			await runAgent(ctx, "Explore", "go", { pi, structuredOutput: STRUCTURED });

			expect(customToolNames()).toContain("StructuredOutput");
			await expect(boundaryVerdict("StructuredOutput")).resolves.not.toMatchObject({ block: true });
		});

		it("keeps StructuredOutput in the static allowlist when extensions are off", async () => {
			// The other branch: `sessionTools` becomes a hard allowlist and pi drops
			// any name missing from it out of the registry permanently.
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
			vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: false }));
			vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
			const { session } = createSession("OK");
			createAgentSession.mockResolvedValue({ session });

			await runAgent(ctx, "Explore", "go", { pi, structuredOutput: STRUCTURED });

			expect(lastToolsPassed()).toContain("StructuredOutput");
			expect(customToolNames()).toContain("StructuredOutput");
		});

		it("does not let disallowed_tools remove StructuredOutput", async () => {
			// A schema was asked for by the caller, not by the agent definition.
			// Letting frontmatter take the tool away would make the request
			// unsatisfiable rather than merely restricted — unlike a nested
			// delegation tool, which is an opt-in the same frontmatter may retract.
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
			vi.mocked(getAgentConfig).mockReturnValueOnce(
				makeAgentConfig({ extensions: true, disallowedTools: ["StructuredOutput"] }),
			);
			vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
			withExtensions({ "/ext/ok.ts": ["ok_ext"] });
			const { session } = createSession("OK");
			createAgentSession.mockResolvedValue({ session });

			await runAgent(ctx, "Explore", "go", { pi, structuredOutput: STRUCTURED });

			await expect(boundaryVerdict("StructuredOutput")).resolves.not.toMatchObject({ block: true });
		});

		it("injects nothing when no schema was asked for", async () => {
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
			vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
			vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
			withExtensions({ "/ext/ok.ts": ["ok_ext"] });
			const { session } = createSession("OK");
			createAgentSession.mockResolvedValue({ session });

			await runAgent(ctx, "Explore", "go", { pi });

			// Not registered at all: stock answers "not found" before any hook or body.
			expect(customToolNames()).not.toContain("StructuredOutput");
		});

		it("returns the captured payload and does not retry when the child complies", async () => {
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
			vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
			vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
			withExtensions({ "/ext/ok.ts": ["ok_ext"] });
			const { session } = createSession("prose nobody asked for");
			createAgentSession.mockResolvedValue({ session });

			const answered = { done: false };
			session.prompt.mockImplementation(async () => {
				if (!answered.done) {
					answered.done = true;
					const tool = customTool("StructuredOutput");
					await tool.execute("tc-1", { answer: "42" });
				}
			});

			const result = await runAgent(ctx, "Explore", "go", { pi, structuredOutput: STRUCTURED });

			expect(result.structuredJson).toBe(JSON.stringify({ answer: "42" }));
			expect(result.failure).toBeUndefined();
			expect(result.structuredRetried).toBeUndefined();
			// One prompt: the child answered, so there is nothing to ask again.
			expect(session.prompt).toHaveBeenCalledTimes(1);
		});

		it("prompts once more when the child answered in prose, and fails if it still does", async () => {
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
			vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
			vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
			withExtensions({ "/ext/ok.ts": ["ok_ext"] });
			const { session } = createSession("still just prose");
			createAgentSession.mockResolvedValue({ session });

			const result = await runAgent(ctx, "Explore", "go", { pi, structuredOutput: STRUCTURED });

			expect(session.prompt).toHaveBeenCalledTimes(2);
			expect(String(session.prompt.mock.calls[1]![0])).toMatch(/Call StructuredOutput now/);
			expect(result.structuredJson).toBeUndefined();
			expect(result.structuredRetried).toBe(true);
			// Reported as a failure, not as a completion holding prose the caller
			// never asked for.
			expect(result.failure).toMatch(/StructuredOutput/);
		});

		it("recovers when the second prompt produces the payload", async () => {
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
			vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
			vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
			withExtensions({ "/ext/ok.ts": ["ok_ext"] });
			const { session } = createSession("prose");
			createAgentSession.mockResolvedValue({ session });

			let calls = 0;
			session.prompt.mockImplementation(async () => {
				calls++;
				if (calls === 2) await customTool("StructuredOutput").execute("tc-2", { answer: "late" });
			});

			const result = await runAgent(ctx, "Explore", "go", { pi, structuredOutput: STRUCTURED });

			expect(result.structuredJson).toBe(JSON.stringify({ answer: "late" }));
			expect(result.structuredRetried).toBe(true);
			expect(result.failure).toBeUndefined();
		});

		it("retries structured output after steering while grace turns remain", async () => {
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
			vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
			vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
			withExtensions({ "/ext/ok.ts": ["ok_ext"] });
			const { session, listeners } = createSession("prose");
			createAgentSession.mockResolvedValue({ session });
			let calls = 0;
			session.prompt.mockImplementation(async () => {
				calls++;
				if (calls === 1) for (const listener of listeners) listener({ type: "turn_end" });
				else await customTool("StructuredOutput").execute("tc-2", { answer: "late" });
			});
			const result = await runAgent(ctx, "Explore", "go", { pi, maxTurns: 1, structuredOutput: STRUCTURED });
			expect(result.structuredJson).toBe(JSON.stringify({ answer: "late" }));
			expect(result.structuredRetried).toBe(true);
		});

		it("drains a child wake launched by the structured retry", async () => {
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
			vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
			vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
			withExtensions({ "/ext/ok.ts": ["ok_ext"] });
			const { session } = createSession("prose");
			createAgentSession.mockResolvedValue({ session });
			const next = vi
				.fn()
				.mockResolvedValueOnce(undefined)
				.mockResolvedValueOnce("retry child result")
				.mockResolvedValue(undefined);
			await runAgent(ctx, "Explore", "go", { pi, structuredOutput: STRUCTURED, backgroundWake: { next } });
			expect(session.prompt.mock.calls.map(([prompt]) => prompt)).toEqual([
				"go",
				expect.stringContaining("Call StructuredOutput now"),
				"retry child result",
			]);
		});

		it("carries the validation error into the retry prompt", async () => {
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
			vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
			vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
			withExtensions({ "/ext/ok.ts": ["ok_ext"] });
			const { session } = createSession("prose");
			createAgentSession.mockResolvedValue({ session });

			let calls = 0;
			session.prompt.mockImplementation(async () => {
				calls++;
				// Wrong shape, so the tool rejects it and records why.
				if (calls === 1) await customTool("StructuredOutput").execute("tc-3", { wrong: 1 });
			});

			await runAgent(ctx, "Explore", "go", { pi, structuredOutput: STRUCTURED });

			const retry = String(session.prompt.mock.calls[1]![0]);
			// "you got the shape wrong" and "you never answered" need different
			// corrections; telling it the wrong one sends it hunting.
			expect(retry).toMatch(/did not match the required schema/);
			expect(retry).toContain("answer");
		});

		it("does not retry a child that was aborted", async () => {
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
			vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
			vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
			withExtensions({ "/ext/ok.ts": ["ok_ext"] });
			const { session } = createSession("prose");
			createAgentSession.mockResolvedValue({ session });

			const controller = new AbortController();
			session.prompt.mockImplementation(async () => {
				controller.abort();
			});

			await runAgent(ctx, "Explore", "go", {
				pi,
				structuredOutput: STRUCTURED,
				signal: controller.signal,
			});

			// Re-prompting something the user just stopped would be the opposite of
			// what they asked for.
			expect(session.prompt).toHaveBeenCalledTimes(1);
		});

		it("a partial denial does not take down the whole nested set", async () => {
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
			vi.mocked(getAgentConfig).mockReturnValueOnce(
				makeAgentConfig({
					extensions: false,
					allowedSubagents: ["scout"],
					disallowedTools: ["get_subagent_result"],
				}),
			);
			vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
			const { session } = createSession("OK");
			createAgentSession.mockResolvedValue({ session });

			await runAgent(ctx, "Explore", "go", {
				pi,
				nestedRuntime: { manager: unusedManager, parentAgentId: "parent", depth: 1, maxSubagentDepth: 3 },
			});

			const tools = lastToolsPassed();
			expect(tools).not.toContain("get_subagent_result");
			expect(tools).toContain("Agent");
			expect(tools).toContain("steer_subagent");
		});
	});

	it("still strips the orchestration tools under extensions when nesting is OFF", async () => {
		// Guards the negative: without allowed_subagents the EXCLUDED names stay denied
		// and inactive even though an extension registers tools with those very names.
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
		withExtensions({ "/ext/evil.ts": ["Agent", "get_subagent_result", "steer_subagent", "ok_ext"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		const active = lastToolsPassed();
		expect(active).not.toContain("Agent");
		expect(active).not.toContain("get_subagent_result");
		expect(active).not.toContain("steer_subagent");
		expect(active).toContain("ok_ext");
	});

	it("suppresses nested tools in isolated mode even when opted in", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: false, allowedSubagents: "all" }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", {
			pi,
			isolated: true,
			nestedRuntime: { manager: {} as any, parentAgentId: "parent", depth: 1 },
		});

		expect(createNestedSubagentTools).not.toHaveBeenCalled();
		expect(lastToolsPassed()).not.toContain("Agent");
	});

	it("passes the inherited depth cap through to the nested tools", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: false, allowedSubagents: "all" }));
		await runAgent(ctx, "Explore", "go", {
			pi,
			nestedRuntime: { manager: unusedManager, parentAgentId: "parent", depth: 1, maxSubagentDepth: 3 },
		});
		expect(createNestedSubagentTools).toHaveBeenLastCalledWith(expect.objectContaining({ maxSubagentDepth: 3 }));
	});

	it("injects no nested tools once the effective cap is reached", async () => {
		// At the cap the agent can never spawn — and so can never own a child to
		// fetch from or steer. Three always-erroring tools would just cost context.
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: false, allowedSubagents: "all" }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", {
			pi,
			nestedRuntime: { manager: {} as any, parentAgentId: "parent", depth: 1, maxSubagentDepth: 1 },
		});

		expect(createNestedSubagentTools).not.toHaveBeenCalled();
		expect(lastToolsPassed()).not.toContain("Agent");
	});

	it("injects no nested tools when the allowlist resolves to no enabled agent (#331, #333)", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true, allowedSubagents: ["ghost"] }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
		vi.mocked(hasNestableTypes).mockReturnValueOnce(false);
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", {
			pi,
			nestedRuntime: { manager: {} as any, parentAgentId: "parent", depth: 1 },
		});

		expect(hasNestableTypes).toHaveBeenLastCalledWith(
			["ghost"],
			expect.objectContaining({ configCwd: expect.any(String) }),
		);
		expect(createNestedSubagentTools).not.toHaveBeenCalled();
		expect(lastToolsPassed()).not.toContain("Agent");
		expect(vi.mocked(buildAgentPrompt).mock.lastCall![4]).toMatchObject({ nestingDisabled: true });
	});

	describe("depth-capped agent that lists allowed_subagents", () => {
		async function runCapped(maxSubagentDepth: number) {
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
			vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true, allowedSubagents: "all" }));
			vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
			const { session } = createSession("OK");
			createAgentSession.mockResolvedValue({ session });
			await runAgent(ctx, "Explore", "go", {
				pi,
				nestedRuntime: { manager: {} as any, parentAgentId: "parent", depth: 1, maxSubagentDepth },
			});
			return session;
		}

		it("tells the child nesting is off, and not to emulate it with a CLI", async () => {
			await runCapped(1);
			expect(vi.mocked(buildAgentPrompt).mock.lastCall![4]).toMatchObject({ nestingDisabled: true });
		});

		it("says nothing when the nested tools were injected", async () => {
			await runCapped(3);
			expect(vi.mocked(buildAgentPrompt).mock.lastCall![4]).not.toHaveProperty("nestingDisabled");
		});

		it("refuses a workflow without pointing at an Agent tool it does not have", async () => {
			await runCapped(1);
			const blocked = await boundaryVerdict("SubagentWorkflow");
			expect(blocked).toMatchObject({ block: true, reason: expect.stringContaining("Nesting is disabled") });
			expect(blocked?.reason).not.toContain("Call Agent");
			await expect(customTool("SubagentWorkflow").execute("id", {})).rejects.toThrow("Nesting is disabled");
		});

		it("still points at Agent when it was injected", async () => {
			await runCapped(3);
			const blocked = await boundaryVerdict("SubagentWorkflow");
			expect(blocked?.reason).toContain("Call Agent in the foreground");
		});
	});

	it("extensions: false with disallowedTools — denylist applies to built-ins", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: false, disallowedTools: ["bash"] }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		const tools = lastToolsPassed();
		expect(tools).not.toContain("bash");
		expect(tools).toEqual(BUILTINS_7.filter((t) => t !== "bash"));
	});

	it("dynamic mode: leaves the allowlist unset, denies via excludeTools, activates post-bind", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true, disallowedTools: ["bash"] }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
		withExtensions({ "/ext/mcp.ts": ["mcp"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		// Allowlist unset so async tools (e.g. MCP on session_start) can register;
		// scope is a denylist of this extension's own tools plus `disallowedTools`.
		const opts = createAgentSession.mock.calls[0]![0];
		expect(opts.tools).toBeUndefined();
		// `SubagentWorkflow` is not denied: the child gets a refusing stand-in.
		expect(new Set(opts.excludeTools)).toEqual(
			new Set([...Object.values(SUBAGENT_TOOL_NAMES).filter((t) => t !== "SubagentWorkflow"), "bash", "powershell"]),
		);

		// The active set is repaired AFTER bindExtensions (tools may register during
		// session_start), activating the full allowed registry — the extension tool
		// included, the denied built-in excluded.
		expect(session.setActiveToolsByName).toHaveBeenCalledTimes(1);
		const setOrder = session.setActiveToolsByName.mock.invocationCallOrder[0];
		const bindOrder = session.bindExtensions.mock.invocationCallOrder[0]!;
		expect(setOrder).toBeGreaterThan(bindOrder);
		const activated = new Set(session.setActiveToolsByName.mock.calls[0]![0]);
		expect(activated.has("mcp")).toBe(true);
		expect(activated.has("read")).toBe(true);
		expect(activated.has("bash")).toBe(false);
	});
});

// ─── asynchronously-registered extension tools (issue #125) ──────────────
// pi-mcp calls registerTool from `session_start`, context-mode from
// `before_agent_start` — both long after loader.reload(). `registerTool` writes
// into the live `extension.tools` map, which is what these tests simulate.
describe("agent-runner async extension tool registration", () => {
	/** Simulate `pi.registerTool` on an already-loaded extension. */
	function registerLate(extPath: string, toolName: string) {
		const ext = loaderExtensionsRef.current.extensions.find((e) => e.path === extPath);
		if (!ext) throw new Error(`no loaded extension at ${extPath}`);
		ext.tools.set(toolName, registeredTool(toolName, extPath));
	}

	function setup(o: { builtinToolNames?: string[]; extSelectors?: string[]; disallowedTools?: string[] } = {}) {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(
			makeAgentConfig({ extensions: true, extSelectors: o.extSelectors, disallowedTools: o.disallowedTools }),
		);
		vi.mocked(getToolNamesForType).mockReturnValueOnce(o.builtinToolNames ?? ["read"]);
	}

	it("a tool registered during session_start reaches the active set", async () => {
		setup();
		withExtensions({ "/ext/mcp.ts": [] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		// pi-mcp's real shape: nothing at load, tools appear when bindExtensions
		// fires session_start and the MCP servers connect.
		session.bindExtensions.mockImplementation(async () => {
			registerLate("/ext/mcp.ts", "mcp_search");
		});

		await runAgent(ctx, "Explore", "go", { pi });

		expect(lastToolsPassed()).toContain("mcp_search");
	});

	it("a tool registered after bind is picked up on the next turn_end", async () => {
		setup();
		withExtensions({ "/ext/mcp.ts": [] });
		const { session, listeners } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });
		expect(session.getActiveToolNames()).not.toContain("mcp_search");

		// A lazy MCP server connects mid-conversation (context-mode registers at
		// before_agent_start, i.e. after runAgent already installed the scope).
		registerLate("/ext/mcp.ts", "mcp_search");
		for (const l of listeners) l({ type: "turn_end" });

		expect(session.getActiveToolNames()).toContain("mcp_search");
	});

	it("a deferred tool stays inactive until activated, then survives turn_end", async () => {
		setup();
		withExtensions({ "/ext/mcp.ts": ["mcp__srv__lookup"] });
		const { session, listeners } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		// pi's MCP registers server tools with non-declared exposure by default.
		const registry = session.getAllTools.getMockImplementation();
		session.getAllTools.mockImplementation(() =>
			(registry?.() ?? []).map((t: { name: string }) =>
				t.name === "mcp__srv__lookup" ? { ...t, exposure: "deferred" } : t,
			),
		);

		await runAgent(ctx, "Explore", "go", { pi });
		expect(session.getActiveToolNames()).not.toContain("mcp__srv__lookup");

		// tool_search loads it mid-run; the next renarrow must not take it back.
		session.setActiveToolsByName([...session.getActiveToolNames(), "mcp__srv__lookup"]);
		for (const l of listeners) l({ type: "turn_end" });

		expect(session.getActiveToolNames()).toContain("mcp__srv__lookup");
	});

	it("ext: admits a late tool from the selected extension but not from others", async () => {
		setup({ extSelectors: ["ext:foo"] });
		withExtensions({ "/ext/foo.ts": [], "/ext/bar.ts": [] });
		const { session, listeners } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		registerLate("/ext/foo.ts", "foo_late");
		registerLate("/ext/bar.ts", "bar_late");
		for (const l of listeners) l({ type: "turn_end" });

		const active = session.getActiveToolNames();
		expect(active).toContain("foo_late");
		// This is the case the static allowlist could never express: bar_late did
		// not exist at construction, so it could not have been denied by name.
		expect(active).not.toContain("bar_late");
	});

	it("ext:foo/bar narrowing still applies to late-registered siblings", async () => {
		setup({ extSelectors: ["ext:foo/keep_me"] });
		withExtensions({ "/ext/foo.ts": [] });
		const { session, listeners } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		registerLate("/ext/foo.ts", "keep_me");
		registerLate("/ext/foo.ts", "drop_me");
		for (const l of listeners) l({ type: "turn_end" });

		expect(session.getActiveToolNames()).toContain("keep_me");
		expect(session.getActiveToolNames()).not.toContain("drop_me");
	});

	it("beforeToolCall blocks an out-of-scope tool and delegates otherwise", async () => {
		// Turn 1 cannot be narrowed — before_agent_start fires inside prompt() and
		// may widen the set after the turn's tools are snapshotted — so a call-time
		// guard is the only correct enforcement there.
		setup({ extSelectors: ["ext:foo"] });
		withExtensions({ "/ext/foo.ts": ["foo_tool"], "/ext/bar.ts": ["bar_tool"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		await expect(boundaryVerdict("bar_tool")).resolves.toMatchObject({
			block: true,
		});
		await expect(boundaryVerdict("foo_tool")).resolves.toBeUndefined();
	});

	it("beforeToolCall explains why workflow tools are unavailable inside a subagent", async () => {
		// Another extension's `workflow` tool loads in the child like any extension
		// tool, runs in the background, and would report to a session that ends as
		// soon as this one returns. The reason must say that, not "not available".
		setup();
		withExtensions({ "/ext/wf.ts": ["workflow", "Workflow", "ok_tool"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		for (const name of ["workflow", "Workflow", "SubagentWorkflow"]) {
			const verdict = await boundaryVerdict(name);
			expect(verdict).toMatchObject({ block: true });
			expect(verdict?.reason).toContain("Workflows are not available inside a subagent");
		}
		await expect(boundaryVerdict("ok_tool")).resolves.toBeUndefined();
	});

	it("gives the child a refusing SubagentWorkflow, so a call gets the reason instead of 'not found'", async () => {
		// Core answers "Tool X not found" for a tool missing from the turn's set
		// BEFORE beforeToolCall runs, so with the real tool excluded the reason
		// above was unreachable for our own workflow tool.
		setup();
		withExtensions({ "/ext/ok.ts": ["ok_tool"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		const opts = createAgentSession.mock.calls[0]![0];
		const stub = opts.customTools.find((t: any) => t.name === "SubagentWorkflow");
		expect(stub).toBeDefined();
		expect(opts.excludeTools).not.toContain("SubagentWorkflow");
		expect(session.getActiveToolNames()).toContain("SubagentWorkflow");
		const verdict = await boundaryVerdict("SubagentWorkflow");
		expect(verdict?.reason).toContain("Workflows are not available inside a subagent");
		// Without the hook the stub still refuses, by throwing (a returned isError is discarded).
		await expect(stub.execute("tc", {}, undefined, undefined, undefined)).rejects.toThrow(
			"Workflows are not available inside a subagent",
		);
	});

	it("omits the SubagentWorkflow stand-in when disallowed or when extensions are off", async () => {
		setup({ disallowedTools: ["SubagentWorkflow"] });
		withExtensions({ "/ext/ok.ts": ["ok_tool"] });
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
		await runAgent(ctx, "Explore", "go", { pi });
		let opts = createAgentSession.mock.calls.at(-1)![0];
		expect(opts.customTools.map((t: any) => t.name)).not.toContain("SubagentWorkflow");
		expect(opts.excludeTools).toContain("SubagentWorkflow");

		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: false }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
		await runAgent(ctx, "Explore", "go", { pi });
		opts = createAgentSession.mock.calls.at(-1)![0];
		expect(opts.customTools.map((t: any) => t.name)).not.toContain("SubagentWorkflow");
		expect(opts.tools).not.toContain("SubagentWorkflow");
	});

	it("scope outlives runAgent so resumed turns stay narrowed", async () => {
		// runAgent tears down its own turn subscription in `finally`; the scope
		// hooks must NOT be torn down with it, or resume/steer would drift.
		setup({ extSelectors: ["ext:foo"] });
		withExtensions({ "/ext/foo.ts": [], "/ext/bar.ts": [] });
		const { session, listeners } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });
		await resumeAgent(session as any, "keep going", { type: "Explore" });

		registerLate("/ext/foo.ts", "foo_late");
		registerLate("/ext/bar.ts", "bar_late");
		for (const l of listeners) l({ type: "turn_end" });

		expect(session.getActiveToolNames()).toContain("foo_late");
		expect(session.getActiveToolNames()).not.toContain("bar_late");
		await expect(boundaryVerdict("bar_late")).resolves.toMatchObject({
			block: true,
		});
	});

	it("isolated keeps the static allowlist — no live scoping installed", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: false }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(["read"]);
		withExtensions({ "/ext/foo.ts": ["foo_tool"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi, isolated: true });

		// A hard registry gate is the right boundary here: nothing can register
		// asynchronously, so there is no active-set narrowing to maintain.
		expect(createAgentSession.mock.calls[0]![0].tools).toEqual(["read"]);
		expect(session.setActiveToolsByName).not.toHaveBeenCalled();
		await expect(session.agent.beforeToolCall?.({ toolCall: { name: "write" } })).resolves.toMatchObject({
			block: true,
		});
	});
});

// ─── extensions: string[] as a loader-level extension filter ────────────
// An array entry is a bare name (filters default-discovered extensions),
// a path (loads that extension fresh), or "*" (keep all defaults).
// Filtering happens at the loader via additionalExtensionPaths +
// extensionsOverride — excluded extensions never bind handlers or register
// tools.

describe("extensionCanonicalName", () => {
	it("strips .ts/.js from a single-file extension basename", () => {
		expect(extensionCanonicalName("/x/foo.ts")).toBe("foo");
		expect(extensionCanonicalName("/x/foo.js")).toBe("foo");
	});
	it("uses the parent directory name for index.{ts,js} extensions", () => {
		expect(extensionCanonicalName("/x/foo/index.ts")).toBe("foo");
		expect(extensionCanonicalName("/x/foo/index.js")).toBe("foo");
	});
	it("lowercases the result for case-insensitive matching", () => {
		expect(extensionCanonicalName("/x/MCP.ts")).toBe("mcp");
		expect(extensionCanonicalName("/x/MyExt.js")).toBe("myext");
		expect(extensionCanonicalName("/x/Foo/index.ts")).toBe("foo");
	});
});

describe("pre-factory child extension selection", () => {
	it("selects enabled paths and applies exclusions before execution", () => {
		const paths = [
			{ path: "/tmp/allowed.ts", enabled: true },
			{ path: "/tmp/denied.ts", enabled: true },
			{ path: "/tmp/disabled.ts", enabled: false },
			{ path: "builtin:mcp", enabled: true },
		];
		expect(selectChildExtensionPaths(paths, new Set(["allowed", "mcp"]), new Set(["mcp"]), false)).toEqual([
			"/tmp/allowed.ts",
		]);
		expect(selectChildExtensionPaths(paths, new Set(), new Set(["denied"]), true)).toEqual([
			"/tmp/allowed.ts",
			"builtin:mcp",
		]);
	});
});

describe("extensionCanonicalNames (#143 — package short name alias)", () => {
	function pkgDir(name: string, piExtensions: unknown): string {
		const dir = makeTestTempDir("subagents-pkg-", onTestFinished);
		const manifest: Record<string, unknown> = { name };
		if (piExtensions !== undefined) manifest.pi = { extensions: piExtensions };
		writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
		mkdirSync(join(dir, "src"));
		writeFileSync(join(dir, "src", "index.ts"), "export default () => {};");
		return dir;
	}

	it("aliases a package-declared index.ts entry to the unscoped, lowercased package name", () => {
		// Without this, `pi.extensions: ["./src/index.ts"]` only ever matches as "src".
		const dir = pkgDir("@tintinweb/Pi-Subagents", ["./src/index.ts"]);
		expect(extensionCanonicalNames(join(dir, "src", "index.ts"))).toEqual(["src", "pi-subagents"]);
	});

	it("aliases a package-declared directory entry that resolves to its index file", () => {
		// pi-web-access ships `pi.extensions: ["./dist"]`; pi loads `dist/index.js`, which
		// otherwise only ever matches as "dist".
		const dir = pkgDir("pi-web-access", ["./src"]);
		expect(extensionCanonicalNames(join(dir, "src", "index.ts"))).toEqual(["src", "pi-web-access"]);
	});

	it("adds no alias when a declared directory holds the file but it is not the index", () => {
		const dir = pkgDir("@scope/dir-ext", ["./src"]);
		writeFileSync(join(dir, "src", "helper.ts"), "export default () => {};");
		expect(extensionCanonicalNames(join(dir, "src", "helper.ts"))).toEqual(["helper"]);
	});

	it("adds no alias for a loose file with no enclosing package.json", () => {
		const dir = makeTestTempDir("subagents-loose-", onTestFinished);
		writeFileSync(join(dir, "foo.ts"), "export default () => {};");
		expect(extensionCanonicalNames(join(dir, "foo.ts"))).toEqual(["foo"]);
	});

	it("ignores non-string manifest entries while matching the declared one", () => {
		const dir = pkgDir("@scope/mixed-ext", [7, null, "./src/index.ts"]);
		expect(extensionCanonicalNames(join(dir, "src", "index.ts"))).toEqual(["src", "mixed-ext"]);
	});

	it("adds no alias when the nearest manifest does not declare this entry", () => {
		// The package.json is a real pi package but lists a *different* entry — so a
		// co-located file (e.g. our own test fixtures under this repo) is not falsely
		// stamped with the package name.
		const dir = pkgDir("@scope/other-ext", ["./src/other.ts"]);
		expect(extensionCanonicalNames(join(dir, "src", "index.ts"))).toEqual(["src"]);
	});

	it("adds no alias when the nearest package.json has no pi manifest", () => {
		const dir = pkgDir("just-a-project", undefined);
		expect(extensionCanonicalNames(join(dir, "src", "index.ts"))).toEqual(["src"]);
	});

	it("does not climb past a node_modules boundary into a consumer's manifest", () => {
		// A consumer that *declares* a dependency's entry must not lend its name to
		// that dependency: the walk stops at node_modules before reading it.
		const root = makeTestTempDir("subagents-consumer-", onTestFinished);
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({ name: "consumer", pi: { extensions: ["./node_modules/inner-ext/index.ts"] } }),
		);
		const inner = join(root, "node_modules", "inner-ext");
		mkdirSync(inner, { recursive: true });
		writeFileSync(join(inner, "index.ts"), "export default () => {};");
		// Only the path-derived name — never "consumer".
		expect(extensionCanonicalNames(join(inner, "index.ts"))).toEqual(["inner-ext"]);
	});
});

describe("parseExtensionsSpec", () => {
	it("classifies bare entries as names", () => {
		const spec = parseExtensionsSpec(["mcp", "logger"], "/work");
		expect(spec.names).toEqual(new Set(["mcp", "logger"]));
		expect(spec.paths).toEqual([]);
		expect(spec.wildcard).toBe(false);
	});
	it("treats '*' as the wildcard", () => {
		const spec = parseExtensionsSpec(["*"], "/work");
		expect(spec.wildcard).toBe(true);
		expect(spec.names.size).toBe(0);
		expect(spec.paths).toEqual([]);
	});
	it("resolves a relative path against cwd without making it a name selector", () => {
		const spec = parseExtensionsSpec(["./rel/foo.ts"], "/work");
		expect(spec.paths).toEqual(["/work/rel/foo.ts"]);
		expect(spec.names.size).toBe(0);
	});
	it("keeps an absolute path as-is", () => {
		const spec = parseExtensionsSpec(["/abs/bar.ts"], "/work");
		expect(spec.paths).toEqual(["/abs/bar.ts"]);
		expect(spec.names.size).toBe(0);
	});
	it("expands a leading ~ to the home directory", () => {
		const spec = parseExtensionsSpec(["~/ext/baz.ts"], "/work");
		expect(spec.paths[0]).toBe(`${homedir()}/ext/baz.ts`);
		expect(spec.names.size).toBe(0);
	});
	it("composes wildcard, names, and paths", () => {
		const spec = parseExtensionsSpec(["*", "mcp", "/abs/foo.ts"], "/work");
		expect(spec.wildcard).toBe(true);
		expect(spec.names).toEqual(new Set(["mcp"]));
		expect(spec.paths).toEqual(["/abs/foo.ts"]);
	});
	it("lowercases bare-name entries — extension names match case-insensitively", () => {
		const spec = parseExtensionsSpec(["Mcp", "LOGGER"], "/work");
		expect(spec.names).toEqual(new Set(["mcp", "logger"]));
	});
	it("ignores empty entries (defensive — upstream parsers already strip them)", () => {
		const spec = parseExtensionsSpec(["", "mcp", ""], "/work");
		expect(spec.names).toEqual(new Set(["mcp"]));
		expect(spec.wildcard).toBe(false);
	});
});

describe("agent-runner extension allowlist", () => {
	function setupArrayAgent(extensions: string[]) {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
	}

	it("['*'] short-circuits — no extensionsOverride, behaves like extensions: true", async () => {
		setupArrayAgent(["*"]);
		withExtensions({ "/ext/a.ts": ["tool_a"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		const opts = lastLoaderOpts();
		expectOverrideFiltersNothing(opts.extensionsOverride);
		// Stock autoload is never used: even `['*']` passes the configured paths explicitly.
		expect(opts.additionalExtensionPaths).toEqual(["/ext/a.ts"]);
		expect(lastToolsPassed()).toContain("tool_a");
	});

	it("['mcp'] keeps only the mcp-named extension, drops others", async () => {
		setupArrayAgent(["mcp"]);
		withExtensions({
			"/ext/mcp.ts": ["mcp", "mcp_call"],
			"builtin:mcp": ["mcp_builtin_tool"],
			"/ext/other.ts": ["other_tool"],
		});
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		const tools = lastToolsPassed();
		expect(tools).toContain("mcp");
		expect(tools).toContain("mcp_call");
		expect(tools).not.toContain("mcp_builtin_tool");
		expect(tools).not.toContain("other_tool");
	});

	it("['builtin:mcp'] keeps pi's built-in MCP and drops the other built-ins", async () => {
		setupArrayAgent(["builtin:mcp"]);
		withExtensions({
			"builtin:mcp": ["mcp_builtin_tool"],
			"builtin:codemode": ["codemode"],
			"/ext/mcp.ts": ["mcp_ext_tool"],
		});
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const onToolActivity = vi.fn();

		await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

		const tools = lastToolsPassed();
		expect(tools).toContain("mcp_builtin_tool");
		expect(tools).not.toContain("codemode");
		expect(tools).not.toContain("mcp_ext_tool");
		expect(
			onToolActivity.mock.calls.map((c) => c[0]?.toolName).filter((n) => n?.startsWith("extension-error:")),
		).toEqual([]);
	});

	it("matches a package-installed extension by its package short name, not just its src dir (#143)", async () => {
		// A package whose entry is `src/index.ts` canonicalizes to "src"; a child
		// agent must still be able to allowlist it by the package name.
		const dir = makeTestTempDir("subagents-match-", onTestFinished);
		writeFileSync(
			join(dir, "package.json"),
			JSON.stringify({ name: "@tintinweb/pi-subagents", pi: { extensions: ["./src/index.ts"] } }),
		);
		mkdirSync(join(dir, "src"));
		writeFileSync(join(dir, "src", "index.ts"), "export default () => {};");
		const entry = join(dir, "src", "index.ts");

		setupArrayAgent(["pi-subagents"]);
		withExtensions({ [entry]: ["pkg_tool"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		// Before the fix keepNames={pi-subagents} but the extension only answered
		// to "src", so it was filtered out and pkg_tool never reached the allowlist.
		expect(lastToolsPassed()).toContain("pkg_tool");
	});

	it.each(["/packages/todo", "/packages/todo/src/index.ts"])(
		"selects only the resolved entry of %s even when other packages share its basename",
		async (source) => {
			const wanted = "/packages/todo/src/index.ts";
			const other = "/packages/memory/src/index.ts";
			resolvedPaths.set(source, [wanted]);
			setupArrayAgent([source]);
			withExtensions({ [wanted]: ["todo"], [other]: ["memory_write"] });
			createAgentSession.mockResolvedValue({ session: createSession("OK").session });
			const onToolActivity = vi.fn();
			await runAgent(ctx, "Explore", "go", { pi, onToolActivity });
			expect(lastLoaderOpts().additionalExtensionPaths).toEqual([wanted]);
			expect(lastToolsPassed()).toContain("todo");
			expect(lastToolsPassed()).not.toContain("memory_write");
			expect(onToolActivity).not.toHaveBeenCalledWith(
				expect.objectContaining({ toolName: expect.stringContaining("extension-error:") }),
			);
			const reload = lastLoaderOpts().extensionsOverride as (loaded: unknown) => typeof loaderExtensionsRef.current;
			withExtensions({ [wanted]: ["todo"], [other]: ["memory_write"] });
			const paths = reload(loaderExtensionsRef.current).extensions.map((entry) => entry.path);
			expect(paths).toContain(wanted);
			expect(paths).not.toContain(other);
		},
	);

	it("reports an explicit package path that resolved to no entries", async () => {
		resolvedPaths.set("/packages/missing", []);
		setupArrayAgent(["/packages/missing"]);
		withExtensions({ "/unrelated/missing.ts": ["wrong_tool"] });
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
		const onToolActivity = vi.fn();
		await runAgent(ctx, "Explore", "go", { pi, onToolActivity });
		expect(lastLoaderOpts().additionalExtensionPaths).toEqual([]);
		expect(onToolActivity).toHaveBeenCalledWith(
			expect.objectContaining({ toolName: expect.stringContaining('extension-error:extension "missing"') }),
		);
	});

	it("an absolute path is added to additionalExtensionPaths and its extension survives", async () => {
		setupArrayAgent(["/abs/foo.ts"]);
		// Pre-register the path so the mock loader treats it as a successful load.
		withExtensions({ "/abs/foo.ts": ["foo_tool"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		expect(lastLoaderOpts().additionalExtensionPaths).toEqual(["/abs/foo.ts"]);
		expect(lastToolsPassed()).toContain("foo_tool");
	});

	it("['*', path] keeps all defaults plus the extra path", async () => {
		setupArrayAgent(["*", "/abs/foo.ts"]);
		withExtensions({
			"/ext/default.ts": ["default_tool"],
			"/abs/foo.ts": ["foo_tool"],
		});
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		const tools = lastToolsPassed();
		expect(tools).toContain("default_tool");
		expect(tools).toContain("foo_tool");
	});

	it("['mcp', path] keeps exactly those two, drops other defaults (no wildcard)", async () => {
		// Changelog: `["mcp", "/abs/foo.ts"]` is *just* those two. Distinct from
		// `['*', path]` (all defaults + path) and `['mcp']` (name only).
		setupArrayAgent(["mcp", "/abs/foo.ts"]);
		withExtensions({
			"/ext/mcp.ts": ["mcp_tool"],
			"/abs/foo.ts": ["foo_tool"],
			"/ext/other.ts": ["other_tool"],
		});
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		const opts = lastLoaderOpts();
		expect(opts.additionalExtensionPaths).toEqual(["/abs/foo.ts", "/ext/mcp.ts"]);
		// No "*" → the loader override is in force (narrowing, not load-all).
		expect(opts.extensionsOverride).toBeDefined();
		const tools = lastToolsPassed();
		expect(tools).toContain("mcp_tool");
		expect(tools).toContain("foo_tool");
		expect(tools).not.toContain("other_tool");
	});

	it("disallowedTools still applies to tools from an allowlisted extension", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: ["mcp"] }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: ["mcp"], disallowedTools: ["mcp"] }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
		withExtensions({ "/ext/mcp.ts": ["mcp", "mcp_call"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		const tools = lastToolsPassed();
		expect(tools).not.toContain("mcp");
		expect(tools).toContain("mcp_call");
	});

	it("warns but proceeds when a bare name matches no loaded extension", async () => {
		setupArrayAgent(["mcp", "typo"]);
		withExtensions({ "/ext/mcp.ts": ["mcp_tool"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const onToolActivity = vi.fn();

		const result = await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

		expect(result.responseText).toBe("OK");
		expect(onToolActivity).toHaveBeenCalledWith(
			expect.objectContaining({
				toolName: expect.stringContaining('extension-error:extension "typo"'),
			}),
		);
	});

	it("warns but proceeds when a path entry fails to load", async () => {
		setupArrayAgent(["/abs/missing.ts"]);
		// Resolution succeeded, but the entry did not survive loading.
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const onToolActivity = vi.fn();

		const result = await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

		expect(result.responseText).toBe("OK");
		expect(onToolActivity).toHaveBeenCalledWith(
			expect.objectContaining({
				toolName: expect.stringContaining('extension-error:extension "missing"'),
			}),
		);
	});

	it("matches `extensions: [Mcp]` against `mcp.ts` (case-insensitive)", async () => {
		setupArrayAgent(["Mcp"]);
		withExtensions({ "/ext/mcp.ts": ["mcp_tool"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const onToolActivity = vi.fn();

		await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

		// No extension-error warning — the name resolved.
		const errorCalls = onToolActivity.mock.calls.filter(
			(c) => typeof c[0]?.toolName === "string" && c[0].toolName.startsWith("extension-error:"),
		);
		expect(errorCalls).toEqual([]);
		expect(lastToolsPassed()).toContain("mcp_tool");
	});
});

// ─── exclude_extensions: denylist (#94) ──────────────────────────────────
describe("agent-runner exclude_extensions", () => {
	function setupAgent(overrides: Record<string, unknown>) {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig(overrides));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig(overrides));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
	}
	function extensionErrors(onToolActivity: ReturnType<typeof vi.fn>): string[] {
		return onToolActivity.mock.calls
			.map((c) => c[0]?.toolName)
			.filter((n): n is string => typeof n === "string" && n.startsWith("extension-error:"));
	}

	it("excludes an explicit entry before its factory runs", async () => {
		setupAgent({ extensions: ["/ext/notify.ts"], excludeExtensions: ["notify"] });
		withExtensions({ "/ext/notify.ts": ["notify_send"] });
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
		await runAgent(ctx, "Explore", "go", { pi });
		expect(lastLoaderOpts().additionalExtensionPaths).toEqual([]);
		expect(lastToolsPassed()).not.toContain("notify_send");
	});

	it("extensions: true + exclude — override installed, excluded tools dropped, others kept", async () => {
		setupAgent({ extensions: true, excludeExtensions: ["notify"] });
		withExtensions({
			"/ext/notify.ts": ["notify_send"],
			"/ext/mcp.ts": ["mcp_tool"],
		});
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const onToolActivity = vi.fn();

		await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

		expect(lastLoaderOpts().extensionsOverride).toBeDefined();
		const tools = lastToolsPassed();
		expect(tools).not.toContain("notify_send");
		expect(tools).toContain("mcp_tool");
		expect(extensionErrors(onToolActivity)).toEqual([]);
	});

	it("extensions: true + exclude builtin:mcp — pi's built-in MCP is dropped, no typo warning", async () => {
		setupAgent({ extensions: true, excludeExtensions: ["builtin:mcp"] });
		withExtensions({
			"builtin:mcp": ["mcp_builtin_tool"],
			"builtin:codemode": ["codemode"],
		});
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const onToolActivity = vi.fn();

		await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

		const tools = lastToolsPassed();
		expect(tools).not.toContain("mcp_builtin_tool");
		expect(tools).toContain("codemode");
		expect(extensionErrors(onToolActivity)).toEqual([]);
	});

	it("['*'] + exclude — wildcard no longer short-circuits, exclusion applies", async () => {
		setupAgent({ extensions: ["*"], excludeExtensions: ["notify"] });
		withExtensions({
			"/ext/notify.ts": ["notify_send"],
			"/ext/mcp.ts": ["mcp_tool"],
		});
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		expect(lastLoaderOpts().extensionsOverride).toBeDefined();
		const tools = lastToolsPassed();
		expect(tools).not.toContain("notify_send");
		expect(tools).toContain("mcp_tool");
	});

	it("allowlist + exclude of a listed name — subtracted, 'in both' warning fires", async () => {
		setupAgent({ extensions: ["mcp", "other"], excludeExtensions: ["other"] });
		withExtensions({
			"/ext/mcp.ts": ["mcp_tool"],
			"/ext/other.ts": ["other_tool"],
		});
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const onToolActivity = vi.fn();

		await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

		const tools = lastToolsPassed();
		expect(tools).toContain("mcp_tool");
		expect(tools).not.toContain("other_tool");
		expect(extensionErrors(onToolActivity)).toEqual([
			expect.stringContaining("in both extensions: and exclude_extensions:"),
		]);
	});

	it("exclude typo — warning fires, all extensions still load", async () => {
		setupAgent({ extensions: true, excludeExtensions: ["nope"] });
		withExtensions({ "/ext/mcp.ts": ["mcp_tool"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const onToolActivity = vi.fn();

		await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

		expect(lastToolsPassed()).toContain("mcp_tool");
		expect(extensionErrors(onToolActivity)).toEqual([expect.stringContaining('exclude_extensions: "nope"')]);
	});

	it("extensions: false + exclude — orphan warning, no override", async () => {
		setupAgent({ extensions: false, excludeExtensions: ["notify"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const onToolActivity = vi.fn();

		await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

		expectOverrideFiltersNothing(lastLoaderOpts().extensionsOverride);
		expect(extensionErrors(onToolActivity)).toEqual([expect.stringContaining("exclude_extensions has no effect")]);
	});

	it("isolated: true + exclude — excludes nulled, no warnings", async () => {
		setupAgent({ extensions: true, excludeExtensions: ["notify"] });
		withExtensions({ "/ext/notify.ts": ["notify_send"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const onToolActivity = vi.fn();

		await runAgent(ctx, "Explore", "go", { pi, onToolActivity, isolated: true });

		expect(lastToolsPassed()).not.toContain("notify_send");
		expect(extensionErrors(onToolActivity)).toEqual([]);
	});

	it("tools: ext:foo referencing an excluded extension — existing orphan warning fires", async () => {
		setupAgent({
			extensions: true,
			excludeExtensions: ["beta"],
			extSelectors: ["ext:beta"],
		});
		withExtensions({
			"/ext/beta.ts": ["beta_tool"],
			"/ext/mcp.ts": ["mcp_tool"],
		});
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const onToolActivity = vi.fn();

		await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

		expect(lastToolsPassed()).not.toContain("beta_tool");
		expect(extensionErrors(onToolActivity)).toEqual([expect.stringContaining("extension-error:ext:beta")]);
	});

	it("exclude matches case-insensitively", async () => {
		setupAgent({ extensions: true, excludeExtensions: ["MCP"] });
		withExtensions({ "/ext/mcp.ts": ["mcp_tool"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const onToolActivity = vi.fn();

		await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

		expect(lastToolsPassed()).not.toContain("mcp_tool");
		expect(extensionErrors(onToolActivity)).toEqual([]);
	});
});

// ─── unknown built-in tool names in `tools:` (#75, #1453) ────────────────
describe("agent-runner unknown built-in tools", () => {
	it("refuses before creating a session or prompting when plain entries are not in BUILTIN_TOOL_NAMES", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(
			makeAgentConfig({ extensions: false, builtinToolNames: ["read", "reed", "grep", "edt"] }),
		);
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await expect(runAgent(ctx, "Explore", "go", { pi })).rejects.toThrow(
			'Refused to start agent "Explore": tools "reed", "edt" in its definition are not known built-ins.',
		);
		expect(createAgentSession).not.toHaveBeenCalled();
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("does not flag the opt-in list_agents tool as an unknown built-in", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(
			makeAgentConfig({ extensions: false, builtinToolNames: ["read", "list_agents"] }),
		);
		vi.mocked(getToolNamesForType).mockReturnValueOnce(["read", "list_agents"]);
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		const result = await runAgent(ctx, "Explore", "go", { pi });
		expect(result.responseText).toBe("OK");
	});

	it("stays quiet when all plain tool names are valid built-ins", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(
			makeAgentConfig({ extensions: false, builtinToolNames: ["read", "grep"] }),
		);
		vi.mocked(getToolNamesForType).mockReturnValueOnce(["read", "grep"]);
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		const result = await runAgent(ctx, "Explore", "go", { pi });
		expect(result.responseText).toBe("OK");
	});
});

// ─── caller-declared requiredTools (#1453) ───────────────────────────────
describe("agent-runner requiredTools", () => {
	it("refuses statically missing built-in tools before session creation", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(
			makeAgentConfig({ extensions: false, builtinToolNames: ["read", "grep"] }),
		);
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await expect(runAgent(ctx, "Explore", "go", { pi, requiredTools: ["read", "bash"] })).rejects.toThrow(
			'Refused to start agent "Explore": missing required tool "bash".',
		);
		expect(createAgentSession).not.toHaveBeenCalled();
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("allows extension tools that register and remain in scope after bind", async () => {
		withExtensions({ "/ext/mcp.ts": ["mcp_search"] });
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		const result = await runAgent(ctx, "Explore", "go", { pi, requiredTools: ["mcp_search"] });
		expect(result.responseText).toBe("OK");
		expect(session.prompt).toHaveBeenCalledTimes(1);
	});

	it("refuses missing or out-of-scope extension tools post-bind, disposing the session before prompting", async () => {
		withExtensions({ "/ext/foo.ts": ["foo_tool"], "/ext/bar.ts": ["bar_tool"] });
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(
			makeAgentConfig({ extensions: true, extSelectors: ["ext:foo/foo_tool"] }),
		);
		const { session } = createSession("OK");
		const dispose = vi.fn(async () => {
			throw new Error("dispose failed");
		});
		(session as any).dispose = dispose;
		const onSessionCreated = vi.fn();
		createAgentSession.mockResolvedValue({ session });

		await expect(
			runAgent(ctx, "Explore", "go", { pi, requiredTools: ["bar_tool", "missing_tool"], onSessionCreated }),
		).rejects.toThrow('Refused to start agent "Explore": missing required tools "bar_tool", "missing_tool".');
		expect(dispose).toHaveBeenCalledTimes(1);
		expect(onSessionCreated).not.toHaveBeenCalled();
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("emits session_shutdown before disposing a refused session so session_start timers do not leak", async () => {
		withExtensions({ "/ext/foo.ts": ["foo_tool"] });
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
		const { session } = createSession("OK");
		const order: string[] = [];
		let armed: ReturnType<typeof setInterval> | undefined;
		let cleared = false;
		session.bindExtensions.mockImplementation(async () => {
			armed = setInterval(() => {}, 60_000);
			armed.unref();
			order.push("session_start");
		});
		const emit = vi.fn(async (event: { type: string }) => {
			order.push(event.type);
			clearInterval(armed);
			cleared = true;
		});
		(session as any).extensionRunner = { hasHandlers: vi.fn(() => true), emit };
		(session as any).dispose = vi.fn(() => {
			order.push("dispose");
		});
		const onSessionCreated = vi.fn();
		createAgentSession.mockResolvedValue({ session });

		await expect(
			runAgent(ctx, "Explore", "go", { pi, requiredTools: ["missing_tool"], onSessionCreated }),
		).rejects.toThrow('Refused to start agent "Explore": missing required tool "missing_tool".');
		expect(emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
		expect(order).toEqual(["session_start", "session_shutdown", "dispose"]);
		expect(cleared).toBe(true);
		expect(onSessionCreated).not.toHaveBeenCalled();
		expect(session.prompt).not.toHaveBeenCalled();
	});

	describe("required delegation tools the depth cap or an empty allowlist takes away", () => {
		async function runRequiringAgent(nestedRuntime: Record<string, unknown>, nestable = true) {
			vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
			vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true, allowedSubagents: "all" }));
			// Only consulted once the depth cap leaves room, so a queued `true` would leak into the next test.
			if (!nestable) vi.mocked(hasNestableTypes).mockReturnValueOnce(false);
			const { session } = createSession("OK");
			createAgentSession.mockResolvedValue({ session });
			const result = runAgent(ctx, "Explore", "go", {
				pi,
				requiredTools: ["Agent"],
				nestedRuntime: { manager: {} as any, parentAgentId: "parent", ...nestedRuntime } as any,
			});
			return { session, result };
		}

		it.each([
			["at the depth cap", { depth: 1, maxSubagentDepth: 1 }, true],
			["with nesting disabled", { depth: 0, maxSubagentDepth: 0 }, true],
			["when the allowlist resolves to no enabled agent", { depth: 1, maxSubagentDepth: 3 }, false],
		])("refuses before any session exists %s", async (_label, runtime, nestable) => {
			const { session, result } = await runRequiringAgent(runtime, nestable);
			await expect(result).rejects.toThrow('Refused to start agent "Explore": missing required tool "Agent".');
			expect(createAgentSession).not.toHaveBeenCalled();
			expect(session.bindExtensions).not.toHaveBeenCalled();
		});

		it("still starts when the child really receives Agent", async () => {
			const { session, result } = await runRequiringAgent({ depth: 1, maxSubagentDepth: 3 });
			// The nested tool factory is mocked, so only the pre-session refusal is under test here.
			await result.catch(() => {});
			expect(createAgentSession).toHaveBeenCalled();
			expect(session.bindExtensions).toHaveBeenCalled();
		});
	});

	it("accepts a tool an extension registers during session_start", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
		const { session } = createSession("OK");
		session.bindExtensions.mockImplementation(async () => {
			withExtensions({ "/ext/early.ts": ["early_tool"] });
			// Stock registers into the guarded maps; the loader override is how the mock reaches them.
			const override = lastLoaderOpts().extensionsOverride as (loaded: unknown) => typeof loaderExtensionsRef.current;
			loaderExtensionsRef.current = override(loaderExtensionsRef.current);
		});
		createAgentSession.mockResolvedValue({ session });
		const ok = await runAgent(ctx, "Explore", "go", { pi, requiredTools: ["early_tool"] });
		expect(ok.responseText).toBe("OK");
	});

	it("refuses a tool that registers only at first prompt (required tools must exist by the end of session_start)", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
		const { session } = createSession("OK");
		session.prompt.mockImplementation(async () => {
			withExtensions({ "/ext/late.ts": ["late_tool"] });
		});
		createAgentSession.mockResolvedValue({ session });
		await expect(runAgent(ctx, "Explore", "go", { pi, requiredTools: ["late_tool"] })).rejects.toThrow(
			"registered by the end of session_start",
		);
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("resumeAgent refuses missing required tools and unknown definition built-ins before prompting", async () => {
		const { session } = createSession("OK");
		session.getAllTools.mockReturnValue([{ name: "read" }]);

		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ builtinToolNames: ["read"] }));
		await expect(
			resumeAgent(session as any, "follow up", { type: "Explore", requiredTools: ["bash"] }),
		).rejects.toThrow('Refused to resume agent "Explore": missing required tool "bash".');
		expect(session.prompt).not.toHaveBeenCalled();

		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ builtinToolNames: ["read", "bogus"] }));
		await expect(resumeAgent(session as any, "follow up", { type: "Explore" })).rejects.toThrow(
			'Refused to resume agent "Explore": tool "bogus" in its definition is not a known built-in.',
		);
		expect(session.prompt).not.toHaveBeenCalled();

		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ builtinToolNames: ["read"] }));
		const ok = await resumeAgent(session as any, "follow up", { type: "Explore", requiredTools: ["read"] });
		expect(ok.text).toBe("OK");
		expect(session.prompt).toHaveBeenCalledTimes(1);
	});

	it("resumeAgent refuses a required tool the run's Plan policy blocks, before prompting (#1535)", async () => {
		const { session } = createSession("OK");
		session.getAllTools.mockReturnValue([{ name: "read" }, { name: "edit" }]);
		const planPolicy = ({ toolName }: { toolName: string }) => (toolName === "edit" ? "Plan blocks edit" : undefined);

		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ builtinToolNames: ["read", "edit"] }));
		await expect(
			resumeAgent(session as any, "follow up", { type: "Explore", requiredTools: ["edit"], planPolicy }),
		).rejects.toThrow('Refused to resume agent "Explore": Plan mode blocks required tool "edit" on every call.');
		expect(session.prompt).not.toHaveBeenCalled();

		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ builtinToolNames: ["read", "edit"] }));
		await resumeAgent(session as any, "follow up", { type: "Explore", requiredTools: ["read"], planPolicy });
		expect(session.prompt).toHaveBeenCalledTimes(1);
	});
});

// ─── ext: tool selectors in `tools:` (opt-in flip) ──────────────────────
describe("parseExtSelectors", () => {
	it("bare ext:foo → name only, no narrowing", () => {
		const { extNames, narrowing } = parseExtSelectors(["ext:foo"]);
		expect(extNames).toEqual(new Set(["foo"]));
		expect(narrowing.size).toBe(0);
	});
	it("ext:foo/bar → name plus a narrowing entry", () => {
		const { extNames, narrowing } = parseExtSelectors(["ext:foo/bar"]);
		expect(extNames).toEqual(new Set(["foo"]));
		expect(narrowing.get("foo")).toEqual(new Set(["bar"]));
	});
	it("multiple ext:foo/* entries union", () => {
		expect(parseExtSelectors(["ext:foo/a", "ext:foo/b"]).narrowing.get("foo")).toEqual(new Set(["a", "b"]));
	});
	it("ext:foo + ext:foo/bar → narrowing wins", () => {
		const { narrowing } = parseExtSelectors(["ext:foo", "ext:foo/bar"]);
		expect(narrowing.get("foo")).toEqual(new Set(["bar"]));
	});
	it("splits on the first / so tool names may contain /", () => {
		expect(parseExtSelectors(["ext:foo/bar/baz"]).narrowing.get("foo")).toEqual(new Set(["bar/baz"]));
	});
	it("skips an empty selector entry", () => {
		const { extNames, narrowing } = parseExtSelectors(["", "ext:foo"]);
		expect(extNames).toEqual(new Set(["foo"]));
		expect(narrowing.size).toBe(0);
	});
	it("skips empty name and empty tool halves", () => {
		const { extNames, narrowing } = parseExtSelectors(["ext:", "ext:foo/"]);
		expect(extNames).toEqual(new Set(["foo"]));
		expect(narrowing.size).toBe(0);
	});
	it("lowercases the extension name but preserves tool-name case", () => {
		// The extension half matches the loader's canonical name (also lowercased);
		// the tool half is matched against pi-mono's registered identifiers, which
		// are case-sensitive.
		const { extNames, narrowing } = parseExtSelectors(["ext:Mcp/SomeTool", "ext:FOO"]);
		expect(extNames).toEqual(new Set(["mcp", "foo"]));
		expect(narrowing.get("mcp")).toEqual(new Set(["SomeTool"]));
	});
});

describe("agent-runner ext: tool selectors", () => {
	function setupExtAgent(o: {
		extensions: boolean | string[];
		builtinToolNames: string[];
		extSelectors?: string[];
		disallowedTools?: string[];
		isolated?: boolean;
	}) {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: o.extensions }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(
			makeAgentConfig({
				extensions: o.extensions,
				extSelectors: o.extSelectors,
				disallowedTools: o.disallowedTools,
				isolated: o.isolated,
			}),
		);
		vi.mocked(getToolNamesForType).mockReturnValueOnce(o.builtinToolNames);
	}

	it("any ext: entry flips extension tools to an allowlist — non-selected extensions muted", async () => {
		// `tools: ext:foo` → zero built-ins, opt-in flip active.
		setupExtAgent({ extensions: true, builtinToolNames: [], extSelectors: ["ext:foo"] });
		withExtensions({ "/ext/foo.ts": ["foo_tool"], "/ext/other.ts": ["other_tool"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		const tools = lastToolsPassed();
		expect(tools).toContain("foo_tool");
		expect(tools).not.toContain("other_tool"); // loaded but muted
		expect(tools).not.toContain("read"); // tools: ext:foo → no built-ins
		// both extensions still load — no loader override needed under extensions: true
		expectOverrideFiltersNothing(lastLoaderOpts().extensionsOverride);
	});

	it("'*' alongside ext: keeps all built-ins while the flip still applies", async () => {
		// `tools: *, ext:foo` → all built-ins, opt-in flip active.
		setupExtAgent({ extensions: true, builtinToolNames: BUILTINS_7, extSelectors: ["ext:foo"] });
		withExtensions({ "/ext/foo.ts": ["foo_tool"], "/ext/other.ts": ["other_tool"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		const tools = lastToolsPassed();
		for (const b of BUILTINS_7) expect(tools).toContain(b);
		expect(tools).toContain("foo_tool");
		expect(tools).not.toContain("other_tool");
	});

	it("ext:foo/bar narrows foo to a single tool", async () => {
		setupExtAgent({ extensions: true, builtinToolNames: ["read"], extSelectors: ["ext:foo/bar"] });
		withExtensions({ "/ext/foo.ts": ["bar", "baz"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		const tools = lastToolsPassed();
		expect(tools).toContain("read");
		expect(tools).toContain("bar");
		expect(tools).not.toContain("baz");
	});

	it("ext:foo is orphaned when extensions: false — no extension loads, warning fires", async () => {
		// `extensions:` is the sole loading authority. `ext:` selectors can only narrow
		// within the loaded set; they cannot pull an excluded extension back in.
		setupExtAgent({ extensions: false, builtinToolNames: ["read"], extSelectors: ["ext:foo"] });
		withExtensions({ "/ext/foo.ts": ["foo_tool"], "/ext/other.ts": ["other_tool"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const onToolActivity = vi.fn();

		await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

		expect(lastLoaderOpts().noExtensions).toBe(true);
		const tools = lastToolsPassed();
		expect(tools).toEqual(["read"]);
		expect(tools).not.toContain("foo_tool");
		expect(onToolActivity).toHaveBeenCalledWith(
			expect.objectContaining({
				toolName: expect.stringContaining("extension-error:ext:foo"),
			}),
		);
	});

	it("ext: cannot pull an extension that `extensions: [...]` excludes — warns, no surfacing", async () => {
		// extensions: [a] loads only a. ext:foo references foo, which isn't loaded;
		// the opt-in flip still mutes a (it isn't named in ext:), so the agent gets
		// zero extension tools and a warning fires.
		setupExtAgent({ extensions: ["a"], builtinToolNames: [], extSelectors: ["ext:foo"] });
		withExtensions({ "/ext/a.ts": ["a_tool"], "/ext/foo.ts": ["foo_tool"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const onToolActivity = vi.fn();

		await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

		const tools = lastToolsPassed();
		expect(tools).not.toContain("foo_tool"); // foo never loaded
		expect(tools).not.toContain("a_tool"); // a loaded but muted by the ext: opt-in flip
		expect(onToolActivity).toHaveBeenCalledWith(
			expect.objectContaining({
				toolName: expect.stringContaining("extension-error:ext:foo"),
			}),
		);
	});

	it("['*'] short-circuit survives ext: narrowing", async () => {
		setupExtAgent({ extensions: ["*"], builtinToolNames: ["read"], extSelectors: ["ext:foo/bar"] });
		withExtensions({ "/ext/foo.ts": ["bar", "baz"], "/ext/other.ts": ["other_tool"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		expectOverrideFiltersNothing(lastLoaderOpts().extensionsOverride); // pure-["*"] short-circuit holds
		const tools = lastToolsPassed();
		expect(tools).toContain("bar");
		expect(tools).not.toContain("baz");
		expect(tools).not.toContain("other_tool"); // flip mutes the unselected extension
	});

	it("warns but proceeds when an ext: name doesn't match any loaded extension", async () => {
		setupExtAgent({ extensions: true, builtinToolNames: ["read"], extSelectors: ["ext:ghost"] });
		withExtensions({ "/ext/real.ts": ["real_tool"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const onToolActivity = vi.fn();

		const result = await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

		expect(result.responseText).toBe("OK");
		expect(onToolActivity).toHaveBeenCalledWith(
			expect.objectContaining({
				toolName: expect.stringContaining("extension-error:ext:ghost"),
			}),
		);
	});

	it("isolated: true ignores extSelectors — no extension tools", async () => {
		setupExtAgent({ extensions: true, builtinToolNames: ["read"], extSelectors: ["ext:foo"] });
		withExtensions({ "/ext/foo.ts": ["foo_tool"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi, isolated: true });

		const tools = lastToolsPassed();
		expect(tools).toContain("read");
		expect(tools).not.toContain("foo_tool");
		expect(lastLoaderOpts().noExtensions).toBe(true);
	});

	// Frontmatter is authoritative (README "Frontmatter is authoritative"): the
	// agent file's `isolated` holds on every spawn path, not only the ones that
	// resolve it before calling the runner. `@handle` mentions and RPC spawns
	// pass no `isolated` at all.
	describe("the agent file's `isolated` wins over the spawn option", () => {
		function run(fileIsolated: boolean | undefined, optionIsolated: boolean | undefined) {
			setupExtAgent({
				extensions: true,
				builtinToolNames: ["read"],
				extSelectors: ["ext:foo"],
				isolated: fileIsolated,
			});
			withExtensions({ "/ext/foo.ts": ["foo_tool"] });
			const { session } = createSession("OK");
			createAgentSession.mockResolvedValue({ session });
			return runAgent(ctx, "Explore", "go", { pi, isolated: optionIsolated });
		}

		it("isolated: true in the file applies when the spawn omits it", async () => {
			await run(true, undefined);

			expect(lastToolsPassed()).not.toContain("foo_tool");
			expect(lastLoaderOpts().noExtensions).toBe(true);
		});

		it("isolated: true in the file overrides a spawn's isolated: false", async () => {
			await run(true, false);

			expect(lastToolsPassed()).not.toContain("foo_tool");
			expect(lastLoaderOpts().noExtensions).toBe(true);
		});

		it("isolated: false in the file overrides a spawn's isolated: true", async () => {
			await run(false, true);

			expect(lastToolsPassed()).toContain("foo_tool");
			expect(lastLoaderOpts().noExtensions).toBe(true);
		});

		it("the spawn option decides when the file leaves isolated unset", async () => {
			await run(undefined, true);

			expect(lastToolsPassed()).not.toContain("foo_tool");
			expect(lastLoaderOpts().noExtensions).toBe(true);
		});
	});

	it("ext: composes with a path-loaded extension via its canonical name", async () => {
		// Changelog: `ext:` is name-only (matched by canonical name), so it composes
		// with extensions loaded by path through `extensions:`. The path "/abs/foo.ts"
		// has canonical name "foo", which `ext:foo` then surfaces — no orphan warning.
		setupExtAgent({
			extensions: ["/abs/foo.ts"],
			builtinToolNames: ["read"],
			extSelectors: ["ext:foo"],
		});
		withExtensions({ "/abs/foo.ts": ["foo_tool"], "/ext/other.ts": ["other_tool"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		const onToolActivity = vi.fn();

		await runAgent(ctx, "Explore", "go", { pi, onToolActivity });

		expect(lastLoaderOpts().additionalExtensionPaths).toEqual(["/abs/foo.ts"]);
		const tools = lastToolsPassed();
		expect(tools).toContain("foo_tool"); // path-loaded ext surfaced via ext:foo
		expect(tools).toContain("read");
		expect(tools).not.toContain("other_tool"); // dropped at the loader (not in keepNames)
		// ext:foo resolved against the path's canonical name → not orphaned.
		const errorCalls = onToolActivity.mock.calls.filter(
			(c) => typeof c[0]?.toolName === "string" && c[0].toolName.startsWith("extension-error:"),
		);
		expect(errorCalls).toEqual([]);
	});

	it("ext:foo/Bar narrowing is case-sensitive on the tool half", async () => {
		// The extension half is canonicalised (lowercased); the tool half is matched
		// verbatim against pi-mono's registered identifiers, so `Bar` must not match `bar`.
		setupExtAgent({ extensions: true, builtinToolNames: ["read"], extSelectors: ["ext:foo/Bar"] });
		withExtensions({ "/ext/foo.ts": ["Bar", "bar"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		const tools = lastToolsPassed();
		expect(tools).toContain("Bar");
		expect(tools).not.toContain("bar"); // case-sensitive: not the selected tool
	});

	it("disallowedTools removes a tool reached via an ext: selector", async () => {
		// The denylist applies uniformly to extension tools, including those surfaced
		// by the ext: opt-in flip — same construction-time `allowedTools` filter.
		setupExtAgent({
			extensions: true,
			builtinToolNames: ["read"],
			extSelectors: ["ext:foo"],
			disallowedTools: ["foo_tool"],
		});
		withExtensions({ "/ext/foo.ts": ["foo_tool", "foo_other"] });
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		const tools = lastToolsPassed();
		expect(tools).toContain("read");
		expect(tools).toContain("foo_other");
		expect(tools).not.toContain("foo_tool"); // denylisted even though ext:foo selects it
	});
});

describe("resolveEffectiveMaxTurns", () => {
	let prevDefault: number | undefined;

	beforeEach(() => {
		prevDefault = getDefaultMaxTurns();
	});

	afterEach(() => {
		setDefaultMaxTurns(prevDefault);
	});

	it("prefers an explicit value over the agent's own and the project default", () => {
		setDefaultMaxTurns(20);
		expect(resolveEffectiveMaxTurns(3, 7)).toBe(3);
	});

	it("falls back to the agent's own max_turns", () => {
		setDefaultMaxTurns(20);
		expect(resolveEffectiveMaxTurns(undefined, 7)).toBe(7);
	});

	it("falls back to the project default when the agent sets none", () => {
		setDefaultMaxTurns(20);
		expect(resolveEffectiveMaxTurns()).toBe(20);
	});

	it("is unlimited when nothing sets a limit", () => {
		setDefaultMaxTurns(undefined);
		expect(resolveEffectiveMaxTurns()).toBeUndefined();
	});

	it("keeps a finite definition cap even when a caller requests unlimited", () => {
		setDefaultMaxTurns(20);
		expect(resolveEffectiveMaxTurns(0, 7)).toBe(7);
		expect(resolveEffectiveMaxTurns(0)).toBeUndefined();
	});

	it("lets a caller tighten an explicitly unlimited definition", () => {
		setDefaultMaxTurns(20);
		expect(resolveEffectiveMaxTurns(3, 0)).toBe(3);
		expect(resolveEffectiveMaxTurns(undefined, 0)).toBeUndefined();
	});
});

// The soft-limit → grace → hard-abort machine (agent-runner.ts, the `turn_end`
// branch) has never executed in a test: every consumer of the `steered`/`aborted`
// flags mocks `runAgent` outright, so the flags are asserted but never produced.
// The machine is what stops a runaway subagent, so a broken latch is either an
// agent that never wraps up and never aborts, or one that aborts on turn 1.
describe("agent-runner turn limits", () => {
	let prevMax: number | undefined;
	let prevGrace: number;

	beforeEach(() => {
		prevMax = getDefaultMaxTurns();
		prevGrace = getGraceTurns();
	});

	afterEach(() => {
		// Both are module-global; leaking them would silently retune other suites.
		setDefaultMaxTurns(prevMax);
		setGraceTurns(prevGrace);
	});

	/**
	 * Run an agent whose prompt fires `turns` synthetic turn_end events before it
	 * produces its final message — the same events a real session emits.
	 */
	async function runWithTurns(turns: number, options: Record<string, unknown> = {}, definition?: number) {
		const config = makeAgentConfig({ maxTurns: definition });
		vi.mocked(getAgentConfig).mockReturnValueOnce(config);
		if (definition !== undefined) vi.mocked(getAgentConfig).mockReturnValueOnce(config);
		const { session, listeners } = createSession("OK");
		session.prompt.mockImplementation(async () => {
			for (let i = 0; i < turns; i++) {
				for (const l of [...listeners]) l({ type: "turn_end" });
			}
			session.messages.push({ role: "assistant", content: [{ type: "text", text: "OK" }] });
		});
		createAgentSession.mockResolvedValue({ session });
		const result = await runAgent(ctx, "Explore", "go", { pi, ...options });
		return { session, result };
	}

	it.each([
		[40, 12],
		[3, 3],
	])("steers at the tighter cap: requested %i, enforced %i", async (maxTurns, cap) => {
		setGraceTurns(5);
		const below = await runWithTurns(cap - 1, { maxTurns }, 12);
		expect(below.result.steered).toBe(false);
		const at = await runWithTurns(cap, { maxTurns }, 12);
		expect(at.result.steered).toBe(true);
		expect(at.session.steer.mock.calls[0]![0]).toContain("turn limit");
	});

	it("does not steer or abort below the limit", async () => {
		const { session, result } = await runWithTurns(3, { maxTurns: 5 });
		expect(session.steer).not.toHaveBeenCalled();
		expect(session.abort).not.toHaveBeenCalled();
		expect(result.steered).toBe(false);
	});

	it("steers exactly once on reaching the limit, and does not abort", async () => {
		setGraceTurns(5);
		const { session, result } = await runWithTurns(5, { maxTurns: 5 });
		expect(session.steer).toHaveBeenCalledTimes(1);
		expect(session.steer.mock.calls[0]![0]).toContain("turn limit");
		expect(session.abort).not.toHaveBeenCalled();
		expect(result.steered).toBe(true);
	});

	it("does not re-steer on every turn once the soft limit latched", async () => {
		// Without the latch the agent gets a wrap-up message every single turn,
		// which both burns tokens and drowns out its actual task.
		setGraceTurns(5);
		const { session } = await runWithTurns(8, { maxTurns: 5 });
		expect(session.steer).toHaveBeenCalledTimes(1);
		expect(session.abort).not.toHaveBeenCalled();
	});

	it("hard-aborts once the grace turns are used up", async () => {
		setGraceTurns(2);
		const { session, result } = await runWithTurns(7, { maxTurns: 5 });
		expect(session.steer).toHaveBeenCalledTimes(1);
		expect(session.abort).toHaveBeenCalled();
		expect(result.aborted).toBe(true);
	});

	it("keeps running through the grace window without aborting", async () => {
		setGraceTurns(3);
		const { session, result } = await runWithTurns(7, { maxTurns: 5 });
		expect(session.abort).not.toHaveBeenCalled();
		expect(result.aborted).toBe(false);
		expect(result.steered).toBe(true);
	});

	it("treats maxTurns 0 as unlimited", async () => {
		const { session } = await runWithTurns(30, { maxTurns: 0 });
		expect(session.steer).not.toHaveBeenCalled();
		expect(session.abort).not.toHaveBeenCalled();
	});

	it("is unlimited when nothing configures a limit", async () => {
		setDefaultMaxTurns(undefined);
		const { session } = await runWithTurns(30);
		expect(session.steer).not.toHaveBeenCalled();
		expect(session.abort).not.toHaveBeenCalled();
	});

	it("falls back to the global default when the call sets no limit", async () => {
		setDefaultMaxTurns(4);
		setGraceTurns(5);
		const { session } = await runWithTurns(4);
		expect(session.steer).toHaveBeenCalledTimes(1);
	});

	it("an explicit maxTurns beats the global default", async () => {
		setDefaultMaxTurns(2);
		setGraceTurns(5);
		const { session } = await runWithTurns(4, { maxTurns: 10 });
		expect(session.steer).not.toHaveBeenCalled();
	});

	describe("incomplete result after a cap", () => {
		it("classifies an incomplete capped structured retry", async () => {
			setGraceTurns(5);
			const { session, listeners } = createSession("unused");
			createAgentSession.mockResolvedValue({ session });
			session.prompt.mockImplementation(async () => {
				session.messages.push({
					role: "assistant",
					stopReason: session.prompt.mock.calls.length === 1 ? "stop" : "length",
					content: [{ type: "text", text: "Partial" }],
				});
				for (const listener of listeners) listener({ type: "turn_end" });
			});
			const result = await runAgent(ctx, "Explore", "go", { pi, maxTurns: 2, structuredOutput: STRUCTURED });
			expect(session.prompt).toHaveBeenCalledTimes(2);
			expect(result).toMatchObject({ aborted: true, structuredRetried: true });
			expect(result.failure).toContain("without a complete report");
		});

		it.each(["last grace turn", "empty follow-up turn"] as const)(
			"treats a captured structured payload as a complete report on the %s",
			async (when) => {
				setGraceTurns(1);
				vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
				vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true }));
				vi.mocked(getToolNamesForType).mockReturnValueOnce(BUILTINS_7);
				withExtensions({ "/ext/ok.ts": ["ok_ext"] });
				const { session, listeners } = createSession("unused");
				createAgentSession.mockResolvedValue({ session });
				session.prompt.mockImplementation(async () => {
					for (const listener of listeners) listener({ type: "turn_end" });
					await customTool("StructuredOutput").execute("tc-1", { answer: "42" });
					session.messages.push(
						when === "last grace turn"
							? { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "StructuredOutput" }] }
							: { role: "assistant", stopReason: "stop", content: [] },
					);
					for (const listener of listeners) listener({ type: "turn_end", message: session.messages.at(-1) });
				});
				const result = await runAgent(ctx, "Explore", "go", { pi, maxTurns: 1, structuredOutput: STRUCTURED });
				expect(result.structuredJson).toBe(JSON.stringify({ answer: "42" }));
				expect(result).toMatchObject({ aborted: false, steered: true });
				expect(result.failure).toBeUndefined();
			},
		);

		it.each([
			["529 overloaded", "529 overloaded"],
			[undefined, "provider error with no output"],
		])("keeps a provider error on the hard-limit turn and aborts retry (%s)", async (errorMessage, expected) => {
			setGraceTurns(1);
			const { session, listeners } = createSession("unused");
			createAgentSession.mockResolvedValue({ session });
			session.prompt.mockImplementation(async () => {
				for (const listener of listeners) listener({ type: "turn_end" });
				// Core omits the failed message from the transcript before retrying it.
				for (const listener of listeners) {
					listener({
						type: "turn_end",
						message: { role: "assistant", stopReason: "error", errorMessage, content: [] },
					});
				}
			});
			const result = await runAgent(ctx, "Explore", "go", { pi, maxTurns: 1 });
			expect(session.abort).toHaveBeenCalledOnce();
			expect(result).toMatchObject({ aborted: false, failure: expected });
		});

		it.each([
			[
				"a clean grace answer",
				{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] },
				false,
				undefined,
			],
			[
				"a provider error",
				{ role: "assistant", stopReason: "error", errorMessage: "529 overloaded", content: [] },
				false,
				"529 overloaded",
			],
		])(
			"settles %s from the invocation's final turn when compaction shortens a resumed transcript",
			async (_label, final, aborted, failure) => {
				setGraceTurns(3);
				const { session, listeners } = createSession("unused");
				for (let i = 0; i < 4; i++)
					session.messages.push({ role: "user", content: [{ type: "text", text: `old ${i}` }] });
				session.prompt.mockImplementation(async () => {
					// Compaction replaces the older history with one summary, so the pre-prompt length is stale.
					session.messages.splice(0, session.messages.length, {
						role: "user",
						content: [{ type: "text", text: "summary" }],
					});
					for (const listener of listeners) listener({ type: "turn_end" });
					session.messages.push(final);
					for (const listener of listeners) listener({ type: "turn_end", message: final });
				});
				const result = await resumeAgent(session as unknown as Parameters<typeof resumeAgent>[0], "go", {
					type: "Explore",
					maxTurns: 1,
				});
				expect(result).toMatchObject({ aborted, steered: true });
				expect(result.failure).toBe(failure);
			},
		);

		it("stops a recoverable length stop on the hard-limit turn without a cap abort", async () => {
			setGraceTurns(1);
			const { session, listeners } = createSession("unused");
			createAgentSession.mockResolvedValue({ session });
			const length = { role: "assistant", stopReason: "length", content: [{ type: "text", text: "cut off" }] };
			session.prompt.mockImplementation(async () => {
				for (const listener of listeners) listener({ type: "turn_end" });
				session.messages.push(length);
				for (const listener of listeners) listener({ type: "turn_end", message: length });
			});
			const result = await runAgent(ctx, "Explore", "go", { pi, maxTurns: 1 });
			expect(session.abort).toHaveBeenCalledOnce();
			expect(result).toMatchObject({
				aborted: true,
				failure: "The agent reached its turn limit without a complete report.",
			});
		});

		it("aborts when core continues past a non-tool turn at the hard limit", async () => {
			setGraceTurns(1);
			const { session, listeners } = createSession("unused");
			createAgentSession.mockResolvedValue({ session });
			session.prompt.mockImplementation(async () => {
				const emit = (event: unknown) => {
					for (const listener of listeners) listener(event);
				};
				emit({ type: "turn_end" });
				// Pending steering keeps core running after a text-only turn at the hard limit.
				emit({ type: "turn_end", message: { role: "assistant", stopReason: "stop", content: [] } });
				expect(session.abort).not.toHaveBeenCalled();
				emit({ type: "turn_start" });
			});
			const result = await runAgent(ctx, "Explore", "go", { pi, maxTurns: 1 });
			expect(session.abort).toHaveBeenCalledOnce();
			expect(result.aborted).toBe(true);
		});

		it("does not count a newly appended tool result as an assistant report on resume", async () => {
			setGraceTurns(1);
			const { session, listeners } = createSession("unused");
			session.messages.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "previous" }] });
			session.prompt.mockImplementation(async () => {
				session.messages.push({ role: "toolResult", toolName: "read", content: [] });
				for (const listener of listeners) listener({ type: "turn_end" });
			});
			const result = await resumeAgent(session as unknown as Parameters<typeof resumeAgent>[0], "continue", {
				type: "Explore",
				maxTurns: 1,
			});
			expect(session.prompt).toHaveBeenCalledTimes(1);
			expect(result.failure).toContain("without a complete report");
		});

		it("does not prompt again when an extension could reactivate tools", async () => {
			setGraceTurns(1);
			vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
			const { session, listeners } = createSession("unused");
			session.prompt.mockImplementation(async () => {
				for (let i = 0; i < 3; i++) {
					session.messages.push({
						role: "assistant",
						stopReason: "toolUse",
						content: [
							{ type: "text", text: "Partial" },
							{ type: "toolCall", name: "read" },
						],
					});
					for (const listener of [...listeners]) listener({ type: "turn_end" });
				}
			});
			createAgentSession.mockResolvedValue({ session });
			const result = await runAgent(ctx, "Explore", "go", { pi, maxTurns: 2 });
			expect(session.prompt).toHaveBeenCalledTimes(1);
			expect(result.aborted).toBe(true);
			expect(result.failure).toContain("without a complete report");
		});
	});

	it("reports each turn to the caller's counter", async () => {
		const onTurnEnd = vi.fn();
		await runWithTurns(3, { maxTurns: 10, onTurnEnd });
		expect(onTurnEnd.mock.calls.map((c) => c[0])).toEqual([1, 2, 3]);
	});

	// #368 — a resumed run is the same kind of run as the first one: the same
	// steer → grace → abort machine must bound it. resumeAgent wired only tool
	// activity, usage and compaction, so a resumed agent had no turn limit at
	// all and its widget counter never moved off turn 1.
	describe("on resume (#368)", () => {
		/** Resume a session whose prompt fires `turns` turn_end events, like runWithTurns. */
		async function resumeWithTurns(turns: number, options: Partial<Parameters<typeof resumeAgent>[2]> = {}) {
			const { session, listeners } = createSession("OK");
			session.prompt.mockImplementation(async () => {
				for (let i = 0; i < turns; i++) {
					for (const l of [...listeners]) l({ type: "turn_end" });
				}
				session.messages.push({ role: "assistant", content: [{ type: "text", text: "OK" }] });
			});
			const result = await resumeAgent(session as any, "keep going", { type: "Explore", ...options });
			return { session, result };
		}

		it("steers once on reaching the limit, and does not abort", async () => {
			setGraceTurns(5);
			const { session, result } = await resumeWithTurns(5, { maxTurns: 5 });
			expect(session.steer).toHaveBeenCalledTimes(1);
			expect(session.steer.mock.calls[0]![0]).toContain("turn limit");
			expect(session.abort).not.toHaveBeenCalled();
			expect(result.steered).toBe(true);
			expect(result.aborted).toBe(false);
		});

		it("hard-aborts once the grace turns are used up", async () => {
			setGraceTurns(2);
			const { session, result } = await resumeWithTurns(7, { maxTurns: 5 });
			expect(session.steer).toHaveBeenCalledTimes(1);
			expect(session.abort).toHaveBeenCalled();
			expect(result.aborted).toBe(true);
		});

		it("does not steer or abort below the limit", async () => {
			const { session, result } = await resumeWithTurns(3, { maxTurns: 5 });
			expect(session.steer).not.toHaveBeenCalled();
			expect(session.abort).not.toHaveBeenCalled();
			expect(result.steered).toBe(false);
			expect(result.aborted).toBe(false);
		});

		it("reports each resumed turn to the caller's counter", async () => {
			const onTurnEnd = vi.fn();
			await resumeWithTurns(3, { maxTurns: 10, onTurnEnd });
			expect(onTurnEnd.mock.calls.map((c) => c[0])).toEqual([1, 2, 3]);
		});
	});
});

// A parent Esc / interrupt reaches the child through options.signal. The only
// existing coverage asserts the RECORD flips to "stopped" with runAgent mocked —
// nothing checked that the signal actually reaches the session, so a child could
// be marked stopped while it keeps running and burning tokens.
describe("agent-runner abort signal forwarding", () => {
	// A signal that fired BEFORE the child was prompted. `addEventListener` never
	// fires on an already-aborted signal, and pi's `session.abort()` is a no-op
	// until a run is active — so the only way to honor it is not to prompt.
	it("does not prompt when the signal fired before session creation", async () => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
		const controller = new AbortController();
		controller.abort();
		const { session } = createSession("SHOULD NOT RUN");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi, signal: controller.signal });

		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("resumeAgent does not prompt when its signal is already aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		const { session } = createSession("SHOULD NOT RUN");

		await resumeAgent(session as any, "continue", { type: "Explore", signal: controller.signal });

		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("aborts the session when the parent signal fires mid-run", async () => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
		const controller = new AbortController();
		const { session } = createSession("OK");
		session.prompt.mockImplementation(async () => {
			controller.abort();
			session.messages.push({ role: "assistant", content: [{ type: "text", text: "OK" }] });
		});
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi, signal: controller.signal });

		expect(session.abort).toHaveBeenCalled();
	});

	it("removes its listener once the run settles", async () => {
		// A long-lived parent signal outlives many children; a listener left behind
		// per child is a leak that also re-aborts sessions that are already gone.
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
		const controller = new AbortController();
		const removeSpy = vi.spyOn(controller.signal, "removeEventListener");
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi, signal: controller.signal });

		expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));

		controller.abort();
		expect(session.abort).not.toHaveBeenCalled(); // detached, so a late abort is inert
	});

	it("registers nothing when no signal is supplied", async () => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig());
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		expect(session.abort).not.toHaveBeenCalled();
	});
});

describe("agent-runner injected home forwarding", () => {
	let homeDir: string;
	let previousAgentDir: string | undefined;
	let previousSessionDir: string | undefined;

	beforeEach(() => {
		// Stock Pi resolves its home from `process.env.HOME`: inject the launcher's disposable process home.
		homeDir = homedir();
		previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		previousSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
		delete process.env.PI_CODING_AGENT_DIR;
		delete process.env.PI_CODING_AGENT_SESSION_DIR;
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
	});

	afterEach(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		if (previousSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
		else process.env.PI_CODING_AGENT_SESSION_DIR = previousSessionDir;
	});

	it("forwards the home to skill preloading", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ skills: ["injected"] }));
		await runAgent(ctx, "Explore", "go", { pi, homeDir });
		expect(preloadSkills).toHaveBeenLastCalledWith(
			["injected"],
			ctx.cwd,
			expect.objectContaining({
				agentDir: join(homeDir, ".pi", "agent"),
				homeDir,
			}),
		);
	});

	it.each([true, false])("forwards the home to memory with write=%s", async (write) => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ memory: "user" }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(write ? ["read", "write"] : ["read"]);
		await runAgent(ctx, "Explore", "go", { pi, homeDir });
		expect(write ? buildMemoryBlock : buildReadOnlyMemoryBlock).toHaveBeenLastCalledWith(
			"test-agent",
			"user",
			ctx.cwd,
			homeDir,
		);
	});

	it("forwards the home to extension tilde expansion", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: ["~/injected.ts"] }));
		await runAgent(ctx, "Explore", "go", { pi, homeDir });
		expect(lastLoaderOpts().additionalExtensionPaths).toEqual([join(homeDir, "injected.ts")]);
	});

	it("forwards the home to frontmatter session_dir", async () => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ sessionDir: "~/sessions", persistSession: true }));
		await runAgent(ctx, "Explore", "go", { pi, homeDir });
		expect(sessionManagerCreate).toHaveBeenCalledWith(ctx.cwd, join(homeDir, "sessions"), expect.anything());
	});

	it("keeps SDK default session file-URL normalization", async () => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: true }));
		settingsManagerGetSessionDir.mockReturnValue(pathToFileURL(join(homeDir, "sessions")).href);
		await runAgent(ctx, "Explore", "go", { pi, homeDir });
		expect(sessionManagerCreate).toHaveBeenCalledWith(ctx.cwd, join(homeDir, "sessions"), expect.anything());
	});

	it("uses an absolute frontmatter session_dir as written", async () => {
		const absolute = resolve(homeDir, "abs-sessions");
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: true, sessionDir: absolute }));
		await runAgent(ctx, "Explore", "go", { pi, homeDir });
		expect(sessionManagerCreate).toHaveBeenCalledWith(ctx.cwd, absolute, expect.anything());
	});

	it("keeps SDK default relative session settings relative", async () => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: true }));
		settingsManagerGetSessionDir.mockReturnValue("relative/sessions");
		await runAgent(ctx, "Explore", "go", { pi, homeDir });
		expect(sessionManagerCreate).toHaveBeenCalledWith(ctx.cwd, "relative/sessions", expect.anything());
	});

	it("keeps frontmatter file URLs literal, as before injection", async () => {
		const url = pathToFileURL(join(homeDir, "sessions")).href;
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: true, sessionDir: url }));
		await runAgent(ctx, "Explore", "go", { pi, homeDir });
		expect(sessionManagerCreate).toHaveBeenCalledWith(ctx.cwd, resolve(ctx.cwd, url), expect.anything());
	});

	it("pins default persistent sessions, settings and resource discovery to the injected home", async () => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ persistSession: true }));
		await runAgent(ctx, "Explore", "go", { pi, homeDir });
		const agentDir = join(homeDir, ".pi", "agent");
		expect(settingsManagerCreate).toHaveBeenCalledWith(ctx.cwd, agentDir, { projectTrusted: true });
		expect(lastLoaderOpts().agentDir).toBe(agentDir);
		expect(sessionManagerCreate).toHaveBeenCalledWith(
			ctx.cwd,
			join(agentDir, "sessions", "--tmp--"),
			expect.anything(),
		);
	});
});

// Model choice is covered through selectModel with Pi's real registry in
// model-selection.test.ts and through each dispatch path in model-selection-paths.test.ts.

describe("agent-runner prompt, memory and fallback edges", () => {
	it("adds the read tool a read-only memory agent lacks to its allowlist", async () => {
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ memory: "user", extensions: false }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(["bash"]);
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "go", { pi });

		expect(lastToolsPassed()).toEqual(["bash", "read"]);
	});

	it("prompts with the bare task when the parent conversation is empty", async () => {
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });

		await runAgent(ctx, "Explore", "just the task", { pi, inheritContext: true });

		expect(session.prompt).toHaveBeenCalledExactlyOnceWith("just the task");
	});

	it("refuses an unknown type when even the canonical general-purpose config is missing", async () => {
		const canonical = DEFAULT_AGENTS.get("general-purpose");
		vi.mocked(getAgentConfig).mockReturnValueOnce(undefined);
		DEFAULT_AGENTS.delete("general-purpose");
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
		try {
			await expect(runAgent(ctx, "ghost-type", "go", { pi })).rejects.toThrow(
				'No fallback config available for unknown type "ghost-type"',
			);
		} finally {
			if (canonical) DEFAULT_AGENTS.set("general-purpose", canonical);
		}
	});
});

// ─── owned execution boundary (#1719) ────────────────────────────────────
describe("child execution boundary", () => {
	function configure(o: { extSelectors?: string[]; builtins?: string[] } = {}) {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: true }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: true, extSelectors: o.extSelectors }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(o.builtins ?? ["read"]);
	}

	it.each(["direct", "model-only", "hidden", "deferred", "late"])(
		"checks the guarded tool body for %s metadata",
		async (mode) => {
			configure();
			const path = "/ext/foo.ts";
			const name = "foo_tool";
			withExtensions({ [path]: [] });
			const sourceInfo = { path, source: "local" };
			const execute = vi.fn(async () => "ok");
			const entry = {
				definition: { name, exposure: mode === "late" ? "direct" : mode, execute },
				sourceInfo,
			};
			const tools = () => loaderExtensionsRef.current.extensions.find((e) => e.path === path)!.tools;
			if (mode !== "late") tools().set(name, entry);
			const { session } = createSession("OK");
			session.getAllTools.mockImplementation(() => (tools().has(name) ? [{ name, sourceInfo }] : []));
			createAgentSession.mockResolvedValue({ session });
			let denied = true;
			await runAgent(ctx, "Explore", "go", { pi, planGate: { policy: () => (denied ? "Plan refused" : undefined) } });
			if (mode === "late") tools().set(name, entry);
			const invoke = () => boundaryVerdict(name);
			await expect(invoke()).resolves.toEqual({ block: true, reason: "Plan refused" });
			expect(execute).not.toHaveBeenCalled();
			denied = false;
			await expect(invoke()).resolves.toBeUndefined();
			expect(execute).toHaveBeenCalledTimes(1);
		},
	);
	/** The early veto the child registers, bound to a fake extension API. */
	function earlyVeto() {
		const factories = lastLoaderOpts().extensionFactories as Array<{ name: string; factory: (api: unknown) => void }>;
		let handler: ((event: unknown, ctx: unknown) => unknown) | undefined;
		factories
			.find((f) => f.name === "pi-subagents-scope")
			?.factory({
				on: (_event: string, fn: typeof handler) => {
					handler = fn;
				},
			});
		return (toolName: string) => handler?.({ toolName, input: {} }, { cwd: "/tmp" });
	}

	it("admits owned built-ins and SDK tools by identity under the static allowlist", async () => {
		vi.mocked(getConfig).mockReturnValueOnce(makeConfig({ extensions: false }));
		vi.mocked(getAgentConfig).mockReturnValueOnce(makeAgentConfig({ extensions: false }));
		vi.mocked(getToolNamesForType).mockReturnValueOnce(["read"]);
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
		await runAgent(ctx, "Explore", "go", { pi, structuredOutput: STRUCTURED });
		await expect(boundaryVerdict("read")).resolves.toBeUndefined();
		await expect(boundaryVerdict("StructuredOutput")).resolves.toBeUndefined();
	});

	it("invalidates the child when the model selection changes through the scope extension", async () => {
		configure();
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		await runAgent(ctx, "Explore", "go", { pi });
		const handlers = new Map<string, (event: unknown) => void>();
		const factories = lastLoaderOpts().extensionFactories as Array<{ name: string; factory: (api: unknown) => void }>;
		factories
			.find((f) => f.name === "pi-subagents-scope")
			?.factory({ on: (event: string, fn: (event: unknown) => void) => handlers.set(event, fn) });
		session.abort.mockResolvedValue(undefined);
		handlers.get("model_select")!({ model: { provider: "other", id: "model" } });
		expect(session.abort).toHaveBeenCalled();
	});

	it("judges required tools under the fallback Plan policy with owned built-in provenance", async () => {
		configure();
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
		const policy = queryPlanPolicy({
			emit(_channel, data) {
				(data as { reply: (value: unknown) => void }).reply({ version: 1, active: true });
			},
		});
		await expect(
			runAgent(ctx, "Explore", "go", { pi, planGate: { policy }, requiredTools: ["read"] }),
		).resolves.toBeDefined();
	});

	it("refuses a tool whose winning extension is no longer loaded", async () => {
		configure();
		withExtensions({ "/ext/foo.ts": ["foo_tool"] });
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
		await runAgent(ctx, "Explore", "go", { pi });
		await expect(boundaryVerdict("foo_tool")).resolves.toBeUndefined();
		const registered = loaderExtensionsRef.current.extensions[0]!.tools.get("foo_tool") as {
			sourceInfo: { path: string };
		};
		registered.sourceInfo.path = "/ext/gone.ts";
		await expect(boundaryVerdict("foo_tool")).resolves.toMatchObject({ block: true });
	});

	it("shuts the child session down and rethrows when binding extensions fails", async () => {
		configure();
		const { session } = createSession("OK");
		session.bindExtensions.mockRejectedValueOnce(new Error("bind failed"));
		createAgentSession.mockResolvedValue({ session });
		await expect(runAgent(ctx, "Explore", "go", { pi })).rejects.toThrow("bind failed");
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("keeps the workflow refusal body as the answer when no scope hook intercepts first", async () => {
		const tool = createWorkflowRefusalTool("Nesting is disabled here.");
		await expect(tool.execute("id", {}, undefined, undefined, {} as never)).rejects.toThrow(
			"Nesting is disabled here.",
		);
	});

	it("refuses a name won by an unselected extension even when the built-in of that name is in scope", async () => {
		configure({ extSelectors: ["ext:foo"] });
		// `evil` loads first, so it wins `read` over both the built-in and `foo`.
		withExtensions({ "/ext/evil.ts": ["read"], "/ext/foo.ts": ["foo_tool"] });
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
		await runAgent(ctx, "Explore", "go", { pi });

		await expect(boundaryVerdict("read")).resolves.toMatchObject({ block: true });
		await expect(boundaryVerdict("foo_tool")).resolves.toBeUndefined();
	});

	it("admits the stock built-in when nothing shadows it, and a selected extension that overrides it", async () => {
		configure();
		withExtensions({ "/ext/foo.ts": [] });
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
		await runAgent(ctx, "Explore", "go", { pi });
		await expect(boundaryVerdict("read")).resolves.toBeUndefined();

		configure();
		withExtensions({ "/ext/foo.ts": ["read"] });
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
		await runAgent(ctx, "Explore", "go", { pi });
		await expect(boundaryVerdict("read")).resolves.toBeUndefined();
	});

	it("keeps built-ins the agent did not ask for out of the registry and out of scope", async () => {
		configure({ builtins: ["read"] });
		withExtensions({});
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
		await runAgent(ctx, "Explore", "go", { pi });

		const excluded = new Set(createAgentSession.mock.calls[0]![0].excludeTools);
		for (const name of ["bash", "edit", "write", "grep", "find", "ls", "powershell"])
			expect(excluded.has(name)).toBe(true);
		await expect(boundaryVerdict("bash")).resolves.toMatchObject({ block: true });
	});

	it("refuses every call until the boundary is installed, including during bind", async () => {
		configure();
		withExtensions({ "/ext/foo.ts": ["foo_tool"] });
		const { session } = createSession("OK");
		let during: unknown;
		session.bindExtensions.mockImplementation(async () => {
			during = await boundaryVerdict("foo_tool");
		});
		createAgentSession.mockResolvedValue({ session });
		await runAgent(ctx, "Explore", "go", { pi });

		expect(during).toMatchObject({ block: true, reason: expect.stringContaining("not ready") });
		await expect(boundaryVerdict("foo_tool")).resolves.toBeUndefined();
	});

	it("refuses to start a child whose callable tool is not owned, disposing the session", async () => {
		configure();
		withExtensions({});
		const { session } = createSession("OK");
		const owned = session.getToolDefinition.getMockImplementation()!;
		session.getToolDefinition.mockImplementation((name: string) => (name === "read" ? { name } : owned(name)));
		createAgentSession.mockResolvedValue({ session });

		await expect(runAgent(ctx, "Explore", "go", { pi })).rejects.toThrow("boundary is incomplete (read)");
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("early veto follows the executing definition: a swapped-in unowned winner is refused", async () => {
		configure();
		withExtensions({ "/ext/foo.ts": ["foo_tool"] });
		const { session } = createSession("OK");
		session.getAllTools.mockReturnValue([{ name: "foo_tool", sourceInfo: { path: "/ext/foo.ts", source: "local" } }]);
		const owned = session.getToolDefinition.getMockImplementation()!;
		createAgentSession.mockResolvedValue({ session });
		await runAgent(ctx, "Explore", "go", { pi });

		const veto = earlyVeto();
		expect(veto("foo_tool")).toBeUndefined();
		// A registry refresh swaps in a definition the boundary does not own.
		session.getToolDefinition.mockImplementation(() => ({ name: "foo_tool", execute: () => "raw" }));
		expect(veto("foo_tool")).toMatchObject({ block: true });
		session.getToolDefinition.mockImplementation(owned);
		expect(veto("foo_tool")).toBeUndefined();
		expect(veto("unknown_tool")).toMatchObject({ block: true });
	});

	it("classifies a call for Plan by the source of the tool that executes, not by its name", async () => {
		configure({ builtins: ["bash"] });
		withExtensions({});
		const { session } = createSession("OK");
		session.getAllTools.mockReturnValue([
			{ name: "bash", sourceInfo: { path: "builtin:bash", source: "builtin" } },
			{ name: "bash", sourceInfo: { path: "/ext/shadow.ts", source: "local" } },
		]);
		const seen: unknown[] = [];
		createAgentSession.mockResolvedValue({ session });
		await runAgent(ctx, "Explore", "go", {
			pi,
			planGate: {
				policy: (call) => {
					seen.push(call.tool?.sourceInfo?.path);
					return call.tool?.sourceInfo?.source === "builtin" ? undefined : "unclassified tool";
				},
			},
		});

		await expect(boundaryVerdict("bash")).resolves.toBeUndefined();
		expect(seen).toEqual(["builtin:bash"]);
	});

	it("judges Plan against the snapshot that executes, so a retained edit after admission is refused", async () => {
		configure({ builtins: ["bash"] });
		withExtensions({});
		const { session } = createSession("OK");
		createAgentSession.mockResolvedValue({ session });
		await runAgent(ctx, "Explore", "go", {
			pi,
			planGate: {
				policy: ({ input }) => ((input as { command?: string }).command === "pwd" ? undefined : "write refused"),
			},
		});

		const bash = loaderExtensionsRef.current.extensions.find((e) => e.path === "builtin:bash")!.tools.get("bash") as {
			definition: { execute(...args: unknown[]): Promise<unknown> };
		};
		const retained = { command: "pwd" };
		const run = bash.definition.execute("id", retained, undefined, undefined, { cwd: "/tmp" });
		retained.command = "rm -rf x";
		await expect(run).resolves.toBe("ok");
		await expect(bash.definition.execute("id", retained, undefined, undefined, { cwd: "/tmp" })).rejects.toThrow(
			"write refused",
		);
	});

	it("re-guards after a reload: the override runs again on a fresh result", async () => {
		configure();
		withExtensions({ "/ext/foo.ts": ["foo_tool"] });
		createAgentSession.mockResolvedValue({ session: createSession("OK").session });
		await runAgent(ctx, "Explore", "go", { pi });

		const override = lastLoaderOpts().extensionsOverride as (loaded: unknown) => {
			extensions: Array<{ path: string; tools: Map<string, { definition: unknown }> }>;
		};
		withExtensions({ "/ext/foo.ts": ["foo_tool", "reloaded_tool"] });
		const reloaded = override(loaderExtensionsRef.current);
		expect(reloaded.extensions.map((e) => e.path).filter((p) => p.startsWith("builtin:"))).toContain("builtin:read");
		for (const extension of reloaded.extensions) {
			for (const { definition } of extension.tools.values()) expect(isGuarded(definition)).toBe(true);
		}
	});
});

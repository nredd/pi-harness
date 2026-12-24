/**
 * agent-runner.ts — Core execution engine: creates sessions, runs agents, collects results.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, LoadExtensionsResult } from "@earendil-works/pi-coding-agent";
import {
	type AgentSession,
	type AgentSessionEvent,
	createAgentSession,
	createAgentSessionServices,
	createBashToolDefinition,
	createCodemodeExtension,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createMcpExtension,
	createPowerShellToolDefinition,
	createReadToolDefinition,
	createToolSearchExtension,
	createWriteToolDefinition,
	defineTool,
	type ExtensionAPI,
	type InlineExtension,
	type ResourceLoader,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { abortable } from "./abortable.ts";
import { LIST_AGENTS } from "./agent-roster.ts";
import { BUILTIN_TOOL_NAMES, getAgentConfig, getConfig, getToolNamesForType } from "./agent-types.ts";
import type { BackgroundWake } from "./background-wake.ts";
import { bindChildResourceLoader, runInChildSessionContext } from "./child-context.ts";
import { childModelFor, childSelection } from "./child-model.ts";
import {
	attachChildMonitors,
	type ChildMonitorState,
	createChildMonitorTracker,
	getChildMonitors,
} from "./child-monitors.ts";
import { shutdownChildSession } from "./child-shutdown.ts";
import { buildParentContext, extractText } from "./context.ts";
import { DEFAULT_AGENTS } from "./default-agents.ts";
import { detectEnv } from "./env.ts";
import {
	applyChildBoundary,
	type BoundaryDecision,
	builtinToolExtensions,
	type ChildCallGate,
	childBoundaryDecision,
	earlyVetoHandler,
	guardDefinition,
	isGuarded,
	isOwnedBuiltin,
	ownedBuiltinProbe,
	ownedByIdentity,
	type ToolIdentity,
	unguardedTools,
} from "./execution-boundary.ts";
import { normalizeHomePath, resolveAgentDir } from "./home-paths.ts";
import { resolveTurnCap } from "./invocation-config.ts";
import { buildMemoryBlock, buildReadOnlyMemoryBlock } from "./memory.ts";
import { withMemoryTools } from "./memory-tools.ts";
import type { ModelCallEvent } from "./model-call.ts";
import type { ModelFallback } from "./model-resolver.ts";
import type { ModelSelection } from "./model-selection.ts";
import { tierThinking } from "./model-tiers.ts";
import {
	createNestedSubagentTools,
	getMaxSubagentDepth,
	hasNestableTypes,
	NESTED_WORKFLOW_ERROR,
	NESTED_WORKFLOW_NO_AGENT_ERROR,
	type NestedAgentManager,
} from "./nested-tools.ts";
import { type PlanGate, type PlanToolPolicy, planGateReason } from "./plan-mode-children.ts";
import { buildAgentPrompt, type ParentPrompt, type PromptExtras } from "./prompts.ts";
import {
	registerSessionPlanScope,
	registerSessionToolScope,
	validateResumeTools,
	validateSessionRequiredTools,
	validateStaticChildTools,
} from "./required-tools.ts";
import { assertHomeHonored, createHomePackageManager } from "./resource-loader.ts";
import { createRosterTools } from "./roster-tools.ts";
import { WRITER_CLAIM_MARKER_TYPE } from "./saved-child-session.ts";
import { preloadSkills } from "./skill-loader.ts";
import { isStaleCtxError } from "./stale-ctx.ts";
import { createStructuredCapture, createStructuredOutputTool, structuredRetryPrompt } from "./structured-output.ts";
import {
	claimCreated,
	claimTranscript,
	openClaimed,
	recordSessionWatermark,
	type TranscriptClaim,
	verifySessionWatermark,
} from "./transcript-claim.ts";
import type { SubagentType, ThinkingLevel } from "./types.ts";
import type { LifetimeUsage } from "./usage.ts";
import type { CompiledSchema } from "./workflow/json-schema.ts";

/**
 * Tool names registered by THIS extension. Single source of truth so the
 * registration sites (index.ts) and the subagent exclusion list below can't
 * drift apart. These are our own tools, not pi built-ins, so they can't be
 * derived from pi — but they only need defining once.
 */
export const SUBAGENT_TOOL_NAMES = {
	AGENT: "Agent",
	WORKFLOW: "SubagentWorkflow",
	GET_RESULT: "get_subagent_result",
	STEER: "steer_subagent",
	STOP: "stop_subagent",
	LIST: LIST_AGENTS,
} as const;

/**
 * Workflow tools, ours and other extensions', that must fail inside a subagent
 * with an explanation. The same names as `FOREIGN_WORKFLOW_TOOL_NAMES`, repeated
 * because that module imports this one.
 */
const BLOCKED_IN_SUBAGENT: ReadonlySet<string> = new Set([SUBAGENT_TOOL_NAMES.WORKFLOW, "Workflow", "workflow"]);

/**
 * Stand-in for our own `SubagentWorkflow` in a child session, where the real
 * tool is excluded. Without it a call never reaches the early veto (core
 * answers "Tool SubagentWorkflow not found" first), so the model gets no reason
 * and retries; a foreign `workflow` tool is loaded in the child and does get
 * one. The scope hook blocks the call with `NESTED_WORKFLOW_ERROR`; the throw
 * covers a session without that hook.
 */
export function createWorkflowRefusalTool(reason: string) {
	return defineTool({
		name: SUBAGENT_TOOL_NAMES.WORKFLOW,
		label: "SubagentWorkflow",
		description: "Not available inside a subagent; calling it explains why.",
		// Open object: whatever arguments the model sends, the refusal is the answer.
		parameters: Type.Object({}),
		execute: async () => {
			throw new Error(reason);
		},
	});
}

/** Names of tools registered by this extension that subagents must NOT inherit. */
const EXCLUDED_TOOL_NAMES: string[] = Object.values(SUBAGENT_TOOL_NAMES);

/**
 * Canonical name of an extension for `extensions: [...]` allowlist matching.
 * Lowercased — extension names match case-insensitively so `extensions: [Mcp]`
 * resolves the same as `[mcp]`. Tool names within `ext:foo/bar` are not affected.
 * Directory extensions (`foo/index.ts`) resolve to the parent directory name;
 * single-file extensions to the basename minus `.ts`/`.js`.
 */
export function extensionCanonicalName(extPath: string): string {
	const base = basename(extPath);
	const name = base === "index.ts" || base === "index.js" ? basename(dirname(extPath)) : base.replace(/\.(ts|js)$/, "");
	return name.toLowerCase();
}

/**
 * The unscoped, lowercased npm short name of the pi package that DECLARES
 * `extPath` as an extension entry — or undefined if the entry doesn't belong to
 * such a package.
 *
 * Climbs from the entry's directory looking for the package that owns it, and
 * stays strictly within that package's tree by stopping at two structural
 * boundaries — no hardcoded depth:
 *   - the FIRST `package.json` found (the package root); the entry's own
 *     manifest always sits at the root, above the entry, below any node_modules.
 *   - a `node_modules` directory: a package never spans one (it's where OTHER
 *     packages live), so reaching it means we've climbed out of the package —
 *     stop before reading a consumer's or parent package's manifest.
 * The name is then taken only when that root's `pi.extensions` manifest actually
 * lists this entry, either as the file itself or as a directory pi resolves to
 * this `index.ts`/`index.js` (pi-web-access declares `./dist`). That "declares this entry" check is deliberate: our own test
 * fixtures live under this repo, whose root manifest declares `./src/index.ts`
 * as `@tintinweb/pi-subagents`, so a looser rule would misattribute every
 * co-located file to `pi-subagents`.
 */
function extensionPackageName(extPath: string): string | undefined {
	const entry = resolve(extPath);
	const indexDir = /^index\.(ts|js)$/.test(basename(entry)) ? dirname(entry) : undefined;
	let dir = dirname(extPath);
	for (;;) {
		// Climbing into node_modules means we've left the owning package's tree.
		if (basename(dir) === "node_modules") return undefined;
		let pkg: { name?: unknown; pi?: { extensions?: unknown } };
		try {
			pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8"));
		} catch {
			const parent = dirname(dir);
			if (parent === dir) return undefined; // walked to the filesystem root
			dir = parent;
			continue;
		}
		// First package.json wins — it's the package root; decide here.
		const entries = pkg.pi?.extensions;
		if (
			typeof pkg.name === "string" &&
			Array.isArray(entries) &&
			entries.some((e) => {
				if (typeof e !== "string") return false;
				const declared = resolve(dir, e);
				return declared === entry || declared === indexDir;
			})
		) {
			const short = pkg.name.startsWith("@") ? pkg.name.slice(pkg.name.indexOf("/") + 1) : pkg.name;
			return short.toLowerCase();
		}
		return undefined;
	}
}

/**
 * All names an extension answers to for allowlist matching (lowercased): its
 * path-derived {@link extensionCanonicalName} plus, when a pi package manifest
 * declares this entry, that package's unscoped short name (`@scope/foo` → `foo`).
 * #143: an extension installed via `pi.extensions: ["./src/index.ts"]` would
 * otherwise only ever match as `src` (the source directory), never by its
 * package name. The path-derived name is preserved, so it keeps matching too.
 */
export function extensionCanonicalNames(extPath: string): string[] {
	const canonical = extensionCanonicalName(extPath);
	if (canonical.startsWith("builtin:")) return [canonical];
	const pkg = extensionPackageName(extPath);
	return pkg && pkg !== canonical ? [canonical, pkg] : [canonical];
}

/** Select enabled extension paths before their factories run; explicit exclusions always win. */
export function selectChildExtensionPaths(
	resources: ReadonlyArray<{ path: string; enabled: boolean }>,
	keepNames: ReadonlySet<string>,
	excludeNames: ReadonlySet<string>,
	loadAll: boolean,
): string[] {
	return resources
		.filter(({ path, enabled }) => {
			if (!enabled) return false;
			const names = extensionCanonicalNames(path);
			return !names.some((name) => excludeNames.has(name)) && (loadAll || names.some((name) => keepNames.has(name)));
		})
		.map(({ path }) => path);
}

/**
 * Classify `extensions: string[]` frontmatter entries for the loader-level filter.
 *
 * An entry is a PATH iff it contains a path separator or starts with `~`; otherwise
 * it is a NAME. `"*"` sets the wildcard flag (keep all default-discovered extensions).
 *
 * Keep explicit paths distinct from names. Many packages have the same
 * src/index.ts basename and a package directory can resolve to several files.
 */
export function parseExtensionsSpec(
	entries: string[],
	cwd: string,
	homeDir = homedir(),
): { names: Set<string>; paths: string[]; wildcard: boolean } {
	const names = new Set<string>();
	const paths: string[] = [];
	let wildcard = false;
	for (const entry of entries) {
		if (!entry) continue;
		if (entry === "*") {
			wildcard = true;
			continue;
		}
		const isPathEntry = entry.includes("/") || entry.includes("\\") || entry.startsWith("~");
		if (!isPathEntry) {
			names.add(entry.toLowerCase());
			continue;
		}
		// This frontmatter caller historically expands both slash forms on every
		// platform, without interpreting file URLs or Windows shell drive forms.
		let p = entry;
		if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) p = homeDir + p.slice(1);
		paths.push(isAbsolute(p) ? p : resolve(cwd, p));
	}
	return { names, paths, wildcard };
}

/**
 * Parse raw `ext:` selector strings (from the `tools:` CSV) into the set of
 * extension names to keep loaded and a per-extension tool-narrowing map.
 *
 * `ext:foo` → `extNames` has `foo`, no narrowing entry (all of foo's tools).
 * `ext:foo/bar` → `extNames` has `foo`, `narrowing.foo` has `bar` (only `bar`).
 * A name lands in `narrowing` only when a `/tool` form is seen, so a bare
 * `ext:foo` alongside `ext:foo/bar` leaves narrowing in effect (narrowing wins).
 * The split is on the first `/`; extension canonical names never contain `/`.
 */
export function parseExtSelectors(entries: string[]): {
	extNames: Set<string>;
	narrowing: Map<string, Set<string>>;
} {
	const extNames = new Set<string>();
	const narrowing = new Map<string, Set<string>>();
	for (const raw of entries) {
		if (!raw) continue;
		const body = raw.slice("ext:".length);
		const slash = body.indexOf("/");
		// Extension name matches case-insensitively (matches the loader-side canonical
		// name). Tool names are case-preserved — they're matched against pi-mono's
		// registered identifiers, which are case-sensitive.
		const name = (slash === -1 ? body : body.slice(0, slash)).trim().toLowerCase();
		if (!name) continue;
		extNames.add(name);
		if (slash === -1) continue;
		const tool = body.slice(slash + 1).trim();
		if (!tool) continue;
		let set = narrowing.get(name);
		if (!set) {
			set = new Set();
			narrowing.set(name, set);
		}
		set.add(tool);
	}
	return { extNames, narrowing };
}

/**
 * Keep a subagent's tool scope correct as extensions register tools over time.
 *
 * Extensions may call `registerTool` long after load — pi-mcp from `session_start`,
 * context-mode from `before_agent_start` — so scope has to be re-derived rather than
 * snapshotted. `registerTool` writes into the very `extension.tools` maps this reads,
 * so `inScope()` sees late arrivals on the next call.
 *
 * Two enforcement points, because neither covers the whole picture:
 *
 *   - `turn_end` re-narrows the ACTIVE set. pi emits `turn_end` immediately before
 *     `prepareNextTurn` re-snapshots `agent.state.tools`, and session listeners run
 *     synchronously, so the narrow lands in time for turns 2..N.
 *   - The owned boundary blocks out-of-scope calls. Turn 1 cannot be narrowed at all:
 *     `before_agent_start` fires INSIDE `prompt()` and may widen the tool set, but
 *     `createContextSnapshot()` freezes that turn's tools immediately after — there
 *     is no hook in between. A call-time check is the only correct guard there.
 *
 * Both are installed on the session and deliberately NOT unsubscribed: they must
 * outlive the `runAgent` call so resumed/steered turns stay scoped. pi's `dispose()`
 * clears `_eventListeners`, so they die with the session rather than leaking.
 *
 * Only meaningful when extensions are loaded — under `noExtensions`/`isolated` the
 * static `allowedToolNames` allowlist already gates the registry itself.
 */
export function installExtensionToolScope(
	session: AgentSession,
	ctx: {
		loader: ResourceLoader;
		toolNames: string[];
		disallowedSet: Set<string> | undefined;
		extNames: Set<string>;
		narrowing: Map<string, Set<string>>;
		/**
		 * Injected `customTools` to keep active regardless of the built-in list.
		 *
		 * Two kinds arrive here and they are blocked for different reasons: opt-in
		 * nested-delegation tools share EXCLUDED_TOOL_NAMES' names, and
		 * StructuredOutput is simply not a built-in, so neither survives a `keep`
		 * seeded from `toolNames`.
		 */
		readmitToolNames: Set<string>;
		/** Receives the scope check the child's execution boundary applies. */
		childCallGate: ChildCallGate;
		/** Why workflow tools are refused. */
		workflowError: string;
	},
): void {
	const { loader, toolNames, disallowedSet, extNames, narrowing, readmitToolNames, childCallGate, workflowError } = ctx;

	// Whether one extension contributes `name`: the `ext:` opt-in flip and `ext:foo/bar` narrowing.
	const extensionAdmits = (extension: { path: string }, name: string): boolean => {
		const canons = extensionCanonicalNames(extension.path);
		if (extNames.size > 0 && !canons.some((c) => extNames.has(c))) return false;
		// First alias that carries a narrowing set — a user won't narrow one
		// extension under two different names, so first-match is correct.
		const narrowed = canons.map((c) => narrowing.get(c)).find(Boolean);
		return !(narrowed && !narrowed.has(name)) && !disallowedSet?.has(name) && !EXCLUDED_TOOL_NAMES.includes(name);
	};
	// Names the agent selects by itself: its built-ins and injected tools.
	const staticNames = (): Set<string> => {
		const keep = new Set(toolNames.filter((t) => !disallowedSet?.has(t)));
		for (const name of EXCLUDED_TOOL_NAMES) keep.delete(name);
		for (const name of readmitToolNames) keep.add(name);
		return keep;
	};

	// The names allowed right now. Mirrors the `ext:` opt-in flip: when any `ext:`
	// selector is present, extension tools become an explicit allowlist — a loaded
	// extension not named by a selector contributes nothing (its handlers still ran),
	// and `ext:foo/bar` narrows `foo` to just `bar`.
	const inScope = (): Set<string> => {
		const keep = staticNames();
		for (const extension of loader.getExtensions().extensions) {
			// Our guarded stock built-ins are covered by `toolNames`, not by extension scope.
			if (isOwnedBuiltin(extension)) continue;
			for (const name of extension.tools.keys()) {
				if (extensionAdmits(extension, name)) keep.add(name);
			}
		}
		return keep;
	};

	// Names this agent selects explicitly: its built-ins, injected tools, and
	// `ext:foo/bar` narrowings. pi activates a named tool even when it is
	// `defaultActive: false`, as `--tools` does.
	const named = new Set([...toolNames, ...readmitToolNames, ...[...narrowing.values()].flatMap((s) => [...s])]);

	// Activate what pi itself would: only tools declared to the model (`direct`/
	// `model-only` exposure), and of those only named ones or ones not opted out
	// with `defaultActive: false`. `codemode`/`deferred` tools (pi's MCP tools by
	// default) stay undeclared until their extension or `tool_search` activates
	// them — so an already-active tool is kept, or turn_end would undo that.
	const renarrow = () => {
		const allowed = inScope();
		const current = session.getActiveToolNames();
		const active = new Set(current);
		const next = session
			.getAllTools()
			.filter(({ name, exposure = "direct" }) => {
				if (!allowed.has(name)) return false;
				if (active.has(name)) return true;
				if (exposure !== "direct" && exposure !== "model-only") return false;
				return named.has(name) || session.getToolDefinition(name)?.defaultActive !== false;
			})
			.map((t) => t.name);
		// setActiveToolsByName unconditionally rebuilds the system prompt, so skip
		// the no-op that steady-state turns would otherwise pay for every turn.
		if (next.length !== current.length || next.some((n, i) => n !== current[i])) {
			session.setActiveToolsByName(next);
		}
	};

	// Activate what registered during session_start (eager MCP servers); pi would
	// otherwise leave only its four default built-ins active at turn 1.
	renarrow();

	session.subscribe((event: AgentSessionEvent) => {
		if (event.type === "turn_end") renarrow();
	});

	childCallGate.workflowError = workflowError;
	childCallGate.admits = admitsByIdentity({ loader, extensionAdmits, staticNames });
	registerSessionToolScope(
		session,
		() =>
			new Set(
				[...inScope()].filter((name) => {
					const identity = childCallGate.identityOf?.(name);
					return identity !== undefined && childCallGate.admits?.(identity);
				}),
			),
	);
}

/**
 * Admit a call by the identity of the tool that would actually run, not by its name: an
 * unselected extension can register first and win a name, or shadow a built-in, and a
 * name check alone would then admit its code. Stock built-ins and SDK tools are admitted
 * by the agent's own static names; an extension's tool only by an extension that is
 * loaded, selected and not narrowed away from it.
 */
function admitsByIdentity(scope: {
	loader: { getExtensions(): { extensions: Array<{ path: string }> } };
	extensionAdmits: (extension: { path: string }, name: string) => boolean;
	staticNames: () => Set<string>;
}): (identity: ToolIdentity) => boolean {
	return (identity) => {
		if (identity.source === "sdk" && identity.sourcePath === `<sdk:${identity.name}>`) {
			return scope.staticNames().has(identity.name);
		}
		const extension = scope.loader.getExtensions().extensions.find((e) => e.path === identity.sourcePath);
		if (extension === undefined) return false;
		return isOwnedBuiltin(extension)
			? scope.staticNames().has(identity.name)
			: !EXCLUDED_TOOL_NAMES.includes(identity.name) && scope.extensionAdmits(extension, identity.name);
	};
}

/** The stock built-ins the child owns and guards; options mirror stock's own session runtime. */
function stockBuiltinDefinitions(cwd: string, settings: SettingsManager): ToolDefinition[] {
	// Stock itself widens these per-tool definitions to `ToolDefinition` the same way.
	return [
		createReadToolDefinition(cwd, { autoResizeImages: settings.getImageAutoResize() }),
		createBashToolDefinition(cwd, {
			commandPrefix: settings.getShellCommandPrefix(),
			shellPath: settings.getShellPath(),
		}),
		createPowerShellToolDefinition(cwd),
		createEditToolDefinition(cwd),
		createWriteToolDefinition(cwd),
		createGrepToolDefinition(cwd),
		createFindToolDefinition(cwd),
		createLsToolDefinition(cwd),
	] as unknown as ToolDefinition[];
}

/**
 * Inline extension that vetoes a refused call before any other extension's `tool_call`
 * handler sees it (direct and `ctx.executeTool()` calls alike), moved first by
 * `applyChildBoundary`. It is not the authority: handlers share one mutable `input`,
 * so the guarded tool bodies re-judge the arguments that actually execute. It also
 * refuses a call whose winning definition is not owned.
 */
const SCOPE_GATE_NAME = "pi-subagents-scope";
const SCOPE_GATE_PATH = `<inline:${SCOPE_GATE_NAME}>`;

const selectionChecks = new WeakMap<AgentSession, () => void>();
async function promptChild(session: AgentSession, prompt: string) {
	const check = selectionChecks.get(session);
	check?.();
	await session.prompt(prompt);
	check?.();
}

function scopeGateExtension(
	decide: BoundaryDecision,
	gate: ChildCallGate,
	selection: ReturnType<typeof childSelection>,
	monitors: ReturnType<typeof createChildMonitorTracker>,
): InlineExtension {
	return {
		name: SCOPE_GATE_NAME,
		hidden: true,
		factory: (ext) => {
			monitors.bind(ext);
			ext.on("model_select", (event) => selection.observe(event.model));
			ext.on(
				"tool_call",
				earlyVetoHandler(decide, (name) => gate.identityOf?.(name)),
			);
		},
	};
}

/** Default max turns. undefined = unlimited (no turn limit). */
let defaultMaxTurns: number | undefined;

/** Normalize max turns. undefined or 0 = unlimited, otherwise minimum 1. */
export function normalizeMaxTurns(n: number | undefined): number | undefined {
	if (n == null || n === 0) return undefined;
	return Math.max(1, n);
}

/** Get the default max turns value. undefined = unlimited. */
export function getDefaultMaxTurns(): number | undefined {
	return defaultMaxTurns;
}
/** Set the default max turns value. undefined or 0 = unlimited, otherwise minimum 1. */
export function setDefaultMaxTurns(n: number | undefined): void {
	defaultMaxTurns = normalizeMaxTurns(n);
}

/** Resolve the cap and project fallback without losing the explicit unlimited sentinel: unlike `resolveEffectiveMaxTurns`, it KEEPS `0` as "unlimited". */
export function resolveRunTurnCap(explicit?: number, definition?: number): number | undefined {
	return resolveTurnCap(explicit, definition) ?? defaultMaxTurns;
}

/** The turn limit the runner and activity tracker use. Unlike `resolveRunTurnCap`, it maps `0` to `undefined` (= unlimited). */
export function resolveEffectiveMaxTurns(explicit?: number, definition?: number): number | undefined {
	return normalizeMaxTurns(resolveRunTurnCap(explicit, definition));
}

/**
 * Project default for `persist_session`, from the `rememberAgents` setting.
 * On by default: a persisted session is what lets `@handle` reopen an agent's
 * conversation after its record has been evicted, which is the whole point of
 * addressing an agent by a name that outlives one run. Per-agent frontmatter
 * still overrides it in both directions.
 */
let rememberAgents = true;

/** Whether subagent sessions are persisted by default. */
export function getRememberAgents(): boolean {
	return rememberAgents;
}
/** Set whether subagent sessions are persisted by default. */
export function setRememberAgents(b: boolean): void {
	rememberAgents = b;
}

/** Additional turns allowed after the soft limit steer message. */
let graceTurns = 5;

/** Get the grace turns value. */
export function getGraceTurns(): number {
	return graceTurns;
}
/** Set the grace turns value (minimum 1). */
export function setGraceTurns(n: number): void {
	graceTurns = Math.max(1, n);
}

/** Info about a tool event in the subagent. */
export interface ToolActivity {
	type: "start" | "end";
	toolName: string;
}

/** Sanitized token and cost totals carried by an assistant message for usage accounting. */
export interface AssistantMessageUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost?: { total?: number };
}

/** Physical model identity, and the thinking level the request ran at, carried by an assistant message. */
export interface AssistantMessageInfo {
	api?: string;
	provider?: string;
	model?: string;
	stopReason?: string;
	errorMessage?: string;
	/** Effective level of that request, after core clamped it to the physical model. Absent on legacy messages. */
	thinkingLevel?: ThinkingLevel;
	/** Assistant message timestamp (epoch ms), when supplied by the host. */
	timestamp?: number;
	/** Token and cost usage reported on the assistant message. */
	usage?: AssistantMessageUsage;
}

export interface RunOptions {
	/** ExtensionAPI instance — used for pi.exec() instead of execSync. */
	pi: ExtensionAPI;
	/** Manager-assigned id; suffixes session name to disambiguate parallel spawns (e.g. `Explore#a1b2c3d4`). */
	agentId?: string;
	model?: Model<any>;
	/** Required admitted spawn outcome. The runner never resolves or admits models. */
	modelSelection: ModelSelection;
	maxTurns?: number;
	signal?: AbortSignal;
	/** Applies only when the agent file leaves `isolated:` unset — frontmatter is authoritative. */
	isolated?: boolean;
	/** Tool names the child must have available; refuses before prompting if any is missing. */
	requiredTools?: string[];
	inheritContext?: boolean;
	thinkingLevel?: ThinkingLevel;
	/**
	 * Reopen this pi session file rather than starting an empty conversation.
	 * `createAgentSession` seeds itself from whatever its SessionManager holds,
	 * so pointing it at an existing file rehydrates that agent's history and the
	 * prompt continues it. Everything else — tools, model, system prompt, turn
	 * caps — is still resolved from the agent type, so the continuation runs
	 * under the type's *current* definition, not the one the original run used.
	 */
	resumeSessionFile?: string;
	/**
	 * Rechecks `resumeSessionFile` under its writer claim, just before the open;
	 * a returned string refuses the run with it. Internal, like `resumeSessionFile`.
	 */
	verifyResumeFile?: () => string | undefined;
	/**
	 * True when another agent spawned this one. Only top-level agents get a
	 * handle, so only they can be reopened by name — which is the whole reason
	 * `rememberAgents` persists a session at all. A nested run's transcript would
	 * be unreachable by anything, so it stays in memory unless its own
	 * frontmatter asks otherwise.
	 */
	nested?: boolean;
	/**
	 * True when a workflow run spawned this agent. Its final text is the value
	 * `agent()` resolves to rather than a report a person reads, and the prompt
	 * says so — but only when `structuredOutput` is unset, since that child
	 * already has a `StructuredOutput` tool to answer through and two competing
	 * "this is how you return your answer" instructions is worse than one.
	 */
	workflow?: boolean;
	/** Override working directory (e.g. for worktree isolation). */
	cwd?: string;
	/** Home directory for tilde expansion and user-scoped storage. Defaults at run time. */
	homeDir?: string;
	/**
	 * Directory the worktree copy was created from. Set only when `cwd` points
	 * into a worktree — the prompt then tells the agent to stay in the copy
	 * instead of following the inherited parent prompt back to the main tree.
	 */
	worktreeBase?: string;
	/**
	 * Where .pi config is discovered (project extensions, skills, pi settings,
	 * agent memory). Default: same as the working directory. The manager sets
	 * this to the parent session's cwd when `SpawnOptions.cwd` points the
	 * working directory elsewhere — the agent works *there* but carries the
	 * parent project's config (the target's `.pi` extensions never execute).
	 *
	 * WARNING for future callers: if you pass `cwd` pointing at a directory the
	 * user didn't open, you almost certainly must pass `configCwd` too —
	 * omitting it makes the target's `.pi` extensions execute in this process.
	 * (Worktree isolation is the one intentional exception: its copy IS the
	 * parent's repo, so config resolving inside it is correct.)
	 */
	configCwd?: string;
	/**
	 * Project-trust decision for `configCwd`, inherited from the spawning session.
	 * Honored only alongside an explicit `configCwd`: a nested spawn after a
	 * custom-cwd spawn runs under a child ctx that deliberately reports its own
	 * (execution) cwd as untrusted, so re-deriving from `ctx` would drop the
	 * config root's trust. Never marks the execution cwd trusted.
	 */
	configProjectTrusted?: boolean;
	/** Called on tool start/end with activity info. */
	onToolActivity?: (activity: ToolActivity) => void;
	/** Called on streaming text deltas from the assistant response. */
	onTextDelta?: (delta: string, fullText: string) => void;
	/** Called for every streaming event of each model call, so a UI can say what an in-flight call is doing. */
	onModelCall?: (event: ModelCallEvent) => void;
	onSessionCreated?: (session: AgentSession) => void;
	/** Direct runner callers can observe the same configured fallback as the shared spawn. */
	onModelFallback?: (fallback: ModelFallback) => void;
	/** Called at the end of each agentic turn with the cumulative count. */
	onTurnEnd?: (turnCount: number) => void;
	/** Called once per assistant message_end, including errors without usage metrics. */
	onAssistantMessage?: (message: AssistantMessageInfo) => void;
	/**
	 * Called once per assistant message_end with that message's usage delta.
	 * Lets callers maintain a lifetime accumulator that survives compaction
	 * (which replaces session.state.messages and resets stats-derived sums).
	 *
	 * `cost` is pi's own `usage.cost.total` for that message — priced from the
	 * model's rates. Unpriced markers distinguish unknown spend from free usage.
	 * We never price anything ourselves; every dollar figure this extension shows
	 * or reports traces back to this field.
	 */
	onAssistantUsage?: (usage: LifetimeUsage, message: AssistantMessageInfo) => void;
	/**
	 * Called when the session successfully compacts. `tokensBefore` is upstream's
	 * pre-compaction context size estimate. Aborted compactions don't fire.
	 */
	onCompaction?: (info: { reason: "manual" | "threshold" | "overflow"; tokensBefore: number }) => void;
	/**
	 * Make this child report through a `StructuredOutput` tool built from this
	 * schema, and put the validated payload on {@link RunResult.structuredJson}.
	 *
	 * Already compiled by the caller, so a schema this runtime cannot validate
	 * fails at the call that wrote it rather than inside the child.
	 */
	structuredOutput?: CompiledSchema;
	/**
	 * The Plan restriction for this child's runs (#437). Installed once on the
	 * session and read per call; the manager sets `policy` per run.
	 */
	planGate?: PlanGate;
	/** The spawning agent's own prompt, when a nested `Agent` call started this child. */
	parentPrompt?: ParentPrompt;
	/**
	 * This agent's own background children (#1490). After every prompt the run waits on
	 * it and prompts each wake, so it settles only once none is outstanding.
	 */
	backgroundWake?: BackgroundWake;
	/** Runtime bridge for opt-in child-safe nested delegation. */
	nestedRuntime?: {
		manager: NestedAgentManager;
		parentAgentId: string;
		depth: number;
		maxSubagentDepth?: number;
	};
}

export interface RunResult {
	responseText: string;
	session: AgentSession;
	/** True if the run was hard-aborted or ended incomplete after steering. */
	aborted: boolean;
	/** True if the agent was steered to wrap up at the soft turn limit. */
	steered: boolean;
	/**
	 * A failure message for the run's FINAL assistant turn, when that turn failed:
	 * a provider error (stopReason "error"), or a "length" stop that produced no
	 * text (a silent max-token death). pi resolves an exhausted-retries failure
	 * normally instead of rejecting, so without this the manager would report such
	 * a run as completed — with an empty result, or worse, an earlier turn's text
	 * presented as the answer (#144). Undefined for a clean stop, or a "length"
	 * stop that produced text (a legitimate truncated answer).
	 */
	failure?: string;
	/**
	 * The validated `StructuredOutput` payload as canonical JSON, when the caller
	 * asked for a schema and the child produced one.
	 *
	 * Deliberately not folded into {@link responseText}: `record.result` picks up
	 * a worktree branch note on the way out, which would leave the caller with
	 * unparseable JSON, and merging the two would make "produced structured
	 * output" indistinguishable from "happened to answer in JSON".
	 */
	structuredJson?: string;
	/** Whether the extra structured-output prompt had to be sent. */
	structuredRetried?: boolean;
}

/**
 * Subscribe to a session and collect the last assistant message text.
 * Returns an object with a `getText()` getter and an `unsubscribe` function.
 */
function collectResponseText(session: AgentSession) {
	let text = "";
	let laterTool = false;
	let previousText = "";
	let previousLaterTool = false;
	const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
		// message_start also fires for user and toolResult messages — resetting on
		// those would wipe assistant text already collected. Reset only when a new
		// ASSISTANT message begins, so getText() is the last assistant message's text.
		if (event.type === "message_start" && event.message.role === "assistant") {
			if (text.trim()) {
				previousText = text;
				previousLaterTool = laterTool;
			}
			text = "";
			laterTool = false;
		}
		if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
			text += event.assistantMessageEvent.delta;
		}
		if (event.type === "tool_execution_end") {
			if (text.trim()) laterTool = true;
			else if (previousText.trim()) previousLaterTool = true;
		}
	});
	return {
		getText: () => text,
		getPreviousText: () => previousText,
		hasLaterTool: () => (text.trim() ? laterTool : previousLaterTool),
		unsubscribe,
	};
}

/**
 * Get the last non-empty assistant text produced during THIS invocation.
 * `startIndex` is the message count captured before the prompt, so the walk-back
 * never crosses into a previous turn: on a resume whose new turn failed empty,
 * this returns "" instead of the prior turn's answer (#144). A fresh spawn passes
 * 0, since the whole history belongs to that run.
 */
function getLastAssistantText(session: AgentSession, startIndex: number): string {
	for (let i = session.messages.length - 1; i >= startIndex; i--) {
		const msg = session.messages[i]!;
		if (msg.role !== "assistant") continue;
		const text = extractText(msg.content).trim();
		if (text) return text;
	}
	return "";
}

/**
 * Translate a session event into the in-flight model call it belongs to. Only
 * assistant messages count; user and tool-result messages are not model calls.
 * Tool-call argument streaming counts as writing: the model is producing output.
 */
export function forwardModelCall(event: AgentSessionEvent, emit: (event: ModelCallEvent) => void): void {
	if (event.type === "message_start") {
		if (event.message.role === "assistant") emit({ type: "start" });
	} else if (event.type === "message_end") {
		if (event.message.role === "assistant") emit({ type: "end" });
	} else if (event.type === "message_update") {
		const e = event.assistantMessageEvent;
		if (e.type === "thinking_delta") emit({ type: "delta", kind: "thinking", chars: e.delta.length });
		else if (e.type === "text_delta" || e.type === "toolcall_delta")
			emit({ type: "delta", kind: "writing", chars: e.delta.length });
		else emit({ type: "beat" });
	} else if (event.type === "tool_execution_start") {
		// Tools run between calls: the call that requested them has ended.
		emit({ type: "end" });
	}
}

/** One assistant message from a session transcript. */
type AssistantTurn = Extract<AgentSession["messages"][number], { role: "assistant" }>;

/** The newest assistant message at or after `startIndex`. Positional: unreliable once compaction rewrites history. */
function lastAssistantSince(session: AgentSession, startIndex: number): AssistantTurn | undefined {
	for (let i = session.messages.length - 1; i >= startIndex; i--) {
		const msg = session.messages[i]!;
		if (msg.role === "assistant") return msg;
	}
	return undefined;
}

/** Whether this assistant turn is a finished answer. */
function turnIsReport(msg: AssistantTurn): boolean {
	const hasToolCall = msg.content.some((c) => c.type === "toolCall");
	const cutOff = msg.stopReason === "aborted" || msg.stopReason === "toolUse" || msg.stopReason === "length";
	return !hasToolCall && !cutOff && extractText(msg.content).trim() !== "";
}

/**
 * Error message of THIS invocation's final assistant message, when that turn
 * failed. Two failure shapes, both keyed off how the final turn STOPPED:
 *   - stopReason "error": a provider failure pi resolved instead of rejecting
 *     (any text; partial output is surfaced separately).
 *   - stopReason "length" with NO text: a silent max-token death — the run hit
 *     the output-token ceiling before writing anything, which would otherwise
 *     land as a "completed" run with an empty result (the #144 symptom).
 * Everything else completes: a clean "stop"/"toolUse" final, and — crucially — a
 * "length" stop that DID produce text (a legitimate truncated-but-useful answer).
 * "aborted" is handled by the manager's abort flag / "stopped" guard, not here.
 * Bounded by `startIndex` (like the text fallback) so a resume that produced no
 * assistant message of its own never inherits a PRIOR turn's stop reason.
 */
function finalTurnError(session: AgentSession, startIndex: number): string | undefined {
	const last = lastAssistantSince(session, startIndex);
	return last === undefined ? undefined : turnError(last);
}

/** The failure carried by one assistant turn, if any. */
function turnError(msg: AssistantTurn): string | undefined {
	if (msg.stopReason === "error") {
		return (msg as { errorMessage?: string }).errorMessage?.trim() || "provider error with no output";
	}
	if (msg.stopReason === "length" && !extractText(msg.content).trim()) {
		return "run hit the output token limit before producing any text";
	}
	return undefined;
}

/** Live turn-cap state shared by the observer, wake gating and settlement. */
interface TurnCapState {
	steered: boolean;
	aborted: boolean;
	/** Provider error on the turn that reached the hard limit; core may drop that message before a retry. */
	limitError?: string;
	/** Newest assistant turn this invocation observed; unlike transcript positions it survives compaction. */
	finalTurn?: AssistantTurn;
}

/**
 * Settle after the last prompt. A failed final turn wins over an incomplete soft-cap result, not a
 * hard abort. A captured structured payload is itself the complete report, so it is never incomplete.
 */
function settleTurnCap(session: AgentSession, startIndex: number, run: TurnCapState, delivered = false) {
	const last = run.finalTurn ?? lastAssistantSince(session, startIndex);
	const failed = run.limitError ?? (last === undefined ? undefined : turnError(last));
	const incomplete = !delivered && run.steered && !(last !== undefined && turnIsReport(last));
	return {
		aborted: (run.aborted && !delivered && run.limitError === undefined) || (failed === undefined && incomplete),
		failure: failed ?? (incomplete ? "The agent reached its turn limit without a complete report." : undefined),
	};
}

/**
 * Whether a follow-up prompt may still be sent. Not once the run was stopped, and not while the
 * final step is still a stale ctx: the runtime is dead, so the prompt would
 * fail the same way and mask the real outcome behind a doomed turn.
 */
function mayFollowUp(session: AgentSession, startIndex: number, signal: AbortSignal | undefined): boolean {
	return !signal?.aborted && staleCtxOutcome(session, startIndex) === undefined;
}

/**
 * Keep a run open while it owns outstanding background children (#1490) or active
 * `session-kit` monitors (#1727): prompt each child wake as the agent's next input, and
 * wait for monitor-triggered turns (`pi.sendMessage({ triggerTurn: true })`) to settle.
 * Stops at the turn cap, an abort or a failed turn; the settle that follows stops
 * whatever is still outstanding.
 */
export async function drainBackgroundWakes(
	session: AgentSession,
	wake: BackgroundWake | undefined,
	run: TurnCapState,
	startIndex: number,
	signal: AbortSignal | undefined,
	monitors: ChildMonitorState | undefined = getChildMonitors(session),
): Promise<void> {
	const canContinue = (): boolean =>
		!run.steered &&
		!run.aborted &&
		mayFollowUp(session, startIndex, signal) &&
		finalTurnError(session, startIndex) === undefined;
	const waitIdle = async (): Promise<boolean> => {
		if (!session.isStreaming) return true;
		try {
			await abortable(session.waitForIdle(), signal);
			return true;
		} catch {
			return false;
		}
	};
	while (canContinue()) {
		if (!(await waitIdle()) || !canContinue()) return;
		if (wake !== undefined) {
			if (!monitors?.hasActive()) {
				const prompt = await wake.next(signal);
				if (prompt !== undefined) {
					if (!canContinue() || !(await waitIdle()) || !canContinue()) return;
					await promptChild(session, prompt);
					continue;
				}
				if (session.isStreaming || monitors?.hasActive()) continue;
				return;
			}
			const wakeController = new AbortController();
			let interruptedByMonitor = false;
			const onParentAbort = () => wakeController.abort();
			signal?.addEventListener("abort", onParentAbort, { once: true });
			const unsubscribe = session.subscribe((event) => {
				if (
					event.type === "agent_start" ||
					event.type === "turn_start" ||
					event.type === "turn_end" ||
					event.type === "agent_settled"
				) {
					interruptedByMonitor = true;
					wakeController.abort();
				}
			});
			let prompt: string | undefined;
			try {
				prompt = await wake.next(wakeController.signal);
			} finally {
				unsubscribe();
				signal?.removeEventListener("abort", onParentAbort);
			}
			if (prompt !== undefined) {
				if (!canContinue() || !(await waitIdle()) || !canContinue()) return;
				await promptChild(session, prompt);
				continue;
			}
			if (interruptedByMonitor || session.isStreaming) continue;
		}
		if (monitors?.hasActive()) {
			await monitors.waitForEvent(session, signal);
			continue;
		}
		return;
	}
}

/** Bounded activity only: tool arguments, results and unknown names are never copied. */
function partialProgress(session: AgentSession, startIndex: number): string {
	const calls: string[] = [];
	for (let i = session.messages.length - 1; i >= startIndex && calls.length < 5; i--) {
		const msg = session.messages[i]!;
		if (msg.role !== "toolResult") continue;
		const name = BUILTIN_TOOL_NAMES.includes(msg.toolName) ? msg.toolName : "other tool";
		calls.unshift(`${name} (${msg.isError ? "failed" : "completed"})`);
	}
	return calls.length ? `Latest activity: ${calls.join(", ")}.` : "";
}

/** Mark prose as earlier progress when subsequent tool results exist. */
function failureText(
	session: AgentSession,
	startIndex: number,
	text: string,
	partial: string,
	laterTool: boolean,
	streamed: boolean,
): string {
	if (!text) return partial;
	if (streamed) return laterTool ? `Earlier progress:\n${text}\n\n${partial}` : text;
	let hasLaterResult = false;
	for (let i = session.messages.length - 1; i >= startIndex; i--) {
		const msg = session.messages[i]!;
		if (msg.role === "assistant" && extractText(msg.content).trim() === text) break;
		if (msg.role === "toolResult") hasLaterResult = true;
	}
	return hasLaterResult ? `Earlier progress:\n${text}\n\n${partial}` : text;
}

/**
 * The failure and partial result for a run whose final step is still a stale
 * ctx; undefined for any other outcome.
 */
export function staleCtxOutcome(
	session: AgentSession,
	startIndex: number,
): { failure: string; partial: string } | undefined {
	const error = finalTurnError(session, startIndex);
	if (!isStaleCtxError(error)) return undefined;
	return {
		failure: `The agent's extension context became stale; the invalidation trigger is unknown. No successor context is available, so the run was not retried. Existing history is retained: ${error}`,
		partial: partialProgress(session, startIndex),
	};
}

/** The per-run callbacks a spawn and a resume share, plus the resolved turn limit. */
type RunObserverOptions = Pick<
	RunOptions,
	| "onTurnEnd"
	| "onTextDelta"
	| "onModelCall"
	| "onToolActivity"
	| "onAssistantMessage"
	| "onAssistantUsage"
	| "onCompaction"
> & {
	/** Already resolved: undefined = unlimited. */
	maxTurns?: number;
};

/**
 * Observe one prompt of a session — a spawn's or a resume's — and enforce its
 * turn limit: steer once at `maxTurns`, hard-abort after the grace turns.
 * `steered` / `aborted` are live fields for prompt admission and final settlement.
 * Shared by `runAgent` and `resumeAgent` so a resumed run is bounded exactly
 * like the first one (#368).
 */
function observeRun(session: AgentSession, options: RunObserverOptions) {
	let turnCount = 0;
	let currentMessageText = "";
	const run: TurnCapState = {
		steered: false,
		aborted: false,
	};
	// Set when the hard-limit turn looked terminal; core may still start another one.
	let limitReachedOnTerminalTurn = false;
	const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
		if (event.type === "turn_start" && limitReachedOnTerminalTurn) {
			run.aborted = true;
			session.abort();
		}
		if (event.type === "turn_end") {
			if (event.message?.role === "assistant") run.finalTurn = event.message;
			turnCount++;
			options.onTurnEnd?.(turnCount);
			if (options.maxTurns != null) {
				if (!run.steered && turnCount >= options.maxTurns) {
					run.steered = true;
					session.steer("You have reached your turn limit. Wrap up immediately — provide your final answer now.");
				} else if (run.steered && !run.aborted && turnCount >= options.maxTurns + graceTurns) {
					// A tool-use handoff continues for certain. Any other turn (answer, provider error) usually
					// ended the run: defer the abort to the next `turn_start` so settlement can classify it,
					// while a loop core keeps running (pending steering, truncated tool calls) is still bounded.
					// A provider error is kept and aborted now: core may drop it from the transcript and retry.
					const msg = event.message;
					if (msg?.role === "assistant" && msg.stopReason === "error") {
						run.limitError = msg.errorMessage?.trim() || "provider error with no output";
						run.aborted = true;
						session.abort();
					} else if (msg?.role === "assistant" && msg.stopReason === "length") {
						// Core treats a short length stop as recoverable: it would compact, then retry. Stop that
						// without latching a cap abort; settlement still classifies the tracked turn.
						session.abort();
					} else if (msg?.role !== "assistant" || msg.stopReason === "toolUse") {
						run.aborted = true;
						session.abort();
					} else {
						limitReachedOnTerminalTurn = true;
					}
				}
			}
		}
		if (options.onModelCall) forwardModelCall(event, options.onModelCall);
		if (event.type === "message_start") {
			currentMessageText = "";
		}
		if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
			currentMessageText += event.assistantMessageEvent.delta;
			options.onTextDelta?.(event.assistantMessageEvent.delta, currentMessageText);
		}
		if (event.type === "tool_execution_start") {
			options.onToolActivity?.({ type: "start", toolName: event.toolName });
		}
		if (event.type === "tool_execution_end") {
			options.onToolActivity?.({ type: "end", toolName: event.toolName });
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			options.onAssistantMessage?.(event.message as AssistantMessageInfo);
			const u = (event.message as any).usage;
			if (u)
				options.onAssistantUsage?.(
					{
						input: u.input ?? 0,
						output: u.output ?? 0,
						cacheWrite: u.cacheWrite ?? 0,
						cacheRead: u.cacheRead ?? 0,
						cost: u.cost?.total ?? 0,
						...(u.cost?.unpriced
							? {
									unpriced: u.cost.unpriced,
									unpricedCalls: u.cost.unpricedCalls ?? 1,
									pricedCalls: u.cost.pricedCalls ?? (u.cost.total > 0 ? 1 : 0),
								}
							: {}),
					},
					event.message as AssistantMessageInfo,
				);
		}
		if (event.type === "compaction_end" && !event.aborted && event.result) {
			options.onCompaction?.({ reason: event.reason, tokensBefore: event.result.tokensBefore });
		}
	});
	// Keep the live state object captured by the listener, adding only the real cleanup.
	return Object.assign(run, { unsubscribe });
}

/**
 * Wire an AbortSignal to abort a session.
 * Returns a cleanup function to remove the listener.
 */
function forwardAbortSignal(session: AgentSession, signal?: AbortSignal): () => void {
	if (!signal) return () => {};
	const onAbort = () => session.abort();
	signal.addEventListener("abort", onAbort, { once: true });
	return () => signal.removeEventListener("abort", onAbort);
}

function resolveConfiguredSessionDir(
	sessionDir: string | undefined,
	cwd: string,
	homeDir = homedir(),
): string | undefined {
	if (!sessionDir) return undefined;
	if (sessionDir === "~" || sessionDir.startsWith("~/")) return resolve(homeDir, sessionDir.slice(2));
	if (isAbsolute(sessionDir)) return sessionDir;
	return resolve(cwd, sessionDir);
}

/** Always pass an explicit directory for restart path validation, mirroring the host's default cwd encoding. */
export function childSessionDir(
	configured: string | undefined,
	setting: string | undefined,
	cwd: string,
	agentDir: string,
	homeDir?: string,
): string {
	return (
		resolveConfiguredSessionDir(configured, cwd, homeDir) ??
		(setting
			? normalizeHomePath(setting, homeDir)
			: join(
					resolve(agentDir),
					"sessions",
					`--${resolve(cwd)
						.replace(/^[/\\\\]/, "")
						.replace(/[/\\\\:]/g, "-")}--`,
				))
	);
}

/**
 * Run an agent. A persisted transcript is written only under its writer claim
 * (#1247), taken before the transcript is created or reopened and released
 * once the run returns or throws.
 */
export async function runAgent(
	ctx: ExtensionContext,
	type: SubagentType,
	prompt: string,
	options: RunOptions,
): Promise<RunResult> {
	assertHomeHonored(options.homeDir);
	const claims: TranscriptClaim[] = [];
	try {
		return await runClaimedAgent(ctx, type, prompt, options, claims);
	} finally {
		for (const claim of claims) claim.release();
	}
}

async function runClaimedAgent(
	ctx: ExtensionContext,
	type: SubagentType,
	prompt: string,
	options: RunOptions,
	claims: TranscriptClaim[],
): Promise<RunResult> {
	const config = getConfig(type);
	const agentConfig = getAgentConfig(type);

	// Refuse unknown built-in tool names in the agent definition and statically
	// unsatisfiable `required_tools` before any env detection, loader reload, or session setup.
	const staticToolRefusal = validateStaticChildTools({
		type,
		agentConfig,
		fallbackConfig: config,
		isolated: options.isolated,
		requiredTools: options.requiredTools,
		hasStructuredOutput: options.structuredOutput !== undefined,
	});
	if (staticToolRefusal !== undefined) throw new Error(staticToolRefusal);

	// Resolve working directory: worktree override > parent cwd
	const effectiveCwd = options.cwd ?? ctx.cwd;
	// Filesystem work happens in effectiveCwd; config discovery in configCwd.
	// They differ only for SpawnOptions.cwd spawns (config stays with the parent).
	const configCwd = options.configCwd ?? effectiveCwd;

	const env = await detectEnv(options.pi, effectiveCwd);

	// Get parent system prompt for append-mode agents
	const parentSystemPrompt = ctx.getSystemPrompt();
	const agentDir = resolveAgentDir(options.homeDir);
	// The child inherits the parent's project-trust decision. Pi otherwise defaults
	// SettingsManager to trusted, which could load project MCP configuration; resolve
	// it before resource loading so untrusted skills cannot shadow trusted resources.
	const projectTrusted =
		options.configCwd !== undefined && options.configProjectTrusted !== undefined
			? options.configProjectTrusted
			: ctx.isProjectTrusted();
	const settingsManager = SettingsManager.create(configCwd, agentDir, { projectTrusted });

	// Build prompt extras (memory, skill preloading)
	const extras: PromptExtras = { parentCwd: ctx.cwd, parentPrompt: options.parentPrompt };
	// A nested child can't pick a directory, so without its own worktree it is still in its parent's.
	const worktreeBases = [options.worktreeBase, ...(options.parentPrompt?.worktreeBases ?? [])].filter(
		(base) => base !== undefined,
	);
	const [worktreeBase, ...outerWorktreeBases] = worktreeBases;
	if (worktreeBase) Object.assign(extras, { worktreeBase, outerWorktreeBases });
	if (options.workflow && !options.structuredOutput) extras.workflowChild = true;
	if (options.planGate?.policy) extras.planMode = true;

	// Resolved here, not by each caller: mention and RPC spawns pass no `isolated`,
	// and the agent file's value must hold on every path.
	const isolated = agentConfig?.isolated ?? options.isolated;
	// Resolve extensions/skills: isolated overrides to false
	const extensions = isolated ? false : config.extensions;
	// Nulling excludes under isolated also suppresses the orphaned-exclude warning —
	// isolation is an intentional override, not a misconfiguration.
	const excludeExtensions = isolated ? undefined : config.excludeExtensions;
	const skills = isolated ? false : config.skills;

	// Skill preloading: when skills is string[], preload their content into prompt
	if (Array.isArray(skills)) {
		const loaded = await preloadSkills(skills, configCwd, { agentDir, settingsManager, homeDir: options.homeDir });
		if (loaded.length > 0) {
			extras.skillBlocks = loaded;
		}
	}

	const memoryTools = withMemoryTools(getToolNamesForType(type), agentConfig);
	const toolNames = memoryTools.toolNames;

	// Persistent memory: the read-write block only when write capability survives `disallowedTools`.
	if (agentConfig?.memory) {
		extras.memoryBlock = memoryTools.readWrite
			? buildMemoryBlock(agentConfig.name, agentConfig.memory, configCwd, options.homeDir)
			: buildReadOnlyMemoryBlock(agentConfig.name, agentConfig.memory, configCwd, options.homeDir);
	}

	// At (or past) the cap this agent can never spawn, so it can never own a child
	// to fetch from or steer either — inject nothing rather than three tools whose
	// every call is an error. This is also what makes `maxSubagentDepth` 0/1 mean
	// "nesting off" instead of "nesting always fails". Resolved before the system
	// prompt because an agent that asked for subagents and was refused is told so.
	const effectiveMaxDepth = options.nestedRuntime?.maxSubagentDepth ?? getMaxSubagentDepth();
	const nestedRuntime =
		options.nestedRuntime && options.nestedRuntime.depth < effectiveMaxDepth ? options.nestedRuntime : undefined;
	// One answer for the prompt and the workflow refusal: does this child end up with `Agent`?
	// An allowlist that resolves to no enabled agent leaves Agent nothing to
	// accept; omit the tools rather than advertise "none" as a type (#331, #333).
	const nestingPossible = Boolean(
		agentConfig?.allowedSubagents &&
			nestedRuntime &&
			!isolated &&
			hasNestableTypes(agentConfig.allowedSubagents, { homeDir: options.homeDir, configCwd, projectTrusted }),
	);
	const agentAvailable = nestingPossible && !agentConfig?.disallowedTools?.includes("Agent");
	if (agentConfig?.allowedSubagents && !agentAvailable) extras.nestingDisabled = true;

	// Now that the depth cap and the allowlist are resolved, refuse a required `Agent` (or sibling)
	// this child will not receive BEFORE any session exists, so no extension has started.
	const nestingToolRefusal = validateStaticChildTools({
		type,
		agentConfig,
		fallbackConfig: config,
		isolated: options.isolated,
		requiredTools: options.requiredTools,
		hasStructuredOutput: options.structuredOutput !== undefined,
		nestingPossible,
	});
	if (nestingToolRefusal !== undefined) throw new Error(nestingToolRefusal);

	// Build system prompt from agent config
	let promptConfig = agentConfig;
	if (!promptConfig) {
		// Unknown type fallback: spread the canonical general-purpose config (defensive —
		// unreachable in practice since index.ts resolves unknown types before calling runAgent).
		const fallback = DEFAULT_AGENTS.get("general-purpose");
		if (!fallback) throw new Error(`No fallback config available for unknown type "${type}"`);
		promptConfig = { ...fallback, name: type };
	}
	const systemPrompt = buildAgentPrompt(promptConfig, effectiveCwd, env, parentSystemPrompt, extras);

	// When skills is string[], we've already preloaded them into the prompt.
	// Still pass noSkills: true since we don't need the skill loader to load them again.
	const noSkills = skills === false || Array.isArray(skills);

	// Extension loading:
	// - true  → all default-discovered extensions
	// - false → none (noExtensions)
	// - string[] → loader-level allowlist. Bare names keep the matching
	//   default-discovered extension; path entries load that extension fresh;
	//   "*" keeps all default-discovered extensions. Selection precedes factory execution.
	//
	// Suppress AGENTS.md/CLAUDE.md and APPEND_SYSTEM.md — upstream's
	// buildSystemPrompt() re-appends both AFTER systemPromptOverride, which
	// would defeat prompt_mode: replace and isolated: true. Parent context, if
	// wanted, reaches the subagent via prompt_mode: append (parentSystemPrompt
	// is embedded in systemPromptOverride) or inherit_context (conversation).
	// `ext:` selectors from the `tools:` CSV narrow which extension tools surface to
	// the LLM. They do NOT control loading — `extensions:` is the sole authority for
	// which extensions load. `ext:foo` against an extension that `extensions:` excluded
	// is an orphan and warns after reload. `isolated` means no extension tools at all.
	const { extNames, narrowing } = parseExtSelectors(isolated ? [] : (agentConfig?.extSelectors ?? []));
	const noExtensions = extensions === false;

	const extensionsSpec = Array.isArray(extensions)
		? parseExtensionsSpec(extensions, configCwd, options.homeDir)
		: undefined;
	const keepNames = extensionsSpec?.names ?? new Set<string>();
	// `exclude_extensions:` is a denylist applied AFTER the include set — exclude wins.
	// Filter discovered paths before factories run. Selected extensions are trusted.
	const excludeNames = new Set((excludeExtensions ?? []).map((n) => n.toLowerCase()));
	const hasExcludes = excludeNames.size > 0;
	const loadAll = extensions === true || extensionsSpec?.wildcard === true;
	const packageManager = createHomePackageManager(
		{ cwd: configCwd, agentDir, settingsManager, builtinExtensions: ["codemode", "tool-search", "mcp"] },
		options.homeDir,
	);
	const configuredExtensions = noExtensions ? [] : (await packageManager.resolve()).extensions;
	const explicitExtensions = extensionsSpec?.paths.length
		? (await packageManager.resolveExtensionSources(extensionsSpec.paths, { temporary: true })).extensions
		: [];
	// Explicit sources have already been selected by path. Only configured
	// extensions need a positive name match. Both groups honor exclusions.
	const selectedPaths = new Set([
		...selectChildExtensionPaths(explicitExtensions, keepNames, excludeNames, true),
		...selectChildExtensionPaths(configuredExtensions, keepNames, excludeNames, loadAll),
	]);
	const additionalExtensionPaths = [...selectedPaths];
	const discoveredNames = new Set(
		[...explicitExtensions, ...configuredExtensions].flatMap((e) => extensionCanonicalNames(e.path)),
	);
	const filterExtensions: ((base: LoadExtensionsResult) => LoadExtensionsResult) | undefined =
		noExtensions || (loadAll && !hasExcludes)
			? undefined
			: (base) => ({
					...base,
					extensions: base.extensions.filter((e) => e.path === SCOPE_GATE_PATH || selectedPaths.has(e.path)),
				});

	// That trust covers the parent's project (`configCwd`), not a directory a spawn
	// was sent into. The session answers `ctx.isProjectTrusted()` for its own cwd,
	// which pi's MCP uses to read `<cwd>/.pi/mcp.json` — so a cross-directory session
	// keeps the parent project's settings but reports its cwd as untrusted. The
	// loader keeps the trusted manager: it loads the parent project's extensions.
	const sessionSettingsManager =
		resolve(effectiveCwd) === resolve(configCwd)
			? settingsManager
			: Object.assign(SettingsManager.create(configCwd, agentDir, { projectTrusted }), {
					isProjectTrusted: () => false,
				});
	// Every child tool crosses the owned boundary (#1719): the loader's result is guarded
	// and carries our stock built-ins on every (re)load.
	const childCallGate: ChildCallGate = {};
	const selection = childSelection(options.modelSelection.model);
	const childMonitors = createChildMonitorTracker();
	const boundaryDecide = childBoundaryDecision(childCallGate, effectiveCwd, BLOCKED_IN_SUBAGENT);
	const extensionsOverride = (base: LoadExtensionsResult): LoadExtensionsResult => {
		selection.registrations(base.runtime);
		return applyChildBoundary(filterExtensions ? filterExtensions(base) : base, {
			decide: boundaryDecide,
			isFirst: (extension) => extension.path === SCOPE_GATE_PATH,
			builtins: () => builtinToolExtensions(stockBuiltinDefinitions(effectiveCwd, sessionSettingsManager)),
		});
	};
	const services = await runInChildSessionContext(() =>
		createAgentSessionServices({
			cwd: configCwd,
			agentDir,
			settingsManager,
			resourceLoaderOptions: {
				// pi's CLI hands its built-in extensions to the loader it builds; this one starts
				// with none. Forwarded as `builtin:` resources they load as in the main session —
				// default-on, disabled by `-builtin:<name>` in settings — and the per-agent
				// allowlist filters them like any other extension. pi's `llama.cpp` built-in is
				// CLI-only (not exported). Fresh factories per spawn: MCP state lives in the closure.
				extensionFactories: [
					{ name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true },
					{ name: "tool-search", factory: createToolSearchExtension(), builtin: true, replaceable: true },
					{ name: "mcp", factory: createMcpExtension(), builtin: true, replaceable: true },
					scopeGateExtension(boundaryDecide, childCallGate, selection, childMonitors),
				],
				// Mirrors pi's CLI: `--no-mcp` keeps MCP out of subagents too, and `--no-extensions`
				// keeps all the built-ins out. Discovered extensions still follow `extensions:`.
				disabledBuiltinExtensions: process.argv.some((a) => a === "--no-extensions" || a === "-ne")
					? ["codemode", "tool-search", "mcp"]
					: process.argv.includes("--no-mcp")
						? ["mcp"]
						: undefined,
				// All discovered paths were selected before reload can execute factories.
				noExtensions: true,
				additionalExtensionPaths,
				extensionsOverride,
				noSkills,
				// An `append` child's prompt drops the parent's skills list, so its loader also loads the parent's skill
				// files. They come from the parent's loaded skills, never from prompt text, which an untrusted project
				// can write. On a shared name, a skill found at load time beats these, which beat a `resources_discover` one.
				additionalSkillPaths:
					!noSkills && agentConfig?.promptMode !== "replace"
						? options.pi
								.getCommands()
								.filter(({ source }) => source === "skill")
								.map(({ sourceInfo }) => sourceInfo.path)
						: [],
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
				systemPromptOverride: () => systemPrompt,
				appendSystemPromptOverride: () => [],
			},
		}),
	);
	const loader = bindChildResourceLoader(services.resourceLoader);
	if (!loader.getExtensions().extensions.some((extension) => extension.path === SCOPE_GATE_PATH)) {
		throw new Error("Child tool admission extension did not load; refusing to run the subagent.");
	}
	const serviceError = services.diagnostics.find((diagnostic) => diagnostic.type === "error");
	if (serviceError) throw new Error(`Child runtime initialization failed: ${serviceError.message}`);

	// A subagent spawns mid-task, so a bad `extensions:`/`ext:` entry warns rather
	// than aborts. Two distinct misconfigurations to catch:
	//   - A requested name or path did not resolve to a loaded extension.
	//   - `tools: ext:foo` but foo isn't in the loaded set (because `extensions:`
	//     didn't include it). Since v0.9, `ext:` no longer pulls extensions in;
	//     loading is `extensions:`-authoritative.
	// An exclude_extensions: alongside extensions: false is contradictory — nothing
	// loads, so there is nothing to exclude.
	if (hasExcludes && noExtensions) {
		options.onToolActivity?.({
			type: "end",
			toolName: `extension-error:exclude_extensions has no effect for agent "${type}" — extensions: false loads nothing`,
		});
	}
	// Exclude typo check: compares against the PRE-filter discovered set (an excluded
	// name absent from the surviving set is the exclude working as intended). Also
	// flags path-like and "*" entries — excludes are plain names only.
	if (hasExcludes && !noExtensions) {
		for (const name of excludeNames) {
			if (!discoveredNames.has(name)) {
				options.onToolActivity?.({
					type: "end",
					toolName: `extension-error:exclude_extensions: "${name}" for agent "${type}" did not match any discovered extension`,
				});
			}
		}
	}
	if (extensionsSpec?.paths.length) {
		const loaded = new Set(loader.getExtensions().extensions.map((e) => e.path));
		for (const source of extensionsSpec.paths) {
			if (!explicitExtensions.some((e) => e.metadata.source === source && loaded.has(e.path))) {
				options.onToolActivity?.({
					type: "end",
					toolName: `extension-error:extension "${extensionCanonicalName(source)}" requested by agent "${type}" was not loaded`,
				});
			}
		}
	}
	if (keepNames.size > 0 || extNames.size > 0) {
		const survivingNames = new Set(loader.getExtensions().extensions.flatMap((e) => extensionCanonicalNames(e.path)));
		for (const name of keepNames) {
			if (!survivingNames.has(name)) {
				options.onToolActivity?.({
					type: "end",
					toolName: excludeNames.has(name)
						? `extension-error:extension "${name}" is in both extensions: and exclude_extensions: for agent "${type}" — exclude wins`
						: `extension-error:extension "${name}" requested by agent "${type}" was not loaded`,
				});
			}
		}
		for (const name of extNames) {
			if (!survivingNames.has(name)) {
				options.onToolActivity?.({
					type: "end",
					toolName: `extension-error:ext:${name} referenced by agent "${type}" but extension "${name}" is not loaded (check extensions:/exclude_extensions:)`,
				});
			}
		}
	}

	const model = selection.expected;
	const childModel = await childModelFor(ctx.modelRegistry, services.modelRuntime, model);
	if (options.modelSelection.fallback) options.onModelFallback?.(options.modelSelection.fallback);

	const thinkingLevel =
		options.thinkingLevel ?? tierThinking(options.modelSelection.tierBinding, childModel) ?? agentConfig?.thinking;

	const disallowedSet = agentConfig?.disallowedTools ? new Set(agentConfig.disallowedTools) : undefined;

	// Nested delegation tools (opt-in, ownership-scoped). Empty unless the agent
	// set `allowed_subagents` and a nestedRuntime was provided — and never when
	// isolated. Their names collide with EXCLUDED_TOOL_NAMES by design, so the
	// scoping below re-admits them explicitly (registry deny + active-set narrow).
	const rosterTools = createRosterTools({
		config: agentConfig,
		isolated,
		runtime: options.nestedRuntime,
		homeDir: options.homeDir,
		configCwd,
		projectTrusted,
	});
	const nestedTools = [
		...rosterTools,
		...(agentConfig?.allowedSubagents && nestedRuntime && nestingPossible
			? createNestedSubagentTools({
					manager: nestedRuntime.manager,
					// A grandchild inherits this child's skills, not the ones `options.pi` reports for the root.
					pi: {
						...options.pi,
						getCommands: () =>
							loader.getSkills().skills.map(({ name, description, sourceInfo }) => ({
								name: `skill:${name}`,
								description,
								source: "skill" as const,
								sourceInfo,
							})),
					},
					parentAgentId: nestedRuntime.parentAgentId,
					depth: nestedRuntime.depth,
					maxSubagentDepth: effectiveMaxDepth,
					allowedSubagents: agentConfig.allowedSubagents,
					homeDir: options.homeDir,
					configCwd,
					projectTrusted,
					parentPrompt: {
						sent: systemPrompt,
						inherit: buildAgentPrompt(promptConfig, effectiveCwd, env, parentSystemPrompt, {
							...extras,
							unplaced: true,
						}),
						worktreeBases,
					},
				})
			: []),
	];
	const nestedToolNames = new Set(nestedTools.map((tool) => tool.name));

	// The `agent({ schema })` contract: this child reports its answer by calling
	// StructuredOutput, and `structuredJson` below is what the caller reads. The
	// schema was already compiled by whoever asked for it, so a bad one failed
	// before any of this ran.
	const structuredCapture = options.structuredOutput ? createStructuredCapture() : undefined;
	const structuredTools =
		options.structuredOutput && structuredCapture
			? [createStructuredOutputTool(options.structuredOutput, structuredCapture)]
			: [];
	const structuredToolNames = new Set(structuredTools.map((tool) => tool.name));
	// Re-admitted together at every gate below. Kept as one set so a new injected
	// tool cannot be added to some of the three gates and forgotten at the rest.
	//
	// `disallowed_tools` is applied HERE rather than at the gates, because the two
	// kinds answer to it differently: a nested delegation tool is an opt-in the
	// agent's own frontmatter can take back, while StructuredOutput exists only
	// because this call asked for a schema — removing it would make the request
	// unsatisfiable by construction rather than merely restricted.
	// Only where extensions load, which is also where a foreign `workflow` tool
	// would be visible and refused; an isolated child gets no workflow tool at all.
	const workflowError = agentAvailable ? NESTED_WORKFLOW_ERROR : NESTED_WORKFLOW_NO_AGENT_ERROR;
	const refusalTools =
		!noExtensions && !disallowedSet?.has(SUBAGENT_TOOL_NAMES.WORKFLOW)
			? [createWorkflowRefusalTool(workflowError)]
			: [];
	const readmitToolNames = new Set([
		...[...nestedToolNames].filter((name) => !disallowedSet?.has(name)),
		...structuredToolNames,
		...refusalTools.map((tool) => tool.name),
	]);

	// ─── Tool scoping ───────────────────────────────────────────────────────
	//
	// Some extensions register their tools ASYNCHRONOUSLY, long after the
	// `loader.reload()` above: pi-mcp calls registerTool from `session_start`
	// (once its MCP servers connect), context-mode from `before_agent_start`.
	// That is deliberate on their part — eagerly spawning an MCP bridge during
	// extension discovery orphans child processes on pi's non-agent code paths
	// (--help, config, trust probing).
	//
	// So the tool set cannot be snapshotted here. pi's `allowedToolNames` gates
	// tool *registration* (`_refreshToolRegistry`'s `isAllowedTool`), not merely
	// the active set, and is frozen at construction — a name absent from the
	// snapshot is dropped forever, even once the tool actually registers (#125).
	//
	// Whenever extensions are in play we therefore:
	//   - leave `allowedToolNames` unset, so pi's live gate admits tools whenever
	//     they register;
	//   - express the name-stable, permanent part of the scope (our own
	//     orchestration tools, built-ins the agent didn't ask for, and
	//     `disallowedTools`) as `excludeTools`, which pi re-applies on every
	//     registry refresh;
	//   - enforce `ext:` narrowing on the ACTIVE set via the live `inScope()`
	//     predicate installed after bind — the active set is what the LLM sees,
	//     so a registry tool that is never activated is invisible and uncallable.
	//
	// `noExtensions`/`isolated` keeps the historical static allowlist: nothing
	// async can appear there, and a hard registry gate is the correct boundary.
	const builtinToolNameSet = new Set(toolNames);
	// Owned built-ins the agent did not ask for stay out of the registry, as stock's own would.
	const ownedBuiltinNames = stockBuiltinDefinitions(effectiveCwd, sessionSettingsManager).map((d) => d.name);

	let sessionTools: string[] | undefined;
	let sessionExcludeTools: string[] | undefined;
	if (noExtensions) {
		// Strict allowlist: built-ins the agent asked for, plus any opt-in nested
		// tools (whose names would otherwise be dropped as EXCLUDED_TOOL_NAMES).
		sessionTools = [
			...toolNames.filter((t) => !EXCLUDED_TOOL_NAMES.includes(t) && !disallowedSet?.has(t)),
			...[...nestedToolNames].filter((t) => !disallowedSet?.has(t)),
			// Not filtered through `disallowedSet`, unlike the nested tools above:
			// the caller asked for a schema, and removing the only tool that can
			// satisfy it would make the request unsatisfiable by construction rather
			// than merely restricted.
			...structuredToolNames,
		];
	} else {
		// Deny the orchestration tools EXCEPT the nested ones this agent opted into —
		// those are injected as customTools and must survive the registry gate.
		const denyTools = new Set<string>(
			EXCLUDED_TOOL_NAMES.filter((t) => !nestedToolNames.has(t) && !readmitToolNames.has(t)),
		);
		// Keep only the built-ins the agent asked for — deny the rest.
		for (const name of [...BUILTIN_TOOL_NAMES, ...ownedBuiltinNames]) {
			if (!builtinToolNameSet.has(name)) denyTools.add(name);
		}
		if (disallowedSet) {
			// disallowed_tools wins even over an opt-in nested tool of the same name.
			// Not over StructuredOutput, though — see the allowlist branch above.
			for (const name of disallowedSet) {
				if (!structuredToolNames.has(name)) denyTools.add(name);
			}
		}
		sessionExcludeTools = [...denyTools];
	}

	const sessionDir = childSessionDir(
		agentConfig?.sessionDir,
		process.env.PI_CODING_AGENT_SESSION_DIR ?? settingsManager.getSessionDir?.(),
		effectiveCwd,
		agentDir,
		options.homeDir,
	);
	// Frontmatter wins when it says anything; otherwise the project default,
	// which `rememberAgents` supplies for top-level agents only. Same precedence
	// as `outputTranscript`.
	const persistSession = agentConfig?.persistSession ?? (options.nested ? false : rememberAgents);
	const resumeFile = options.resumeSessionFile;
	const createSession = (dir: string | undefined) =>
		SessionManager.create(effectiveCwd, dir, {
			// Optional metadata — it only nests the subagent under its spawner in
			// `/resume`. Until `rememberAgents` this ran solely for the rare
			// `persist_session: true` agent; now it runs for every spawn, so a
			// context without a session manager (a bare programmatic ctx) must
			// still persist rather than take the whole spawn down.
			parentSession: ctx.sessionManager?.getSessionFile?.(),
		});
	const sessionManager = resumeFile
		? // Reopening an existing conversation: the file already carries its own
			// header (cwd, parent) and history, so none of the create-time options
			// apply. `sessionDir` still matters for a later /new or /branch off it.
			// Claimed first, then checked and opened under the claim.
			openClaimed(resumeFile, claims, (claimed) => SessionManager.open(claimed, sessionDir), options.verifyResumeFile)
		: persistSession
			? (() => {
					// A fresh transcript is not on disk until its first flush; claim its
					// path now, written at the canonical path the claim covers, and
					// journal the ownership marker as line 2 so later restarts can tell
					// "claimed and released" from a legacy unclaimed transcript (#1424).
					const created = claimCreated(createSession(sessionDir), claims, createSession);
					created.appendCustomEntry?.(WRITER_CLAIM_MARKER_TYPE, { version: 1 });
					return created;
				})()
			: SessionManager.inMemory(effectiveCwd);

	const sessionOpts: Parameters<typeof createAgentSession>[0] = {
		cwd: effectiveCwd,
		agentDir,
		sessionManager,
		settingsManager: sessionSettingsManager,
		modelRuntime: services.modelRuntime,
		model: childModel,
		tools: sessionTools,
		// SDK tools carry stock's `<sdk:name>` provenance; guarded like every other tool.
		customTools: [...nestedTools, ...structuredTools, ...refusalTools].map((tool) =>
			guardDefinition(tool, () => ({ path: `<sdk:${tool.name}>`, source: "sdk" }), boundaryDecide),
		),
		resourceLoader: loader,
	};
	if (sessionExcludeTools) {
		sessionOpts.excludeTools = sessionExcludeTools;
	}
	if (thinkingLevel) {
		sessionOpts.thinkingLevel = thinkingLevel;
	}

	const { session } = await runInChildSessionContext(() => createAgentSession(sessionOpts));
	childMonitors.setSessionId(session.sessionManager?.getSessionId?.());
	attachChildMonitors(session, childMonitors);

	const baseSessionName = agentConfig?.name ?? type;
	session.setSessionName(options.agentId ? `${baseSessionName}#${options.agentId.slice(0, 8)}` : baseSessionName);

	// Bind extensions so that session_start fires and extensions can initialize
	// (e.g. loading credentials, setting up state). Tool gating already happened
	// at session construction via the `tools:` allowlist above — no separate
	// post-bind filter is needed. All ExtensionBindings fields are optional.
	// Leave command actions unbound: command-context reload must not rebuild a live child.
	try {
		selection.bind(session);
		await session.bindExtensions({
			onError: (err) => {
				options.onToolActivity?.({
					type: "end",
					toolName: `extension-error:${err.extensionPath}`,
				});
			},
		});

		selection.check();
		selectionChecks.set(session, selection.check);
	} catch (error) {
		await shutdownChildSession(session);
		throw error;
	}
	// With `allowedToolNames` unset, the registry is scoped by `excludeTools` but
	// the ACTIVE set still needs managing: pi activates only its four default
	// built-ins at turn 1, and `ext:` narrowing has no registry-level expression
	// (we can't deny the name of a tool that hasn't registered yet). Both are
	// handled below by re-deriving scope from the loader's live extension maps —
	// `registerTool` writes into those same maps, so late arrivals are judged too.
	if (!noExtensions) {
		installExtensionToolScope(session, {
			loader,
			toolNames,
			disallowedSet,
			extNames,
			narrowing,
			readmitToolNames,
			childCallGate,
			workflowError,
		});
	} else {
		// The static allowlist gates the registry; the boundary still judges identity.
		const allowed = new Set(sessionTools);
		childCallGate.workflowError = workflowError;
		childCallGate.admits = (identity) =>
			allowed.has(identity.name) &&
			(identity.source === "sdk" ||
				loader.getExtensions().extensions.some((e) => e.path === identity.sourcePath && isOwnedBuiltin(e)));
	}
	// The winning definition must be one we own, resolved per call so a refresh cannot swap one in.
	childCallGate.identityOf = (name) => {
		const info = session.getAllTools().find((tool) => tool.name === name);
		const definition = session.getToolDefinition(name);
		if (!info?.sourceInfo || !isGuarded(definition)) return undefined;
		return { name, sourcePath: info.sourceInfo.path, source: info.sourceInfo.source };
	};
	// Fail closed: a callable tool that bypassed the boundary (a stock built-in we did not
	// shadow, or a registry swap) refuses the child rather than running unguarded.
	const unguarded = unguardedTools(session);
	if (unguarded.length > 0) {
		await shutdownChildSession(session);
		throw new Error(`Child tool boundary is incomplete (${unguarded.join(", ")}); refusing to run the subagent.`);
	}

	// Verify caller-declared required tools against the actual bound session
	// (including extension-registered tools and live scope narrowing) before
	// announcing the session or sending the first prompt.
	// Plan (#437) exempts the tools this extension injects; computed here so the required-tools
	// check judges a tool exactly as the call-time hook below will.
	const planExemptToolNames = new Set([...readmitToolNames].filter((name) => name !== LIST_AGENTS));
	const ownedBuiltin = ownedBuiltinProbe(session, () => loader.getExtensions().extensions);
	registerSessionPlanScope(session, { cwd: effectiveCwd, exempt: planExemptToolNames, ownedBuiltin });
	const sessionToolRefusal = validateSessionRequiredTools({
		type,
		session,
		requiredTools: options.requiredTools,
		planPolicy: options.planGate?.policy,
	});
	if (sessionToolRefusal !== undefined) {
		// Same teardown as eviction: `bindExtensions` already fired `session_start`, so the
		// matching `session_shutdown` must run or timers/MCP processes armed there leak.
		await shutdownChildSession(session);
		throw new Error(sessionToolRefusal);
	}

	// Child monitor admission (#1727): judged at the owned boundary (after identity/scope, before Plan).
	childCallGate.monitorReason = (identity, input, cwd) => childMonitors.admitToolCall(identity.name, input, cwd);
	// Plan mode (#437): judged at the owned boundary, and first by the early veto.
	// Read per call, because the manager decides the gate per run (spawn, resume).
	const planGate = options.planGate;
	// Discovery is never exempt from Plan, even though it is read-only and re-admitted (see above).
	if (planGate) {
		// Classified by the tool that executes (its source), not by whatever holds the name now.
		childCallGate.planReason = (identity, input, cwd) =>
			planGateReason(
				planGate,
				{ toolName: identity.name, input, cwd },
				() => session.getAllTools().filter((tool) => tool.sourceInfo?.path === identity.sourcePath),
				planExemptToolNames,
				// The executing identity must itself be the owned built-in, not just the current name winner.
				ownedByIdentity(identity, ownedBuiltin),
			);
	}
	childCallGate.ready = true;

	options.onSessionCreated?.(session);

	const run = observeRun(session, {
		...options,
		maxTurns: resolveEffectiveMaxTurns(options.maxTurns, getAgentConfig(type)?.maxTurns),
	});

	const collector = collectResponseText(session);
	const cleanupAbort = forwardAbortSignal(session, options.signal);

	// Build the effective prompt: optionally prepend parent context
	let effectivePrompt = prompt;
	if (options.inheritContext) {
		const parentContext = buildParentContext(ctx);
		if (parentContext) {
			effectivePrompt = parentContext + prompt;
		}
	}

	// Boundary for the history fallback: only assistant text produced from here
	// on counts as this run's output (a fresh session, so usually 0).
	const startLen = session.messages.length;
	let structuredRetried = false;

	childMonitors.beginRun({
		authorizedCwd: effectiveCwd,
		isPlanning: () => Boolean(options.planGate?.policy),
	});
	try {
		// A signal that fired before this point never calls the listener above, and
		// pi's `session.abort()` is a no-op until a run is active — so a child whose
		// parent is already gone is not prompted at all.
		if (options.signal?.aborted !== true) await promptChild(session, effectivePrompt);
		await drainBackgroundWakes(session, options.backgroundWake, run, startLen, options.signal);

		// One more prompt when a schema was asked for and nothing usable came back
		// — the model answered in prose, or only ever called the tool invalidly.
		// Inside this `try`, so the turn tracking, the text collector and above all
		// the abort forwarding are still live: torn down first, a retry would be
		// unkillable.
		if (
			structuredCapture !== undefined &&
			structuredCapture.json === undefined &&
			!run.aborted &&
			mayFollowUp(session, startLen, options.signal)
		) {
			structuredRetried = true;
			await promptChild(session, structuredRetryPrompt(structuredCapture));
			await drainBackgroundWakes(session, options.backgroundWake, run, startLen, options.signal);
		}
	} finally {
		childMonitors.endRun();
		await childMonitors.stopActive();
		run.unsubscribe();
		collector.unsubscribe();
		cleanupAbort();
		const activeClaim = claims[claims.length - 1];
		if (activeClaim) recordSessionWatermark(session, activeClaim.file);
	}

	selection.check();
	const stale = staleCtxOutcome(session, startLen);
	const text = collector.getText().trim() || getLastAssistantText(session, startLen);
	// A child asked for structured output that never gave any has failed, however
	// articulate its prose was. Reported through `failure` so it travels the same
	// path as a provider error rather than arriving as a successful empty answer.
	const structuredFailure =
		structuredCapture !== undefined && structuredCapture.json === undefined
			? structuredCapture.lastError !== undefined
				? `The agent's StructuredOutput call did not match the required schema: ${structuredCapture.lastError}`
				: "The agent did not report its answer through StructuredOutput."
			: undefined;
	const outcome = settleTurnCap(session, startLen, run, structuredCapture?.json !== undefined);
	const failure = stale?.failure ?? outcome.failure ?? structuredFailure;
	const streamed = collector.getText().trim() || collector.getPreviousText().trim();
	return {
		responseText: failure
			? failureText(
					session,
					startLen,
					streamed || text,
					stale?.partial ?? partialProgress(session, startLen),
					collector.hasLaterTool(),
					Boolean(streamed),
				)
			: text,
		session,
		aborted: outcome.aborted,
		steered: run.steered,
		failure,
		...(structuredCapture?.json !== undefined ? { structuredJson: structuredCapture.json } : {}),
		...(structuredRetried ? { structuredRetried } : {}),
	};
}

/**
 * Send a new prompt to an existing session (resume). A fresh run of the same
 * agent: the turn limit is resolved as `runAgent` resolves it and counted from
 * this prompt (#368).
 */
export async function resumeAgent(
	session: AgentSession,
	prompt: string,
	options: Pick<
		RunOptions,
		| "maxTurns"
		| "requiredTools"
		| "onTurnEnd"
		| "onTextDelta"
		| "onModelCall"
		| "onToolActivity"
		| "onAssistantMessage"
		| "onAssistantUsage"
		| "onCompaction"
		| "signal"
		| "backgroundWake"
	> & {
		/** The agent's type, for its own `max_turns`. */
		type: SubagentType;
		/** The Plan policy the manager decided for this run; required tools it blocks are refused. */
		planPolicy?: PlanToolPolicy;
	},
): Promise<{ text: string; failure?: string } & Pick<RunResult, "aborted" | "steered">> {
	// The choke point: every resume reaches here, so callers that skipped an earlier check are still refused.
	const resumeToolRefusal = validateResumeTools({
		type: options.type,
		agentConfig: getAgentConfig(options.type),
		session,
		requiredTools: options.requiredTools,
		planPolicy: options.planPolicy,
	});
	if (resumeToolRefusal !== undefined) throw new Error(resumeToolRefusal);
	// A persisted session is written only under its writer claim (#1247), held for this run.
	const file = session.sessionManager?.getSessionFile?.();
	const claim = file ? claimTranscript(file) : undefined;
	try {
		// Written through a link: the claim covers a path these writes may leave.
		if (claim && claim.file !== file) {
			throw new Error(`child session is written through a link, not at its claimed path ${claim.file}: ${file}`);
		}
		// Detect foreign writes since this in-memory session last settled (#1424).
		if (claim) verifySessionWatermark(session, claim.file);
		try {
			return await resumeClaimedAgent(session, prompt, options);
		} finally {
			if (claim) recordSessionWatermark(session, claim.file);
		}
	} finally {
		claim?.release();
	}
}

async function resumeClaimedAgent(
	session: AgentSession,
	prompt: string,
	options: Parameters<typeof resumeAgent>[2],
): Promise<{ text: string; failure?: string } & Pick<RunResult, "aborted" | "steered">> {
	// Boundary for the history fallback: the session already holds prior turns,
	// so only assistant text produced by THIS resume prompt counts as its output
	// — a failed resume must not surface the previous turn's answer (#144).
	const startLen = session.messages.length;
	const collector = collectResponseText(session);
	const cleanupAbort = forwardAbortSignal(session, options.signal);
	const run = observeRun(session, {
		...options,
		maxTurns: resolveEffectiveMaxTurns(options.maxTurns, getAgentConfig(options.type)?.maxTurns),
	});

	const childMonitors = getChildMonitors(session);
	childMonitors?.beginRun({ isPlanning: () => Boolean(options.planPolicy) });
	try {
		// Already aborted: not prompted, as in `runAgent`.
		if (options.signal?.aborted !== true) await promptChild(session, prompt);
		await drainBackgroundWakes(session, options.backgroundWake, run, startLen, options.signal);
	} finally {
		childMonitors?.endRun();
		await childMonitors?.stopActive();
		collector.unsubscribe();
		run.unsubscribe();
		cleanupAbort();
	}
	selectionChecks.get(session)?.();

	const stale = staleCtxOutcome(session, startLen);
	const outcome = settleTurnCap(session, startLen, run);
	const failure = stale?.failure ?? outcome.failure;
	const text = collector.getText().trim() || getLastAssistantText(session, startLen);
	const streamed = collector.getText().trim() || collector.getPreviousText().trim();
	return {
		text: failure
			? failureText(
					session,
					startLen,
					streamed || text,
					stale?.partial ?? partialProgress(session, startLen),
					collector.hasLaterTool(),
					Boolean(streamed),
				)
			: text,
		failure,
		aborted: outcome.aborted,
		steered: run.steered,
	};
}

/**
 * Send a steering message to a running subagent.
 * The message will interrupt the agent after its current tool execution.
 */
export async function steerAgent(session: AgentSession, message: string): Promise<void> {
	await session.steer(message);
}

/**
 * Get the subagent's conversation messages as formatted text.
 */
export function getAgentConversation(session: AgentSession): string {
	const parts: string[] = [];

	for (const msg of session.messages) {
		if (msg.role === "user") {
			const text = typeof msg.content === "string" ? msg.content : extractText(msg.content);
			if (text.trim()) parts.push(`[User]: ${text.trim()}`);
		} else if (msg.role === "assistant") {
			const textParts: string[] = [];
			const toolCalls: string[] = [];
			for (const c of msg.content) {
				if (c.type === "text" && c.text) textParts.push(c.text);
				else if (c.type === "toolCall")
					toolCalls.push(`  Tool: ${(c as any).name ?? (c as any).toolName ?? "unknown"}`);
			}
			if (textParts.length > 0) parts.push(`[Assistant]: ${textParts.join("\n")}`);
			if (toolCalls.length > 0) parts.push(`[Tool Calls]:\n${toolCalls.join("\n")}`);
		} else if (msg.role === "toolResult") {
			const text = extractText(msg.content);
			const truncated = text.length > 200 ? `${text.slice(0, 200)}...` : text;
			parts.push(`[Tool Result (${msg.toolName})]: ${truncated}`);
		}
	}

	return parts.join("\n\n");
}

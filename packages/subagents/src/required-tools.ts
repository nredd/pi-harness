/**
 * required-tools.ts — Pre-flight and post-bind tool-availability checks for child spawns and resumes.
 *
 * Keeps three failure modes from starting a child that cannot do its job:
 *   1. An agent definition whose `tools:` frontmatter names an unknown built-in.
 *   2. A dispatcher's `required_tools` list naming any tool the child will not have.
 *   3. A required tool the run's Plan gate refuses on every call (#1535).
 *
 * Strictly a precondition check — never grants tools to a restricted agent.
 */

import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { LIST_AGENTS } from "./agent-roster.ts";
import { BUILTIN_TOOL_NAMES } from "./agent-types.ts";
import { withMemoryTools } from "./memory-tools.ts";
import { PLAN_SHELL_PROBE_INPUTS, type PlanToolPolicy, planGateReason } from "./plan-mode-children.ts";
import { assertValidRequiredTools } from "./required-tools-input.ts";
import { STRUCTURED_OUTPUT_TOOL_NAME } from "./structured-output.ts";
import type { AgentConfig } from "./types.ts";

const NESTED_DELEGATION_TOOL_NAMES = ["Agent", "get_subagent_result", "steer_subagent", "stop_subagent"] as const;
const BLOCKED_WORKFLOW_TOOL_NAMES: ReadonlySet<string> = new Set(["SubagentWorkflow", "Workflow", "workflow"]);
const EXCLUDED_ORCHESTRATION_TOOL_NAMES: ReadonlySet<string> = new Set([
	...NESTED_DELEGATION_TOOL_NAMES,
	"SubagentWorkflow",
	LIST_AGENTS,
]);

const LATE_REGISTRATION_HINT = "Extension tools must be registered by the end of session_start.";

/** Live scope resolvers registered by `installExtensionToolScope`, read on post-bind and resume checks. */
const sessionScopeCheckers = new WeakMap<AgentSession, () => Set<string>>();

export function registerSessionToolScope(session: AgentSession, inScope: () => Set<string>): void {
	sessionScopeCheckers.set(session, inScope);
}

/** How the child's Plan hook judges a call: its working directory and the tools Plan never gates. */
export interface SessionPlanScope {
	cwd: string;
	exempt: ReadonlySet<string>;
	ownedBuiltin?: (toolName: string) => boolean;
}

/** Plan hook inputs registered by the runner, read when a required tool is checked against a Plan policy. */
const sessionPlanScopes = new WeakMap<AgentSession, SessionPlanScope>();

export function registerSessionPlanScope(session: AgentSession, scope: SessionPlanScope): void {
	sessionPlanScopes.set(session, scope);
}

/** Trim, drop blanks, and deduplicate while preserving caller order. Throws on a malformed shape. */
export function normalizeRequiredTools(tools: readonly string[] | null | undefined): string[] | undefined {
	assertValidRequiredTools(tools);
	if (!tools?.length) return undefined;
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of tools) {
		const name = raw.trim();
		if (!name || seen.has(name)) continue;
		seen.add(name);
		out.push(name);
	}
	return out.length > 0 ? out : undefined;
}

/** Plain entries in an agent definition's `tools:` that are not known built-ins (or opt-in `list_agents`). */
export function findUnknownBuiltinTools(config: Pick<AgentConfig, "builtinToolNames"> | undefined): string[] {
	if (!config?.builtinToolNames?.length) return [];
	const known = new Set([...BUILTIN_TOOL_NAMES, LIST_AGENTS]);
	const seen = new Set<string>();
	const unknown: string[] = [];
	for (const name of config.builtinToolNames) {
		if (known.has(name) || seen.has(name)) continue;
		seen.add(name);
		unknown.push(name);
	}
	return unknown;
}

/** What the refused launch was: a fresh `start` or a `resume` of a live session. */
export type RefusalVerb = "start" | "resume";

export function formatUnknownBuiltinToolsError(
	type: string,
	unknown: readonly string[],
	verb: RefusalVerb = "start",
): string {
	const list = unknown.map((name) => `"${name}"`).join(", ");
	return unknown.length === 1
		? `Refused to ${verb} agent "${type}": tool ${list} in its definition is not a known built-in.`
		: `Refused to ${verb} agent "${type}": tools ${list} in its definition are not known built-ins.`;
}

export function formatMissingRequiredToolsError(
	type: string,
	missing: readonly string[],
	verb: RefusalVerb = "start",
): string {
	const list = missing.map((name) => `"${name}"`).join(", ");
	return missing.length === 1
		? `Refused to ${verb} agent "${type}": missing required tool ${list}.`
		: `Refused to ${verb} agent "${type}": missing required tools ${list}.`;
}

export function formatPlanBlockedRequiredToolsError(
	type: string,
	blocked: readonly string[],
	verb: RefusalVerb = "start",
): string {
	const list = blocked.map((name) => `"${name}"`).join(", ");
	const what = blocked.length === 1 ? `required tool ${list}` : `required tools ${list}`;
	return `Refused to ${verb} agent "${type}": Plan mode blocks ${what} on every call. Drop it from required_tools or leave Plan mode (/plan exit) first.`;
}

/**
 * Synchronous pre-flight check before worktree creation, queueing, or session setup.
 *
 * Refuses immediately when:
 *   - the agent definition names an unknown built-in tool;
 *   - a required tool is blocked in subagents (`SubagentWorkflow`, `Workflow`, `workflow`);
 *   - a required tool is on `disallowedTools` (except `StructuredOutput` when a schema is active);
 *   - a required built-in tool is absent from the agent's effective built-in set (including memory additions);
 *   - a required orchestration tool cannot be injected for this agent (`list_agents` needs both the
 *     `tools: list_agents` entry and `allowed_subagents`; `Agent` and its siblings also need nesting to
 *     be possible at this depth, which the runner passes as `nestingPossible`);
 *   - `extensions` are off (`isolated` or `extensions: false`) and a required tool is non-built-in.
 *
 * When extensions load, non-built-in required tools are deferred to {@link validateSessionRequiredTools}
 * after `session.bindExtensions()` so extension-provided tools can register first.
 */
export function validateStaticChildTools(input: {
	type: string;
	agentConfig: AgentConfig | undefined;
	fallbackConfig?: Pick<AgentConfig, "builtinToolNames" | "extensions">;
	isolated?: boolean;
	requiredTools?: readonly string[];
	hasStructuredOutput?: boolean;
	/**
	 * Whether the runtime will inject the nested delegation tools (`Agent` and siblings). The runner
	 * knows after the depth cap and `hasNestableTypes`; callers that cannot know leave it unset.
	 */
	nestingPossible?: boolean;
}): string | undefined {
	const unknown = findUnknownBuiltinTools(input.agentConfig);
	if (unknown.length > 0) return formatUnknownBuiltinToolsError(input.type, unknown);

	const required = normalizeRequiredTools(input.requiredTools);
	if (!required) return undefined;

	const baseBuiltins =
		input.agentConfig?.builtinToolNames ?? input.fallbackConfig?.builtinToolNames ?? BUILTIN_TOOL_NAMES;
	const disallowed = new Set(input.agentConfig?.disallowedTools ?? []);
	const toolNames = withMemoryTools(baseBuiltins, input.agentConfig).toolNames;
	const effectiveBuiltins = new Set(toolNames.filter((t) => !disallowed.has(t)));
	const effectiveIsolated = input.agentConfig?.isolated ?? input.isolated ?? false;
	const extensions = effectiveIsolated
		? false
		: (input.agentConfig?.extensions ?? input.fallbackConfig?.extensions ?? true);
	const noExtensions = extensions === false;

	const possibleInjected = new Set<string>();
	if (input.hasStructuredOutput) possibleInjected.add(STRUCTURED_OUTPUT_TOOL_NAME);
	if (!effectiveIsolated) {
		// Mirrors `createRosterTools`: the roster needs BOTH the `tools: list_agents` entry and `allowed_subagents`.
		const wantsRoster =
			input.agentConfig?.allowedSubagents !== undefined &&
			input.agentConfig.builtinToolNames?.includes(LIST_AGENTS) === true;
		if (wantsRoster && !disallowed.has(LIST_AGENTS)) possibleInjected.add(LIST_AGENTS);
		if (input.agentConfig?.allowedSubagents !== undefined && input.nestingPossible !== false) {
			for (const name of NESTED_DELEGATION_TOOL_NAMES) {
				if (!disallowed.has(name)) possibleInjected.add(name);
			}
		}
	}

	const knownBuiltins = new Set(BUILTIN_TOOL_NAMES);
	const missing: string[] = [];
	for (const name of required) {
		if (BLOCKED_WORKFLOW_TOOL_NAMES.has(name)) {
			missing.push(name);
			continue;
		}
		if (name === STRUCTURED_OUTPUT_TOOL_NAME && input.hasStructuredOutput) continue;
		if (disallowed.has(name)) {
			missing.push(name);
			continue;
		}
		if (knownBuiltins.has(name)) {
			if (!effectiveBuiltins.has(name)) missing.push(name);
			continue;
		}
		if (EXCLUDED_ORCHESTRATION_TOOL_NAMES.has(name)) {
			if (!possibleInjected.has(name)) missing.push(name);
			continue;
		}
		if (noExtensions) {
			missing.push(name);
		}
	}
	return missing.length > 0 ? formatMissingRequiredToolsError(input.type, missing) : undefined;
}

/** What a required-tools check needs from a bound session and the run it belongs to. */
interface SessionRequiredToolsInput {
	type: string;
	session: Pick<AgentSession, "getAllTools" | "getActiveToolNames">;
	requiredTools?: readonly string[];
	verb?: RefusalVerb;
	/** The Plan policy this run will be under; unset when it is not planning. */
	planPolicy?: PlanToolPolicy;
}

/**
 * Verify every required tool against a bound session (post-bind spawn or live resume).
 *
 * A tool counts as available iff it is registered on the session, allowed by the
 * session's live extension scope (when installed), and not blocked in subagents. A
 * `deferred` or `codemode`-exposed tool must also be active, or have an active
 * `codemode`/`tool_search` bridge in scope. With a `planPolicy` (the run's Plan gate), a
 * tool the policy refuses is refused too; shell tools are probed with benign reviewed commands so
 * only a tool-level block counts. A `codemode`/`tool_search` bridge the policy blocks is no bridge.
 * For a spawn this runs after `bindExtensions` and before the first prompt, so an extension
 * tool must be registered by the end of `session_start`; one that registers later (e.g. in
 * `before_agent_start`) is refused.
 */
export function validateSessionRequiredTools(input: SessionRequiredToolsInput): string | undefined {
	const required = normalizeRequiredTools(input.requiredTools);
	if (!required) return undefined;

	const hasToolList = typeof input.session.getAllTools === "function";
	const tools = hasToolList ? input.session.getAllTools() : [];
	const active = new Set(input.session.getActiveToolNames?.() ?? []);
	const registered = new Set(hasToolList ? tools.map((t) => t.name) : active);
	const scopeFn = sessionScopeCheckers.get(input.session as AgentSession);
	const scope = scopeFn ? scopeFn() : undefined;
	const inScope = (name: string) => scope === undefined || scope.has(name);
	// A bridge Plan blocks at the tool level is no route to a deferred tool.
	const bridgeAvailable = ["codemode", "tool_search"].some(
		(name) => active.has(name) && inScope(name) && !planBlocks(input, tools, name),
	);
	// `hidden` is registered but unreachable: activating it has no effect, and no bridge reaches it.
	const hidden = new Set(tools.filter((tool) => tool.exposure === "hidden").map((tool) => tool.name));
	const deferred = new Set(
		tools.filter((tool) => tool.exposure === "deferred" || tool.exposure === "codemode").map((tool) => tool.name),
	);

	const missing = required.filter(
		(name) =>
			BLOCKED_WORKFLOW_TOOL_NAMES.has(name) ||
			!registered.has(name) ||
			hidden.has(name) ||
			!inScope(name) ||
			(deferred.has(name) && !active.has(name) && !bridgeAvailable),
	);
	if (missing.length === 0) return planBlockedRefusal(input, required, tools);
	const knownBuiltins = new Set<string>(BUILTIN_TOOL_NAMES);
	const message = formatMissingRequiredToolsError(input.type, missing, input.verb);
	// Only an extension tool that simply is not registered (yet) can be a late registrant: never a
	// built-in (even a casing typo like "Bash"), a workflow tool or one of our own orchestration tools.
	const builtinsLower = new Set([...knownBuiltins].map((name) => name.toLowerCase()));
	const mayBeLate = missing.some(
		(name) =>
			!registered.has(name) &&
			!knownBuiltins.has(name) &&
			!builtinsLower.has(name.toLowerCase()) &&
			!BLOCKED_WORKFLOW_TOOL_NAMES.has(name) &&
			!EXCLUDED_ORCHESTRATION_TOOL_NAMES.has(name),
	);
	return mayBeLate ? `${message} ${LATE_REGISTRATION_HINT}` : message;
}

/**
 * Whether the run's Plan gate refuses `toolName` at the tool level, whatever the input. A shell
 * tool is probed with benign reviewed inputs and counts only when every probe is refused with one
 * reason; an input-dependent per-command refusal differs between probes (or admits them).
 */
function planBlocks(
	input: SessionRequiredToolsInput,
	tools: ReturnType<AgentSession["getAllTools"]>,
	toolName: string,
): boolean {
	if (!input.planPolicy) return false;
	if (toolName === "monitor_start" || toolName === "monitor_stop") return true;
	const scope = sessionPlanScopes.get(input.session as AgentSession);
	const gate = { policy: input.planPolicy };
	const exempt = scope?.exempt ?? new Set<string>();
	const reasons = (PLAN_SHELL_PROBE_INPUTS.get(toolName) ?? [{}]).map((probe) =>
		planGateReason(gate, { toolName, input: probe, cwd: scope?.cwd ?? "" }, () => tools, exempt, scope?.ownedBuiltin),
	);
	return reasons[0] !== undefined && reasons.every((reason) => reason === reasons[0]);
}

/** Required tools the run's Plan gate refuses whatever the input, as a refusal message. */
function planBlockedRefusal(
	input: SessionRequiredToolsInput,
	required: readonly string[],
	tools: ReturnType<AgentSession["getAllTools"]>,
): string | undefined {
	const blocked = required.filter((toolName) => planBlocks(input, tools, toolName));
	return blocked.length > 0 ? formatPlanBlockedRequiredToolsError(input.type, blocked, input.verb) : undefined;
}

/** Validate a live resume before touching record state or prompting the session. */
export function validateResumeTools(
	input: Omit<SessionRequiredToolsInput, "verb"> & { agentConfig: AgentConfig | undefined },
): string | undefined {
	const unknown = findUnknownBuiltinTools(input.agentConfig);
	if (unknown.length > 0) return formatUnknownBuiltinToolsError(input.type, unknown, "resume");
	return validateSessionRequiredTools({ ...input, verb: "resume" });
}

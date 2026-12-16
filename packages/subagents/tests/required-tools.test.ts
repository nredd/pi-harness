import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { type PlanToolPolicy, queryPlanPolicy } from "../src/plan-mode-children.ts";
import {
	findUnknownBuiltinTools,
	formatMissingRequiredToolsError,
	formatPlanBlockedRequiredToolsError,
	formatUnknownBuiltinToolsError,
	normalizeRequiredTools,
	registerSessionPlanScope,
	registerSessionToolScope,
	validateResumeTools,
	validateSessionRequiredTools,
	validateStaticChildTools,
} from "../src/required-tools.ts";
import type { AgentConfig } from "../src/types.ts";

function makeConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
	return {
		name: "worker",
		description: "test worker",
		extensions: true,
		skills: true,
		systemPrompt: "work",
		promptMode: "replace",
		...overrides,
	};
}

describe("normalizeRequiredTools", () => {
	it("returns undefined for undefined, empty, or blank-only arrays", () => {
		expect(normalizeRequiredTools(undefined)).toBeUndefined();
		expect(normalizeRequiredTools([])).toBeUndefined();
		expect(normalizeRequiredTools(["", "   "])).toBeUndefined();
	});

	it("trims, drops blanks, and deduplicates while preserving order", () => {
		expect(normalizeRequiredTools([" bash ", "", "read", "bash", "  grep  "])).toEqual(["bash", "read", "grep"]);
	});
});

describe("normalizeRequiredTools input shapes", () => {
	it("treats null as unset", () => {
		expect(normalizeRequiredTools(null as any)).toBeUndefined();
	});

	it.each([
		["a bare string", "bash"],
		["a number", 3],
		["a plain object", { 0: "bash" }],
		["an array with a non-string entry", ["bash", 1]],
		["an array with a null entry", [null]],
	])("rejects %s with a curated error instead of splitting, throwing raw or dropping it", (_label, value) => {
		expect(() => normalizeRequiredTools(value as any)).toThrow("required_tools must be an array of tool name strings");
	});
});

describe("findUnknownBuiltinTools", () => {
	it("returns empty for undefined or valid built-in lists including list_agents", () => {
		expect(findUnknownBuiltinTools(undefined)).toEqual([]);
		expect(findUnknownBuiltinTools({ builtinToolNames: [] })).toEqual([]);
		expect(findUnknownBuiltinTools({ builtinToolNames: ["read", "bash", "list_agents"] })).toEqual([]);
	});

	it("returns deduplicated unknown built-in tool names in order", () => {
		expect(findUnknownBuiltinTools({ builtinToolNames: ["read", "reed", "edt", "reed"] })).toEqual(["reed", "edt"]);
	});
});

describe("error formatters", () => {
	it("formats singular and plural unknown built-in errors", () => {
		expect(formatUnknownBuiltinToolsError("Explore", ["reed"])).toBe(
			'Refused to start agent "Explore": tool "reed" in its definition is not a known built-in.',
		);
		expect(formatUnknownBuiltinToolsError("Explore", ["reed", "edt"])).toBe(
			'Refused to start agent "Explore": tools "reed", "edt" in its definition are not known built-ins.',
		);
	});

	it("formats singular and plural missing required tool errors", () => {
		expect(formatMissingRequiredToolsError("Explore", ["bash"])).toBe(
			'Refused to start agent "Explore": missing required tool "bash".',
		);
		expect(formatMissingRequiredToolsError("Explore", ["bash", "edit"])).toBe(
			'Refused to start agent "Explore": missing required tools "bash", "edit".',
		);
	});
});

describe("validateStaticChildTools", () => {
	it("refuses unknown built-in tools in the agent definition even without requiredTools", () => {
		expect(
			validateStaticChildTools({
				type: "bad",
				agentConfig: makeConfig({ builtinToolNames: ["read", "bogus"] }),
			}),
		).toBe('Refused to start agent "bad": tool "bogus" in its definition is not a known built-in.');
	});

	it("returns undefined when no requiredTools are specified and definition is valid", () => {
		expect(
			validateStaticChildTools({
				type: "Explore",
				agentConfig: makeConfig({ builtinToolNames: ["read", "grep"], extensions: false }),
			}),
		).toBeUndefined();
	});

	it("refuses workflow tools blocked in subagents", () => {
		expect(
			validateStaticChildTools({
				type: "worker",
				agentConfig: makeConfig(),
				requiredTools: ["SubagentWorkflow", "Workflow", "workflow"],
			}),
		).toBe('Refused to start agent "worker": missing required tools "SubagentWorkflow", "Workflow", "workflow".');
	});

	it("handles StructuredOutput with and without hasStructuredOutput, even when disallowed", () => {
		expect(
			validateStaticChildTools({
				type: "worker",
				agentConfig: makeConfig({ extensions: false, disallowedTools: ["StructuredOutput"] }),
				requiredTools: ["StructuredOutput"],
				hasStructuredOutput: true,
			}),
		).toBeUndefined();

		expect(
			validateStaticChildTools({
				type: "worker",
				agentConfig: makeConfig({ extensions: false }),
				requiredTools: ["StructuredOutput"],
				hasStructuredOutput: false,
			}),
		).toBe('Refused to start agent "worker": missing required tool "StructuredOutput".');
	});

	it("refuses tools listed in disallowedTools", () => {
		expect(
			validateStaticChildTools({
				type: "worker",
				agentConfig: makeConfig({ disallowedTools: ["bash", "mcp_search"] }),
				requiredTools: ["bash", "mcp_search"],
			}),
		).toBe('Refused to start agent "worker": missing required tools "bash", "mcp_search".');
	});

	it("refuses built-in tools omitted from builtinToolNames even when extensions are enabled", () => {
		expect(
			validateStaticChildTools({
				type: "Explore",
				agentConfig: makeConfig({ builtinToolNames: ["read", "grep"], extensions: true }),
				requiredTools: ["read", "bash"],
			}),
		).toBe('Refused to start agent "Explore": missing required tool "bash".');
	});

	it("accounts for memory tool additions (read-only and read-write)", () => {
		// Read-only memory adds `read`
		expect(
			validateStaticChildTools({
				type: "mem-ro",
				agentConfig: makeConfig({ builtinToolNames: ["grep"], memory: "project", extensions: false }),
				requiredTools: ["read"],
			}),
		).toBeUndefined();

		// Read-only memory does not add `write`
		expect(
			validateStaticChildTools({
				type: "mem-ro",
				agentConfig: makeConfig({ builtinToolNames: ["grep"], memory: "project", extensions: false }),
				requiredTools: ["write"],
			}),
		).toBe('Refused to start agent "mem-ro": missing required tool "write".');

		// Read-write memory adds `read` and `write` when `edit` is present
		expect(
			validateStaticChildTools({
				type: "mem-rw",
				agentConfig: makeConfig({ builtinToolNames: ["edit"], memory: "project", extensions: false }),
				requiredTools: ["read", "write", "edit"],
			}),
		).toBeUndefined();

		// Already has all memory tools → no extra added
		expect(
			validateStaticChildTools({
				type: "mem-full",
				agentConfig: makeConfig({ builtinToolNames: ["read", "write", "edit"], memory: "project", extensions: false }),
				requiredTools: ["read", "write", "edit"],
			}),
		).toBeUndefined();
	});

	it("falls back to fallbackConfig or BUILTIN_TOOL_NAMES when agentConfig is undefined", () => {
		expect(
			validateStaticChildTools({
				type: "fallback",
				agentConfig: undefined,
				fallbackConfig: { builtinToolNames: ["read"], extensions: false },
				requiredTools: ["bash"],
			}),
		).toBe('Refused to start agent "fallback": missing required tool "bash".');

		expect(
			validateStaticChildTools({
				type: "bare",
				agentConfig: undefined,
				requiredTools: ["bash"],
			}),
		).toBeUndefined();
	});

	it("checks orchestration tools against allowedSubagents, list_agents opt-in, and isolation", () => {
		// Not opted in → refused
		expect(
			validateStaticChildTools({
				type: "plain",
				agentConfig: makeConfig(),
				requiredTools: ["Agent", "list_agents"],
			}),
		).toBe('Refused to start agent "plain": missing required tools "Agent", "list_agents".');

		// list_agents needs BOTH opt-ins (the `tools: list_agents` entry and `allowed_subagents`)
		expect(
			validateStaticChildTools({
				type: "roster",
				agentConfig: makeConfig({ builtinToolNames: ["read", "list_agents"], extensions: false }),
				requiredTools: ["list_agents"],
			}),
		).toBe('Refused to start agent "roster": missing required tool "list_agents".');
		expect(
			validateStaticChildTools({
				type: "parent",
				agentConfig: makeConfig({ allowedSubagents: "all", extensions: false }),
				requiredTools: ["list_agents"],
			}),
		).toBe('Refused to start agent "parent": missing required tool "list_agents".');
		expect(
			validateStaticChildTools({
				type: "parent",
				agentConfig: makeConfig({
					allowedSubagents: "all",
					builtinToolNames: ["read", "list_agents"],
					extensions: false,
				}),
				requiredTools: ["Agent", "list_agents"],
			}),
		).toBeUndefined();

		expect(
			validateStaticChildTools({
				type: "parent",
				agentConfig: makeConfig({
					allowedSubagents: "all",
					builtinToolNames: ["read", "list_agents"],
					disallowedTools: ["Agent", "list_agents"],
				}),
				requiredTools: ["Agent", "list_agents"],
			}),
		).toBe('Refused to start agent "parent": missing required tools "Agent", "list_agents".');

		expect(
			validateStaticChildTools({
				type: "parent",
				agentConfig: makeConfig({ allowedSubagents: "all" }),
				isolated: true,
				requiredTools: ["Agent"],
			}),
		).toBe('Refused to start agent "parent": missing required tool "Agent".');
	});

	it("refuses non-built-in tools when isolated or extensions: false, and defers when extensions load", () => {
		expect(
			validateStaticChildTools({
				type: "Explore",
				agentConfig: makeConfig({ extensions: false }),
				requiredTools: ["mcp_search"],
			}),
		).toBe('Refused to start agent "Explore": missing required tool "mcp_search".');

		expect(
			validateStaticChildTools({
				type: "worker",
				agentConfig: makeConfig({ isolated: true }),
				requiredTools: ["mcp_search"],
			}),
		).toBe('Refused to start agent "worker": missing required tool "mcp_search".');

		expect(
			validateStaticChildTools({
				type: "worker",
				agentConfig: makeConfig({ extensions: true }),
				requiredTools: ["mcp_search"],
			}),
		).toBeUndefined();
	});
});

describe("validateSessionRequiredTools and validateResumeTools", () => {
	it("refuses deferred tools without an active bridge", () => {
		const session = {
			getAllTools: vi.fn(() => [{ name: "mcp__srv__lookup", exposure: "deferred" }] as any),
			getActiveToolNames: vi.fn(() => []),
		};
		expect(validateSessionRequiredTools({ type: "worker", session, requiredTools: ["mcp__srv__lookup"] })).toContain(
			'missing required tool "mcp__srv__lookup"',
		);
	});

	it.each(["codemode", "tool_search"])("accepts deferred tools with an active %s bridge in scope", (bridge) => {
		const session = {
			getAllTools: vi.fn(() => [{ name: "mcp__srv__lookup", exposure: "codemode" }, { name: bridge }] as any),
			getActiveToolNames: vi.fn(() => [bridge]),
		};
		registerSessionToolScope(session as unknown as AgentSession, () => new Set(["mcp__srv__lookup", bridge]));
		expect(
			validateSessionRequiredTools({ type: "worker", session, requiredTools: ["mcp__srv__lookup"] }),
		).toBeUndefined();
		registerSessionToolScope(session as unknown as AgentSession, () => new Set(["mcp__srv__lookup"]));
		expect(validateSessionRequiredTools({ type: "worker", session, requiredTools: ["mcp__srv__lookup"] })).toContain(
			"missing required tool",
		);
	});

	it("returns undefined when requiredTools is empty", () => {
		const session = { getAllTools: vi.fn(() => []), getActiveToolNames: vi.fn(() => []) };
		expect(validateSessionRequiredTools({ type: "worker", session })).toBeUndefined();
	});

	it("checks registered tools from getAllTools and refuses blocked workflow tools even if registered", () => {
		const session = {
			getAllTools: vi.fn(() => [{ name: "read" }, { name: "mcp_search" }, { name: "SubagentWorkflow" }] as any),
			getActiveToolNames: vi.fn(() => ["read"]),
		};
		expect(
			validateSessionRequiredTools({ type: "worker", session, requiredTools: ["read", "mcp_search"] }),
		).toBeUndefined();
		expect(
			validateSessionRequiredTools({
				type: "worker",
				session,
				requiredTools: ["read", "bash", "SubagentWorkflow"],
			}),
		).toBe('Refused to start agent "worker": missing required tools "bash", "SubagentWorkflow".');
	});

	it("falls back to getActiveToolNames when getAllTools is absent, and handles neither", () => {
		const activeOnly = {
			getAllTools: undefined as any,
			getActiveToolNames: vi.fn(() => ["read"]),
		};
		expect(
			validateSessionRequiredTools({ type: "worker", session: activeOnly, requiredTools: ["read"] }),
		).toBeUndefined();
		expect(validateSessionRequiredTools({ type: "worker", session: activeOnly, requiredTools: ["bash"] })).toBe(
			'Refused to start agent "worker": missing required tool "bash".',
		);

		const bare = { getAllTools: undefined as any, getActiveToolNames: undefined as any };
		expect(validateSessionRequiredTools({ type: "worker", session: bare, requiredTools: ["read"] })).toBe(
			'Refused to start agent "worker": missing required tool "read".',
		);
	});

	it("respects the live extension scope registered via registerSessionToolScope", () => {
		const session = {
			getAllTools: vi.fn(() => [{ name: "read" }, { name: "muted_ext" }] as any),
			getActiveToolNames: vi.fn(() => ["read"]),
		} as unknown as AgentSession;
		registerSessionToolScope(session, () => new Set(["read"]));

		expect(validateSessionRequiredTools({ type: "worker", session, requiredTools: ["muted_ext"] })).toBe(
			'Refused to start agent "worker": missing required tool "muted_ext".',
		);
		registerSessionToolScope(session, () => new Set(["read", "muted_ext"]));
		expect(validateSessionRequiredTools({ type: "worker", session, requiredTools: ["muted_ext"] })).toBeUndefined();
	});

	it("tells the caller extension tools must register by the end of session_start", () => {
		const session = {
			getAllTools: vi.fn(() => [{ name: "read" }] as any),
			getActiveToolNames: vi.fn(() => ["read"]),
		};
		expect(validateSessionRequiredTools({ type: "worker", session, requiredTools: ["mcp_search"] })).toBe(
			'Refused to start agent "worker": missing required tool "mcp_search". Extension tools must be registered by the end of session_start.',
		);
		expect(validateSessionRequiredTools({ type: "worker", session, requiredTools: ["bash"] })).toBe(
			'Refused to start agent "worker": missing required tool "bash".',
		);
	});

	it("omits the late-registration hint for orchestration tools and for casing typos of built-ins", () => {
		const session = {
			getAllTools: vi.fn(() => [{ name: "read" }] as any),
			getActiveToolNames: vi.fn(() => ["read"]),
		};
		expect(validateSessionRequiredTools({ type: "worker", session, requiredTools: ["Agent", "list_agents"] })).toBe(
			'Refused to start agent "worker": missing required tools "Agent", "list_agents".',
		);
		expect(validateSessionRequiredTools({ type: "worker", session, requiredTools: ["Bash"] })).toBe(
			'Refused to start agent "worker": missing required tool "Bash".',
		);
		// A genuine unknown name next to them still gets the hint.
		expect(validateSessionRequiredTools({ type: "worker", session, requiredTools: ["Bash", "mcp_search"] })).toMatch(
			/registered by the end of session_start\.$/,
		);
	});

	it("words a refused resume as a resume", () => {
		const session = {
			getAllTools: vi.fn(() => [{ name: "read" }] as any),
			getActiveToolNames: vi.fn(() => ["read"]),
		};
		expect(validateResumeTools({ type: "worker", agentConfig: undefined, session, requiredTools: ["bash"] })).toBe(
			'Refused to resume agent "worker": missing required tool "bash".',
		);
		expect(
			validateResumeTools({
				type: "broken",
				agentConfig: makeConfig({ builtinToolNames: ["nonexistent"] }),
				session,
			}),
		).toBe('Refused to resume agent "broken": tool "nonexistent" in its definition is not a known built-in.');
		expect(formatMissingRequiredToolsError("w", ["bash"], "resume")).toBe(
			'Refused to resume agent "w": missing required tool "bash".',
		);
	});

	it("refuses delegation tools when the runtime reports nesting unavailable", () => {
		const config = makeConfig({ allowedSubagents: "all", extensions: false });
		expect(validateStaticChildTools({ type: "p", agentConfig: config, requiredTools: ["Agent"] })).toBeUndefined();
		expect(
			validateStaticChildTools({ type: "p", agentConfig: config, requiredTools: ["Agent"], nestingPossible: false }),
		).toBe('Refused to start agent "p": missing required tool "Agent".');
	});

	it("validateResumeTools refuses unknown built-ins in definition and missing required tools on session", () => {
		const session = {
			getAllTools: vi.fn(() => [{ name: "read" }] as any),
			getActiveToolNames: vi.fn(() => ["read"]),
		};
		expect(
			validateResumeTools({
				type: "broken",
				agentConfig: makeConfig({ builtinToolNames: ["read", "nonexistent"] }),
				session,
			}),
		).toBe('Refused to resume agent "broken": tool "nonexistent" in its definition is not a known built-in.');

		expect(
			validateResumeTools({
				type: "Explore",
				agentConfig: makeConfig({ builtinToolNames: ["read"] }),
				session,
				requiredTools: ["bash"],
			}),
		).toBe('Refused to resume agent "Explore": missing required tool "bash".');

		expect(
			validateResumeTools({
				type: "Explore",
				agentConfig: makeConfig({ builtinToolNames: ["read"] }),
				session,
				requiredTools: ["read"],
			}),
		).toBeUndefined();
	});
});

describe("required tools under a Plan policy (#1535)", () => {
	const tools = ["read", "edit", "write", "bash", "powershell", "ssh_exec", "Agent", "alpha_lookup"];
	const planSession = () => ({
		getAllTools: vi.fn(
			() =>
				tools.map((name) => ({
					name,
					sourceInfo: name === "Agent" ? { source: "sdk", path: "<sdk:Agent>" } : { source: "builtin" },
				})) as any,
		),
		getActiveToolNames: vi.fn(() => [...tools]),
	});
	const seen: Array<{ toolName: string; input: unknown; cwd: string; source: string | undefined }> = [];
	// Refuses everything but `read`, as a fail-closed Plan answer does, so only exemptions pass.
	const policy: PlanToolPolicy = ({ toolName, input, cwd, tool }) => {
		seen.push({ toolName, input, cwd, source: tool?.sourceInfo?.source });
		return toolName === "read" ? undefined : `Plan blocks ${toolName}`;
	};

	it("rechecks owned read provenance for required tools across resume", () => {
		const session = planSession();
		let owned = true;
		registerSessionPlanScope(session as unknown as AgentSession, {
			cwd: "/repo",
			exempt: new Set(),
			ownedBuiltin: () => owned,
		});
		const planPolicy = queryPlanPolicy({
			emit(_channel, data) {
				(data as { reply: (answer: unknown) => void }).reply({ version: 1, active: true });
			},
		});
		expect(
			validateSessionRequiredTools({ type: "worker", session, requiredTools: ["read"], planPolicy }),
		).toBeUndefined();
		owned = false;
		expect(
			validateResumeTools({ type: "worker", session, agentConfig: undefined, requiredTools: ["read"], planPolicy }),
		).toContain('Plan mode blocks required tool "read"');
	});

	it("refuses a Plan-blocked required tool with the session's own tool metadata", () => {
		seen.length = 0;
		const session = planSession();
		registerSessionPlanScope(session as unknown as AgentSession, { cwd: "/repo", exempt: new Set(["Agent"]) });
		expect(
			validateSessionRequiredTools({ type: "worker", session, requiredTools: ["read", "edit"], planPolicy: policy }),
		).toBe(
			'Refused to start agent "worker": Plan mode blocks required tool "edit" on every call. Drop it from required_tools or leave Plan mode (/plan exit) first.',
		);
		expect(seen).toEqual([
			{ toolName: "read", input: {}, cwd: "/repo", source: "builtin" },
			{ toolName: "edit", input: {}, cwd: "/repo", source: "builtin" },
		]);
	});

	it("passes tools the run's Plan hook exempts and shell tools whose benign probe the policy admits", () => {
		const session = planSession();
		registerSessionPlanScope(session as unknown as AgentSession, { cwd: "/repo", exempt: new Set(["Agent"]) });
		// Per-command shell checks refuse the empty call but admit a reviewed read-only command.
		const perCommand: PlanToolPolicy = ({ toolName, input }) =>
			toolName === "read" || (["bash", "powershell", "ssh_exec"].includes(toolName) && (input as any)?.command)
				? undefined
				: `Plan blocks ${toolName}`;
		expect(
			validateSessionRequiredTools({
				type: "worker",
				session,
				requiredTools: ["bash", "powershell", "ssh_exec", "Agent"],
				planPolicy: perCommand,
			}),
		).toBeUndefined();
	});

	it("refuses shell tools a tool-level Plan block refuses even for a benign command", () => {
		seen.length = 0;
		const session = planSession();
		expect(
			validateSessionRequiredTools({
				type: "worker",
				session,
				requiredTools: ["bash", "powershell", "ssh_exec"],
				planPolicy: policy,
			}),
		).toBe(formatPlanBlockedRequiredToolsError("worker", ["bash", "powershell", "ssh_exec"]));
		expect(seen.map(({ toolName, input }) => ({ toolName, input }))).toEqual([
			{ toolName: "bash", input: { command: "pwd" } },
			{ toolName: "powershell", input: { command: "Get-Location" } },
			{ toolName: "ssh_exec", input: { host: "probe-a", command: "pwd" } },
			{ toolName: "ssh_exec", input: { host: "probe-b", command: "pwd" } },
		]);
	});

	it("refuses monitor_start and monitor_stop under Plan even if a Plan policy would admit them", () => {
		const session = {
			getAllTools: vi.fn(() => [
				{ name: "monitor_start", exposure: "direct" },
				{ name: "monitor_stop", exposure: "direct" },
			]),
			getActiveToolNames: vi.fn(() => ["monitor_start", "monitor_stop"]),
		} as unknown as Pick<AgentSession, "getAllTools" | "getActiveToolNames">;
		const permissive: PlanToolPolicy = () => undefined;
		expect(
			validateSessionRequiredTools({
				type: "worker",
				session,
				requiredTools: ["monitor_start", "monitor_stop"],
				planPolicy: permissive,
			}),
		).toBe(formatPlanBlockedRequiredToolsError("worker", ["monitor_start", "monitor_stop"]));
	});

	it("passes ssh_exec when Plan refuses per host rather than per tool", () => {
		const session = planSession();
		const perHost: PlanToolPolicy = ({ toolName, input }) =>
			toolName === "ssh_exec" ? `host '${(input as any).host}' is not a configured ssh prefix` : undefined;
		expect(
			validateSessionRequiredTools({ type: "worker", session, requiredTools: ["ssh_exec"], planPolicy: perHost }),
		).toBeUndefined();
	});

	it("does not count a deferred tool's bridge when Plan blocks it", () => {
		const session = {
			getAllTools: vi.fn(
				() =>
					[
						{ name: "mcp__srv__lookup", exposure: "codemode", sourceInfo: { source: "builtin" } },
						{ name: "codemode", exposure: "direct", sourceInfo: { source: "builtin" } },
					] as any,
			),
			getActiveToolNames: vi.fn(() => ["codemode"]),
		};
		const blocksBridge: PlanToolPolicy = ({ toolName }) =>
			toolName === "codemode" ? "Plan blocks codemode" : undefined;
		expect(
			validateSessionRequiredTools({
				type: "worker",
				session,
				requiredTools: ["mcp__srv__lookup"],
				planPolicy: blocksBridge,
			}),
		).toBe('Refused to start agent "worker": missing required tool "mcp__srv__lookup".');
		expect(
			validateSessionRequiredTools({ type: "worker", session, requiredTools: ["mcp__srv__lookup"] }),
		).toBeUndefined();
	});

	it("refuses a hidden required tool, which no route can reach", () => {
		const session = {
			getAllTools: vi.fn(() => [{ name: "mcp__s__t", exposure: "hidden" }] as any),
			getActiveToolNames: vi.fn(() => ["codemode"]),
		};
		expect(validateSessionRequiredTools({ type: "worker", session, requiredTools: ["mcp__s__t"] })).toBe(
			'Refused to start agent "worker": missing required tool "mcp__s__t".',
		);
	});

	it("checks every tool when no Plan scope was registered, and lists each blocked one on resume", () => {
		const session = planSession();
		expect(
			validateResumeTools({
				type: "worker",
				agentConfig: undefined,
				session,
				requiredTools: ["write", "Agent", "alpha_lookup"],
				planPolicy: policy,
			}),
		).toBe(formatPlanBlockedRequiredToolsError("worker", ["write", "Agent", "alpha_lookup"], "resume"));
		expect(formatPlanBlockedRequiredToolsError("worker", ["write", "Agent"], "resume")).toContain(
			'Refused to resume agent "worker": Plan mode blocks required tools "write", "Agent" on every call.',
		);
	});

	it("reports a missing tool before consulting Plan, and ignores Plan when no policy is set", () => {
		const session = planSession();
		expect(
			validateSessionRequiredTools({ type: "worker", session, requiredTools: ["edit", "nope"], planPolicy: policy }),
		).toContain('missing required tool "nope"');
		expect(validateSessionRequiredTools({ type: "worker", session, requiredTools: ["edit"] })).toBeUndefined();
	});
});

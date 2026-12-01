import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
	findUnknownBuiltinTools,
	formatMissingRequiredToolsError,
	formatUnknownBuiltinToolsError,
	normalizeRequiredTools,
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

		// Opted into list_agents via builtinToolNames
		expect(
			validateStaticChildTools({
				type: "roster",
				agentConfig: makeConfig({ builtinToolNames: ["read", "list_agents"], extensions: false }),
				requiredTools: ["list_agents"],
			}),
		).toBeUndefined();

		// Opted into allowedSubagents → Agent and list_agents allowed unless isolated or disallowed
		expect(
			validateStaticChildTools({
				type: "parent",
				agentConfig: makeConfig({ allowedSubagents: "all", extensions: false }),
				requiredTools: ["Agent", "list_agents"],
			}),
		).toBeUndefined();

		expect(
			validateStaticChildTools({
				type: "parent",
				agentConfig: makeConfig({ allowedSubagents: "all", disallowedTools: ["Agent", "list_agents"] }),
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

	it("respects live extension scope registered via registerSessionToolScope or passed directly", () => {
		const session = {
			getAllTools: vi.fn(() => [{ name: "read" }, { name: "muted_ext" }] as any),
			getActiveToolNames: vi.fn(() => ["read"]),
		} as unknown as AgentSession;
		registerSessionToolScope(session, () => new Set(["read"]));

		expect(validateSessionRequiredTools({ type: "worker", session, requiredTools: ["muted_ext"] })).toBe(
			'Refused to start agent "worker": missing required tool "muted_ext".',
		);
		expect(
			validateSessionRequiredTools({
				type: "worker",
				session,
				requiredTools: ["muted_ext"],
				inScope: () => new Set(["read", "muted_ext"]),
			}),
		).toBeUndefined();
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
		).toBe('Refused to start agent "broken": tool "nonexistent" in its definition is not a known built-in.');

		expect(
			validateResumeTools({
				type: "Explore",
				agentConfig: makeConfig({ builtinToolNames: ["read"] }),
				session,
				requiredTools: ["bash"],
			}),
		).toBe('Refused to start agent "Explore": missing required tool "bash".');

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

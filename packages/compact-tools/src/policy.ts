import {
	DEFAULT_GROUP_KINDS,
	DEFAULT_TOOL_MODES,
	type DisplayMode,
	getConfig,
	normalizeDisplayMode,
	type ToolConfig,
} from "./config.ts";

export type Density = DisplayMode;

export interface ToolPolicy {
	/**
	 * compact: title only (1 content line)
	 * preview: title + one preview line (2 content lines)
	 * diff:    title + up to two changed lines (3 content lines)
	 * native:  hand the row back to the base renderer
	 */
	density: Density;
}

// Built-in densities come from the default configuration itself so the two
// lists cannot drift apart; the table only backs tools whose config entry was
// removed programmatically.
const BUILTIN_POLICY: Record<string, ToolPolicy> = Object.fromEntries(
	Object.entries(DEFAULT_TOOL_MODES).map(([name, mode]) => [name, { density: mode }]),
);

function fromToolConfig(config: ToolConfig | undefined, toolName: string): ToolPolicy | undefined {
	if (!config?.mode) return undefined;
	const density = normalizeDisplayMode(config.mode) ?? "compact";
	// diff is an edit-specific preview: one removed line plus one added line.
	// Other tools keep their normal one-line preview if an old/hand-written
	// config assigns diff to them.
	return { density: density === "diff" && toolName !== "edit" ? "preview" : density };
}

export function resolvePolicy(toolName: string): ToolPolicy {
	const config = getConfig();
	const exact = fromToolConfig(config.tools[toolName], toolName);
	if (exact) return exact;

	const colon = toolName.indexOf(":");
	if (colon > 0) {
		const subTool = fromToolConfig(config.tools[toolName.slice(0, colon)], toolName);
		if (subTool) return subTool;
	}

	const builtin = BUILTIN_POLICY[toolName];
	if (builtin) return builtin;

	const density = normalizeDisplayMode(config.default.mode ?? "preview") ?? "preview";
	return { density: density === "diff" ? "preview" : density };
}

/**
 * Whether one configured kind covers `toolName`. Exact names match as written;
 * `mcp` is shorthand for every MCP tool (Pi registers them as
 * `mcp__<server>__<tool>`), and a trailing `*` makes a prefix such as
 * `mcp__docs__*` cover one server's tools. A bare `*` is not a wildcard: it
 * would pull every compact tool (bash, write, …) into one group and contradict
 * the documented run boundaries.
 */
export function kindMatches(kind: string, toolName: string): boolean {
	if (kind === toolName) return true;
	if (kind === "mcp") return toolName.startsWith("mcp__");
	if (kind.length > 1 && kind.endsWith("*")) return toolName.startsWith(kind.slice(0, -1));
	return false;
}

/** The configured kind that covers `toolName`, or undefined when none does. */
export function matchKind(kinds: readonly string[], toolName: string): string | undefined {
	return kinds.find((kind) => kindMatches(kind, toolName));
}

export function isGroupKind(toolName: string): boolean {
	const config = getConfig();
	if (!config.grouping.enabled) return false;
	if (matchKind(config.grouping.kinds, toolName) === undefined) return false;
	// A native row is rendered by its base renderer and never goes through our
	// renderCall, so it can never own a group head. Registering it anyway would
	// leave the group with an unpaintable head and hide every following row.
	return resolvePolicy(toolName).density !== "native";
}

export function groupKindOrder(): readonly string[] {
	const kinds = getConfig().grouping.kinds;
	return kinds.length > 0 ? kinds : DEFAULT_GROUP_KINDS;
}

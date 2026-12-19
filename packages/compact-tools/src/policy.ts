import {
	DEFAULT_GROUP_KINDS,
	type DisplayMode,
	getConfig,
	NATIVE_DEFAULT_TOOLS,
	normalizeDisplayMode,
	type ToolConfig,
	type Verbosity,
} from "./config.ts";

/** Effective rendering density for a tool row. */
export type Density = DisplayMode;

/** Resolved display policy for a single tool name. */
export interface ToolPolicy {
	/**
	 * compact: title only (1 content line)
	 * preview: title + one preview line (2 content lines)
	 * diff:    title + up to two changed lines (3 content lines)
	 * native:  hand the row back to the base renderer
	 */
	density: Density;
}

const NATIVE_DEFAULT_SET = new Set<string>(NATIVE_DEFAULT_TOOLS);

function fromToolConfig(config: ToolConfig | undefined, toolName: string): ToolPolicy | undefined {
	if (!config?.mode) return undefined;
	const density = normalizeDisplayMode(config.mode) ?? "compact";
	// diff is an edit-specific preview: one removed line plus one added line.
	// Other tools keep their normal one-line preview if an old/hand-written
	// config assigns diff to them.
	return { density: density === "diff" && toolName !== "edit" ? "preview" : density };
}

/** Resolve the default display policy for `toolName` under `verbosity` when no explicit override applies. */
export function defaultPolicyFor(toolName: string, verbosity: Verbosity, fallbackMode?: string): ToolPolicy {
	if (verbosity === "high") return { density: "native" };
	if (NATIVE_DEFAULT_SET.has(toolName)) return { density: "native" };
	if (verbosity === "medium" && toolName === "edit") return { density: "diff" };
	const density = normalizeDisplayMode(fallbackMode ?? "compact") ?? "compact";
	return { density: density === "diff" && toolName !== "edit" ? "preview" : density };
}

/** Resolve the effective {@link ToolPolicy} for `toolName` from the active configuration. */
export function resolvePolicy(toolName: string): ToolPolicy {
	const config = getConfig();
	const exact = fromToolConfig(config.tools[toolName], toolName);
	if (exact) return exact;

	const colon = toolName.indexOf(":");
	if (colon > 0) {
		const subTool = fromToolConfig(config.tools[toolName.slice(0, colon)], toolName);
		if (subTool) return subTool;
	}

	return defaultPolicyFor(toolName, config.verbosity, config.default.mode);
}

/**
 * Whether one configured kind covers `toolName`. Exact names match as written;
 * `*` covers any compact tool call; `mcp` is shorthand for every MCP tool (Pi
 * registers them as `mcp__<server>__<tool>`), and a trailing `*` makes a prefix
 * such as `mcp__docs__*` or `git_*` cover a tool family.
 */
export function kindMatches(kind: string, toolName: string): boolean {
	if (kind === "*") return true;
	if (kind === toolName) return true;
	if (kind === "mcp") return toolName.startsWith("mcp__");
	if (kind.length > 1 && kind.endsWith("*")) return toolName.startsWith(kind.slice(0, -1));
	return false;
}

/** Return the configured kind that covers `toolName`, or `undefined` when none does. */
export function matchKind(kinds: readonly string[], toolName: string): string | undefined {
	return kinds.find((kind) => kindMatches(kind, toolName));
}

/** Return whether `toolName` participates in inter-message activity grouping under the active config. */
export function isGroupKind(toolName: string): boolean {
	const config = getConfig();
	if (!config.grouping.enabled) return false;
	const matched = matchKind(config.grouping.kinds, toolName);
	if (matched === undefined) return false;
	const density = resolvePolicy(toolName).density;
	// A native row is rendered by its base renderer and never goes through our
	// renderCall, so it can never own a group head. Registering it anyway would
	// leave the group with an unpaintable head and hide every following row.
	if (density === "native") return false;
	// Wildcard `*` groups consecutive compact calls while letting diff/preview rows stand alone.
	if (matched === "*") return density === "compact";
	return true;
}

/** Return the ordered list of configured grouping kinds, falling back to {@link DEFAULT_GROUP_KINDS}. */
export function groupKindOrder(): readonly string[] {
	const kinds = getConfig().grouping.kinds;
	return kinds.length > 0 ? kinds : DEFAULT_GROUP_KINDS;
}

/**
 * How many activity rows one turn shows before it folds the middle. The count
 * includes the summary row, so `medium` keeps the first three rows and the latest
 * and `low` keeps the first and the latest. `high` draws native rows, which never fold.
 */
export function foldLimit(): number {
	return getConfig().verbosity === "low" ? 3 : 5;
}

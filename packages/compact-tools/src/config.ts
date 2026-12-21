import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { currentRuntime } from "./runtime.ts";
import { PREVIEW_MAX_CHARS, recordOf } from "./util.ts";

/** Supported display densities for collapsed tool rows. */
export type DisplayMode = "compact" | "preview" | "diff" | "native";
/** Legacy display modes from pre-0.5 configs mapped to `compact`. */
export type LegacyDisplayMode = "line" | "count" | "stat";
/** Legacy fallback alias from 0.4 configs mapped to `preview`. */
export type LegacyAliasMode = "generic";
/** Any accepted display mode string, including legacy aliases. */
export type ToolMode = DisplayMode | LegacyDisplayMode | LegacyAliasMode;
/** Supported UI languages for the interactive settings page and notices. */
export type UiLanguage = "zh-CN" | "en";
/** High-level verbosity presets controlling default tool compression and grouping. */
export type Verbosity = "low" | "medium" | "high";
/** Supported display modes for assistant thinking summaries. */
export type ThinkingMode = "compact" | "native";

/** Thinking summary and live reasoning status configuration. */
export interface ThinkingConfig {
	/** Display mode for thinking blocks (`compact` or `native`). */
	mode: ThinkingMode;
	/** Whether to surface the live streaming reasoning headline in the working indicator. */
	liveStatus: boolean;
}

/** Per-tool display override entry. */
export interface ToolConfig {
	/** Explicit display mode override for this tool. */
	mode?: ToolMode;
}

/** Inter-message tool activity grouping configuration. */
export interface GroupingConfig {
	/** Whether consecutive eligible tool calls collapse into a single activity card. */
	enabled: boolean;
	/** Tool names, prefixes (`foo_*`), `mcp`, or `*` (all compact tools) eligible for grouping. */
	kinds: string[];
}

/** Root configuration object for `@nredd/pi-compact-tools`. */
export interface CompactConfig {
	/** UI language for settings and notices. */
	language: UiLanguage;
	/** Overall verbosity level (`low`, `medium`, or `high`). */
	verbosity: Verbosity;
	/** Fallback display mode for non-native tools without an explicit override. */
	default: ToolConfig;
	/** Explicit per-tool display overrides. */
	tools: Record<string, ToolConfig>;
	/** Grouping behavior for consecutive tool calls between prose messages. */
	grouping: GroupingConfig;
	/** Thinking summary rendering and live reasoning status configuration. */
	thinking: ThinkingConfig;
	/** Maximum characters retained when generating collapsed previews. */
	previewMaxChars: number;
}

/** Named density presets selectable via `/compact-tools preset` or the config page. */
export type PresetName = "quiet" | "balanced" | "verbose";

/** Canonical list of supported display modes. */
export const DISPLAY_MODES = ["compact", "preview", "diff", "native"] as const satisfies readonly DisplayMode[];
/** Canonical list of legacy display modes normalized to `compact`. */
export const LEGACY_DISPLAY_MODES = ["line", "count", "stat"] as const satisfies readonly LegacyDisplayMode[];
/** Canonical list of named presets. */
export const PRESET_NAMES = ["balanced", "quiet", "verbose"] as const satisfies readonly PresetName[];
/** Canonical list of supported UI languages. */
export const UI_LANGUAGES = ["zh-CN", "en"] as const satisfies readonly UiLanguage[];
/** Canonical list of verbosity levels. */
export const VERBOSITY_LEVELS = ["low", "medium", "high"] as const satisfies readonly Verbosity[];
/** Canonical list of supported thinking modes. */
export const THINKING_MODES = ["compact", "native"] as const satisfies readonly ThinkingMode[];

const DISPLAY_MODE_SET = new Set<DisplayMode>(DISPLAY_MODES);
const LEGACY_DISPLAY_MODE_SET = new Set<LegacyDisplayMode>(LEGACY_DISPLAY_MODES);
const UI_LANGUAGE_SET = new Set<UiLanguage>(UI_LANGUAGES);
const VERBOSITY_SET = new Set<Verbosity>(VERBOSITY_LEVELS);
const THINKING_MODE_SET = new Set<ThinkingMode>(THINKING_MODES);

/** Default grouping kinds: `*` groups all consecutive compact tool calls between prose messages. */
export const DEFAULT_GROUP_KINDS = ["*"];

/**
 * Tools that stay on their native renderer by default unless explicitly overridden in `tools`,
 * or unless their owner extension registers them as quiet block-row members via `BLOCK_ROWS_QUERY_EVENT`.
 */
export const NATIVE_DEFAULT_TOOLS: readonly string[] = [
	"Agent",
	"SubagentWorkflow",
	"plan_mode_question",
	"plan_mode_complete",
	"exit_plan_mode",
	"request_plan_review",
];

/** Return whether `value` is a canonical {@link DisplayMode}. */
export function isDisplayMode(value: string): value is DisplayMode {
	return DISPLAY_MODE_SET.has(value as DisplayMode);
}

/** Return whether `value` is a {@link LegacyDisplayMode}. */
export function isLegacyDisplayMode(value: string): value is LegacyDisplayMode {
	return LEGACY_DISPLAY_MODE_SET.has(value as LegacyDisplayMode);
}

/** Canonicalize old config values without changing their rendered behavior. */
export function normalizeDisplayMode(value: string): DisplayMode | undefined {
	if (isDisplayMode(value)) return value;
	// 0.4 used "generic" as the unknown-tool fallback; preview has the same
	// effective output for those tools and removes a duplicate mode.
	if (value === "generic") return "preview";
	if (isLegacyDisplayMode(value)) return "compact";
	return undefined;
}

/** Return whether `value` is a supported {@link UiLanguage}. */
export function isUiLanguage(value: string): value is UiLanguage {
	return UI_LANGUAGE_SET.has(value as UiLanguage);
}

/** Return whether `value` is a supported {@link PresetName}. */
export function isPresetName(value: string): value is PresetName {
	return (PRESET_NAMES as readonly string[]).includes(value);
}

/** Return whether `value` is a supported {@link Verbosity} level. */
export function isVerbosity(value: string): value is Verbosity {
	return VERBOSITY_SET.has(value as Verbosity);
}

/** Return whether `value` is a supported {@link ThinkingMode}. */
export function isThinkingMode(value: string): value is ThinkingMode {
	return THINKING_MODE_SET.has(value as ThinkingMode);
}

/** Documented default display modes for known stock and harness tools at `medium` verbosity. */
export const DEFAULT_TOOL_MODES = {
	read: "compact",
	grep: "compact",
	find: "compact",
	ls: "compact",
	write: "compact",
	edit: "diff",
	bash: "compact",
	powershell: "compact",
	codemode: "compact",
	Agent: "native",
	SubagentWorkflow: "native",
	plan_mode_question: "native",
	plan_mode_complete: "native",
	exit_plan_mode: "native",
	request_plan_review: "native",
	get_subagent_result: "compact",
	steer_subagent: "compact",
	stop_subagent: "compact",
	search_tools: "compact",
	list_capabilities: "compact",
	promote_tools: "compact",
	demote_tools: "compact",
	todo: "compact",
	update_steps: "compact",
	web_search: "compact",
	fetch_content: "compact",
	get_search_content: "compact",
	source_check: "compact",
} as const satisfies Record<string, DisplayMode>;

/** Construct a fresh default {@link CompactConfig}. */
export function createDefaultConfig(): CompactConfig {
	return {
		language: "en",
		verbosity: "medium",
		default: { mode: "compact" },
		tools: {},
		grouping: { enabled: true, kinds: [...DEFAULT_GROUP_KINDS] },
		thinking: { mode: "compact", liveStatus: true },
		previewMaxChars: PREVIEW_MAX_CHARS,
	};
}

/** Return a deep clone of `config`. */
export function cloneConfig(config: CompactConfig): CompactConfig {
	return structuredClone(config);
}

/** Return the active runtime's {@link CompactConfig}, initializing defaults if needed. */
export function getConfig(): CompactConfig {
	const runtime = currentRuntime();
	runtime.config ??= createDefaultConfig();
	return runtime.config;
}

/** Replace the active runtime's {@link CompactConfig} with a clone of `config`. */
export function setConfig(config: CompactConfig): void {
	currentRuntime().config = cloneConfig(config);
}

/**
 * Resolve the config file path.
 * Checks `PI_COMPACT_TOOLS_CONFIG` first, then `<agentDir>/pi-compact-tools.json`,
 * falling back to legacy `<agentDir>/extensions/pi-compact-tools/config.json` when
 * the primary file is absent and the legacy file exists.
 */
export function getConfigPath(agentDir = getAgentDir()): string {
	const envPath = process.env.PI_COMPACT_TOOLS_CONFIG?.trim();
	if (envPath) return envPath;
	const primary = join(agentDir, "pi-compact-tools.json");
	if (existsSync(primary)) return primary;
	const legacy = join(agentDir, "extensions", "pi-compact-tools", "config.json");
	if (existsSync(legacy)) return legacy;
	return primary;
}

/** Result returned by {@link loadConfig}. */
export interface LoadResult {
	/** Loaded (or default fallback) configuration. */
	config: CompactConfig;
	/** Resolved file path that was checked. */
	path: string;
	/** Optional validation or I/O warning message. */
	warning?: string;
}

function parseConfig(raw: unknown): { config: CompactConfig; warnings: string[] } {
	const config = createDefaultConfig();
	const warnings: string[] = [];
	const root = recordOf(raw);
	if (!root) {
		return { config, warnings: ["config root must be an object; fell back to defaults"] };
	}

	const language = root.language;
	if (language !== undefined) {
		if (typeof language === "string" && isUiLanguage(language)) config.language = language;
		else warnings.push(`invalid language: ${String(language)}`);
	}

	const verbosity = root.verbosity;
	if (verbosity !== undefined) {
		if (typeof verbosity === "string" && isVerbosity(verbosity)) config.verbosity = verbosity;
		else warnings.push(`invalid verbosity: ${String(verbosity)}`);
	}

	const defaultConfig = root.default;
	const defaultRecord = recordOf(defaultConfig);
	if (defaultRecord) {
		const mode = defaultRecord.mode;
		if (typeof mode === "string") {
			const normalized = normalizeDisplayMode(mode);
			if (normalized) config.default.mode = normalized;
			else warnings.push(`invalid default.mode: ${mode}`);
		}
	} else if (defaultConfig !== undefined) {
		warnings.push("default must be an object");
	}

	const tools = root.tools;
	const toolsRecord = recordOf(tools);
	if (tools !== undefined && !toolsRecord) {
		warnings.push("tools must be an object");
	} else if (toolsRecord) {
		for (const [name, value] of Object.entries(toolsRecord)) {
			if (!name.trim()) {
				warnings.push("tools contains an empty tool name");
				continue;
			}
			// JSON.parse can carry an own "__proto__" key; assigning it onto a
			// normal object would replace the prototype instead of adding a tool.
			if (name === "__proto__" || name === "constructor" || name === "prototype") {
				warnings.push(`tools.${name} is not a valid tool name`);
				continue;
			}
			const toolRecord = recordOf(value);
			if (!toolRecord) {
				warnings.push(`tools.${name} must be an object`);
				continue;
			}
			const mode = toolRecord.mode;
			if (typeof mode !== "string") {
				warnings.push(`tools.${name}.mode must be a string`);
				continue;
			}
			const normalized = normalizeDisplayMode(mode);
			if (!normalized) {
				warnings.push(`invalid tools.${name}.mode: ${mode}`);
				continue;
			}
			config.tools[name] = { mode: normalized };
		}
	}

	const grouping = root.grouping;
	const groupingRecord = recordOf(grouping);
	if (grouping !== undefined && !groupingRecord) {
		warnings.push("grouping must be an object");
	} else if (groupingRecord) {
		if (typeof groupingRecord.enabled === "boolean") config.grouping.enabled = groupingRecord.enabled;
		else if (groupingRecord.enabled !== undefined) warnings.push("grouping.enabled must be a boolean");
		if (groupingRecord.kinds !== undefined) {
			if (!Array.isArray(groupingRecord.kinds)) {
				warnings.push("grouping.kinds must be an array of strings");
			} else {
				const kinds = groupingRecord.kinds
					.filter((kind): kind is string => typeof kind === "string")
					.map((kind) => kind.trim());
				if (kinds.length !== groupingRecord.kinds.length) warnings.push("grouping.kinds contains non-string items");
				// `mcp ` would silently match nothing, so trim before matching and say so.
				const usable = kinds.filter((kind) => kind.length > 0);
				if (usable.length !== kinds.length) warnings.push("grouping.kinds contains blank items");
				if (usable.length > 0) config.grouping.kinds = [...new Set(usable)];
				else warnings.push("grouping.kinds cannot be empty");
			}
		}
	}

	const thinking = root.thinking;
	const thinkingRecord = recordOf(thinking);
	if (thinking !== undefined && !thinkingRecord) {
		warnings.push("thinking must be an object");
	} else if (thinkingRecord) {
		if (thinkingRecord.mode !== undefined) {
			if (typeof thinkingRecord.mode === "string" && isThinkingMode(thinkingRecord.mode)) {
				config.thinking.mode = thinkingRecord.mode;
			} else {
				warnings.push(`invalid thinking.mode: ${String(thinkingRecord.mode)}`);
			}
		}
		if (typeof thinkingRecord.liveStatus === "boolean") config.thinking.liveStatus = thinkingRecord.liveStatus;
		else if (thinkingRecord.liveStatus !== undefined) warnings.push("thinking.liveStatus must be a boolean");
	}

	const previewMaxChars = root.previewMaxChars;
	if (previewMaxChars !== undefined) {
		if (typeof previewMaxChars === "number" && Number.isInteger(previewMaxChars) && previewMaxChars > 0) {
			config.previewMaxChars = previewMaxChars;
		} else {
			warnings.push("previewMaxChars must be a positive integer");
		}
	}

	return { config, warnings };
}

/** Load configuration from disk into the active runtime, falling back to defaults on error. */
export function loadConfig(agentDir = getAgentDir()): LoadResult {
	const runtime = currentRuntime();
	const path = getConfigPath(agentDir);
	let rawText: string;
	try {
		rawText = readFileSync(path, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			runtime.config = createDefaultConfig();
			return { config: runtime.config, path };
		}
		runtime.config = createDefaultConfig();
		return { config: runtime.config, path, warning: `failed to read config: ${String(error)}` };
	}

	try {
		const parsed: unknown = JSON.parse(rawText);
		const { config, warnings } = parseConfig(parsed);
		runtime.config = config;
		return { config, path, warning: warnings.length > 0 ? warnings.join("; ") : undefined };
	} catch (error) {
		runtime.config = createDefaultConfig();
		return { config: runtime.config, path, warning: `failed to parse config JSON: ${String(error)}` };
	}
}

/** Build a fresh configuration for the named density preset. */
export function presetConfig(name: PresetName): CompactConfig {
	const config = createDefaultConfig();
	if (name === "quiet") {
		config.verbosity = "low";
		config.default = { mode: "compact" };
		config.thinking = { mode: "compact", liveStatus: true };
		return config;
	}
	if (name === "verbose") {
		config.verbosity = "medium";
		config.default = { mode: "preview" };
		config.thinking = { mode: "native", liveStatus: false };
		return config;
	}
	return config;
}

/**
 * Apply a preset without touching grouping or preview limits. Used by both the
 * command path and the interactive config page so their semantics stay identical.
 */
export function applyPresetConfig(config: CompactConfig, name: PresetName): CompactConfig {
	const next = presetConfig(name);
	next.language = config.language;
	next.grouping = { ...config.grouping };
	next.previewMaxChars = config.previewMaxChars;
	// Presets reset built-in overrides while preserving custom tool entries.
	for (const [toolName, toolConfig] of Object.entries(config.tools)) {
		if (!(toolName in DEFAULT_TOOL_MODES)) next.tools[toolName] = { ...toolConfig };
	}
	return next;
}

/** Atomically save `config` to disk and return the written path. */
export function saveConfig(config: CompactConfig = getConfig(), agentDir = getAgentDir()): string {
	const path = getConfigPath(agentDir);
	mkdirSync(dirname(path), { recursive: true });
	// Write-then-rename: a crash mid-write must not leave a truncated config that
	// the next load would discard in favour of defaults.
	const temp = `${path}.tmp`;
	try {
		writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, "utf8");
		renameSync(temp, path);
	} catch (error) {
		try {
			unlinkSync(temp);
		} catch {
			// The write/rename failure is the useful error; cleanup is best effort.
		}
		throw error;
	}
	return path;
}

/** Update the active runtime's grouping enabled flag and return the updated config. */
export function setGroupingEnabled(enabled: boolean): CompactConfig {
	const active = getConfig();
	const next = {
		...active,
		grouping: { ...active.grouping, enabled },
	};
	currentRuntime().config = next;
	return next;
}

/** Update the active runtime's verbosity level and return the updated config. */
export function setVerbosity(verbosity: Verbosity): CompactConfig {
	const active = getConfig();
	const next = {
		...active,
		verbosity,
	};
	currentRuntime().config = next;
	return next;
}

/** Update the active runtime's thinking display mode and return the updated config. */
export function setThinkingMode(mode: ThinkingMode): CompactConfig {
	const active = getConfig();
	const next = {
		...active,
		thinking: { ...active.thinking, mode },
	};
	currentRuntime().config = next;
	return next;
}

/** Format a compact multi-line summary of the active configuration and path. */
export function describeConfig(config: CompactConfig = getConfig(), path = getConfigPath()): string[] {
	const tools = Object.entries(config.tools)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, tool]) => `${name}=${tool.mode ?? "unset"}`)
		.join(" · ");
	const thinking = `thinking=${config.thinking.mode}(live=${config.thinking.liveStatus ? "on" : "off"})`;
	const base = `verbosity=${config.verbosity} · default=${config.default.mode ?? "unset"} · ${thinking}`;
	const summaryLine = tools ? `${base} · ${tools}` : base;
	return [
		`pi-compact-tools · grouping ${config.grouping.enabled ? "on" : "off"} (${config.grouping.kinds.join(", ")})`,
		summaryLine,
		`config: ${path}`,
	];
}

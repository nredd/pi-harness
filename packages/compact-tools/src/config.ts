import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { currentRuntime } from "./runtime.ts";
import { PREVIEW_MAX_CHARS } from "./util.ts";

export type DisplayMode = "compact" | "preview" | "diff" | "native";
export type LegacyDisplayMode = "line" | "count" | "stat";
export type LegacyAliasMode = "generic";
export type ToolMode = DisplayMode | LegacyDisplayMode | LegacyAliasMode;
export type UiLanguage = "zh-CN" | "en";

export interface ToolConfig {
	mode?: ToolMode;
}

export interface GroupingConfig {
	enabled: boolean;
	kinds: string[];
}

export interface CompactConfig {
	language: UiLanguage;
	default: ToolConfig;
	tools: Record<string, ToolConfig>;
	grouping: GroupingConfig;
	previewMaxChars: number;
}

export type PresetName = "quiet" | "balanced" | "verbose";

export const DISPLAY_MODES = ["compact", "preview", "diff", "native"] as const satisfies readonly DisplayMode[];
export const LEGACY_DISPLAY_MODES = ["line", "count", "stat"] as const satisfies readonly LegacyDisplayMode[];
export const PRESET_NAMES = ["balanced", "quiet", "verbose"] as const satisfies readonly PresetName[];
export const UI_LANGUAGES = ["zh-CN", "en"] as const satisfies readonly UiLanguage[];

const DISPLAY_MODE_SET = new Set<DisplayMode>(DISPLAY_MODES);
const LEGACY_DISPLAY_MODE_SET = new Set<LegacyDisplayMode>(LEGACY_DISPLAY_MODES);
const UI_LANGUAGE_SET = new Set<UiLanguage>(UI_LANGUAGES);
export const DEFAULT_GROUP_KINDS = ["read", "grep", "find", "ls"];

export function isDisplayMode(value: string): value is DisplayMode {
	return DISPLAY_MODE_SET.has(value as DisplayMode);
}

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

export function isUiLanguage(value: string): value is UiLanguage {
	return UI_LANGUAGE_SET.has(value as UiLanguage);
}

export function isPresetName(value: string): value is PresetName {
	return (PRESET_NAMES as readonly string[]).includes(value);
}

export const DEFAULT_TOOL_MODES = {
	read: "compact",
	grep: "compact",
	find: "compact",
	ls: "compact",
	write: "compact",
	edit: "diff",
	bash: "compact",
	powershell: "compact",
	Agent: "native",
	get_subagent_result: "native",
	steer_subagent: "native",
	stop_subagent: "native",
	SubagentWorkflow: "native",
	search_tools: "native",
	list_capabilities: "native",
	promote_tools: "native",
	demote_tools: "native",
	todo: "native",
	plan_mode_question: "native",
	plan_mode_complete: "native",
	web_search: "native",
	fetch_content: "native",
	get_search_content: "native",
} as const satisfies Record<string, DisplayMode>;

export function createDefaultConfig(): CompactConfig {
	return {
		language: "zh-CN",
		default: { mode: "preview" },
		tools: Object.fromEntries(Object.entries(DEFAULT_TOOL_MODES).map(([name, mode]) => [name, { mode }])),
		grouping: { enabled: true, kinds: [...DEFAULT_GROUP_KINDS] },
		previewMaxChars: PREVIEW_MAX_CHARS,
	};
}

export function cloneConfig(config: CompactConfig): CompactConfig {
	return structuredClone(config);
}

export function getConfig(): CompactConfig {
	const runtime = currentRuntime();
	runtime.config ??= createDefaultConfig();
	return runtime.config;
}

export function setConfig(config: CompactConfig): void {
	currentRuntime().config = cloneConfig(config);
}

export function getConfigPath(agentDir = getAgentDir()): string {
	return join(agentDir, "extensions", "pi-compact-tools", "config.json");
}

export interface LoadResult {
	config: CompactConfig;
	path: string;
	warning?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseConfig(raw: unknown): { config: CompactConfig; warnings: string[] } {
	const config = createDefaultConfig();
	const warnings: string[] = [];
	if (!isRecord(raw)) {
		return { config, warnings: ["config 顶层必须是对象，已回退默认值"] };
	}

	const language = raw.language;
	if (language !== undefined) {
		if (typeof language === "string" && isUiLanguage(language)) config.language = language;
		else warnings.push(`language 无效：${String(language)}`);
	}

	const defaultConfig = raw.default;
	if (isRecord(defaultConfig)) {
		const mode = defaultConfig.mode;
		if (typeof mode === "string") {
			const normalized = normalizeDisplayMode(mode);
			if (normalized) config.default.mode = normalized;
			else warnings.push(`default.mode 无效：${mode}`);
		}
	} else if (defaultConfig !== undefined) {
		warnings.push("default 必须是对象");
	}

	const tools = raw.tools;
	if (tools !== undefined && !isRecord(tools)) {
		warnings.push("tools 必须是对象");
	} else if (isRecord(tools)) {
		for (const [name, value] of Object.entries(tools)) {
			if (!name.trim()) {
				warnings.push("tools 中存在空工具名");
				continue;
			}
			// JSON.parse can carry an own "__proto__" key; assigning it onto a
			// normal object would replace the prototype instead of adding a tool.
			if (name === "__proto__" || name === "constructor" || name === "prototype") {
				warnings.push(`tools.${name} 不是有效工具名`);
				continue;
			}
			if (!isRecord(value)) {
				warnings.push(`tools.${name} 必须是对象`);
				continue;
			}
			const mode = value.mode;
			if (typeof mode !== "string") {
				warnings.push(`tools.${name}.mode 必须是字符串`);
				continue;
			}
			const normalized = normalizeDisplayMode(mode);
			if (!normalized) {
				warnings.push(`tools.${name}.mode 无效：${mode}`);
				continue;
			}
			config.tools[name] = { mode: normalized };
		}
	}

	const grouping = raw.grouping;
	if (grouping !== undefined && !isRecord(grouping)) {
		warnings.push("grouping 必须是对象");
	} else if (isRecord(grouping)) {
		if (typeof grouping.enabled === "boolean") config.grouping.enabled = grouping.enabled;
		else if (grouping.enabled !== undefined) warnings.push("grouping.enabled 必须是布尔值");
		if (grouping.kinds !== undefined) {
			if (!Array.isArray(grouping.kinds)) {
				warnings.push("grouping.kinds 必须是字符串数组");
			} else {
				const kinds = grouping.kinds
					.filter((kind): kind is string => typeof kind === "string")
					.map((kind) => kind.trim());
				if (kinds.length !== grouping.kinds.length) warnings.push("grouping.kinds 中存在非字符串项");
				// `mcp ` would silently match nothing, so trim before matching and say so.
				const usable = kinds.filter((kind) => kind.length > 0);
				if (usable.length !== kinds.length) warnings.push("grouping.kinds 中存在空白项");
				if (usable.includes("*")) warnings.push('grouping.kinds 中的 "*" 不是通配，请写具体前缀');
				if (usable.length > 0) config.grouping.kinds = [...new Set(usable)];
				else warnings.push("grouping.kinds 不能为空");
			}
		}
	}

	const previewMaxChars = raw.previewMaxChars;
	if (previewMaxChars !== undefined) {
		if (typeof previewMaxChars === "number" && Number.isInteger(previewMaxChars) && previewMaxChars > 0) {
			config.previewMaxChars = previewMaxChars;
		} else {
			warnings.push("previewMaxChars 必须是正整数");
		}
	}

	return { config, warnings };
}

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
		return { config: runtime.config, path, warning: `读取配置失败：${String(error)}` };
	}

	try {
		const parsed: unknown = JSON.parse(rawText);
		const { config, warnings } = parseConfig(parsed);
		runtime.config = config;
		return { config, path, warning: warnings.length > 0 ? warnings.join("；") : undefined };
	} catch (error) {
		runtime.config = createDefaultConfig();
		return { config: runtime.config, path, warning: `配置 JSON 解析失败：${String(error)}` };
	}
}

export function presetConfig(name: PresetName): CompactConfig {
	const config = createDefaultConfig();
	if (name === "quiet") {
		config.default = { mode: "compact" };
		for (const key of Object.keys(config.tools)) {
			if (config.tools[key]?.mode !== "native") config.tools[key] = { mode: "compact" };
		}
		return config;
	}
	if (name === "verbose") {
		config.default = { mode: "preview" };
		for (const key of Object.keys(config.tools)) {
			if (config.tools[key]?.mode !== "native") config.tools[key] = { mode: key === "edit" ? "diff" : "preview" };
		}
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
	// Presets only define the known built-in tools; do not discard custom entries.
	for (const [toolName, toolConfig] of Object.entries(config.tools)) {
		if (!(toolName in next.tools)) next.tools[toolName] = { ...toolConfig };
	}
	return next;
}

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

export function setGroupingEnabled(enabled: boolean): CompactConfig {
	const active = getConfig();
	const next = {
		...active,
		grouping: { ...active.grouping, enabled },
	};
	currentRuntime().config = next;
	return next;
}

export function describeConfig(config: CompactConfig = getConfig(), path = getConfigPath()): string[] {
	const tools = Object.entries(config.tools)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, tool]) => `${name}=${tool.mode ?? "unset"}`)
		.join(" · ");
	return [
		`pi-compact-tools · grouping ${config.grouping.enabled ? "on" : "off"} (${config.grouping.kinds.join(", ")})`,
		`default=${config.default.mode ?? "unset"} · ${tools}`,
		`config: ${path}`,
	];
}

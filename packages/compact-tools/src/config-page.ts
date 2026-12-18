import {
	DynamicBorder,
	type ExtensionUIContext,
	getSettingsListTheme,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Container,
	type SettingItem,
	SettingsList,
	type SettingsListTheme,
	Spacer,
	Text,
	type TUI,
} from "@earendil-works/pi-tui";
import {
	applyPresetConfig,
	type CompactConfig,
	cloneConfig,
	DEFAULT_TOOL_MODES,
	DISPLAY_MODES,
	getConfig,
	isPresetName,
	isThinkingMode,
	isUiLanguage,
	isVerbosity,
	normalizeDisplayMode,
	PRESET_NAMES,
	type PresetName,
	saveConfig,
	setConfig,
	THINKING_MODES,
	type UiLanguage,
	VERBOSITY_LEVELS,
} from "./config.ts";
import { regroupFromTranscript, repaintRenderedRows, type TranscriptSource } from "./grouping.ts";
import { defaultPolicyFor } from "./policy.ts";
import { type CompactRuntime, currentRuntime, withRuntime } from "./runtime.ts";
import { syncThinkingUi, type ThinkingUi } from "./thinking.ts";

/** Context required to open the interactive `/compact-tools` settings page. */
export interface ConfigPageContext {
	/** UI surface for custom modal rendering and notifications. */
	ui: Pick<ExtensionUIContext, "custom" | "notify"> & ThinkingUi;
	/** Present in real TUI commands; lets a grouping toggle rebuild history at once. */
	sessionManager?: TranscriptSource;
}

/** Result of applying a single setting change on the config page. */
export interface ConfigChange {
	/** Updated configuration snapshot. */
	config: CompactConfig;
	/** Rows on screen must be regrouped (the grouping or verbosity setting changed). */
	regroup: boolean;
}

const TOOL_PREFIX = "tool:";
const PREVIEW_VALUES = ["16384", "65536", "262144", "1048576"];
const LANGUAGE_VALUES = ["English", "中文"];

function previewValues(config: CompactConfig): string[] {
	const current = String(config.previewMaxChars);
	return PREVIEW_VALUES.includes(current) ? [...PREVIEW_VALUES] : [current, ...PREVIEW_VALUES];
}

interface PageText {
	title: string;
	hint: string;
	searchHint: string;
	languageLabel: string;
	languageDescription: string;
	verbosityLabel: string;
	verbosityDescription: string;
	presetLabel: string;
	presetDescription: string;
	groupingLabel: string;
	groupingDescription: string;
	thinkingModeLabel: string;
	thinkingModeDescription: string;
	thinkingLiveStatusLabel: string;
	thinkingLiveStatusDescription: string;
	defaultLabel: string;
	defaultDescription: string;
	previewLabel: string;
	previewDescription: string;
	toolLabel: (name: string) => string;
	toolDescription: (name: string) => string;
	notSaved: (message: string) => string;
	notify: (message: string) => string;
}

const PAGE_TEXT: Record<UiLanguage, PageText> = {
	"zh-CN": {
		title: "pi-compact-tools · 配置",
		hint: "↑/↓ 选择 · PgUp/PgDn 翻页 · Enter/空格 切换 · Esc/Ctrl+C 关闭 · 修改即时保存",
		searchHint: "输入即搜索",
		languageLabel: "语言 / Language",
		languageDescription: "配置页语言；切换后立即保存",
		verbosityLabel: "详细程度",
		verbosityDescription: "low=最精简 · medium=默认（edit 用 diff）· high=全部原生",
		presetLabel: "预设",
		presetDescription: "精简 / 平衡 / 详细；只改密度与详细程度，不改分组",
		groupingLabel: "连续工具调用合并",
		groupingDescription: "将助手消息之间连续的 compact 工具调用合成一张活动卡",
		thinkingModeLabel: "思考摘要模式",
		thinkingModeDescription: "compact=隐藏空占位并压缩展开的思考块 · native=保持 Pi 原生渲染",
		thinkingLiveStatusLabel: "实时思考状态",
		thinkingLiveStatusDescription: "流式思考时在编辑器边框显示当前推理标题",
		defaultLabel: "兜底密度",
		defaultDescription: "用于非原生且没有单独配置的工具",
		previewLabel: "预览上限",
		previewDescription: "预览最多保留的字符数；16K / 64K / 256K / 1M",
		toolLabel: (name) => `工具 · ${name}`,
		toolDescription: (name) =>
			name === "edit"
				? "折叠方式；compact=1 行 · preview=2 行 · diff=最多 3 行 · native=原生"
				: "折叠方式；compact=1 行 · preview=2 行 · native=原生",
		notSaved: (message) => `未保存：${message}`,
		notify: (message) => `pi-compact-tools 配置未保存：${message}`,
	},
	en: {
		title: "pi-compact-tools · Settings",
		hint: "↑/↓ select · PgUp/PgDn page · Enter/Space change · Esc/Ctrl+C close · saves immediately",
		searchHint: "type to search",
		languageLabel: "Language / 语言",
		languageDescription: "Language used by this settings page; saved immediately",
		verbosityLabel: "Verbosity",
		verbosityDescription: "low=compress edit & helpers · medium=edit diff (default) · high=native",
		presetLabel: "Preset",
		presetDescription: "quiet / balanced / verbose; density & verbosity only, grouping stays",
		groupingLabel: "Merge consecutive calls",
		groupingDescription: "Roll consecutive compact tool calls between assistant messages into one card",
		thinkingModeLabel: "Thinking display",
		thinkingModeDescription: "compact=suppress hidden placeholder & tighten expanded thinking · native=Pi default",
		thinkingLiveStatusLabel: "Live thinking status",
		thinkingLiveStatusDescription: "Show the latest streaming reasoning headline in the editor working status",
		defaultLabel: "Fallback density",
		defaultDescription: "Used for non-native tools without an explicit per-tool override",
		previewLabel: "Preview limit",
		previewDescription: "Maximum characters kept for a preview; 16K / 64K / 256K / 1M",
		toolLabel: (name) => `Tool · ${name}`,
		toolDescription: (name) =>
			name === "edit"
				? "Collapse style; compact=1 row · preview=2 rows · diff=up to 3 rows · native=native"
				: "Collapse style; compact=1 row · preview=2 rows · native=native",
		notSaved: (message) => `Not saved: ${message}`,
		notify: (message) => `pi-compact-tools settings not saved: ${message}`,
	},
};

function defaultModes(): string[] {
	return DISPLAY_MODES.filter((mode) => mode !== "diff");
}

function toolModes(name: string): string[] {
	return name === "edit" ? [...DISPLAY_MODES] : defaultModes();
}

function modeOf(config: CompactConfig, name: string): string {
	const mode = config.tools[name]?.mode;
	const normalized = mode ? normalizeDisplayMode(mode) : undefined;
	if (!normalized) return defaultPolicyFor(name, config.verbosity, config.default.mode).density;
	return normalized === "diff" && name !== "edit" ? "preview" : normalized;
}

const NATIVE_HINT: Record<UiLanguage, string> = {
	"zh-CN": "native 只影响之后的新调用；已显示的旧行需 /reload 重建",
	en: "native applies to new calls only; run /reload to rebuild rows already on screen",
};

function isNativeFor(config: CompactConfig, name: string): boolean {
	return modeOf(config, name) === "native";
}

function isNativeDefault(config: CompactConfig): boolean {
	if (config.verbosity === "high") return true;
	const mode = config.default.mode ? normalizeDisplayMode(config.default.mode) : undefined;
	return mode === "native";
}

/**
 * A tool's renderer is captured when Pi builds its row, so switching to (or away
 * from) `native` never rewrites rows that are already on screen. Everything else
 * can be repainted in place. Callers use this to say so instead of letting the
 * switch look applied when only new calls change.
 */
export function nativeModeChanged(before: CompactConfig, after: CompactConfig): boolean {
	const names = new Set([
		...Object.keys(DEFAULT_TOOL_MODES),
		...Object.keys(before.tools),
		...Object.keys(after.tools),
	]);
	for (const name of names) {
		if (isNativeFor(before, name) !== isNativeFor(after, name)) return true;
	}
	return isNativeDefault(before) !== isNativeDefault(after);
}

/** Return the localized hint explaining that `native` mode changes require `/reload` for existing rows. */
export function nativeModeHint(language: UiLanguage): string {
	return NATIVE_HINT[language];
}

function presetOf(config: CompactConfig): PresetName | "custom" {
	for (const name of PRESET_NAMES) {
		const preset = applyPresetConfig(config, name);
		if (config.verbosity !== preset.verbosity) continue;
		if ((config.default.mode ?? "unset") !== preset.default.mode) continue;
		if (config.thinking.mode !== preset.thinking.mode || config.thinking.liveStatus !== preset.thinking.liveStatus) {
			continue;
		}
		const names = new Set([...Object.keys(config.tools), ...Object.keys(preset.tools)]);
		const same = [...names].every(
			(tool) => (config.tools[tool]?.mode ?? "unset") === (preset.tools[tool]?.mode ?? "unset"),
		);
		if (same) return name;
	}
	return "custom";
}

function currentValue(config: CompactConfig, id: string): string {
	if (id === "language") return config.language === "en" ? "English" : "中文";
	if (id === "verbosity") return config.verbosity;
	if (id === "preset") return presetOf(config);
	if (id === "grouping") return config.grouping.enabled ? "on" : "off";
	if (id === "thinkingMode") return config.thinking.mode;
	if (id === "thinkingLiveStatus") return config.thinking.liveStatus ? "on" : "off";
	if (id === "default") {
		const mode = config.default.mode;
		const normalized = mode ? normalizeDisplayMode(mode) : undefined;
		return normalized && normalized !== "diff" ? normalized : "compact";
	}
	if (id === "previewMaxChars") return String(config.previewMaxChars);
	return modeOf(config, id.slice(TOOL_PREFIX.length));
}

function knownToolNames(config: CompactConfig): string[] {
	return [...new Set([...Object.keys(DEFAULT_TOOL_MODES), ...Object.keys(config.tools)])].sort((a, b) =>
		a.localeCompare(b),
	);
}

function buildItems(config: CompactConfig): SettingItem[] {
	const text = PAGE_TEXT[config.language];
	const item = (id: string, label: string, description: string, values: string[]): SettingItem => ({
		id,
		label,
		currentValue: currentValue(config, id),
		description,
		values,
	});
	const items: SettingItem[] = [
		item("language", text.languageLabel, text.languageDescription, LANGUAGE_VALUES),
		item("verbosity", text.verbosityLabel, text.verbosityDescription, [...VERBOSITY_LEVELS]),
		item("preset", text.presetLabel, text.presetDescription, [...PRESET_NAMES]),
		item("grouping", text.groupingLabel, text.groupingDescription, ["on", "off"]),
		item("thinkingMode", text.thinkingModeLabel, text.thinkingModeDescription, [...THINKING_MODES]),
		item("thinkingLiveStatus", text.thinkingLiveStatusLabel, text.thinkingLiveStatusDescription, ["on", "off"]),
		item("default", text.defaultLabel, text.defaultDescription, defaultModes()),
		item("previewMaxChars", text.previewLabel, text.previewDescription, previewValues(config)),
	];

	for (const name of knownToolNames(config)) {
		items.push({
			id: `${TOOL_PREFIX}${name}`,
			label: text.toolLabel(name),
			currentValue: modeOf(config, name),
			description: text.toolDescription(name),
			values: toolModes(name),
		});
	}

	return items;
}

/**
 * Pure state transition used by the interactive page and covered by unit tests.
 * Throws on invalid values instead of silently writing a malformed config.
 */
export function applyConfigChange(base: CompactConfig, id: string, value: string): ConfigChange {
	const config = cloneConfig(base);

	if (id === "language") {
		const language = value === "中文" ? "zh-CN" : value === "English" ? "en" : value;
		if (!isUiLanguage(language)) throw new Error(`Unknown language: ${value}`);
		config.language = language;
		return { config, regroup: false };
	}

	if (id === "verbosity") {
		if (!isVerbosity(value)) throw new Error(`Unknown verbosity: ${value}`);
		config.verbosity = value;
		return { config, regroup: true };
	}

	if (id === "preset") {
		if (!isPresetName(value)) throw new Error(`Unknown preset: ${value}`);
		const next = applyPresetConfig(config, value);
		return { config: next, regroup: next.verbosity !== base.verbosity };
	}

	if (id === "grouping") {
		if (value !== "on" && value !== "off") throw new Error(`Grouping must be on/off: ${value}`);
		config.grouping = { ...config.grouping, enabled: value === "on" };
		return { config, regroup: true };
	}

	if (id === "thinkingMode") {
		if (!isThinkingMode(value)) throw new Error(`Unknown thinking mode: ${value}`);
		config.thinking = { ...config.thinking, mode: value };
		return { config, regroup: false };
	}

	if (id === "thinkingLiveStatus") {
		if (value !== "on" && value !== "off") throw new Error(`Live thinking status must be on/off: ${value}`);
		config.thinking = { ...config.thinking, liveStatus: value === "on" };
		return { config, regroup: false };
	}

	if (id === "default") {
		const mode = normalizeDisplayMode(value);
		if (!mode) throw new Error(`Unknown density: ${value}`);
		config.default = { mode };
		return { config, regroup: false };
	}

	if (id === "previewMaxChars") {
		const parsed = Number(value);
		if (!Number.isInteger(parsed) || parsed <= 0) throw new Error(`Preview limit must be a positive integer: ${value}`);
		config.previewMaxChars = parsed;
		return { config, regroup: false };
	}

	if (id.startsWith(TOOL_PREFIX)) {
		const name = id.slice(TOOL_PREFIX.length);
		if (!name) throw new Error("Tool name cannot be empty");
		const mode = normalizeDisplayMode(value);
		if (!mode) throw new Error(`Unknown density: ${value}`);
		config.tools[name] = { mode };
		return { config, regroup: false };
	}

	throw new Error(`Unknown config item: ${id}`);
}

class ConfigSettingsList extends SettingsList {
	render(width: number): readonly string[] {
		const lines = [...super.render(width)];
		// The page renders one localized hint above the list; SettingsList always
		// appends its own key-hint line. Its theme blanks that line (see openConfigPage),
		// so dropping the trailing blank pair is deterministic at any width.
		while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
		return lines;
	}
}

class ConfigPage extends Container {
	readonly capturesViewportInput = true;
	private list!: SettingsList;
	private items: SettingItem[] = [];
	private readonly status: Text;
	private readonly listTheme: SettingsListTheme;
	private config: CompactConfig;
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly ctx: ConfigPageContext;
	private readonly done: (result: undefined) => void;
	private readonly runtime: CompactRuntime;

	constructor(tui: TUI, theme: Theme, ctx: ConfigPageContext, done: (result: undefined) => void) {
		super();
		this.tui = tui;
		this.theme = theme;
		this.ctx = ctx;
		this.done = done;
		this.runtime = currentRuntime();
		this.config = getConfig();
		this.status = new Text("", 1, 0);
		const baseTheme = getSettingsListTheme();
		// SettingsList always appends "… to change · … to cancel". The page owns that
		// hint, so blank the line before it is rendered: matching the rendered text
		// breaks as soon as a narrow terminal truncates it.
		this.listTheme = {
			...baseTheme,
			hint: (text) => (/to change/.test(text) ? "" : baseTheme.hint(text)),
		};
		this.build("verbosity");
	}

	private text(): PageText {
		return PAGE_TEXT[this.config.language];
	}

	private build(selectedId: string): void {
		const text = this.text();
		this.clear();
		this.items = buildItems(this.config);
		this.list = new ConfigSettingsList(
			this.items,
			10,
			this.listTheme,
			(id, value) => this.onChange(id, value),
			() => this.done(undefined),
			{ enableSearch: true },
		);

		this.addChild(new DynamicBorder((line) => this.theme.fg("borderMuted", line)));
		this.addChild(new Text(this.theme.fg("accent", this.theme.bold(text.title)), 1, 0));
		this.addChild(new Text(this.theme.fg("muted", `${text.hint} · ${text.searchHint}`), 1, 0));
		this.addChild(new Spacer(1));
		this.addChild(this.list);
		this.addChild(new Spacer(1));
		this.status.setText("");
		this.addChild(this.status);
		this.addChild(new DynamicBorder((line) => this.theme.fg("borderMuted", line)));

		this.list.selectItem(selectedId);
	}

	handleInput(data: string): void {
		withRuntime(this.runtime, () => {
			this.list.handleInput(data);
			this.tui.requestRender();
		});
	}

	private onChange(id: string, value: string): void {
		try {
			const before = this.config;
			const next = applyConfigChange(this.config, id, value);
			// Persist first: a failed write must not leave runtime and disk out of sync.
			saveConfig(next.config);
			this.config = next.config;
			setConfig(next.config);
			syncThinkingUi(this.ctx.ui, this.config);
			const nativeChanged = nativeModeChanged(before, this.config);
			if (next.regroup) regroupFromTranscript(this.ctx.sessionManager);
			// A native round-trip cannot be fixed by repainting: Pi fixed the renderer
			// when it created the row. Only layout-only density changes are safe here.
			if (!nativeChanged) repaintRenderedRows();
			if (id === "language") {
				this.build("language");
			} else {
				this.refreshItems();
				// Zeros for native never land on rows that already exist; say so instead
				// of leaving a switch that silently only affects new calls.
				this.status.setText(nativeChanged ? nativeModeHint(this.config.language) : "");
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.refreshItems();
			this.status.setText(this.text().notSaved(message));
			this.ctx.ui.notify(this.text().notify(message), "error");
		}
		this.invalidate();
		this.tui.requestRender();
	}

	private refreshItems(): void {
		for (const item of this.items) {
			this.list.updateValue(item.id, currentValue(this.config, item.id));
		}
	}
}

/** Open the interactive TUI settings page, or notify when running in a non-interactive host. */
export async function openConfigPage(ctx: ConfigPageContext): Promise<void> {
	const runtime = currentRuntime();
	const custom = ctx.ui.custom?.bind(ctx.ui);
	if (typeof custom !== "function") {
		ctx.ui.notify(
			"pi-compact-tools: settings page requires an interactive terminal; use /compact-tools show|reload|group|verbosity|thinking|preset",
			"warning",
		);
		return;
	}
	let built = false;
	try {
		await custom<void>((tui, theme, _keybindings, done) =>
			withRuntime(runtime, () => {
				built = true;
				return new ConfigPage(tui, theme, ctx, done);
			}),
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		ctx.ui.notify(`pi-compact-tools: failed to open settings page: ${message}`, "warning");
		return;
	}
	// RPC mode answers custom() with undefined instead of mounting the page.
	if (!built) {
		ctx.ui.notify(
			"pi-compact-tools: settings page is unsupported in this mode; use /compact-tools show|reload|group|verbosity|preset",
			"warning",
		);
	}
}

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
	applyPresetConfig,
	describeConfig,
	getConfig,
	isPresetName,
	loadConfig,
	PRESET_NAMES,
	setConfig,
	setGroupingEnabled,
} from "./config.ts";
import { nativeModeChanged, nativeModeHint, openConfigPage } from "./config-page.ts";
import { regroupFromTranscript, repaintRenderedRows, type TranscriptSource } from "./grouping.ts";

export type CommandUi = Pick<ExtensionUIContext, "notify" | "custom">;

export interface CommandContext {
	ui: CommandUi;
	/** Present in real TUI commands; lets a regrouping command rebuild history at once. */
	sessionManager?: TranscriptSource;
}

export interface CommandHost {
	registerCommand(
		name: string,
		options: {
			description?: string;
			getArgumentCompletions?: (prefix: string) => { value: string; label: string }[] | null;
			handler: (args: string, ctx: CommandContext) => Promise<void> | void;
		},
	): void;
}

const COMMAND = "compact-tools";

function notify(ctx: CommandContext, message: string, type: "info" | "warning" | "error" = "info"): void {
	ctx.ui?.notify(message, type);
}

function usage(): string {
	return [
		"用法: /compact-tools [config|show|reload|group on|off|preset quiet|balanced|verbose]",
		"配置: <agentDir>/extensions/pi-compact-tools/config.json",
	].join("\n");
}

export async function handleCompactCommand(args: string, ctx: CommandContext): Promise<void> {
	const trimmed = args.trim();
	if (!trimmed) {
		await openConfigPage(ctx);
		return;
	}

	const tokens = trimmed.split(/\s+/).filter(Boolean);
	const command = tokens[0];

	if (command === "config") {
		await openConfigPage(ctx);
		return;
	}

	if (command === "show") {
		notify(ctx, describeConfig().join("\n"));
		return;
	}

	if (command === "reload") {
		const before = getConfig();
		const result = loadConfig();
		const nativeChanged = nativeModeChanged(before, result.config);
		if (JSON.stringify(before.grouping) !== JSON.stringify(result.config.grouping))
			regroupFromTranscript(ctx.sessionManager);
		if (!nativeChanged) repaintRenderedRows();
		const suffix = result.warning ? `\n⚠ ${result.warning}` : "";
		const native = nativeChanged ? `\n⚠ ${nativeModeHint(result.config.language)}` : "";
		notify(ctx, `已重载配置：${result.path}${suffix}${native}`, result.warning || native ? "warning" : "info");
		return;
	}

	if (command === "group") {
		const value = tokens[1];
		if (value !== "on" && value !== "off") {
			notify(ctx, usage(), "warning");
			return;
		}
		const enabled = value === "on";
		setGroupingEnabled(enabled);
		regroupFromTranscript(ctx.sessionManager);
		repaintRenderedRows();
		notify(ctx, `分组已${enabled ? "开启" : "关闭"}（运行时生效；写盘请改 config.json）`);
		return;
	}

	if (command === "preset") {
		const name = tokens[1];
		if (!name || !isPresetName(name)) {
			notify(ctx, usage(), "warning");
			return;
		}
		setConfig(applyPresetConfig(getConfig(), name));
		repaintRenderedRows();
		notify(ctx, `已套用 preset: ${name}（运行时生效）`);
		return;
	}

	notify(ctx, usage(), "warning");
}

export function registerCommands(pi: CommandHost): void {
	pi.registerCommand(COMMAND, {
		description: "打开 pi-compact-tools 配置页，或查看/重载配置、切换分组与预设",
		getArgumentCompletions(prefix) {
			const values = [
				"config",
				"show",
				"reload",
				"group on",
				"group off",
				...PRESET_NAMES.map((name) => `preset ${name}`),
			];
			const filtered = values.filter((value) => value.startsWith(prefix));
			return filtered.length > 0 ? filtered.map((value) => ({ value, label: value })) : null;
		},
		handler: async (args, ctx) => {
			await handleCompactCommand(args, ctx);
		},
	});
}

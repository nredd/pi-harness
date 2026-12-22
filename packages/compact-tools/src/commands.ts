import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
	applyPresetConfig,
	describeConfig,
	getConfig,
	isPresetName,
	isThinkingMode,
	isVerbosity,
	loadConfig,
	PRESET_NAMES,
	setConfig,
	setGroupingEnabled,
	setThinkingMode,
	setVerbosity,
	THINKING_MODES,
	VERBOSITY_LEVELS,
} from "./config.ts";
import { nativeModeChanged, nativeModeHint, openConfigPage } from "./config-page.ts";
import { regroupFromTranscript, repaintRenderedRows, type TranscriptSource } from "./grouping.ts";
import { syncThinkingUi, type ThinkingUi } from "./thinking.ts";

/** Subset of Pi's extension UI context used by `/compact-tools` commands. */
export type CommandUi = Pick<ExtensionUIContext, "notify" | "custom"> & ThinkingUi;

/** Report opened by `/compact-tools show` when a transient inspector is available. */
export interface ShowReport {
	title: string;
	body: string;
	copyText: string;
}

/** Command execution context passed to `/compact-tools` handlers. */
export interface CommandContext {
	/** Notification and custom UI surface. */
	ui: CommandUi;
	/** Present in real TUI commands; lets a regrouping command rebuild history at once. */
	sessionManager?: TranscriptSource;
	/** Optional transient inspector opener; returns `true` when claimed, falling back to `ui.notify` otherwise. */
	openInspector?: (report: ShowReport) => boolean;
}

/** Minimal host interface required to register the `/compact-tools` command. */
export interface CommandHost {
	/** Register a slash command on the Pi extension host. */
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
		"Usage: /compact-tools [config|show|reload|group on|off|verbosity low|medium|high|thinking compact|native|preset quiet|balanced|verbose]",
		"Config: $PI_COMPACT_TOOLS_CONFIG or <agentDir>/pi-compact-tools.json",
	].join("\n");
}

/** Handle a `/compact-tools` slash command invocation. */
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
		const body = describeConfig().join("\n");
		if (ctx.openInspector?.({ title: "Compact tools", body, copyText: body })) return;
		notify(ctx, body);
		return;
	}

	if (command === "reload") {
		const before = getConfig();
		const result = loadConfig();
		const nativeChanged = nativeModeChanged(before, result.config);
		if (
			JSON.stringify(before.grouping) !== JSON.stringify(result.config.grouping) ||
			before.verbosity !== result.config.verbosity
		) {
			regroupFromTranscript(ctx.sessionManager);
		}
		if (!nativeChanged) repaintRenderedRows();
		syncThinkingUi(ctx.ui, result.config);
		const suffix = result.warning ? `\n⚠ ${result.warning}` : "";
		const native = nativeChanged ? `\n⚠ ${nativeModeHint(result.config.language)}` : "";
		notify(ctx, `Reloaded config: ${result.path}${suffix}${native}`, result.warning || native ? "warning" : "info");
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
		notify(ctx, `Grouping ${enabled ? "enabled" : "disabled"} (runtime only; edit config to persist)`);
		return;
	}

	if (command === "verbosity") {
		const level = tokens[1];
		if (!level || !isVerbosity(level)) {
			notify(ctx, usage(), "warning");
			return;
		}
		const before = getConfig();
		const next = setVerbosity(level);
		const nativeChanged = nativeModeChanged(before, next);
		regroupFromTranscript(ctx.sessionManager);
		if (!nativeChanged) repaintRenderedRows();
		syncThinkingUi(ctx.ui, next);
		const native = nativeChanged ? `\n⚠ ${nativeModeHint(next.language)}` : "";
		notify(ctx, `Verbosity set to ${level} (runtime only)${native}`, native ? "warning" : "info");
		return;
	}

	if (command === "thinking") {
		const mode = tokens[1];
		if (!mode || !isThinkingMode(mode)) {
			notify(ctx, usage(), "warning");
			return;
		}
		const next = setThinkingMode(mode);
		syncThinkingUi(ctx.ui, next);
		notify(ctx, `Thinking set to ${mode} (runtime only)`);
		return;
	}

	if (command === "preset") {
		const name = tokens[1];
		if (!name || !isPresetName(name)) {
			notify(ctx, usage(), "warning");
			return;
		}
		const before = getConfig();
		const next = applyPresetConfig(before, name);
		setConfig(next);
		const nativeChanged = nativeModeChanged(before, next);
		if (before.verbosity !== next.verbosity) regroupFromTranscript(ctx.sessionManager);
		if (!nativeChanged) repaintRenderedRows();
		syncThinkingUi(ctx.ui, next);
		const native = nativeChanged ? `\n⚠ ${nativeModeHint(next.language)}` : "";
		notify(ctx, `Applied preset: ${name} (runtime only)${native}`, native ? "warning" : "info");
		return;
	}

	notify(ctx, usage(), "warning");
}

/** Register the `/compact-tools` command and argument completions on `pi`. */
export function registerCommands(pi: CommandHost): void {
	pi.registerCommand(COMMAND, {
		description: "Open pi-compact-tools settings or inspect/reload config, grouping, verbosity and presets",
		getArgumentCompletions(prefix) {
			const values = [
				"config",
				"show",
				"reload",
				"group on",
				"group off",
				...VERBOSITY_LEVELS.map((level) => `verbosity ${level}`),
				...THINKING_MODES.map((mode) => `thinking ${mode}`),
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

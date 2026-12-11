/**
 * pi-session-kit: session-scoped extensions. No daemon and no shared state: every feature keeps its
 * state in session entries (or per-session files) so concurrent pi processes never see each other.
 */

import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { resolveAgentDir } from "./agent-dir.ts";
import type { Clock } from "./clock.ts";
import { configPath, type Feature, type KitConfig, loadConfig } from "./config.ts";
import { register as registerDiff } from "./diff/index.ts";
import { register as registerGoal } from "./goal/index.ts";
import { register as registerLoop } from "./loop/index.ts";
import { registerMon } from "./mon/index.ts";
import { createSamplerSource } from "./mon/source.ts";
import { register as registerMonitor } from "./monitor/index.ts";
import type { MonitorProcess, SpawnOptions } from "./monitor/process.ts";
import { register as registerRules } from "./rules/index.ts";
import { register as registerStats } from "./stats/index.ts";
import { register as registerTitles } from "./titles/index.ts";
import { register as registerWatchdog } from "./watchdog/index.ts";

/** Explicit configuration and filesystem roots for SDK hosts; omitted values keep CLI defaults. */
export interface SessionKitOptions {
	config?: KitConfig;
	agentDir?: string;
	/** Home for user-scoped defaults when an agent directory is not supplied. */
	homeDir?: string;
	monitorRoot?: string;
	/** Time for stats ranges, loops, goal wakes, monitor batching/timeouts and /mon cadence. Defaults to real time. */
	clock?: Clock;
	/**
	 * Child boundary only; validation, matching, ring buffering and message delivery stay in the manager.
	 * Must call `options.onSpawn` synchronously with the process it returns, or the start is refused and that process killed.
	 */
	spawnMonitor?: (argv: readonly string[], options: SpawnOptions) => Promise<MonitorProcess>;
}

const SEARCH_TOOLS = "search_tools";
const MAX_TOOL_NAME_CODE_POINTS = 64;
const TOOL_NAME_ELLIPSIS = "...";
const TRUNCATED_TOOL_NAME_CODE_POINTS = MAX_TOOL_NAME_CODE_POINTS - TOOL_NAME_ELLIPSIS.length;

/** Quote and cap a name without presenting a sanitized name as a different tool. */
function displayToolName(toolName: string): string | undefined {
	const cleaned = stripVTControlCharacters(toolName).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
	if (!cleaned || cleaned !== toolName) return;
	const characters = [...cleaned];
	return JSON.stringify(
		characters.length > MAX_TOOL_NAME_CODE_POINTS
			? `${characters.slice(0, TRUNCATED_TOOL_NAME_CODE_POINTS).join("")}${TOOL_NAME_ELLIPSIS}`
			: cleaned,
	);
}

function registerUnavailableToolHint(pi: ExtensionAPI): void {
	pi.on("tool_not_found", ({ toolName }) => {
		// Keep the host default when the search hint cannot help.
		if (typeof toolName !== "string" || toolName === SEARCH_TOOLS || !pi.getActiveTools().includes(SEARCH_TOOLS))
			return;
		const name = displayToolName(toolName);
		if (name === undefined) return;
		return {
			message: `Tool ${name} not found. If it is a deferred tool, call ${SEARCH_TOOLS} to load it.`,
		};
	});
}

type Register = (pi: ExtensionAPI, config: KitConfig, options: SessionKitOptions) => void;

const MODULES: Record<Feature, Register> = {
	titles: registerTitles,
	rules: registerRules,
	goal: (pi, config, options) => registerGoal(pi, config, options.clock),
	loop: (pi, config, options) => registerLoop(pi, config, options.clock),
	monitor: (pi, config, options) =>
		registerMonitor(pi, config, options.monitorRoot, { clock: options.clock, spawnMonitor: options.spawnMonitor }),
	diff: registerDiff,
	stats: (pi, config, options) => registerStats(pi, config, options),
	mon: (pi, _config, options) => registerMon(pi, { createSource: () => createSamplerSource(), clock: options.clock }),
	unavailableToolHint: registerUnavailableToolHint,
	watchdog: (pi, _config, options) => registerWatchdog(pi, options.clock),
};

/** Create the real kit without requiring a machine-local agent configuration. */
export function createSessionKit(options: SessionKitOptions = {}): ExtensionFactory {
	return (pi: ExtensionAPI): void => {
		const config = options.config ?? loadConfig(configPath(resolveAgentDir(options)));
		for (const [feature, register] of Object.entries(MODULES) as [Feature, Register][]) {
			const enabled = config.features[feature];
			// Older SDK configs omit the hint flag; only an explicit false opts out.
			if (feature === "unavailableToolHint" ? enabled !== false : enabled) register(pi, config, options);
		}
	};
}

export default createSessionKit();

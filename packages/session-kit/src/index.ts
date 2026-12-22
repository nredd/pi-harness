/**
 * pi-session-kit: session-scoped extensions. No daemon and no shared state: every feature keeps its
 * state in session entries (or per-session files) so concurrent pi processes never see each other.
 */

import { writeSync } from "node:fs";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { resolveAgentDir } from "./agent-dir.ts";
import type { Clock } from "./clock.ts";
import { register as registerCompaction } from "./compaction/index.ts";
import { configPath, type Feature, type KitConfig, loadConfigWithDiagnostics } from "./config.ts";
import { register as registerDiff } from "./diff/index.ts";
import { register as registerErgonomics } from "./ergonomics/index.ts";
import { register as registerGoal } from "./goal/index.ts";
import { register as registerInspector } from "./inspector/index.ts";
import { register as registerLoop } from "./loop/index.ts";
import { registerMon } from "./mon/index.ts";
import { createSamplerSource } from "./mon/source.ts";
import { register as registerMonitor } from "./monitor/index.ts";
import type { MonitorProcess, SpawnOptions } from "./monitor/process.ts";
import { register as registerRules } from "./rules/index.ts";
import { register as registerStats } from "./stats/index.ts";
import { register as registerTasks } from "./tasks/index.ts";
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
	 * Must honor the `SpawnOptions.onSpawn` contract.
	 */
	/** Clipboard boundary for the inspector's `y` key. Defaults to the host clipboard. */
	copy?: (text: string) => Promise<void>;
	spawnMonitor?: (argv: readonly string[], options: SpawnOptions) => Promise<MonitorProcess>;
}

type Register = (pi: ExtensionAPI, config: KitConfig, options: SessionKitOptions) => void;

const MODULES: Record<Feature, Register> = {
	titles: registerTitles,
	rules: registerRules,
	goal: (pi, config, options) => registerGoal(pi, config, options.clock),
	loop: (pi, config, options) => registerLoop(pi, config, options.clock),
	monitor: (pi, config, options) =>
		registerMonitor(pi, config, options.monitorRoot, { clock: options.clock, spawnMonitor: options.spawnMonitor }),
	tasks: (pi, _config, options) =>
		registerTasks(pi, { monitorRoot: options.monitorRoot, clock: options.clock, spawnProcess: options.spawnMonitor }),
	compaction: (pi, config, options) => registerCompaction(pi, { compaction: config.compaction, clock: options.clock }),
	ergonomics: (pi) => registerErgonomics(pi),
	inspector: (pi, _config, options) => registerInspector(pi, options.copy),
	diff: registerDiff,
	stats: (pi, config, options) => registerStats(pi, config, options),
	mon: (pi, _config, options) => registerMon(pi, { createSource: () => createSamplerSource(), clock: options.clock }),
	watchdog: (pi, _config, options) => registerWatchdog(pi, options.clock),
};

/** Create the real kit without requiring a machine-local agent configuration. */
export function createSessionKit(options: SessionKitOptions = {}): ExtensionFactory {
	return (pi: ExtensionAPI): void => {
		const path = configPath(resolveAgentDir(options));
		const loaded = options.config
			? { config: options.config, warnings: [] as string[] }
			: loadConfigWithDiagnostics(path);
		const config = loaded.config;
		for (const [feature, register] of Object.entries(MODULES) as [Feature, Register][]) {
			if (config.features[feature]) register(pi, config, options);
		}
		if (loaded.warnings.length > 0) {
			const flushUnbound = () => {
				writeSync(2, `${loaded.warnings.join("\n")}\n`);
			};
			// Pi may exit after loading factories without ever binding a session.
			process.once("exit", flushUnbound);
			pi.on("session_start", (_event, ctx) => {
				process.removeListener("exit", flushUnbound);
				for (const [index, warning] of loaded.warnings.entries()) {
					if (ctx.mode === "tui" && ctx.hasUI) {
						ctx.ui.setWidget(`session-kit:config:${index}`, [`[WARN] ${warning}`, `Fix or remove ${path} and reload.`]);
					} else process.stderr.write(`${warning}\n`);
				}
			});
		}
	};
}

export default createSessionKit();

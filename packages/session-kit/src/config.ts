/**
 * Per-feature switches for pi-session-kit, read from `~/.pi/agent/pi-session-kit.json`.
 *
 * Every feature defaults to on. A missing or malformed file yields the defaults; a malformed file
 * is reported on stderr once so a typo never silently disables the kit.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agentDir } from "./agent-dir.ts";

export const FEATURES = [
	"titles",
	"rules",
	"goal",
	"loop",
	"monitor",
	"tasks",
	"compaction",
	"ergonomics",
	"inspector",
	"diff",
	"stats",
	"mon",
	"watchdog",
] as const;
export type Feature = (typeof FEATURES)[number];

/** Configuration for the long-running compaction engine. */
export interface CompactionConfig {
	/** Optional explicit compaction model (`provider/id` or `@<tier>`). */
	model?: string;
	/** Idle delay in ms after `agent_end` before starting pre-TTL pre-compaction (`0` disables). */
	idlePrecompactMs: number;
	/** Context usage percent threshold (`1..100`) for idle pre-compaction. */
	idleThresholdPercent: number;
	/** Minimum net token savings required before running background or idle pre-compaction. */
	minNetSavingsTokens: number;
}

/** Default compaction engine settings. */
export const DEFAULT_COMPACTION_CONFIG: Readonly<CompactionConfig> = {
	idlePrecompactMs: 25 * 60_000,
	idleThresholdPercent: 50,
	minNetSavingsTokens: 4_000,
};

export interface KitConfig {
	features: Record<Feature, boolean>;
	/** Explicit auto-title model selection; malformed values intentionally fail closed. */
	titleModel?: string;
	/** Long-running compaction engine settings. */
	compaction: CompactionConfig;
}

/** An explicit `directory` wins; otherwise the agent directory under `homeDir` (or the native home). */
export function configPath(directory?: string, homeDir?: string): string {
	return join(directory ?? agentDir(homeDir), "pi-session-kit.json");
}

export function defaultConfig(): KitConfig {
	return {
		features: Object.fromEntries(FEATURES.map((f) => [f, true])) as Record<Feature, boolean>,
		compaction: { ...DEFAULT_COMPACTION_CONFIG },
	};
}

/** Parse a config document, ignoring unknown keys and wrong-typed values. */
export function parseConfig(raw: unknown): KitConfig {
	const config = defaultConfig();
	if (typeof raw !== "object" || raw === null) return config;
	const doc = raw as Record<string, unknown>;
	for (const feature of FEATURES) {
		const section = doc[feature];
		if (typeof section === "object" && section !== null) {
			const enabled = (section as Record<string, unknown>).enabled;
			if (typeof enabled === "boolean") config.features[feature] = enabled;
		}
	}
	const titles = doc.titles;
	if (typeof titles === "object" && titles !== null) {
		const model = (titles as Record<string, unknown>).model;
		if (typeof model === "string") config.titleModel = model;
	}
	const compaction = doc.compaction;
	if (typeof compaction === "object" && compaction !== null) {
		const c = compaction as Record<string, unknown>;
		if (typeof c.model === "string") {
			const trimmed = c.model.trim();
			if (trimmed.length > 0) config.compaction.model = trimmed;
		}
		if (typeof c.idlePrecompactMs === "number" && Number.isInteger(c.idlePrecompactMs) && c.idlePrecompactMs >= 0) {
			config.compaction.idlePrecompactMs = c.idlePrecompactMs;
		}
		if (
			typeof c.idleThresholdPercent === "number" &&
			Number.isFinite(c.idleThresholdPercent) &&
			c.idleThresholdPercent >= 1 &&
			c.idleThresholdPercent <= 100
		) {
			config.compaction.idleThresholdPercent = c.idleThresholdPercent;
		}
		if (
			typeof c.minNetSavingsTokens === "number" &&
			Number.isInteger(c.minNetSavingsTokens) &&
			c.minNetSavingsTokens >= 0
		) {
			config.compaction.minNetSavingsTokens = c.minNetSavingsTokens;
		}
	}
	return config;
}

export interface LoadedConfig {
	config: KitConfig;
	warnings: string[];
}

export function loadConfigWithDiagnostics(path = configPath()): LoadedConfig {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { config: defaultConfig(), warnings: [] };
		return {
			config: defaultConfig(),
			warnings: [`pi-session-kit: cannot read ${path}: ${(error as Error).message}`],
		};
	}
	try {
		return { config: parseConfig(JSON.parse(text)), warnings: [] };
	} catch (error) {
		return {
			config: defaultConfig(),
			warnings: [`pi-session-kit: ${path} is not valid JSON (${(error as Error).message}); using defaults`],
		};
	}
}

export function loadConfig(path = configPath()): KitConfig {
	const loaded = loadConfigWithDiagnostics(path);
	for (const warning of loaded.warnings) console.error(warning);
	return loaded.config;
}

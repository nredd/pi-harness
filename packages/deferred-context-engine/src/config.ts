import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parsePromotionLifetime, parseUserConfig } from "./config-parse.ts";
import { readConfigText, userConfigPath } from "./config-paths.ts";
import { errorMessage, isString, uniqueNames as uniqueStrings } from "./decode.ts";
import type { Config, Dict, UserConfig } from "./types.ts";

export { KNOWN_CONFIG_KEYS, parsePromotionLifetime, parseUserConfig } from "./config-parse.ts";

export {
	detectAgentConfigKind,
	inferKindFromInstallPath,
	standardConfigPaths,
	userConfigPath,
} from "./config-paths.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Hard spine tool name(s). Never blockable; always pin+demote-guard in the engine.
 */
const SPINE_TOOL_NAMES = Object.freeze(["search_tools"]);

export const SPINE_NAMES = new Set(SPINE_TOOL_NAMES);

function positiveInteger(value: unknown, fallback: number): number {
	return Number.isInteger(value) && (value as number) > 0 ? (value as number) : fallback;
}

function defaultConfigPath(): string {
	return path.join(__dirname, "config.default.json");
}

function userOrDefault(defaults: Dict, user: Dict, key: string) {
	return user[key] ?? defaults[key];
}

function promotionLifetime(defaults: Dict, user: Dict): Config["promotionLifetime"] {
	if (Object.hasOwn(user, "promotionLifetime")) {
		const parsed = parsePromotionLifetime(user.promotionLifetime);

		if (parsed.ok) return parsed.value;
	}

	// Sole source after loadDefaults: config.default.json (no second JS literal "run").
	const fromDefaults = parsePromotionLifetime(defaults.promotionLifetime);

	if (!fromDefaults.ok) {
		throw new Error(`defaults.${fromDefaults.error} (config.default.json)`);
	}

	return fromDefaults.value;
}

function mergeStringSetting(defaults: Dict, user: Dict, key: string, replace = false): string[] {
	const values = replace ? user[key] || [] : [...(defaults[key] || []), ...(user[key] || [])];

	return uniqueStrings(values);
}

/**
 * Require a positive integer already present on package defaults (JSON sole source).
 * Throws rather than dual-encoding a second JS literal.
 */
function requiredDefaultPositiveInt(defaults: Dict, key: string): number {
	const value = defaults[key];

	if (!Number.isInteger(value) || value <= 0) {
		throw new Error(`defaults.${key} must be a positive integer (config.default.json sole source)`);
	}

	return value;
}

function stripNames(
	names: string[] | undefined,
	denied: Set<string>,
	warning: (name: string) => string,
	warnings: string[],
): string[] {
	const kept: string[] = [];

	for (const name of names || []) {
		if (denied.has(name)) warnings.push(warning(name));
		else kept.push(name);
	}

	return kept;
}

/** Protected role wins over explicit deferral; warnings keep input order. */
export function stripDeferredProtectedConflicts(
	alwaysActive: string[] | undefined,
	neverDefer: string[] | undefined,
	deferredNames: string[] | undefined,
): { deferredNames: string[]; warnings: string[] } {
	const protectedNames = new Set([...(alwaysActive || []), ...(neverDefer || [])]);
	const warnings: string[] = [];

	const kept = stripNames(
		deferredNames,
		protectedNames,
		(name) =>
			"deferredNames contains protected tool '" +
			name +
			"' (alwaysActive pin and/or neverDefer guard) -- stripped from deferredNames",
		warnings,
	);

	return { deferredNames: kept, warnings };
}

/** Spine cannot be blocked. Exact blocks win over pin/guard/defer; prefixes remain runtime policy. */
export function stripBlockedConflicts(
	blockedTools: string[],
	alwaysActive: string[],
	neverDefer: string[],
	deferredNames: string[],
) {
	const warnings: string[] = [];

	const blockedKept = stripNames(
		blockedTools,
		SPINE_NAMES,
		(name) => `blockedTools contains spine tool '${name}' -- cannot be blocked; stripped from blockedTools`,
		warnings,
	);

	const blocked = new Set(blockedKept);

	const strip = (names: string[], label: string) =>
		stripNames(
			names,
			blocked,
			(name) => `blockedTools wins over ${label} for '${name}' -- stripped from ${label}`,
			warnings,
		);

	return {
		blockedTools: blockedKept,
		alwaysActive: strip(alwaysActive, "alwaysActive"),
		neverDefer: strip(neverDefer, "neverDefer"),
		deferredNames: strip(deferredNames, "deferredNames"),
		warnings,
	};
}

/**
 * Merge defaults + closed user partial into a closed runtime Config.
 * Does not re-spread open `...user` (unknown keys cannot re-enter).
 * Package numeric/bool defaults come from config.default.json (via loadDefaults);
 * no second JS literal fallbacks for maxSearchResults / maxSkillBytes / promotionLifetime.
 *
 * List semantics (kept distinct -- not duals):
 * - alwaysActive: pin into active set on synchronize (replaceAlwaysActive controls merge)
 * - neverDefer: demote-guard + never auto-defer (replaceNeverDefer controls merge)
 * - blockedTools: hard deny -- inactive, not searchable, promote refused (replaceBlockedTools)
 * Defaults may list the same stock tools in both pin lists; that is composition of both roles, not dual representation.
 *
 * DCE-O6: deferredNames ∩ (alwaysActive ∪ neverDefer) is stripped from deferredNames
 * (protected role wins). Block then wins over pin/guard/defer name lists.
 */
export function mergeConfig(defaults: Dict, user: UserConfig = {}): Config {
	const replaceAlwaysActive = user.replaceAlwaysActive === true;
	const replaceNeverDefer = user.replaceNeverDefer === true;
	const replaceBlockedTools = user.replaceBlockedTools === true;

	const alwaysActive = mergeStringSetting(defaults, user, "alwaysActive", replaceAlwaysActive);
	const neverDefer = mergeStringSetting(defaults, user, "neverDefer", replaceNeverDefer);
	const deferConflict = stripDeferredProtectedConflicts(
		alwaysActive,
		neverDefer,
		mergeStringSetting(defaults, user, "deferredNames"),
	);

	const blockedMerged = mergeStringSetting(defaults, user, "blockedTools", replaceBlockedTools);
	const blockConflict = stripBlockedConflicts(blockedMerged, alwaysActive, neverDefer, deferConflict.deferredNames);

	return {
		enabled: userOrDefault(defaults, user, "enabled"),
		deferByDefault: userOrDefault(defaults, user, "deferByDefault"),
		// Booleans: package defaults must supply keys (config.default.json); no dual JS true literals.
		deferSkills: userOrDefault(defaults, user, "deferSkills"),
		deduplicateContext: userOrDefault(defaults, user, "deduplicateContext"),
		replaceAlwaysActive,
		replaceNeverDefer,
		replaceBlockedTools,
		promotionLifetime: promotionLifetime(defaults, user),
		maxSearchResults: positiveInteger(user.maxSearchResults, requiredDefaultPositiveInt(defaults, "maxSearchResults")),
		maxSkillBytes: positiveInteger(user.maxSkillBytes, requiredDefaultPositiveInt(defaults, "maxSkillBytes")),
		alwaysActive: blockConflict.alwaysActive,
		neverDefer: blockConflict.neverDefer,
		deferredNames: blockConflict.deferredNames,
		deferredPrefixes: mergeStringSetting(defaults, user, "deferredPrefixes"),
		blockedTools: blockConflict.blockedTools,
		blockedPrefixes: mergeStringSetting(defaults, user, "blockedPrefixes"),
		activeSkills: mergeStringSetting(defaults, user, "activeSkills"),
		activeSkillDirs: mergeStringSetting(defaults, user, "activeSkillDirs"),
		compactSchemas: { ...defaults.compactSchemas, ...user.compactSchemas },
		// Configured routing priority: user list replaces defaults wholesale when
		// present (merging two orders is ambiguous). Empty = registration order.
		toolPriority: uniqueStrings(user.toolPriority ?? defaults.toolPriority ?? []),
	};
}

function loadDefaults() {
	const raw = JSON.parse(fs.readFileSync(defaultConfigPath(), "utf8"));

	return mergeConfig(raw, {});
}

/** Cached package defaults from config.default.json (sole default source). */
let _packageDefaults: Config | undefined;

export function packageDefaults(): Config {
	if (!_packageDefaults) _packageDefaults = loadDefaults();

	return _packageDefaults;
}

export function loadConfig(
	configPath: string = userConfigPath(),
	{ strict = false }: { strict?: boolean } = {},
): Config {
	const defaults = packageDefaults();

	try {
		if (!fs.lstatSync(configPath, { throwIfNoEntry: false })) return defaults;
		const raw = JSON.parse(readConfigText(configPath));
		const parsed = parseUserConfig(raw, { strict });

		if (!parsed.ok) {
			throw new Error(parsed.error);
		}

		return mergeConfig(defaults, parsed.value);
	} catch (error) {
		if (strict) {
			const message = errorMessage(error);
			throw new Error(`Invalid deferred-tools config at ${configPath}: ${message}`);
		}

		return defaults;
	}
}

/**
 * Auto-defer policy only. neverDefer blocks auto-deferral.
 * alwaysActive is NOT consulted here -- pin force is synchronize's job (distinct DCE-D1 semantics).
 * Blocked tools are handled separately via isBlocked (not deferred).
 */
function policyName(name: unknown): name is string {
	return isString(name) && name.length > 0 && !SPINE_NAMES.has(name);
}

export function shouldDefer(name: unknown, config: Partial<Config>): boolean {
	if (!config.enabled || !policyName(name)) return false;

	if ((config.neverDefer || []).includes(name)) return false;

	if ((config.deferredNames || []).includes(name)) return true;

	if ((config.deferredPrefixes || []).some((prefix) => name.startsWith(prefix))) return true;

	return Boolean(config.deferByDefault);
}

/**
 * Hard-deny policy. Stronger than defer: not searchable, promote refused.
 * Spine is never blocked (defense in depth even if listed in config).
 * Session exceptions (human /deferred unblock) are passed via sessionUnblocked.
 * When DCE is disabled, block is inactive (same restore semantics as defer-off).
 *
 * @param {string} name
 * @param {object} config
 * @param {{ sessionUnblocked?: Set<string>|string[] }} [opts]
 */
function sessionAllows(name: string, names: Set<string> | string[] | undefined): boolean {
	if (!names) return false;

	return names instanceof Set ? names.has(name) : names.includes(name);
}

export function isBlocked(
	name: unknown,
	config: Partial<Config> | null | undefined,
	opts: { sessionUnblocked?: Set<string> | string[] } = {},
): boolean {
	if (!config?.enabled || !policyName(name)) return false;

	if (sessionAllows(name, opts.sessionUnblocked)) return false;

	return (
		(config.blockedTools || []).includes(name) ||
		(config.blockedPrefixes || []).some((prefix) => isString(prefix) && prefix.length > 0 && name.startsWith(prefix))
	);
}

/** True when any block list/prefix is configured (triggers CAUTION UX). */
export function hasBlockedConfig(config: Partial<Config>): boolean {
	return (config.blockedTools || []).length > 0 || (config.blockedPrefixes || []).length > 0;
}

/**
 * Soft warnings for replace* with empty lists (strict reload surfaces these; does not refuse).
 * Empty replaceAlwaysActive soft-locks pins to search_tools only.
 * @returns {string[]}
 */
export function emptyPinReplaceWarnings(config: Partial<Config>): string[] {
	const warnings: string[] = [];

	if (config.replaceAlwaysActive === true && (config.alwaysActive || []).length === 0) {
		warnings.push(
			"replaceAlwaysActive:true with empty alwaysActive -- only search_tools is forced active on synchronize; pin critical stock tools",
		);
	}

	if (config.replaceNeverDefer === true && (config.neverDefer || []).length === 0) {
		warnings.push("replaceNeverDefer:true with empty neverDefer -- only search_tools is demote-guarded");
	}

	return warnings;
}

/** CAUTION copy for `alwaysActive` pins whose own extension is withholding them (`names`, sorted). */
export function withheldPinCautionWarnings(names: readonly string[]): string[] {
	if (names.length === 0) return [];

	return [
		`CAUTION: alwaysActive pins withheld tools=[${names.join(", ")}] -- each is activated only by its own extension, ` +
			"so the pin does nothing while it is withheld. Remove the pin; neverDefer alone keeps a tool from being deferred",
	];
}

/**
 * CAUTION copy when block lists are non-empty. Promote/search cannot recover blocked tools.
 * @returns {string[]}
 */
export function blockedToolsCautionWarnings(config: Partial<Config>): string[] {
	if (config.enabled === false || !hasBlockedConfig(config)) return [];
	const names = (config.blockedTools || []).slice().sort();
	const prefixes = (config.blockedPrefixes || []).slice().sort();
	const parts: string[] = [];

	if (names.length > 0) parts.push(`tools=[${names.join(", ")}]`);

	if (prefixes.length > 0) parts.push(`prefixes=[${prefixes.join(", ")}]`);

	return [
		"CAUTION: blocked " +
			parts.join(" ") +
			" -- not searchable, promote refused. Escape: /deferred unblock <name> (session) or /deferred unblock <name> --persist. List copy-paste names: /deferred blocked",
	];
}

/** Classify candidate pin names against a merged policy into `added`, `alreadyPinned`, and `skipped`. */
export function classifyAlwaysActive(
	names: readonly string[],
	config: Config,
): { added: string[]; alreadyPinned: string[]; skipped: string[] } {
	const pinned = new Set(config.alwaysActive);
	const neverDeferOnly = new Set(config.neverDefer.filter((name) => !pinned.has(name)));
	const added: string[] = [];
	const alreadyPinned: string[] = [];
	const skipped: string[] = [];

	for (const name of names) {
		if (SPINE_NAMES.has(name) || isBlocked(name, config) || neverDeferOnly.has(name)) skipped.push(name);
		else if (pinned.has(name)) alreadyPinned.push(name);
		else added.push(name);
	}

	return { added, alreadyPinned, skipped };
}

export {
	addAlwaysActive,
	agePins,
	expirePins,
	IDLE_SESSION_LIMIT,
	listPins,
	notePinUse,
	persistAlwaysActive,
	recordedPins,
	recordPins,
	removeBlockedTools,
	removePins,
} from "./config-store.ts";

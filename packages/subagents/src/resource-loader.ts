/** Normalize explicit settings paths before Pi's real package manager resolves them. */

import { homedir } from "node:os";
import { resolve } from "node:path";
import { DefaultPackageManager, DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { normalizeHomePath } from "./home-paths.ts";

/**
 * `homeDir` was a fork-core option (nredd/pi#13). Stock Pi neither declares nor honors it: its automatic
 * `<home>/.agents/skills` root always follows `process.env.HOME`, which this package never mutates. A child
 * is therefore only built for a home that already is the process home; any other is refused.
 */
type HomeOption = { homeDir?: string };

/** Throw unless stock Pi, which reads `process.env.HOME`, would see `homeDir` as the home. */
export function assertHomeHonored(homeDir: string | undefined): void {
	if (homeDir === undefined) return;
	const processHome = process.env.HOME || homedir();
	if (resolve(homeDir) === resolve(processHome)) return;
	throw new Error(
		`Cannot build a child for home ${homeDir}: stock Pi resolves its home from the process (${processHome}) and ` +
			"does not support a distinct child home. Run the child under that home instead.",
	);
}
type ResourceLoaderOptions = ConstructorParameters<typeof DefaultResourceLoader>[0];
type ResourceSettings = ReturnType<SettingsManager["getGlobalSettings"]>;

const RESOURCE_FIELDS = ["extensions", "skills", "prompts", "themes"] as const;

/** Keep filter modifiers and non-home paths intact; only replace leading home references. */
function expandSetting(entry: string, homeDir: string, modifiers = true): string {
	const prefix = modifiers && /^[!+-]/.test(entry) ? entry[0] : "";
	const path = entry.slice(prefix!.length);
	const trimmed = path.trim();
	if (trimmed !== "~" && !trimmed.startsWith("~/") && !(process.platform === "win32" && trimmed.startsWith("~\\")))
		return entry;
	return prefix + normalizeHomePath(trimmed, homeDir);
}

/** Return copies so loading resources never changes persisted settings or their source objects. */
export function normalizeResourceSettings(settings: ResourceSettings, homeDir: string): ResourceSettings {
	const normalized = { ...settings };
	for (const field of RESOURCE_FIELDS) {
		if (settings[field]) normalized[field] = settings[field].map((entry) => expandSetting(entry, homeDir));
	}
	if (settings.packages) {
		normalized.packages = settings.packages.map((pkg) => {
			if (typeof pkg === "string") return expandSetting(pkg, homeDir, false);
			const copy = { ...pkg, source: expandSetting(pkg.source, homeDir, false) };
			for (const field of RESOURCE_FIELDS) {
				if (pkg[field]) copy[field] = pkg[field].map((entry) => expandSetting(entry, homeDir));
			}
			return copy;
		});
	}
	return normalized;
}

type PackageManagerOptions = ConstructorParameters<typeof DefaultPackageManager>[0];

/** Wrap settings readers once so Pi receives injected-home resource paths. */
function normalizeHomeResourceSettings(settingsManager: SettingsManager, homeDir: string): SettingsManager {
	const globalSettings = settingsManager.getGlobalSettings.bind(settingsManager);
	const projectSettings = settingsManager.getProjectSettings.bind(settingsManager);
	// Wrap the public readers, not a cached snapshot: reload and project-trust
	// decisions continue to be owned by Pi, and every read receives fresh copies.
	Object.assign(settingsManager, {
		getGlobalSettings: () => normalizeResourceSettings(globalSettings(), homeDir),
		getProjectSettings: () => normalizeResourceSettings(projectSettings(), homeDir),
	});
	return settingsManager;
}

/** Build Pi's package manager with injected-home settings normalization. */
export function createHomePackageManager(options: PackageManagerOptions, homeDir?: string): DefaultPackageManager {
	assertHomeHonored(homeDir);
	if (homeDir === undefined) return new DefaultPackageManager(options);
	// `homeDir` also redirects Pi's automatic `<home>/.agents/skills` root (nredd/pi#13).
	return new DefaultPackageManager({
		...options,
		homeDir,
		settingsManager: normalizeHomeResourceSettings(options.settingsManager, homeDir),
	} satisfies PackageManagerOptions & HomeOption as PackageManagerOptions);
}

/** Use the real loader/manager while preventing ambient-home expansion of explicit settings. */
export function createHomeResourceLoader(options: ResourceLoaderOptions, homeDir?: string): DefaultResourceLoader {
	assertHomeHonored(homeDir);
	if (homeDir === undefined) return new DefaultResourceLoader(options);
	const settingsManager = options.settingsManager ?? SettingsManager.create(options.cwd, options.agentDir);
	return new DefaultResourceLoader({
		...options,
		homeDir,
		settingsManager: normalizeHomeResourceSettings(settingsManager, homeDir),
	} satisfies ResourceLoaderOptions & HomeOption as ResourceLoaderOptions);
}

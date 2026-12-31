import { realpathSync } from "node:fs";
import path from "node:path";

/** Selects how the live suite starts the helper: `direct` (default) or `launchservices`. */
const LAUNCH_ENV = "PI_COMPUTER_USE_LIVE_LAUNCH";

const README_HINT = "See packages/computer-use/README.md, `Live suite`.";

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {"direct" | "launchservices"}
 * @throws {Error} On any other value, so a typo never silently runs the wrong mode.
 */
export function liveLaunchMode(env) {
	const value = env[LAUNCH_ENV]?.trim() || "direct";
	if (value === "direct" || value === "launchservices") return value;
	throw new Error(`${LAUNCH_ENV} must be \`direct\` or \`launchservices\`, got '${value}'`);
}

/** Resolve symlinks; a path that does not exist yet stays as written. */
function canonical(/** @type {string} */ file) {
	try {
		return realpathSync.native(file);
	} catch (error) {
		if (/** @type {NodeJS.ErrnoException} */ (error).code === "ENOENT") return path.resolve(file);
		throw error;
	}
}

/**
 * The bundle a LaunchServices run may open: an explicit one outside every install location, never the
 * helper an installed Pi uses.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} homeDir The account home, not an isolated test home.
 * @returns {string} Canonical bundle path.
 * @throws {Error} When the override is unset or points into `/Applications` or `~/Applications`.
 */
export function isolatedHelperApp(env, homeDir) {
	const explicit = env.PI_COMPUTER_USE_HELPER_APP_PATH?.trim();
	if (!explicit) {
		throw new Error(
			`${LAUNCH_ENV}=launchservices needs PI_COMPUTER_USE_HELPER_APP_PATH set to a helper built from this checkout into an isolated directory. ${README_HINT}`,
		);
	}
	const appPath = canonical(explicit);
	for (const installs of ["/Applications", path.join(homeDir, "Applications")]) {
		// Lowercased: the default macOS volume is case-insensitive.
		if (`${appPath.toLowerCase()}/`.startsWith(`${canonical(installs).toLowerCase()}/`)) {
			throw new Error(`refusing to run the live suite against an installed helper: ${appPath}. ${README_HINT}`);
		}
	}
	return appPath;
}

/**
 * Prove the process answering is the freshly opened checkout build, attributed to its own bundle.
 * @param {Record<string, unknown>} diagnostics Reply of the helper's `diagnostics` command.
 * @param {object} expected
 * @param {string} expected.appPath Bundle from `isolatedHelperApp`.
 * @param {string} expected.build `macosHelperBuild` of the checkout.
 * @param {number | undefined} expected.pid Process the launcher saw.
 * @throws {Error} Naming the first mismatch.
 */
export function assertLaunchedCheckoutHelper(diagnostics, { appPath, build, pid }) {
	const executable = canonical(path.join(appPath, "Contents", "MacOS", "bridge"));
	const checks = [
		["pid", diagnostics.pid, pid],
		["parentPid (1 means LaunchServices)", diagnostics.parentPid, 1],
		["executablePath", canonical(String(diagnostics.executablePath)), executable],
		["buildIdentity (rebuild the helper from this checkout)", diagnostics.buildIdentity, build],
	];
	for (const [name, actual, wanted] of checks) {
		if (actual !== wanted) {
			throw new Error(`live suite preflight: helper ${name} is '${actual}', expected '${wanted}'. ${README_HINT}`);
		}
	}
}

/**
 * Fail before any fixture runs when the helper lacks a grant: without Accessibility the suite only reports
 * `alert root not found`, and its `captureDisplay` step needs Screen Recording.
 * @param {Record<string, unknown>} diagnostics Reply of the helper's `diagnostics` command.
 * @param {"direct" | "launchservices"} mode
 * @throws {Error} Listing the missing grants and how to fix them.
 */
export function assertLiveGrants(diagnostics, mode) {
	const missing = [
		["accessibility", "Accessibility"],
		["screenRecording", "Screen Recording"],
	].filter(([key]) => diagnostics[key] !== true);
	if (missing.length === 0) return;
	const flags = missing.map(([key]) => `diagnostics.${key}=${diagnostics[key]}`).join(", ");
	const names = missing.map(([, name]) => name).join(" and ");
	const repair =
		mode === "direct"
			? `A directly started helper is attributed to the launching terminal: grant ${names} to the terminal, or set ${LAUNCH_ENV}=launchservices.`
			: `Grant ${names} to pi-computer-use in System Settings > Privacy & Security, and sign the isolated build with the same identity as the granted helper.`;
	throw new Error(`live suite preflight: the helper has no ${names} grant (${flags}). ${repair} ${README_HINT}`);
}

/**
 * A locked screen passes the grant checks and then only reports `alert root not found`. Diagnostics carry no
 * lock flag, so ask for an input action that does not exist: a locked helper refuses it first, and an unlocked
 * one rejects the arguments without posting anything.
 * @param {(cmd: string, args: Record<string, unknown>) => Promise<unknown>} command The helper client.
 * @throws {Error} When the screen is locked, or the probe fails for any other reason than its arguments.
 */
export async function assertScreenUnlocked(command) {
	try {
		await command("desktopInput", { action: "preflight-noop" });
	} catch (error) {
		const { code } = /** @type {{code?: unknown}} */ (error);
		if (code === "invalid_args") return;
		if (code !== "screen_locked") throw error;
		throw new Error(`live suite preflight: the screen is locked. Unlock it, keep it awake and rerun. ${README_HINT}`, {
			cause: error,
		});
	}
}

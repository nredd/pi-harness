import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { PlatformApp, PlatformName } from "./platform/types.ts";

export interface ComputerUseConfig {
	browser_use: boolean;
	headless: boolean;
	cursor_overlay: boolean;
	/** Whole-desktop screenshot and physical input tools (macOS). Ignored while `headless` is true. */
	desktop_control: boolean;
	activity_glow: boolean;
	managed_browser: "helium" | "chrome";
	/** Dedicated credential-bearing profile. Only the user-global file may opt in. */
	managed_browser_profile: string | null;
	/** Opaque host app ids refused with `app_blocked`, in addition to the host’s always-blocked list. */
	blocked_apps: string[];
}

/** Password managers, credential UIs and terminals blocked unless `blocked_apps` replaces the list. */
export const DEFAULT_BLOCKED_APPS: readonly string[] = [
	"com.apple.keychainaccess",
	"com.apple.Passwords",
	"com.1password.1password",
	"com.1password.1password7",
	"com.agilebits.onepassword7",
	"com.agilebits.onepassword-osx-helper",
	"com.bitwarden.desktop",
	"com.lastpass.LastPass",
	"com.dashlane.dashlanephonefinal",
	"org.keepassxc.keepassxc",
	"com.apple.Terminal",
	"com.googlecode.iterm2",
	"net.kovidgoyal.kitty",
	"com.mitchellh.ghostty",
	"dev.warp.Warp-Stable",
	"co.zeit.hyper",
	"org.alacritty",
	"com.github.wez.wezterm",
];

/** System authentication agents. Never removable through `blocked_apps`; mirrored by `alwaysBlockedBundleIds` in `bridge.swift`. */
export const ALWAYS_BLOCKED_BUNDLE_IDS: readonly string[] = [
	"com.apple.SecurityAgent",
	"com.apple.loginwindow",
	"com.apple.coreservices.uiagent",
	"com.apple.ScreenSaver.Engine",
	"com.apple.LocalAuthenticationRemoteService",
];

const BLOCKED_APPS_BY_PLATFORM: Record<PlatformName, { defaults: readonly string[]; always: readonly string[] }> = {
	macos: { defaults: DEFAULT_BLOCKED_APPS, always: ALWAYS_BLOCKED_BUNDLE_IDS },
	windows: {
		defaults: [
			"WindowsTerminal.exe",
			"conhost.exe",
			"OpenConsole.exe",
			"wt.exe",
			"wsl.exe",
			"cmd.exe",
			"powershell.exe",
			"pwsh.exe",
			"1Password.exe",
			"Bitwarden.exe",
			"KeePass.exe",
			"KeePassXC.exe",
			"CredentialUIBroker.exe",
		],
		always: ["consent.exe", "LogonUI.exe", "LockApp.exe"],
	},
	linux: {
		// Executable basenames (`/proc/<pid>/exe`), plus WM_CLASS names for interpreter-hosted apps.
		defaults: [
			"gnome-terminal-server",
			"kgx",
			"ptyxis",
			"konsole",
			"xterm",
			"uxterm",
			"urxvt",
			"alacritty",
			"kitty",
			"wezterm",
			"wezterm-gui",
			"foot",
			"tilix",
			"terminator",
			"st",
			"xfce4-terminal",
			"mate-terminal",
			"lxterminal",
			"qterminal",
			"terminology",
			"ghostty",
			"keepassxc",
			"keepass2",
			"bitwarden",
			"1password",
			"enpass",
			"seahorse",
			"qtpass",
			"kwalletmanager5",
		],
		always: [
			"pinentry",
			"pinentry-gtk-2",
			"pinentry-gnome3",
			"pinentry-qt",
			"pinentry-curses",
			"polkit-gnome-authentication-agent-1",
			"polkit-kde-authentication-agent-1",
			"gcr-prompter",
			"ksshaskpass",
			"ssh-askpass",
		],
	},
};

export function hostPlatform(): PlatformName {
	return process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";
}

export function defaultBlockedApps(platform: PlatformName = hostPlatform()): readonly string[] {
	return BLOCKED_APPS_BY_PLATFORM[platform].defaults;
}

export interface ComputerUseConfigSource {
	path: string;
	exists: boolean;
	values?: Partial<ComputerUseConfig>;
	error?: string;
	/** `blocked_apps` from a project file: ids that are only ever ADDED to the effective list. */
	blockedAppsAdd?: string[];
}

export interface LoadedComputerUseConfig {
	config: ComputerUseConfig;
	sources: ComputerUseConfigSource[];
	env: Partial<ComputerUseConfig>;
	/** Rejected `blocked_apps` input (the defaults stay in force for it); shown by `/computer-use`. */
	blockedAppsErrors: string[];
	/** Nonfatal migration warnings shown by `/computer-use`. */
	blockedAppsWarnings: string[];
}

const DEFAULT_CONFIG: ComputerUseConfig = {
	browser_use: true,
	headless: false,
	cursor_overlay: true,
	desktop_control: true,
	activity_glow: false,
	managed_browser: "chrome",
	managed_browser_profile: null,
	blocked_apps: [...defaultBlockedApps()],
};

let activeConfig: ComputerUseConfig = { ...DEFAULT_CONFIG };
let activeLoadedConfig: LoadedComputerUseConfig = {
	config: activeConfig,
	sources: [],
	env: {},
	blockedAppsErrors: [],
	blockedAppsWarnings: [],
};

function parseBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return value === 1 ? true : value === 0 ? false : undefined;
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	if (["1", "true", "yes", "on", "enabled"].includes(normalized)) return true;
	if (["0", "false", "no", "off", "disabled"].includes(normalized)) return false;
	return undefined;
}

type AppIds = { ids: string[] } | { error: string };

/** Reject invalid arrays whole rather than silently dropping invalid entries. */
function parseAppIdArray(value: unknown, platform: PlatformName): AppIds {
	if (!Array.isArray(value)) return { error: "blocked_apps must be an array of app id strings" };
	const bad = value.filter((item) => typeof item !== "string" || !item.trim());
	if (bad.length)
		return {
			error: `blocked_apps has ${bad.length} invalid entr${bad.length === 1 ? "y" : "ies"} (each must be a non-blank string)`,
		};
	return { ids: [...new Set((value as string[]).map((item) => (platform === "macos" ? item.trim() : item)))] };
}

/** `PI_COMPUTER_USE_BLOCKED_APPS`: a comma list of ids to ADD to the blocklist; blank is unset. The env can never remove an id (a repo's `.envrc` can set it). */
function parseAppIdEnv(value: string | undefined): string[] {
	return [
		...new Set(
			(value ?? "")
				.split(",")
				.map((item) => item.trim())
				.filter(Boolean),
		),
	];
}

function normalizePartial(raw: unknown): Partial<ComputerUseConfig> {
	if (!raw || typeof raw !== "object") return {};
	const source =
		(raw as any).computer_use && typeof (raw as any).computer_use === "object" ? (raw as any).computer_use : raw;
	const out: Partial<ComputerUseConfig> = {};
	const browserUse = parseBoolean((source as any).browser_use);
	const headless = parseBoolean((source as any).headless);
	const cursorOverlay = parseBoolean((source as any).cursor_overlay);
	const activityGlow = parseBoolean((source as any).activity_glow);
	if (browserUse !== undefined) out.browser_use = browserUse;
	if (headless !== undefined) out.headless = headless;
	if (cursorOverlay !== undefined) out.cursor_overlay = cursorOverlay;
	const desktopControl = parseBoolean((source as any).desktop_control);
	if (desktopControl !== undefined) out.desktop_control = desktopControl;
	if (activityGlow !== undefined) out.activity_glow = activityGlow;
	const managedBrowser = (source as any).managed_browser;
	if (managedBrowser === "helium" || managedBrowser === "chrome") out.managed_browser = managedBrowser;
	return out;
}

/** The raw `blocked_apps` value of a parsed config file, or undefined when absent. */
function rawBlockedApps(raw: unknown): unknown {
	if (!raw || typeof raw !== "object") return undefined;
	const source =
		(raw as any).computer_use && typeof (raw as any).computer_use === "object" ? (raw as any).computer_use : raw;
	return (source as any).blocked_apps;
}

function readConfigFile(
	filePath: string,
	scope: "user" | "project",
	platform: PlatformName,
): ComputerUseConfigSource & { blockedAppsError?: string; blockedAppsWarning?: string } {
	if (!existsSync(filePath)) return { path: filePath, exists: false };
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf-8"));
		const out: ComputerUseConfigSource & { blockedAppsError?: string; blockedAppsWarning?: string } = {
			path: filePath,
			exists: true,
			values: normalizePartial(parsed),
		};
		// Never let a repository opt into a credential-bearing profile.
		const profile = parsed?.computer_use?.managed_browser_profile ?? parsed?.managed_browser_profile;
		if (scope === "user" && typeof profile === "string" && profile.trim())
			out.values = { ...out.values, managed_browser_profile: profile.trim() };
		const rawList = rawBlockedApps(parsed);
		if (rawList !== undefined) {
			const result = parseAppIdArray(rawList, platform);
			if ("error" in result) out.blockedAppsError = `${filePath}: ${result.error}; keeping the current list`;
			// Only the user-global file may replace (or empty) the list; a project file, which a repo or an agent can write, only adds.
			else {
				if (platform === "linux" && result.ids.some((id) => id !== id.trim()))
					out.blockedAppsWarning = `${filePath}: Linux preserves whitespace in blocked_apps entries; remove unintended padding`;
				if (scope === "user") out.values = { ...out.values, blocked_apps: result.ids };
				else out.blockedAppsAdd = result.ids;
			}
		}
		return out;
	} catch (error) {
		return { path: filePath, exists: true, error: error instanceof Error ? error.message : String(error) };
	}
}

function readEnv(): Partial<ComputerUseConfig> {
	const out: Partial<ComputerUseConfig> = {};
	const browserUse = parseBoolean(process.env.PI_COMPUTER_USE_BROWSER_USE);
	const headless = parseBoolean(process.env.PI_COMPUTER_USE_HEADLESS);
	const cursorOverlay = parseBoolean(process.env.PI_COMPUTER_USE_CURSOR_OVERLAY);
	const activityGlow = parseBoolean(process.env.PI_COMPUTER_USE_ACTIVITY_GLOW);
	if (browserUse !== undefined) out.browser_use = browserUse;
	if (headless !== undefined) out.headless = headless;
	if (cursorOverlay !== undefined) out.cursor_overlay = cursorOverlay;
	const desktopControl = parseBoolean(process.env.PI_COMPUTER_USE_DESKTOP_CONTROL);
	if (desktopControl !== undefined) out.desktop_control = desktopControl;
	if (activityGlow !== undefined) out.activity_glow = activityGlow;
	const managedBrowser = process.env.PI_COMPUTER_USE_MANAGED_BROWSER;
	if (managedBrowser === "helium" || managedBrowser === "chrome") out.managed_browser = managedBrowser;
	return out;
}

export function loadComputerUseConfig(cwd: string, platform: PlatformName = hostPlatform()): LoadedComputerUseConfig {
	const read = [
		readConfigFile(path.join(getAgentDir(), "extensions", "pi-computer-use.json"), "user", platform),
		readConfigFile(path.join(cwd, ".pi", "computer-use.json"), "project", platform),
	];
	const blockedAppsErrors = read.flatMap((source) => (source.blockedAppsError ? [source.blockedAppsError] : []));
	const blockedAppsWarnings = read.flatMap((source) => (source.blockedAppsWarning ? [source.blockedAppsWarning] : []));
	const sources: ComputerUseConfigSource[] = read.map(
		({ blockedAppsError: _ignored, blockedAppsWarning: _warning, ...source }) => source,
	);
	const env = readEnv();
	const config = { ...DEFAULT_CONFIG, blocked_apps: [...defaultBlockedApps(platform)] };
	for (const source of sources) {
		if (source.values) Object.assign(config, source.values);
	}
	Object.assign(config, env);
	// Project files and the environment, both repo-controllable, can only add ids.
	config.blocked_apps = [
		...new Set([
			...config.blocked_apps,
			...sources.flatMap((source) => source.blockedAppsAdd ?? []),
			...parseAppIdEnv(process.env.PI_COMPUTER_USE_BLOCKED_APPS),
		]),
	];
	activeConfig = config;
	activeLoadedConfig = { config, sources, env, blockedAppsErrors, blockedAppsWarnings };
	return activeLoadedConfig;
}

export function getComputerUseConfig(): ComputerUseConfig {
	return activeConfig;
}

export function getLoadedComputerUseConfig(): LoadedComputerUseConfig {
	return activeLoadedConfig;
}

export function isHeadlessMode(): boolean {
	return activeConfig.headless;
}

/** Effective Windows executable blocklist, including mandatory system agents. */
export function effectiveWindowsBlockedApps(): string[] {
	return [...new Set([...BLOCKED_APPS_BY_PLATFORM.windows.always, ...activeConfig.blocked_apps])];
}

/** Every bundle id the policy blocks: the always-blocked system agents plus the configured `blocked_apps`. */
export function effectiveBlockedBundleIds(): string[] {
	return [...new Set([...ALWAYS_BLOCKED_BUNDLE_IDS, ...activeConfig.blocked_apps])];
}

/**
 * Compare only the host's policy identity, never the presentation name. Block-only aliases (Linux
 * `WM_CLASS`, an ambiguous `exe` link name, an interpreter's `cmdline` script or module name) can add a
 * block but never stand in for a missing identity.
 */
export function blockedAppId(
	platform: PlatformName,
	app: Pick<PlatformApp, "appId" | "bundleId" | "blockAliases">,
): string | undefined {
	const id = app.appId ?? (platform === "macos" ? app.bundleId : undefined);
	if (!id) return undefined;
	const { always } = BLOCKED_APPS_BY_PLATFORM[platform];
	const blocked = new Set([...always, ...activeConfig.blocked_apps].map((entry) => entry.toLowerCase()));
	return [id, ...(app.blockAliases ?? [])].find((candidate) => blocked.has(candidate.toLowerCase()));
}

/** macOS bundle-id policy alias. */
export function isBlockedBundleId(bundleId: string | undefined): boolean {
	return blockedAppId("macos", { bundleId }) !== undefined;
}

export function isBrowserUseEnabled(): boolean {
	return activeConfig.browser_use;
}

/*
PI_DOCS_REFERENCE_BEGIN reference/configuration

Configuration controls browser access, blocked apps, strict accessibility execution, the macOS agent cursor, and the macOS activity glow.

## Files

Global config:

```text
~/.pi/agent/extensions/pi-computer-use.json
```

Project config:

```text
.pi/computer-use.json
```

Project config overrides global config, except `blocked_apps`, which a project file can only add to. Environment variables override both.

Example:

```json
{
  "browser_use": true,
  "managed_browser": "chrome",
  "headless": false,
  "cursor_overlay": true,
  "activity_glow": true,
  "blocked_apps": ["com.apple.Terminal", "com.1password.1password"]
}
```

Run `/computer-use` in Pi to show the active config and its source.

## Options

### `browser_use`

Default: `{{config-default:browser_use}}`

When `false`, the extension refuses known browser windows. This is useful for projects that should not control browsers.

Known browser families include Safari, Chrome and Chromium-family browsers, Firefox, Arc, Brave, Edge, Vivaldi, and Helium.

On Linux a root is a browser only by its executable basename (`appId`): `chrome`, `google-chrome`, `google-chrome-stable`, `chromium`, `chromium-browser`, `msedge`, `microsoft-edge`, `microsoft-edge-stable`, `brave`, `brave-browser`, `vivaldi`, `vivaldi-bin`, `vivaldi-stable`, `opera`, `firefox`, `firefox-bin` or `firefox-esr`, matched case-insensitively. The app-controlled AT-SPI accessible name is never consulted, so renaming an app neither makes it a browser nor lets a browser escape `browser_use: false`. A browser whose executable has another basename is not recognized. If `browser_use` is turned off after a Linux browser was observed, `read_text` on that saved state still performs a live AT-SPI read because `revalidateLookRoot` checks `blocked_apps`, not `browser_use`. An unidentified root is refused by app policy regardless (#1295).

### `managed_browser`

Default: `{{config-default:managed_browser}}`

Selects `"helium"` or `"chrome"` for `launch_browser`. The debugging port is always allocated internally and isn't part of the model-facing contract.

### `managed_browser_profile`

Default: `null` (fresh temporary profile for every launch).

Only the **user-global** config may set this option; project config cannot. Set an absolute path (or `~/...`) to a dedicated, pre-created directory, for example `mkdir -m 700 ~/.pi/computer-use-profile` with `"managed_browser_profile": "~/.pi/computer-use-profile"`. Pi refuses the launch unless the directory:

- is a real directory owned by you with mode `0700`, with no symlink in any path component
- is outside every Git checkout
- is not your home directory, a browser's default data directory, a configuration root (`~/.config`, `XDG_CONFIG_HOME`, `CHROME_CONFIG_HOME`), or an ancestor or descendant of those
- has only ancestors owned by you or root that are not group or world writable, unless sticky

Checks read POSIX owner and mode bits only; extended ACLs are not inspected. Pi repairs nothing and never opens profile contents. Same-UID attackers are out of scope: another process running as you can modify your directories at any time. Native Windows persistent profiles are refused because POSIX modes do not establish an owner-only ACL; temporary profiles remain available.

**SECURITY: persistent mode trusts every local process that can reach Chromium's debugging port, including other UIDs.** CDP uses an unauthenticated loopback TCP listener, not a UID-bound pipe. A local client can discover its websocket through `/json/version`, control pages and request cookies with `Storage.getCookies`. Directory mode `0700` and Pi's lease protect the profile on disk, NOT this live endpoint. Do not enable persistence on shared or untrusted hosts; loopback and a random port do not provide authentication. A UID-bound transport is not implemented.

This directory holds **live credentials**, cookies and browsing history. Never commit, sync or share it. You may sign in manually once, then later launches reuse the profile. Pi does not import a personal browser profile or log in for you. Close other browsers using the directory first.

- Lease: Pi creates a `.pi-computer-use.lock` directory and refuses to launch if one exists.
- Chromium locks: Pi refuses any `SingletonLock`, `SingletonCookie` or `SingletonSocket` entry, including dangling symlinks, and never removes them or steals a lease.
- Shutdown: normal shutdown and failed launches stop the browser and release only Pi's own lease; Pi never deletes the profile. If the browser will not stop, shutdown still clears saved state and stored output and shuts down the platform backend before reporting the error. A failed launch keeps its readiness error primary, with a stop failure attached as its cause. If Pi cannot confirm the profile and lease are unchanged, it leaves the lease in place.
- Exit, crash or kill: on a normal Node `exit` Pi kills the browser and keeps the lease. If Pi itself is killed or crashes, that hook does not run: the browser may keep running, and the lease and Chromium locks remain. Verify that nothing is using the profile, then remove a stale lease with `rmdir <profile>/.pi-computer-use.lock`.
- Revocation: remove the profile directory to revoke local reuse; server-side sessions may need separate revocation.

### `headless`

Default: `{{config-default:headless}}`

When `true`, actions must remain in the background. Raw pointer events, raw keyboard events, foreground focus fallback, cursor takeover, the agent cursor overlay, and the activity glow are blocked. On macOS, actions that would need synthesized pointer or keyboard input, including every `typeText`, `paste` and `keypress`, fail with `foreground_required` ([macOS reference](./platforms/macos/actions.mdx#headless-policy)). When `false` (the default), Pi prefers verified semantic activation when it is credible, preserves the focus established by editable clicks for dependent keyboard input, and may retry keyboard input in the foreground only when a background attempt reports it posted nothing (`evidence.postedUnits: 0`; currently inactive: no backend emits that result). Ambiguous pointer actions are never replayed blindly.

### `cursor_overlay`

Default: `{{config-default:cursor_overlay}}`

When `true`, macOS pointer actions enqueue a click-through agent cursor animation to the native grounded point during non-headless background delivery. Foreground actions that control the physical cursor don't display the overlay. The overlay doesn't move the system pointer, accept input, or delay the action. Set it to `false` for invisible automation. `headless: true` always suppresses it regardless of this setting ([macOS reference](./platforms/macos/actions.mdx#agent-cursor-overlay)).

### `activity_glow`

Default: `{{config-default:activity_glow}}`

When `true`, macOS displays a click-through pulsing border on every screen while a Pi agent is using one of the extension's tools. The border stays visible until the agent run ends. Each Pi session owns its indicator state, so one session cannot hide another session's active indicator. The helper removes a session's state if its connection closes unexpectedly.

The activity glow appears in user screen recordings. Single-window `observe_ui` captures exclude screen-edge overlays, but whole-display `desktop_screenshot` captures exclude only blocked apps and can include an already-active glow. Desktop tools do not activate the glow themselves; another tool or session may already have activated it. The glow is excluded from accessibility discovery. Other platforms ignore this setting, and `headless: true` always suppresses it ([macOS reference](./platforms/macos/implementation.mdx#activity-glow)).

### `blocked_apps`

Defaults and always-blocked entries are per OS. `blocked_apps` is one list of opaque strings, matched case-insensitively against the host identity: macOS bundle id, Windows executable basename (including `.exe`), or Linux executable basename (the `/proc/<pid>/exe` of the process owning the root's accessibility bus connection). Never use a display name, path, glob or regex. An unidentified Windows or Linux root is refused rather than matched. On Linux X11 a root whose `WM_CLASS` instance or class matches an entry is also blocked: `WM_CLASS` is app-settable, so it is a hint that can only block more, never admit, identify or unblock a root.

Windows defaults cover Windows Terminal, Command Prompt, Windows PowerShell, PowerShell, 1Password, Bitwarden, KeePass, KeePassXC and Credential UI Broker. Consent, Logon UI and LockApp are always blocked. Linux defaults cover common terminals (`gnome-terminal-server`, `kgx`, `ptyxis`, `konsole`, `xterm`, `uxterm`, `urxvt`, `alacritty`, `kitty`, `wezterm`, `wezterm-gui`, `foot`, `tilix`, `terminator`, `st`, `xfce4-terminal`, `mate-terminal`, `lxterminal`, `qterminal`, `terminology`, `ghostty`) and password managers (`keepassxc`, `keepass2`, `bitwarden`, `1password`, `enpass`, `seahorse`, `qtpass`, `kwalletmanager5`). pinentry executables, the GNOME and KDE polkit agents, `gcr-prompter` (the GNOME keyring prompt), `ksshaskpass` and `ssh-askpass` are always blocked. The AT-SPI accessible app name is app-controlled: it is never matched for `blocked_apps` or `browser_use` (#1295). A Linux root whose executable cannot be read (another user's or a non-dumpable process, an unknown PID, a window on another bus connection than its application entry, or a sandbox/proxy host such as `xdg-dbus-proxy`, `bwrap`, `flatpak`, `snap` or `snap-confine`) is unidentified and refused. Interpreter and multicall basenames (`python3`, `node`, `java`, `perl`, `ruby`, `electron`, `busybox`) identify the HOST, not the hosted app: blocking `python3` blocks every Python app. A hosted app can still be blocked by its own name (#1333): for an interpreter executable (`python`, `python3`, `python3.N`, `node`, `nodejs`, `java`, `gjs`, `gjs-console`, `perl`, `ruby`) the helper reads `/proc/<pid>/cmdline` (a regular file, at most 32 KiB) and takes the first argument after the options the interpreter runs: a script's basename plus its stem for `.py`, `.pyw`, `.pyz`, `.js`, `.mjs`, `.cjs`, `.jar` or `.java` (`python3 /opt/tool.py` -> `tool.py` and `tool`), a `python -m` module (`pkg.tool`), a `java -jar` jar (`app.jar`, `app`), a Java source file (`java Tool.java` or `java /opt/Tool.java` -> `Tool.java` and `Tool`), a Java main class (`org.example.Main`) or a `java -m` / `java --module=` module and class. For `perl` and `ruby`, including basenames with numeric suffixes such as `perl5.36.0` and `ruby3.1`, the first script token (optionally after `--`) supplies its basename and, for `.pl` and `.rb` respectively, its stem. The versioned executable basename stays `appId`. Any preceding option other than `--` stops the scan, including `-e`, `-E` and every `--name=value` form. These are block-only aliases like `WM_CLASS`: argv is app-controlled, so a matching entry blocks the root, but the alias never identifies, admits or unblocks it, and the interpreter stays its identity. Only that one token is kept, never the rest of argv, which can carry secrets. Anything not read whole is no alias: an unreadable `cmdline`, a target cut by the read cap, a non-UTF-8 token, an option the helper does not know (it could take the next token as its value), any `--name=value` option other than a known value option's inline form (e.g. `--require=x.js`, `--add-opens=a/b=ALL-UNNAMED`), `java --module=` and node `--inspect=` style forms (the next token could be the script or an app argument, which may be a secret), inline code (`-c`, `-e`, `--eval`, `--eval=`, `--print=`, `--command=`), stdin (`-`), a Java `@argfile`, or a name past 255 bytes or with a control character. Flatpak (`xdg-dbus-proxy`, `bwrap`, `flatpak`) and Snap (`snap`, `snap-confine`) sandbox hosts stay unidentified (`appId: null`) while emitting block-only aliases for their host basename (plus any literal ` (deleted)` name), validated Flatpak/Snap cgroup units (`app-flatpak-<id>-<n>.scope`, `flatpak-<id>-<n>.scope`, `app-flatpak-<id>.service`, `flatpak-<id>.service`, `app-flatpak-<id>@<instance>.service`, `flatpak-<id>@<instance>.service`, `snap.<pkg>.<app>-<uuid>.scope`, `snap.<pkg>.<app>.service`, `snap.<pkg>.hook.*`), `/snap/<pkg>/<rev>/` or `/var/lib/snapd/snap/<pkg>/<rev>/` executable paths, and single-target launcher tokens (`bwrap` command basename under an exact flag allowlist stopping at `--args` or unknown flags, `flatpak run <app-id>` without leading flags, and `snap-confine <snap.pkg.app>` without leading flags) (#1912). `xdg-dbus-proxy` and `snap` argv are never read, unrelated argv is never disclosed, and sandbox aliases never identify, admit or unblock a root. Other hosts (`electron`, shells such as `bash`, `busybox`) get no cmdline alias; a hosted app there is blocked by its own name only through a matching `WM_CLASS`. A process can rewrite its argv, so an alias names what the process reports, not what it runs. An `exe` link ending in ` (deleted)` reports the name without the suffix, and both names block. The suffix is ambiguous, so interpreter script aliases are also kept for an executable literally named `... (deleted)`. This can block an extra root, the safe direction.

The macOS default list covers password managers (`com.apple.Passwords`, `com.1password.1password`, `com.1password.1password7`, `com.agilebits.onepassword7`, `com.agilebits.onepassword-osx-helper`, `com.bitwarden.desktop`, `com.lastpass.LastPass`, `com.dashlane.dashlanephonefinal`, `org.keepassxc.keepassxc`), Keychain Access (`com.apple.keychainaccess`) and terminals (`com.apple.Terminal`, `com.googlecode.iterm2`, `net.kovidgoyal.kitty`, `com.mitchellh.ghostty`, `dev.warp.Warp-Stable`, `co.zeit.hyper`, `org.alacritty`, `com.github.wez.wezterm`).

The system authentication agents `com.apple.SecurityAgent`, `com.apple.loginwindow`, `com.apple.coreservices.uiagent`, `com.apple.ScreenSaver.Engine` and `com.apple.LocalAuthenticationRemoteService` (the macOS Touch ID/password prompt) are always blocked and cannot be removed by this option.

On macOS, Windows and Linux, `find_roots` marks matching roots `blocked`, and a known blocked root fails with `app_blocked` before helper calls. This is a guard against mistakes, not a sandbox: focus can change between a check and delivery. The helper-side checks below are macOS-only: keyboard delivery checks the frontmost app and probes AX key focus before every unit, so an app that takes key focus without becoming frontmost is refused before the next unit when AX reports it, and a failed or timed-out probe refuses the unit. `act_ui` coordinate input and HID typing are checked more narrowly than `desktop_input`:

- `observe_ui`, `act_ui` and every tool that resolves a root (e.g. `read_text`, `wait_for`) refuse a root owned by a blocked app. `act_ui` re-checks on every call, so adding an app to the list stops a state observed earlier.
- `desktop_input` refuses `activateApp` of a blocked app, refuses `typeText` and `keypress` while a blocked app is frontmost or holds key focus, and refuses `moveMouse`, `click`, `scroll` and `drag` whose pointer (or any drag path vertex) lands on a blocked app's window. Keyboard delivery checks the frontmost app and the request deadline before each key-down. It probes AX key focus (each probe bounded to 100 ms) before every key-down, with nothing cached between key-downs, and samples frontmost and the deadline again after each probe. An already posted key-down still gets its matching key-up without another check or activation. On a blocked-app or deadline stop, `evidence.postedUnits` counts key pairs posted in the interrupted action, not text insertion; `act_ui` keeps preceding transaction steps. Every failure after a posted prefix carries the count, including a failed event allocation, not only a refusal. A `keypress` sequence is resolved whole before its first key-down, so an unsupported key anywhere in it fails with `invalid_args` and nothing posted. Pi renders a failed tool call from its message alone, so a `desktop_input` keyboard stop restates the code and posted key-pair count in fixed wording per code (never the helper's message, the text or the keys), with a do-not-replay warning when any pair was posted, e.g. `desktop_input stopped (app_blocked): a blocked app was frontmost or held key focus, or key focus could not be read. 1 key pair posted. Do not replay this call; ...`. Do not replay the sequence automatically. The request deadline is carried in the helper's boot-relative clock: `diagnostics` reports `uptimeMs` (protocol `8`), and the client sends `keyboardDeadlineUptimeMs` = that `uptimeMs` + its own socket timeout - 250 ms - the time since the request started, so the deadline value sits at least 250 ms before the client gives up. `desktop_input` bounds it to 30 s, its client's fixed timeout. `act_ui` keeps it unbounded, because its timeout grows with the text (55 ms per character, one constant for serial and batched steps: 25 ms of key pacing plus 30 ms for the per-key AX key-focus probe, measured on TextEdit typing into a 630K-character document at 15-22 ms mean per key), so a long valid `typeText` is not cut mid-string. A missing deadline falls back to 30 s from receipt, and an `act_ui` transaction resolves its deadline once at entry, so later steps never get a fresh 30 s. A wall-clock step on either side cannot extend typing past the client's timeout; a helper that reports no usable `uptimeMs` gets no keyboard command (`helper_protocol`). An AX probe that fails or times out (any AX error but `kAXErrorNoValue`, e.g. `kAXErrorCannotComplete` at the 100 ms bound) refuses that key-down with `app_blocked`, since a hung blocked panel is a likely cause; a probe that reports no focused app at all (`kAXErrorNoValue`) falls back to the frontmost check. Focus can still change in the short gap between admission and the HID post. A slower editor can still pass the budget: each probe is bounded to 100 ms, not 30 (#1375). This is a guard against mistakes, not a sandbox. Clipboard actions are not input delivery and are not blocked.
- When a native `act_ui` batch reports a blocked-app or deadline stop without a stop index, the summary omits the action number rather than guessing.
- `act_ui` re-resolves and checks the target app for every action, so `secondaryAction` and `selectText` (AX-only) cannot reach a blocked app either. `act_ui` with HID delivery refuses a coordinate `click`, `moveMouse`, `scroll` or `drag` whose point (or any drag vertex) lands on a blocked app's window, after it has focused the target and run its occlusion preflight and right before it posts the event, so a blocked window that the target's own focus change uncovers is not a false refusal. It rechecks the point again before each pointer move, press, wheel and drag step, and, once a target that took the front no longer has it, stops with `app_blocked` for a blocked front or key-focus app, else `focus_not_acquired`; an owed button release is always sent. A stop after posted pointer events is `unknown` with `evidence.deliveredUnits`. Pid (background) delivery skips this pointer check: it targets one app and that app's root is already checked. HID `typeText`, `paste`, `keypress` and the web-content `setText` fallback (which types through `cmd+a` and keystrokes) wait up to 200 ms of wall time for the target to become frontmost and focused, then refuse a blocked focused app; if the target never takes focus the call fails with `focus_not_acquired`. With `preserveFocus` no window is raised and no focus is written; an inactive target app is still activated once, never over a blocked app, and key focus is awaited up to 200 ms before it is checked. The target is activated only before an action's first admission, so without `preserveFocus` a blocked app already in front when the action starts is covered by that activation, but never between keys: a later key-down is refused with `app_blocked` when a blocked app has the front or key focus, else with `focus_not_acquired` when the front app or AX key focus is no longer the target (with `preserveFocus`, AX key focus alone decides, so the target's non-activating panel keeps receiving keys). A stop after posted keys is `unknown`, with `evidence.postedUnits`. HID `typeText` and `keypress` use the same per-unit admission and AX probe as `desktop_input`; web `setText` rechecks after selection calls and before posting `cmd+a` or replacement text.
- `find_roots` still lists blocked roots, marked `blocked`, so the model learns why they cannot be used.

Only the user-global file can replace the list. A project `.pi/computer-use.json` is writable by the repository and by the agent itself, so its `blocked_apps` is only unioned into the effective list: it can add ids, never remove one, and `[]` there changes nothing. The environment is treated the same way, because a repository can set it too (`.envrc`, direnv, a launch script). The user-global list replaces the default, it does not extend it, so the explicit opt-out is a literal `"blocked_apps": []` in `~/.pi/agent/extensions/pi-computer-use.json`; copy the defaults and append to extend them.

A `blocked_apps` value that is not an array of non-blank strings (e.g. `[{"id": "..."}]`, `[123]`, `[" "]`) is a configuration error, not an opt-out: the previous list stays in force and `/computer-use` prints the error. Nonblank Windows and Linux JSON entries preserve whitespace; only case is ignored when matching. On Linux, remove unintended leading or trailing padding from existing entries: those entries no longer match their trimmed form. Session start and `/computer-use` warn when a Linux JSON entry has padding. The environment variable `PI_COMPUTER_USE_BLOCKED_APPS` trims each comma-separated entry before adding ids to the effective list; it never removes one, a blank value (empty, whitespace, only commas) is treated as unset, and there is no environment opt-out (`none` is just an id that matches nothing). Trust model: the environment and project config are additive only; the user-global file is the only place that can opt out, and `PI_CODING_AGENT_DIR` selects which file that is, so it must be controlled by the operator, not by a repository.

Known limits. This is a guard against mistakes, not a sandbox:

- Terminals embedded in an IDE (e.g. VS Code, JetBrains) belong to the IDE's bundle id, so they are not blocked unless you add the IDE.
- Password managers inside browsers (extensions, web vaults) do not get their own native identity. Blocking the browser in `blocked_apps` only affects native roots, not CDP. Set `browser_use` to `false` to disable CDP, including access via previously saved browser roots and states.
- The clipboard is not guarded: `desktop_input` `readClipboard` and `writeClipboard` work regardless of the list, and secrets copied from a blocked app stay readable.
- Outlines cached by an earlier `observe_ui` (`search_ui`, `expand_ui`, `inspect_ui` read the stored state) are not re-checked against a list that grew afterwards; `act_ui` and `read_text` are.
- Pointer input is checked against the window list and an accessibility hit test immediately before delivery; a window that appears or moves in the middle of delivery is not re-checked.

### Locked sessions

While the macOS session is locked (`CGSSessionScreenIsLocked`, or a session that is no longer on the console after a fast user switch) the helper refuses every command that reads or drives the UI (`look`, `act`, `actBatch`, `hitTest`, `axWaitFor`, `axReadText`, `focusedElement`, `focusWindow`, `setWindowFrame`, `captureDisplay`, `desktopInput`) with the coded error `screen_locked`. Discovery (`find_roots`) keeps working. This is not configurable.

## Environment variables

```bash
PI_COMPUTER_USE_BROWSER_USE=0
PI_COMPUTER_USE_BROWSER_USE=1
PI_COMPUTER_USE_MANAGED_BROWSER=helium
PI_COMPUTER_USE_MANAGED_BROWSER=chrome
PI_COMPUTER_USE_CHROME_EXECUTABLE=/absolute/path/to/chrome
PI_COMPUTER_USE_HELIUM_EXECUTABLE=/absolute/path/to/helium
PI_COMPUTER_USE_HEADLESS=0
PI_COMPUTER_USE_HEADLESS=1
PI_COMPUTER_USE_CURSOR_OVERLAY=0
PI_COMPUTER_USE_CURSOR_OVERLAY=1
PI_COMPUTER_USE_ACTIVITY_GLOW=0
PI_COMPUTER_USE_ACTIVITY_GLOW=1
PI_COMPUTER_USE_BLOCKED_APPS=com.apple.Terminal,com.example.Vault
PI_COMPUTER_USE_CDP_PORT=9222
PI_COMPUTER_USE_MANAGED_BROWSER_HEADLESS=0
PI_COMPUTER_USE_MANAGED_BROWSER_HEADLESS=1
```

`PI_COMPUTER_USE_HEADLESS=1` prohibits foreground fallback.

`launch_browser` searches common platform install locations and `PATH`. Use `PI_COMPUTER_USE_CHROME_EXECUTABLE` or `PI_COMPUTER_USE_HELIUM_EXECUTABLE` for an AppImage, portable install, or any non-standard location. An explicit override is authoritative and must name an executable file.

On Linux, `launch_browser` launches the managed browser headless (`--headless=new --disable-gpu`, plus `--no-sandbox` when running as root) when neither `DISPLAY` nor `WAYLAND_DISPLAY` is set, since there is no graphical session for a visible window. Set `PI_COMPUTER_USE_MANAGED_BROWSER_HEADLESS` to `0` or `1` to force the decision explicitly on any platform; without it macOS and Windows always run windowed, since they always have a desktop session.

## CDP browser support

`PI_COMPUTER_USE_CDP_PORT` enables Chrome DevTools Protocol support for Chromium-family browsers. Launch the browser with `--remote-debugging-port=<port>` and set this variable to the same port.

Use a dedicated, non-default profile with `--user-data-dir=<directory>`. Chrome 136 and later ignore remote-debugging switches for the default data directory as a security measure. Unless `managed_browser_profile` is set, `launch_browser` creates a private temporary CDP profile for each launch (a fresh owner-only directory under the system temp dir, removed when the browser exits or Pi quits) and binds discovery to a randomly allocated loopback port. An aborted launch waiting behind another managed-browser lifecycle step does not start a browser. Session shutdown waits for admitted launches to enter that lifecycle and stops their managed browser.

When CDP is active, discovered pages participate in the same root and state system as desktop UI. `launch_browser` configures CDP automatically and returns an observed page state with the executable path used. Browser observations flag `authentication_required` for obvious login titles, login URL paths or password fields; this heuristic can miss or over-flag and neither proves authentication nor authorizes entering credentials. `navigate_browser` and `evaluate_browser` accept only CDP browser-page states; native browser windows continue to use the normal desktop observe/act tools.

With the variable unset, CDP is inactive.
PI_DOCS_REFERENCE_END
*/

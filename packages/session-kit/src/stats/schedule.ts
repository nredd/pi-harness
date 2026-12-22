/** Native per-user scheduling for the bounded usage transport. No daemon. */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	accessSync,
	constants,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	realpathSync as resolveNodePath,
	rmSync,
	type Stats,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { HARNESSES, type Harness } from "./load.ts";
import {
	EXPORT_REFUSAL_HINTS,
	type ExportRefusalCode,
	GIT_FAILURE_RE,
	type GitErrorClass,
	HARNESS_ROOT_ENV_KEYS,
	hasPathControls,
	REFUSAL_RETRY_POLICIES,
	type RefusalRetryPolicy,
	refusalMessage,
	resolveSyncAgentDir,
	STRIPPED_GIT_ENV,
	SYNC_ERROR_PREFIX,
	SYNC_OUTPUT_LIMIT_BYTES,
	syncOutboxDir,
	syncStateDir,
} from "./sync.ts";
import { hasErrnoCode, LOCKED_ERROR_MESSAGE } from "./sync-lock.ts";

export const SCHEDULE_LABEL = "io.github.nredd.pi-usage-sync";

/**
 * Scheduled Git config (via env, so no repo or user config is touched). Index 0 blanks credential
 * helpers (no login dialogs); index 1 routes ONLY HTTPS github.com/nredd/* to SSH.
 */
export const gitConfigEnv: Readonly<Record<string, string>> = {
	GIT_CONFIG_COUNT: "2",
	GIT_CONFIG_KEY_0: "credential.helper",
	GIT_CONFIG_VALUE_0: "",
	GIT_CONFIG_KEY_1: "url.git@github.com:nredd/.insteadOf",
	GIT_CONFIG_VALUE_1: "https://github.com/nredd/",
};

export type HarnessRootEnvKey = (typeof HARNESS_ROOT_ENV_KEYS)[number];

export interface ScheduleConfiguration {
	source: string;
	harnesses?: Harness[];
	roots?: Partial<Record<HarnessRootEnvKey, string>>;
}

export interface InstallScheduleOptions {
	home: string;
	platform?: string;
	source: string;
	uid?: number;
	run?: (command: string, args: string[]) => boolean;
	harnesses?: string[];
	environment?: NodeJS.ProcessEnv;
	entrypoint?: string;
	label?: string;
	nodeOverride?: string;
	nodeExecutable?: string;
	nodeCandidates?: string[];
	jobRunning?: (target: string) => boolean;
	retryDelay?: (milliseconds: number) => void;
}

export interface SynchronizeOptions {
	home: string;
	environment?: NodeJS.ProcessEnv;
	/** Entrypoint script for the sync subprocess (defaults to `<home>/.local/lib/pi-stats-export.mjs`). */
	syncEntrypoint?: string;
	spawn?: typeof spawnSync;
}

/** What a failed scheduled sync is classified as; empty means unclassified. */
export type SyncErrorClass = "export-refused" | "sync-locked" | GitErrorClass | "";

export interface LastRunRecord {
	startedAt: string;
	finishedAt: string;
	status: "success" | "failed" | "skipped";
	exitCode: number;
	errorClass?: SyncErrorClass;
	refusal?: ExportRefusalCode;
	retry?: RefusalRetryPolicy;
	fingerprint?: string;
	/** The sync entrypoint the fingerprint covers, so `schedule status` evaluates the job's own latch. */
	entrypoint?: string;
	/** Outbox signature after the refused run; the latch holds only while it is unchanged. */
	data?: string;
}

const CONFIG_KEYS = new Set(["source", "harnesses", "roots"]);
const ROOT_KEY_SET = new Set<string>(HARNESS_ROOT_ENV_KEYS);
/** The exact final stderr line (after `SYNC_ERROR_PREFIX`) of each refused export, by code. */
const REFUSAL_BY_MESSAGE = new Map<string, { refusal: ExportRefusalCode; retry: RefusalRetryPolicy }>(
	(Object.keys(EXPORT_REFUSAL_HINTS) as ExportRefusalCode[]).flatMap((refusal) =>
		REFUSAL_RETRY_POLICIES.map((retry) => [refusalMessage(refusal, retry), { refusal, retry }] as const),
	),
);

const xmlEscape = (value: string): string =>
	value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;");

/** systemd specifier, environment and quoted argument escaping. */
export const unitQuote = (value: string): string =>
	`"${value
		.replaceAll("\\", "\\\\")
		.replaceAll('"', '\\"')
		.replaceAll("%", "%%")
		.replaceAll("$", () => "$$")}"`;

/** Private scheduler state only; never follow links or accept shared/non-owner entries. */
function privateEntry(path: string, directory: boolean): void {
	try {
		const info = lstatSync(path);
		if (
			info.isSymbolicLink() ||
			(directory ? !info.isDirectory() : !info.isFile()) ||
			(process.getuid && info.uid !== process.getuid()) ||
			(info.mode & 0o077) !== 0
		) {
			throw new Error("Unsafe usage scheduler state");
		}
	} catch (error) {
		if (!hasErrnoCode(error, "ENOENT")) throw error;
	}
}

export function scheduleStateDirectory(home: string): string {
	const state = join(home, ".local/state/pi-usage-sync");
	for (const directory of [join(home, ".local"), join(home, ".local/state")]) {
		try {
			if (lstatSync(directory).isSymbolicLink()) throw new Error("Unsafe usage scheduler state");
		} catch (error) {
			if (!hasErrnoCode(error, "ENOENT")) throw error;
		}
	}
	privateEntry(state, true);
	mkdirSync(state, { recursive: true, mode: 0o700 });
	return state;
}

/** Validate scheduler configuration before any child process or replacement of retained config. */
export function validateScheduleConfiguration(value: unknown): ScheduleConfiguration {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Invalid usage scheduler configuration");
	}
	const raw = value as Record<string, unknown>;
	if (Object.keys(raw).some((key) => !CONFIG_KEYS.has(key))) {
		throw new Error("Invalid usage scheduler configuration");
	}
	const paths: unknown[] = [raw.source];
	if (raw.harnesses !== undefined) {
		if (
			!Array.isArray(raw.harnesses) ||
			!raw.harnesses.length ||
			new Set(raw.harnesses).size !== raw.harnesses.length ||
			raw.harnesses.some((name) => typeof name !== "string" || !HARNESSES.includes(name as Harness))
		) {
			throw new Error("Invalid usage harness selection");
		}
	}
	if (raw.roots !== undefined) {
		if (
			!raw.roots ||
			typeof raw.roots !== "object" ||
			Array.isArray(raw.roots) ||
			Object.keys(raw.roots).some((key) => !ROOT_KEY_SET.has(key))
		) {
			throw new Error("Invalid usage roots");
		}
		paths.push(...Object.values(raw.roots as Record<string, unknown>));
	}
	for (const path of paths) {
		if (typeof path !== "string" || !path.startsWith("/") || hasPathControls(path)) {
			throw new Error("Invalid usage scheduler paths");
		}
	}
	if (raw.roots !== undefined) {
		for (const path of Object.values(raw.roots as Record<string, string>)) {
			try {
				if (lstatSync(resolve(path)).isSymbolicLink()) throw new Error("Unsafe usage root");
			} catch (error) {
				if (!hasErrnoCode(error, "ENOENT")) throw error;
			}
		}
	}
	return raw as unknown as ScheduleConfiguration;
}

export function readScheduleConfiguration(state: string): ScheduleConfiguration | undefined {
	const path = join(state, "config.json");
	privateEntry(path, false);
	try {
		return validateScheduleConfiguration(JSON.parse(readFileSync(path, "utf8")));
	} catch (error) {
		if (!hasErrnoCode(error, "ENOENT")) throw error;
		return undefined;
	}
}

/** Build explicit `--harness` and `--*-dir`/`--opencode-db` forwarding arguments for a scheduled sync. */
export function scheduleExportArguments(config: ScheduleConfiguration): string[] {
	if (!config.harnesses) return [];
	const args = ["--harness", config.harnesses.join(",")];
	const roots = config.roots ?? {};
	const entries: [Harness, string, string | undefined][] = [
		["claude", "--claude-dir", roots.CLAUDE_CONFIG_DIR],
		["codex", "--codex-dir", roots.CODEX_HOME],
		[
			"opencode",
			"--opencode-db",
			roots.OPENCODE_DB || (roots.XDG_DATA_HOME ? join(roots.XDG_DATA_HOME, "opencode/opencode.db") : undefined),
		],
	];
	for (const [name, flag, path] of entries) {
		if (path && config.harnesses.includes(name)) args.push(flag, path);
	}
	return args;
}

function readIfPresent(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (!hasErrnoCode(error, "ENOENT")) throw error;
		return undefined;
	}
}

function writeAtomic(path: string, text: string): boolean {
	if (readIfPresent(path) === text) return false;
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
		renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
	return true;
}

/** Capture a scheduler file now; the returned function puts it back (or removes a file that did not exist). */
function snapshotFile(path: string): () => void {
	const text = readIfPresent(path);
	return () => {
		if (text === undefined) rmSync(path, { force: true });
		else writeAtomic(path, text);
	};
}

/**
 * Run a schedule replacement; when it throws or returns false, put the previous schedule back. A thrown
 * error is rethrown, and `SCHEDULE_NOT_RESTORED_ERROR` is reported when `restore` itself fails.
 */
function replaceOrRestore(replace: () => boolean, restore: () => boolean): boolean {
	const restored = (): boolean => {
		try {
			return restore();
		} catch {
			return false;
		}
	};
	let replaced: boolean;
	try {
		replaced = replace();
	} catch (error) {
		if (restored()) throw error;
		throw new Error(`${(error as Error).message}; ${SCHEDULE_NOT_RESTORED_ERROR}`, { cause: error });
	}
	if (!replaced && !restored()) throw new Error(SCHEDULE_NOT_RESTORED_ERROR);
	return replaced;
}

function defaultManager(command: string, args: string[]): boolean {
	return spawnSync(command, args, { timeout: 10_000, stdio: "ignore" }).status === 0;
}

export const VERSIONED_NODE_ERROR =
	"node path is not stable; use --node <absolute path> or PI_STATS_NODE. Accepted aliases: /usr/bin, /usr/local/bin, /opt/homebrew/bin, /home/linuxbrew/.linuxbrew/bin, ~/.local/bin, /run/current-system/sw/bin; PATH is not consulted";
export const MIGRATION_ERROR = "usage scheduler migration not applied; rerun install";
export const SERVICE_PATH =
	"/opt/homebrew/bin:/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/run/current-system/sw/bin";
export const DEFERRED_JOB_ERROR = "usage scheduler migration deferred: job is running; rerun install later";
export const UNLOADED_JOB_ERROR = "usage scheduler job is unloaded: rerun install";
export const SCHEDULE_NOT_RESTORED_ERROR = "previous usage schedule not restored: rerun install";

/** Select an executable stable alias for the Node binary running the installer. */
export function stableNodePath(executable: string, candidates: string[], home = ""): string {
	const stable = [
		"/usr/bin",
		"/usr/local/bin",
		"/opt/homebrew/bin",
		"/home/linuxbrew/.linuxbrew/bin",
		"/run/current-system/sw/bin",
		...(home ? [join(home, ".local/bin")] : []),
	];
	if (stable.some((dir) => executable === join(dir, "node"))) return executable;
	for (const candidate of candidates) {
		try {
			if (!candidate.startsWith("/") || candidate === executable) continue;
			accessSync(candidate, constants.X_OK);
			if (resolveNodePath(candidate) === executable) return candidate;
		} catch {
			// Missing or inaccessible candidates cannot be installed.
		}
	}
	throw new Error(VERSIONED_NODE_ERROR);
}

function bootstrapLaunchAgent(
	run: NonNullable<InstallScheduleOptions["run"]>,
	domain: string,
	plist: string,
	delay: (milliseconds: number) => void,
): boolean {
	for (let attempt = 0; attempt < 5; attempt++) {
		if (run("launchctl", ["bootstrap", domain, plist])) return true;
		if (attempt < 4) delay(200 * 2 ** attempt);
	}
	return false;
}

const waitForLaunchd = (milliseconds: number): void => {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
};

export function launchdJobRunning(target: string): boolean {
	const result = spawnSync("launchctl", ["print", target], { encoding: "utf8", timeout: 10_000 });
	if (result.status !== 0 || !/^\s*state\s*=\s*\S+/m.test(result.stdout)) return true;
	return /^\s*state\s*=\s*running\s*$/m.test(result.stdout);
}

/**
 * Install per-user launchd (macOS) or systemd user timer (Linux) units invoking the exporter.
 * Never performs a synchronous transport operation.
 * A failed replacement restores the previous configuration and unit files and reloads what was loaded
 * (macOS) or enabled/active (Linux).
 */
export function installSchedule({
	home,
	platform = process.platform,
	source,
	uid = (process.getuid as () => number)(),
	run = defaultManager,
	harnesses,
	environment = process.env,
	entrypoint = join(home, ".local/lib/pi-stats-export.mjs"),
	label = SCHEDULE_LABEL,
	nodeOverride,
	nodeExecutable = process.execPath,
	nodeCandidates = [
		join(home, ".local/bin/node"),
		"/opt/homebrew/bin/node",
		"/home/linuxbrew/.linuxbrew/bin/node",
		"/usr/local/bin/node",
		"/usr/bin/node",
		"/run/current-system/sw/bin/node",
	],
	jobRunning = launchdJobRunning,
	retryDelay = waitForLaunchd,
}: InstallScheduleOptions): boolean {
	if (!home.startsWith("/") || hasPathControls(home) || !entrypoint.startsWith("/") || hasPathControls(entrypoint)) {
		throw new Error("Invalid usage scheduler paths");
	}
	let node: string;
	if (nodeOverride !== undefined) {
		if (!nodeOverride.startsWith("/") || hasPathControls(nodeOverride)) throw new Error(VERSIONED_NODE_ERROR);
		try {
			accessSync(nodeOverride, constants.X_OK);
			if (!statSync(nodeOverride).isFile()) throw new Error(VERSIONED_NODE_ERROR);
		} catch {
			throw new Error(VERSIONED_NODE_ERROR);
		}
		node = nodeOverride;
	} else node = stableNodePath(nodeExecutable, nodeCandidates, home);
	const state = scheduleStateDirectory(home);
	const previous = readScheduleConfiguration(state);
	const roots: Partial<Record<HarnessRootEnvKey, string>> = { ...previous?.roots };
	for (const key of HARNESS_ROOT_ENV_KEYS) {
		const value = environment[key];
		if (value !== undefined) roots[key] = value;
	}
	const selected = harnesses ?? previous?.harnesses;
	const config = validateScheduleConfiguration({
		source,
		...(selected ? { harnesses: selected } : {}),
		...(Object.keys(roots).length ? { roots } : {}),
	});
	const restoreConfig = snapshotFile(join(state, "config.json"));
	writeAtomic(join(state, "config.json"), `${JSON.stringify(config)}\n`);

	if (platform === "darwin") {
		const directory = join(home, "Library/LaunchAgents");
		mkdirSync(directory, { recursive: true });
		const plist = join(directory, `${label}.plist`);
		const text = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xmlEscape(label)}</string>
<key>ProgramArguments</key><array><string>${xmlEscape(node)}</string><string>${xmlEscape(entrypoint)}</string><string>schedule</string><string>run</string></array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xmlEscape(`${home}/.local/bin:${SERVICE_PATH}`)}</string></dict>
<key>RunAtLoad</key><true/>
<key>StartInterval</key><integer>900</integer>
<key>ProcessType</key><string>Background</string>
</dict></plist>
`;
		const domain = `gui/${uid}`;
		if (!run("launchctl", ["print", domain])) return false;
		const loaded = run("launchctl", ["print", `${domain}/${label}`]);
		const unchanged = readIfPresent(plist) === text;
		if (loaded && unchanged) return true;
		const target = `${domain}/${label}`;
		if (loaded && jobRunning(target)) {
			if (!run("launchctl", ["enable", target])) throw new Error(MIGRATION_ERROR);
			throw new Error(DEFERRED_JOB_ERROR);
		}
		const bootstrap = (): boolean => bootstrapLaunchAgent(run, domain, plist, retryDelay);
		const restorePlist = snapshotFile(plist);
		let written = false;
		return replaceOrRestore(
			() => {
				const stopped = !loaded || run("launchctl", ["bootout", target]);
				if (!run("launchctl", ["enable", target])) throw new Error(MIGRATION_ERROR);
				if (!stopped) return false;
				written = true;
				writeAtomic(plist, text);
				if (bootstrap()) return true;
				throw new Error(UNLOADED_JOB_ERROR);
			},
			() => {
				// A failed bootstrap can leave the new job registered; unload it before reloading the old one.
				if (written) run("launchctl", ["bootout", target]);
				restorePlist();
				restoreConfig();
				if (!loaded || run("launchctl", ["print", target])) return true;
				run("launchctl", ["enable", target]);
				return bootstrap();
			},
		);
	}

	if (platform === "linux") {
		if (!run("systemctl", ["--user", "show-environment"])) return false;
		const directory = join(home, ".config/systemd/user");
		mkdirSync(directory, { recursive: true });
		const service = join(directory, "pi-usage-sync.service");
		const timer = join(directory, "pi-usage-sync.timer");
		const systemctl = (...args: string[]): boolean => run("systemctl", ["--user", ...args]);
		const restoreService = snapshotFile(service);
		const restoreTimer = snapshotFile(timer);
		const enabled = systemctl("is-enabled", "pi-usage-sync.timer");
		const active = systemctl("is-active", "pi-usage-sync.timer");
		return replaceOrRestore(
			() => {
				writeAtomic(
					service,
					`[Unit]
Description=Synchronize usage-only Pi snapshots
[Service]
Type=oneshot
Environment=${unitQuote(`PATH=${home}/.local/bin:${SERVICE_PATH}`)}
ExecStart=${unitQuote(node)} ${unitQuote(entrypoint)} schedule run
TimeoutStartSec=600
StandardOutput=null
StandardError=null
`,
				);
				writeAtomic(
					timer,
					`[Unit]
Description=Synchronize Pi usage every 15 minutes
[Timer]
OnStartupSec=1min
OnUnitActiveSec=15min
[Install]
WantedBy=timers.target
`,
				);
				return systemctl("daemon-reload") && systemctl("enable", "--now", "pi-usage-sync.timer");
			},
			() => {
				// Undo a partial `enable --now` while the new unit files still exist.
				if (!enabled) systemctl("disable", "pi-usage-sync.timer");
				if (!active) systemctl("stop", "pi-usage-sync.timer");
				restoreService();
				restoreTimer();
				restoreConfig();
				const reloaded = systemctl("daemon-reload");
				// With nothing enabled or running before, there is nothing left to reload.
				if (!enabled && !active) return true;
				return (
					reloaded &&
					(!enabled || systemctl("enable", "pi-usage-sync.timer")) &&
					(!active || systemctl("restart", "pi-usage-sync.timer"))
				);
			},
		);
	}

	return false;
}

interface RefreshScheduleOptions {
	home: string;
	artifact: string;
	platform?: string;
	run?: InstallScheduleOptions["run"];
	jobRunning?: InstallScheduleOptions["jobRunning"];
	retryDelay?: InstallScheduleOptions["retryDelay"];
}

/** Publish the selected build and retarget only the job definition we already own. */
export function refreshInstalledSchedule({
	home,
	artifact,
	platform = process.platform,
	run = defaultManager,
	jobRunning = launchdJobRunning,
	retryDelay = waitForLaunchd,
}: RefreshScheduleOptions): void {
	if (platform !== "darwin" && platform !== "linux") return;
	const entrypoint = join(home, ".local/lib/pi-stats-export.mjs");
	if (!home.startsWith("/") || hasPathControls(home)) throw new Error("Invalid usage scheduler paths");
	const content = readFileSync(artifact, "utf8");
	mkdirSync(dirname(entrypoint), { recursive: true });
	const restore = snapshotFile(entrypoint);
	const changed = writeAtomic(entrypoint, content);
	const retarget = (): boolean => {
		retargetInstalledSchedule(home, entrypoint, platform === "darwin", run, jobRunning, retryDelay);
		return true;
	};
	replaceOrRestore(retarget, () => {
		if (changed) restore();
		return true;
	});
}

function retargetInstalledSchedule(
	home: string,
	entrypoint: string,
	mac: boolean,
	run: NonNullable<InstallScheduleOptions["run"]>,
	jobRunning: NonNullable<InstallScheduleOptions["jobRunning"]>,
	retryDelay: NonNullable<InstallScheduleOptions["retryDelay"]>,
): void {
	const path = mac
		? join(home, "Library/LaunchAgents", `${SCHEDULE_LABEL}.plist`)
		: join(home, ".config/systemd/user/pi-usage-sync.service");
	const previous = readIfPresent(path);
	if (previous === undefined) return;
	// Match only the argv shape emitted by installSchedule; retain Node, cadence and all other settings.
	const invocation = mac
		? /(<key>ProgramArguments<\/key>\s*<array>\s*<string>[^<]*<\/string>\s*<string>)[^<]*(<\/string>\s*<string>schedule<\/string>\s*<string>run<\/string>\s*<\/array>)/
		: /^(ExecStart="(?:\\.|[^"\\])*" )"(?:\\.|[^"\\])*"( schedule run)$/m;
	if (!invocation.test(previous)) throw new Error("Unrecognized usage schedule; run schedule install explicitly");
	const argument = mac ? xmlEscape(entrypoint) : unitQuote(entrypoint);
	const updated = previous.replace(invocation, (_whole, before: string, after: string) => before + argument + after);
	if (updated === previous) return;

	const restore = snapshotFile(path);
	if (!mac) {
		const reload = (): boolean => run("systemctl", ["--user", "daemon-reload"]);
		if (!run("systemctl", ["--user", "show-environment"])) throw new Error(MIGRATION_ERROR);
		if (
			!replaceOrRestore(
				() => {
					writeAtomic(path, updated);
					return reload();
				},
				() => {
					restore();
					return reload();
				},
			)
		)
			throw new Error(MIGRATION_ERROR);
		return;
	}
	const domain = `gui/${(process.getuid as () => number)()}`;
	const target = `${domain}/${SCHEDULE_LABEL}`;
	if (!run("launchctl", ["print", domain])) throw new Error(MIGRATION_ERROR);
	if (!run("launchctl", ["print", target])) {
		// Keep an unloaded job unloaded. It will use the updated definition when loaded explicitly.
		writeAtomic(path, updated);
		return;
	}
	if (jobRunning(target)) throw new Error(DEFERRED_JOB_ERROR);
	if (!run("launchctl", ["bootout", target])) throw new Error(MIGRATION_ERROR);
	const bootstrap = (): boolean => bootstrapLaunchAgent(run, domain, path, retryDelay);
	if (
		!replaceOrRestore(
			() => {
				writeAtomic(path, updated);
				return bootstrap();
			},
			() => {
				run("launchctl", ["bootout", target]);
				restore();
				return bootstrap();
			},
		)
	)
		throw new Error(MIGRATION_ERROR);
}

/**
 * Warn (host only, never the URL) when the source origin stays non-SSH under scheduled Git config:
 * scheduled runs disable credential helpers and cannot authenticate over HTTP(S).
 */
export function transportWarning(source: string, environment: NodeJS.ProcessEnv = process.env): string {
	const env: NodeJS.ProcessEnv = { ...environment, ...gitConfigEnv };
	for (const key of STRIPPED_GIT_ENV) delete env[key];
	const result = spawnSync("git", ["-C", source, "remote", "get-url", "origin"], {
		encoding: "utf8",
		timeout: 10_000,
		env,
	});
	const url = result.status === 0 ? result.stdout.trim() : "";
	if (!/^(https?|git|ftp):\/\//i.test(url)) return "";
	let host = "unknown host";
	try {
		host = new URL(url).hostname;
	} catch {
		// Malformed URLs may embed credentials; report no detail.
	}
	return `WARNING: pi-usage source origin (${host}) is not SSH; scheduled syncs disable credential helpers and will fail. Switch origin to SSH (https://github.com/nredd/* is routed automatically) or run "pi-stats-export sync" manually.`;
}

/** Classify only the final structured `sync` stderr line (see `SYNC_ERROR_PREFIX`) from a failed scheduled run. */
export function classifySyncStderr(stderr: string | undefined): {
	errorClass: SyncErrorClass;
	refusal: ExportRefusalCode | "";
	retry?: RefusalRetryPolicy;
} {
	const finalLine =
		stderr
			?.replace(/\r?\n$/, "")
			.split(/\r?\n/)
			.at(-1) ?? "";
	const message = finalLine.startsWith(SYNC_ERROR_PREFIX) ? finalLine.slice(SYNC_ERROR_PREFIX.length) : "";
	const refused = REFUSAL_BY_MESSAGE.get(message);
	if (refused) return { errorClass: "export-refused", ...refused };
	if (message === LOCKED_ERROR_MESSAGE) return { errorClass: "sync-locked", refusal: "" };
	const gitClass = GIT_FAILURE_RE.exec(message)?.[1] as SyncErrorClass | undefined;
	return { errorClass: gitClass ?? "", refusal: "" };
}

function scheduleFingerprint(config: ScheduleConfiguration, entrypoint: string): string {
	return createHash("sha256")
		.update(JSON.stringify({ config, entrypoint, args: scheduleExportArguments(config) }))
		.digest("hex");
}

/**
 * Cheap deterministic signature of every local file a `never-until-changed` refusal depends on, under one
 * agent directory: the sync outbox (published history, manifest, shards), `export-state.json` and the
 * per-outbox bookkeeping in `outboxes/` (both outside the outbox). A file contributes its permission bits, size,
 * mtime and ctime, so rewriting it, restoring read access to a denied manifest (chmod changes mode and ctime)
 * or fixing the bookkeeping all change it; a directory contributes only its type and permission bits (its
 * mtime moves with every transient entry), and `.export.lock` is ignored, so a refused run that only takes and
 * releases the export lock leaves the signature unchanged. The harness set is covered by the config
 * fingerprint. The function never throws: an entry that vanished mid-walk (a concurrent lock or temp file) is absent, and any
 * other failure (e.g. `EACCES` on a non-searchable directory) contributes its error code.
 */
export function outboxSignature(agentDir: string, stat: (path: string) => Stats = lstatSync): string {
	const hash = createHash("sha256");
	const failed = (label: string, error: unknown): void => {
		hash.update(`!${label}:${String((error as NodeJS.ErrnoException).code)}\n`);
	};
	const visit = (path: string, label: string): void => {
		let info: Stats;
		try {
			info = stat(path);
		} catch (error) {
			if (!hasErrnoCode(error, "ENOENT")) failed(label, error);
			return;
		}
		if (!info.isDirectory()) {
			hash.update(`${label}\0f\0${info.mode}\0${info.size}\0${info.mtimeMs}\0${info.ctimeMs}\n`);
			return;
		}
		hash.update(`${label}\0d\0${info.mode}\n`);
		let names: string[];
		try {
			names = readdirSync(path)
				.filter((name) => name !== ".export.lock")
				.sort();
		} catch (error) {
			failed(`${label}/`, error);
			return;
		}
		for (const name of names) visit(join(path, name), `${label}/${name}`);
	};
	const state = syncStateDir(agentDir);
	visit(syncOutboxDir(agentDir), "sync-outbox");
	visit(join(state, "export-state.json"), "export-state.json");
	visit(join(state, "outboxes"), "outboxes");
	return hash.digest("hex");
}

/** The refusal code a `never-until-changed` latch holds for the current fingerprint and outbox data. */
function latchedRefusal(
	previous: LastRunRecord | undefined,
	fingerprint: string,
	data: string,
): ExportRefusalCode | undefined {
	return previous?.errorClass === "export-refused" &&
		previous.retry === "never-until-changed" &&
		previous.fingerprint === fingerprint &&
		previous.data === data
		? previous.refusal
		: undefined;
}

interface PreparedSchedule {
	config: ScheduleConfiguration;
	entrypoint: string;
	fingerprint: string;
	/** The minimal environment a scheduled sync runs with. */
	env: NodeJS.ProcessEnv;
	/** The agent directory that scheduled sync resolves from `env`. */
	agentDir: string;
}

/** Everything `schedule run` and `schedule status` must agree on: configuration, fingerprint, environment, agent dir. */
function prepareSchedule(options: SynchronizeOptions, state: string): PreparedSchedule {
	const config = readScheduleConfiguration(state);
	if (!config) throw new Error("Missing usage scheduler configuration");
	const { home } = options;
	const parentEnv = options.environment ?? process.env;
	const entrypoint = options.syncEntrypoint ?? join(home, ".local/lib/pi-stats-export.mjs");
	const env: NodeJS.ProcessEnv = {
		HOME: home,
		PATH: `${home}/.local/bin:${SERVICE_PATH}`,
		TMPDIR: "/tmp",
		PI_USAGE_SOURCE_DIR: config.source,
		GIT_TERMINAL_PROMPT: "0",
		GIT_ASKPASS: "/usr/bin/false",
		SSH_ASKPASS: "/usr/bin/false",
		SSH_ASKPASS_REQUIRE: "never",
		GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=10",
		...gitConfigEnv,
	};
	for (const key of ["USER", "LOGNAME", "SSH_AUTH_SOCK"]) {
		if (parentEnv[key]) env[key] = parentEnv[key];
	}
	return {
		config,
		entrypoint,
		fingerprint: scheduleFingerprint(config, entrypoint),
		env,
		agentDir: resolveSyncAgentDir(env, home),
	};
}

function readLastRun(state: string): LastRunRecord | undefined {
	const path = join(state, "last-run.json");
	privateEntry(path, false);
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		return parsed as LastRunRecord;
	} catch {
		return undefined;
	}
}

/**
 * Run a scheduled sync with an explicit minimal environment; never inherit shell secrets or SMB
 * caches. Store one small atomic outcome in `last-run.json`, never raw subprocess output.
 * Honors `never-until-changed` export refusals until the scheduler config/args or the outbox change, or
 * `schedule reset` clears the latch.
 */
export function synchronizeSchedule(options: SynchronizeOptions): number {
	const home = options.home;
	const runSpawn = options.spawn ?? spawnSync;
	let state = "";
	const startedAt = new Date().toISOString();
	let code = 1;
	let status: LastRunRecord["status"] = "failed";
	let errorClass: SyncErrorClass = "";
	let refusal: ExportRefusalCode | "" = "";
	let retry: RefusalRetryPolicy | undefined;
	let fingerprint: string | undefined;
	let entrypoint: string | undefined;
	let data: string | undefined;
	try {
		state = scheduleStateDirectory(home);
		const prepared = prepareSchedule(options, state);
		fingerprint = prepared.fingerprint;
		entrypoint = prepared.entrypoint;
		const outbox = outboxSignature(prepared.agentDir);
		const latched = latchedRefusal(readLastRun(state), fingerprint, outbox);
		if (latched) {
			status = "skipped";
			errorClass = "export-refused";
			refusal = latched;
			retry = "never-until-changed";
			data = outbox;
		} else {
			const result = runSpawn(
				process.execPath,
				[prepared.entrypoint, "sync", ...scheduleExportArguments(prepared.config)],
				{
					env: prepared.env,
					stdio: ["ignore", "ignore", "pipe"],
					encoding: "utf8",
					maxBuffer: SYNC_OUTPUT_LIMIT_BYTES,
				},
			);
			code = result.status ?? 1;
			status = code === 0 ? "success" : "failed";
			if (code !== 0) {
				const classified = classifySyncStderr(typeof result.stderr === "string" ? result.stderr : "");
				errorClass = classified.errorClass;
				refusal = classified.refusal;
				// Latch only when the outbox is the same before and after the refused run: a repair made while the
				// sync ran (it holds no lock on that data once it exits) must not become the baseline, so a
				// changed signature leaves the refusal unlatched and the next tick re-evaluates it.
				retry = classified.retry;
				if (retry === "never-until-changed" && outboxSignature(prepared.agentDir) === outbox) data = outbox;
			}
		}
	} catch {
		// A missing or broken install is a failed attempt, not a successful sync.
	}
	state ||= scheduleStateDirectory(home);
	privateEntry(join(state, "last-run.json"), false);
	const record: LastRunRecord = {
		startedAt,
		finishedAt: new Date().toISOString(),
		status,
		exitCode: code,
		...(errorClass ? { errorClass } : {}),
		...(refusal ? { refusal } : {}),
		...(retry ? { retry } : {}),
		...(fingerprint ? { fingerprint, entrypoint } : {}),
		...(data ? { data } : {}),
	};
	writeAtomic(join(state, "last-run.json"), `${JSON.stringify(record)}\n`);
	return code;
}

/**
 * `schedule status`: one line, `not latched` or `latched: <refusal code>`. It evaluates the latch the way the
 * scheduled job does, with the entrypoint recorded in `last-run.json` rather than the copy of the script that
 * happens to run status. Any error (missing or corrupt configuration, unsafe state directory) propagates,
 * exactly as it fails every `schedule run` tick.
 */
export function scheduleStatus(home: string): string {
	const state = scheduleStateDirectory(home);
	const previous = readLastRun(state);
	const prepared = prepareSchedule(
		{ home, ...(previous?.entrypoint ? { syncEntrypoint: previous.entrypoint } : {}) },
		state,
	);
	const latched = latchedRefusal(previous, prepared.fingerprint, outboxSignature(prepared.agentDir));
	return latched ? `latched: ${latched}` : "not latched";
}

/**
 * `schedule reset`: the owner escape hatch. Removes `last-run.json` only when it records a latched
 * `never-until-changed` refusal (one with its `data` baseline, whatever the fingerprint), so the next tick retries; nothing else is touched.
 * Returns the cleared refusal code, or `undefined` when there was no latch.
 */
export function resetSchedule(home: string): ExportRefusalCode | undefined {
	const state = scheduleStateDirectory(home);
	const previous = readLastRun(state);
	if (previous?.errorClass !== "export-refused" || previous.retry !== "never-until-changed" || !previous.data) {
		return undefined;
	}
	rmSync(join(state, "last-run.json"), { force: true });
	return previous.refusal;
}

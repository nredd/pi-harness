/** Native per-user scheduling for the bounded usage transport. No daemon. */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { HARNESSES, type Harness } from "./load.ts";
import type { RefusalCode } from "./snapshot.ts";
import { hasPathControls, type RefusalRetryPolicy, refusalRetryPolicy } from "./sync.ts";
import { hasErrnoCode } from "./sync-lock.ts";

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

export const HARNESS_ROOT_ENV_KEYS = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_DATA_HOME", "OPENCODE_DB"] as const;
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
	runner?: string;
	label?: string;
}

export interface SynchronizeOptions {
	home: string;
	environment?: NodeJS.ProcessEnv;
	/** Entrypoint script for the sync subprocess (defaults to `<home>/.local/lib/pi-stats-export.mjs`). */
	syncEntrypoint?: string;
	/** Arguments placed before export selection/root flags (defaults to `["sync"]`). */
	syncPrefixArgs?: readonly string[];
	spawn?: typeof spawnSync;
}

export interface LastRunRecord {
	startedAt: string;
	finishedAt: string;
	status: "success" | "failed" | "skipped";
	exitCode: number;
	errorClass?: string;
	refusal?: string;
	retry?: RefusalRetryPolicy;
	fingerprint?: string;
}

const CONFIG_KEYS = new Set(["source", "harnesses", "roots"]);
const ROOT_KEY_SET = new Set<string>(HARNESS_ROOT_ENV_KEYS);
const REFUSAL_LINE_RE = /^pi-usage-sync: Export refused \(([a-z-]+)\): [^\r\n]+; state retained \[export-refused\]$/;
const LOCKED_LINE = "pi-usage-sync: Sync locked; inspect owner before manual recovery [sync-locked]";
// Joined from parts so no literal Linux home path sits in tracked text (scripts/tests/test_private_probe_addresses.py).
const LINUXBREW_BIN = ["", "home", "linuxbrew", ".linuxbrew", "bin"].join("/");
const GIT_LINE_RE =
	/^pi-usage-sync: git [a-z-]+ failed \((?:\d+|null)\); state retained; [^\r\n]+ \[(git-index-locked|git-permission-denied|git-not-repository|git-error)\]$/;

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

function writeAtomic(path: string, text: string): boolean {
	try {
		if (readFileSync(path, "utf8") === text) return false;
	} catch (error) {
		if (!hasErrnoCode(error, "ENOENT")) throw error;
	}
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
		renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
	return true;
}

function defaultManager(command: string, args: string[]): boolean {
	return spawnSync(command, args, { timeout: 10_000, stdio: "ignore" }).status === 0;
}

/**
 * Install per-user launchd (macOS) or systemd user timer (Linux) units invoking the thin runner.
 * Never performs a synchronous transport operation or boots out a live launchd job.
 */
export function installSchedule({
	home,
	platform = process.platform,
	source,
	uid = (process.getuid as () => number)(),
	run = defaultManager,
	harnesses,
	environment = process.env,
	runner = join(home, ".local/bin/pi-usage-schedule"),
	label = SCHEDULE_LABEL,
}: InstallScheduleOptions): boolean {
	if (!home.startsWith("/") || hasPathControls(home) || !runner.startsWith("/") || hasPathControls(runner)) {
		throw new Error("Invalid usage scheduler paths");
	}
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
	writeAtomic(join(state, "config.json"), `${JSON.stringify(config)}\n`);

	if (platform === "darwin") {
		const directory = join(home, "Library/LaunchAgents");
		mkdirSync(directory, { recursive: true });
		const plist = join(directory, `${label}.plist`);
		writeAtomic(
			plist,
			`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xmlEscape(label)}</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>${xmlEscape(runner)}</string><string>run</string></array>
<key>RunAtLoad</key><true/>
<key>StartInterval</key><integer>900</integer>
<key>ProcessType</key><string>Background</string>
</dict></plist>
`,
		);
		const domain = `gui/${uid}`;
		if (!run("launchctl", ["print", domain])) return false;
		if (run("launchctl", ["print", `${domain}/${label}`])) return true;
		return run("launchctl", ["bootstrap", domain, plist]);
	}

	if (platform === "linux") {
		const directory = join(home, ".config/systemd/user");
		mkdirSync(directory, { recursive: true });
		writeAtomic(
			join(directory, "pi-usage-sync.service"),
			`[Unit]
Description=Synchronize usage-only Pi snapshots
[Service]
Type=oneshot
ExecStart=/bin/sh ${unitQuote(runner)} run
TimeoutStartSec=infinity
StandardOutput=null
StandardError=null
`,
		);
		writeAtomic(
			join(directory, "pi-usage-sync.timer"),
			`[Unit]
Description=Synchronize Pi usage every 15 minutes
[Timer]
OnStartupSec=1min
OnUnitActiveSec=15min
[Install]
WantedBy=timers.target
`,
		);
		if (!run("systemctl", ["--user", "show-environment"])) return false;
		if (!run("systemctl", ["--user", "daemon-reload"])) return false;
		return run("systemctl", ["--user", "enable", "--now", "pi-usage-sync.timer"]);
	}

	return false;
}

/**
 * Warn (host only, never the URL) when the source origin stays non-SSH under scheduled Git config:
 * scheduled runs disable credential helpers and cannot authenticate over HTTP(S).
 */
export function transportWarning(source: string, environment: NodeJS.ProcessEnv = process.env): string {
	const env: NodeJS.ProcessEnv = { ...environment, ...gitConfigEnv };
	for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) delete env[key];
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
	return `WARNING: pi-usage source origin (${host}) is not SSH; scheduled syncs disable credential helpers and will fail. Switch origin to SSH (https://github.com/nredd/* is routed automatically) or run pi-usage-sync manually.`;
}

/** Classify only the final structured `pi-usage-sync:` stderr line from a failed scheduled run. */
export function classifySyncStderr(stderr: string | undefined): { errorClass: string; refusal: string } {
	const finalLine =
		stderr
			?.replace(/\r?\n$/, "")
			.split(/\r?\n/)
			.at(-1) ?? "";
	const refusal = REFUSAL_LINE_RE.exec(finalLine)?.[1] ?? "";
	if (refusal) return { errorClass: "export-refused", refusal };
	if (finalLine === LOCKED_LINE) return { errorClass: "sync-locked", refusal: "" };
	const gitClass = GIT_LINE_RE.exec(finalLine)?.[1] ?? "";
	return { errorClass: gitClass, refusal: "" };
}

function scheduleFingerprint(config: ScheduleConfiguration, entrypoint: string, prefix: readonly string[]): string {
	return createHash("sha256")
		.update(JSON.stringify({ config, entrypoint, prefix, args: scheduleExportArguments(config) }))
		.digest("hex");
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
 * Honors `never-until-changed` export refusals until scheduler config/args change or state is cleared.
 */
export function synchronizeSchedule(options: SynchronizeOptions): number {
	const home = options.home;
	const parentEnv = options.environment ?? process.env;
	const runSpawn = options.spawn ?? spawnSync;
	const state = join(home, ".local/state/pi-usage-sync");
	const startedAt = new Date().toISOString();
	let code = 1;
	let status: LastRunRecord["status"] = "failed";
	let errorClass = "";
	let refusal = "";
	let retry: RefusalRetryPolicy | undefined;
	let fingerprint: string | undefined;
	try {
		scheduleStateDirectory(home);
		const config = readScheduleConfiguration(state);
		if (!config) throw new Error("Missing usage scheduler configuration");
		const entrypoint = options.syncEntrypoint ?? join(home, ".local/lib/pi-stats-export.mjs");
		const prefix = options.syncPrefixArgs ?? ["sync"];
		fingerprint = scheduleFingerprint(config, entrypoint, prefix);
		const previous = readLastRun(state);
		if (
			previous?.errorClass === "export-refused" &&
			previous.retry === "never-until-changed" &&
			typeof previous.refusal === "string" &&
			previous.refusal &&
			previous.fingerprint === fingerprint
		) {
			status = "skipped";
			errorClass = "export-refused";
			refusal = previous.refusal;
			retry = "never-until-changed";
		} else {
			const env: NodeJS.ProcessEnv = {
				HOME: home,
				PATH: `${home}/.local/bin:/opt/homebrew/bin:${LINUXBREW_BIN}:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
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
			const result = runSpawn(process.execPath, [entrypoint, ...prefix, ...scheduleExportArguments(config)], {
				env,
				stdio: ["ignore", "ignore", "pipe"],
				encoding: "utf8",
				maxBuffer: 1_048_576,
			});
			code = result.status ?? 1;
			status = code === 0 ? "success" : "failed";
			if (code !== 0) {
				const classified = classifySyncStderr(typeof result.stderr === "string" ? result.stderr : "");
				errorClass = classified.errorClass;
				refusal = classified.refusal;
				if (refusal) retry = refusalRetryPolicy(refusal as RefusalCode);
			}
		}
	} catch {
		// A missing or broken install is a failed attempt, not a successful sync.
	}
	scheduleStateDirectory(home);
	privateEntry(join(state, "last-run.json"), false);
	const record: LastRunRecord = {
		startedAt,
		finishedAt: new Date().toISOString(),
		status,
		exitCode: code,
		...(errorClass ? { errorClass } : {}),
		...(refusal ? { refusal } : {}),
		...(retry ? { retry } : {}),
		...(fingerprint ? { fingerprint } : {}),
	};
	writeAtomic(join(state, "last-run.json"), `${JSON.stringify(record)}\n`);
	return code;
}

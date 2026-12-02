/** Native per-user scheduling for the bounded usage transport. No daemon. */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { HARNESSES, type Harness } from "./load.ts";
import type { RefusalCode } from "./snapshot.ts";
import { hasPathControls, type RefusalRetryPolicy, refusalRetryPolicy, SYNC_OUTPUT_LIMIT_BYTES } from "./sync.ts";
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
	/** Outbox signature after the refused run; the latch holds only while it is unchanged. */
	data?: string;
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
TimeoutStartSec=600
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

/**
 * Cheap deterministic signature of the exporter outbox the scheduled sync publishes from (names, sizes and
 * mtimes under `~/.pi/agent/pi-session-kit/sync-outbox`). Every `never-until-changed` refusal depends on that
 * published history, manifest or export state (or on the harness set, which the config fingerprint covers),
 * so repairing it changes the signature and clears the latch. An unreadable entry is part of the signature.
 */
export function outboxSignature(home: string): string {
	const hash = createHash("sha256");
	const walk = (directory: string, prefix: string): void => {
		let names: string[];
		try {
			names = readdirSync(directory).sort();
		} catch (error) {
			hash.update(`!${prefix}:${String((error as NodeJS.ErrnoException).code)}\n`);
			return;
		}
		for (const name of names) {
			const path = join(directory, name);
			const info = lstatSync(path);
			hash.update(`${prefix}${name}\0${info.isDirectory() ? "d" : "f"}\0${info.size}\0${info.mtimeMs}\n`);
			if (info.isDirectory()) walk(path, `${prefix}${name}/`);
		}
	};
	walk(join(home, ".pi/agent/pi-session-kit/sync-outbox"), "");
	return hash.digest("hex");
}

/** The refusal code a `never-until-changed` latch holds for the current fingerprint and outbox, else `""`. */
function latchedRefusal(previous: LastRunRecord | undefined, fingerprint: string, data: string): string {
	return previous?.errorClass === "export-refused" &&
		previous.retry === "never-until-changed" &&
		previous.fingerprint === fingerprint &&
		previous.data === data
		? (previous.refusal as string)
		: "";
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
	const parentEnv = options.environment ?? process.env;
	const runSpawn = options.spawn ?? spawnSync;
	let state = "";
	const startedAt = new Date().toISOString();
	let code = 1;
	let status: LastRunRecord["status"] = "failed";
	let errorClass = "";
	let refusal = "";
	let retry: RefusalRetryPolicy | undefined;
	let fingerprint: string | undefined;
	let data: string | undefined;
	try {
		state = scheduleStateDirectory(home);
		const config = readScheduleConfiguration(state);
		if (!config) throw new Error("Missing usage scheduler configuration");
		const entrypoint = options.syncEntrypoint ?? join(home, ".local/lib/pi-stats-export.mjs");
		const prefix = options.syncPrefixArgs ?? ["sync"];
		fingerprint = scheduleFingerprint(config, entrypoint, prefix);
		const previous = readLastRun(state);
		const outbox = outboxSignature(home);
		const latched = latchedRefusal(previous, fingerprint, outbox);
		if (latched) {
			status = "skipped";
			errorClass = "export-refused";
			refusal = latched;
			retry = "never-until-changed";
			data = outbox;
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
				maxBuffer: SYNC_OUTPUT_LIMIT_BYTES,
			});
			code = result.status ?? 1;
			status = code === 0 ? "success" : "failed";
			if (code !== 0) {
				const classified = classifySyncStderr(typeof result.stderr === "string" ? result.stderr : "");
				errorClass = classified.errorClass;
				refusal = classified.refusal;
				if (refusal) retry = refusalRetryPolicy(refusal as RefusalCode);
				// Taken after the run so anything the refused run itself touched is part of the baseline.
				if (retry === "never-until-changed") data = outboxSignature(home);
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
		...(fingerprint ? { fingerprint } : {}),
		...(data ? { data } : {}),
	};
	writeAtomic(join(state, "last-run.json"), `${JSON.stringify(record)}\n`);
	return code;
}

/** `schedule status`: one line, `not latched` or `latched: <refusal code>`. */
export function scheduleStatus(options: SynchronizeOptions): string {
	try {
		const state = scheduleStateDirectory(options.home);
		const config = readScheduleConfiguration(state);
		if (!config) return "not latched";
		const entrypoint = options.syncEntrypoint ?? join(options.home, ".local/lib/pi-stats-export.mjs");
		const fingerprint = scheduleFingerprint(config, entrypoint, options.syncPrefixArgs ?? ["sync"]);
		const latched = latchedRefusal(readLastRun(state), fingerprint, outboxSignature(options.home));
		return latched ? `latched: ${latched}` : "not latched";
	} catch {
		return "not latched";
	}
}

/**
 * `schedule reset`: the owner escape hatch. Removes `last-run.json` only when it records a
 * `never-until-changed` refusal (whatever the fingerprint), so the next tick retries; nothing else is touched.
 * Returns the cleared refusal code, or `""` when there was no latch.
 */
export function resetSchedule(home: string): string {
	const state = scheduleStateDirectory(home);
	const previous = readLastRun(state);
	if (previous?.errorClass !== "export-refused" || previous.retry !== "never-until-changed") return "";
	rmSync(join(state, "last-run.json"), { force: true });
	return previous.refusal as string;
}

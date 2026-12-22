/**
 * Standalone CLI (`dist/pi-stats-export.mjs`): offline `export`/`import`/`restore`/`clean-recovery`/`subagents`, plus
 * `sync` and `schedule` for the usage Git transport. Bundles the parser; never imports Pi or the private extension
 * entrypoint.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { agentDir } from "../agent-dir.ts";
import { HARNESSES, type Harness, sessionsDir } from "./load.ts";
import {
	DEFERRED_JOB_ERROR,
	installSchedule,
	MIGRATION_ERROR,
	readScheduleConfiguration,
	refreshScheduleExporter,
	resetSchedule,
	SCHEDULE_LABEL,
	scheduleStateDirectory,
	scheduleStatus,
	synchronizeSchedule,
	transportWarning,
	UNLOADED_JOB_ERROR,
	VERSIONED_NODE_ERROR,
} from "./schedule.ts";
import {
	cleanRecovery,
	ExportRefusal,
	exportStats,
	IncompleteScan,
	importStats,
	repairWatermark,
	restoreSnapshot,
} from "./snapshot.ts";
import { reportSubagents } from "./subagents.ts";
import { refusalTrailer, SYNC_ERROR_PREFIX, syncUsage } from "./sync.ts";

export const SCHEDULER_UNAVAILABLE = "scheduler unavailable; run pi-stats-export sync manually";

/** Check the pre-install definitions before an unavailable manager can change them. */
export function hasScheduleDefinition(home: string, platform: string): boolean {
	if (platform === "darwin") return existsSync(join(home, `Library/LaunchAgents/${SCHEDULE_LABEL}.plist`));
	if (platform === "linux")
		return ["pi-usage-sync.service", "pi-usage-sync.timer"].some((name) =>
			existsSync(join(home, ".config/systemd/user", name)),
		);
	return false;
}

const USAGE =
	"usage: export --agent-dir DIR --output OUT [--sessions-dir DIR] [--harness pi,claude,codex,opencode] " +
	"[--claude-dir DIR] [--codex-dir DIR] [--opencode-db FILE] [--replace-harnesses] | import --agent-dir DIR --input REPO | " +
	"restore --agent-dir DIR --input SRC --output OUT | " +
	"repair-watermark --agent-dir DIR --output OUT --expected-manifest MS --expected-sidecar MS --confirm-never-published | " +
	"clean-recovery --agent-dir DIR --output OUT | subagents [--agent-dir DIR] [--sessions-dir DIR] | " +
	"sync [--harness pi,claude,codex,opencode] [--claude-dir DIR] [--codex-dir DIR] [--opencode-db FILE] | " +
	"schedule install [--harness pi,claude,codex,opencode] [--node PATH] | schedule refresh | schedule run | schedule status | schedule reset\n" +
	"  restore: restore this machine's manifest and referenced shards from SRC into OUT under the export lock\n" +
	"  clean-recovery: remove frozen recovery shard files the active snapshot fully covers; never part of an export\n" +
	"  --replace-harnesses: publish this scan as a replacement generation, bypassing the narrower-set, " +
	"unreadable-history, missing-manifest and later-month safeguards and unfreezing recovery files; drops " +
	"published history absent from the scan (sealed months included). Viewers holding a snapshot newer than " +
	"the replacement keep it until this machine exports a later one\n" +
	"  exportedAt is bounded by the later of the readable manifest and the outbox's recorded watermark " +
	"(which can hold an unpublished instant from a failed export). When an export passes the clock and " +
	"harness-set safeguards (ordinary exports refuse denied or missing manifests as history-unreadable/" +
	"manifest-missing, and corrupt ones with no recorded harness set as harness-set-unknown; >366d-ahead " +
	"bounds refuse watermark-ahead, and cross-month rollbacks refuse without --replace-harnesses), a same-month " +
	"clock behind that bound publishes just after it with a warning; older kits do not update the watermark, " +
	"so if one exported later and the manifest is then lost or restored, an export can omit the unbounded " +
	"warning while viewers holding that later snapshot reject it as older; when an earlier export's manifest is " +
	"corrupt, denied or missing and no recorded watermark survives either, it publishes by the wall clock with a " +
	"warning (a first export does not warn)\n" +
	"  repair-watermark: confirm the higher timestamp was never published. A restored older manifest looks " +
	"identical; if the assertion is false, viewers that saw the later generation stop advancing.";
const REPAIR_USAGE =
	"usage: node <artifact> repair-watermark --agent-dir DIR --output OUT --expected-manifest MS " +
	"--expected-sidecar MS --confirm-never-published\n" +
	"Assert that the higher timestamp was never published. A restored older manifest looks identical; " +
	"if this assertion is false, viewers that saw the later generation stop advancing.";
const FLAGS = [
	"--agent-dir",
	"--output",
	"--input",
	"--sessions-dir",
	"--harness",
	"--claude-dir",
	"--codex-dir",
	"--opencode-db",
	"--expected-manifest",
	"--expected-sidecar",
];
/** Flags without a value. */
const SWITCHES = ["--replace-harnesses", "--confirm-never-published"];
/** The only flags the read-only `subagents` report accepts. */
const SUBAGENTS_FLAGS = ["--agent-dir", "--sessions-dir"];
/** Flags that only an export accepts. */
const EXPORT_ONLY = [
	"--replace-harnesses",
	"--sessions-dir",
	"--harness",
	"--claude-dir",
	"--codex-dir",
	"--opencode-db",
];

/** `pi,claude` -> harness names; anything unknown or repeated is a usage error. */
function harnessList(value: string): Harness[] {
	const names = value.split(",");
	if (new Set(names).size !== names.length || !names.every((n): n is Harness => HARNESSES.includes(n as Harness)))
		throw new Error(USAGE);
	return names as Harness[];
}

/** Parse the portable CLI argv, run its selected operation, and report JSON to stdout. */
export async function main(homeDir?: string, installRun?: (command: string, args: string[]) => boolean): Promise<void> {
	const [command, ...args] = process.argv.slice(2);
	if (command === "sync") {
		const result = await syncUsage({ args });
		console.log(JSON.stringify(result));
		return;
	}
	if (command === "schedule") {
		const [subcommand, ...rest] = args;
		const home = homeDir ?? homedir();
		if (subcommand === "install") {
			const flags = new Map<string, string>();
			for (let i = 0; i < rest.length; i += 2) {
				const key = rest[i];
				const value = rest[i + 1];
				if (!key || !value || !["--harness", "--node"].includes(key) || flags.has(key))
					throw new Error("Invalid install arguments");
				flags.set(key, value);
			}
			const source =
				process.env.CHEZMOI_SOURCE_DIR || readScheduleConfiguration(scheduleStateDirectory(home))?.source || "";
			const harnessesArg = flags.get("--harness");
			const entrypoint = resolve(process.argv[1] ?? "");
			if (!statSync(entrypoint).isFile()) throw new Error("Invalid exporter entrypoint");
			if (
				/\/(?:Cellar|\.nvm|\.fnm|\.volta|\.asdf|\.nodenv|\.bun|\.nvs|\.nix-profile|nix\/store|mise\/installs|pnpm)\//.test(
					entrypoint,
				)
			) {
				console.error("WARNING: exporter path may be version-pinned; reinstall the schedule after upgrading it.");
			}
			const nodeOverride = flags.get("--node") ?? process.env.PI_STATS_NODE;
			const existing = hasScheduleDefinition(home, process.platform);
			if (
				!installSchedule({
					home,
					source,
					entrypoint,
					...(nodeOverride !== undefined ? { nodeOverride } : {}),
					run: installRun,
					...(harnessesArg ? { harnesses: harnessesArg.split(",") } : {}),
				})
			) {
				if (existing) throw new Error(MIGRATION_ERROR);
				console.error(SCHEDULER_UNAVAILABLE);
				return;
			}
			const warning = transportWarning(source);
			if (warning) console.error(warning);
			return;
		}
		if (subcommand === "refresh" && rest.length === 0) {
			refreshScheduleExporter(home, resolve(process.argv[1] ?? ""));
			return;
		}
		if (subcommand === "reset" && rest.length === 0) {
			const cleared = resetSchedule(home);
			console.log(cleared ? `latch cleared: ${cleared}` : "no latch");
			return;
		}
		if (subcommand === "status" && rest.length === 0) {
			console.log(scheduleStatus(home));
			return;
		}
		if (subcommand === "run" && rest.length === 0) {
			let syncEntrypoint: string | undefined;
			try {
				if (process.argv[1]) syncEntrypoint = realpathSync(process.argv[1]);
			} catch {
				// Fall back to default installed artifact path when argv[1] is synthetic.
			}
			process.exitCode = synchronizeSchedule({ home, ...(syncEntrypoint ? { syncEntrypoint } : {}) });
			return;
		}
		throw new Error(USAGE);
	}
	const options = new Map<string, string>();
	const usage = command === "repair-watermark" ? REPAIR_USAGE : USAGE;
	for (let i = 0; i < args.length; i++) {
		const flag = args[i];
		if (!flag || options.has(flag)) throw new Error(usage);
		if (
			command !== "repair-watermark" &&
			["--expected-manifest", "--expected-sidecar", "--confirm-never-published"].includes(flag)
		)
			throw new Error(USAGE);
		if (command === "subagents" && !SUBAGENTS_FLAGS.includes(flag))
			throw new Error(`usage: flag '${flag}' is not valid for subagents; valid flags: ${SUBAGENTS_FLAGS.join(", ")}`);
		if (SWITCHES.includes(flag)) {
			options.set(flag, "");
			continue;
		}
		const value = args[++i];
		if (!value || value.startsWith("--") || !FLAGS.includes(flag)) throw new Error(usage);
		options.set(flag, value);
	}
	const dir = resolve(options.get("--agent-dir") ?? agentDir());
	const output = options.get("--output");
	const input = options.get("--input");
	if (command === "repair-watermark") {
		const manifest = options.get("--expected-manifest");
		const sidecar = options.get("--expected-sidecar");
		if (
			options.size !== 5 ||
			!options.has("--confirm-never-published") ||
			!options.has("--agent-dir") ||
			!output ||
			!manifest ||
			!sidecar ||
			!/^\d+$/.test(manifest) ||
			!/^\d+$/.test(sidecar) ||
			!Number.isSafeInteger(Number(manifest)) ||
			!Number.isSafeInteger(Number(sidecar))
		)
			throw new Error(REPAIR_USAGE);
		const result = await repairWatermark(dir, resolve(output), Number(manifest), Number(sidecar));
		console.log(JSON.stringify(result));
		for (const warning of result.warnings) console.error(oneLine(warning));
	} else if (command === "subagents") {
		const result = await reportSubagents(resolve(options.get("--sessions-dir") ?? sessionsDir(dir)));
		console.log(JSON.stringify(result));
	} else if (command === "export" && output !== undefined && input === undefined) {
		const path = (flag: string): string | undefined => {
			const value = options.get(flag);
			return value ? resolve(value) : undefined;
		};
		const harnesses = options.get("--harness");
		const result = await exportStats(dir, resolve(output), path("--sessions-dir"), {
			harnesses: harnesses === undefined ? undefined : harnessList(harnesses),
			replaceHarnesses: options.has("--replace-harnesses"),
			roots: { claude: path("--claude-dir"), codex: path("--codex-dir"), opencode: path("--opencode-db") },
		});
		console.log(JSON.stringify(result));
		for (const warning of result.warnings ?? []) console.error(warning);
		for (const [name, status] of Object.entries(result.harnesses ?? {})) {
			if (status.failed)
				console.error(
					`${name}: scan incomplete (${status.consecutiveFailures} in a row), ${status.failed === "kept" ? "kept what was last published" : "last published contents unreadable, dropped"}`,
				);
		}
	} else if (
		command === "restore" &&
		// Mutating an outbox never falls back to the default installation: name it.
		options.has("--agent-dir") &&
		input !== undefined &&
		output !== undefined &&
		!EXPORT_ONLY.some((f) => options.has(f))
	) {
		const result = await restoreSnapshot(dir, resolve(input), resolve(output));
		console.log(JSON.stringify(result));
		for (const warning of result.warnings ?? []) console.error(oneLine(warning));
	} else if (
		command === "clean-recovery" &&
		// Deleting files never falls back to the default installation: name it.
		options.has("--agent-dir") &&
		output !== undefined &&
		input === undefined &&
		!EXPORT_ONLY.some((f) => options.has(f))
	) {
		const result = await cleanRecovery(dir, resolve(output));
		console.log(JSON.stringify(result));
		// A cleanup that exits 1 here has no refusal code, so no warning may look like a trailer either.
		for (const warning of result.warnings ?? []) console.error(oneLine(warning));
		// A cleanup the manifest changed under did not finish: say so in the exit code too.
		if (result.kept.some((k) => k.reason === "changed")) process.exitCode = 1;
	} else if (
		command === "import" &&
		input !== undefined &&
		output === undefined &&
		!EXPORT_ONLY.some((f) => options.has(f))
	) {
		const result = await importStats(dir, resolve(input));
		console.log(JSON.stringify(result));
		for (const s of result.stale)
			console.error(`${s.machineId}: ${s.harness} not read cleanly since ${new Date(s.lastGoodAt).toISOString()}`);
		if (result.problems.length) {
			console.error(result.problems.join("\n"));
			process.exitCode = 1;
		}
	} else throw new Error(USAGE);
}
/** Escape line breaks and every other control character, so a diagnostic stays one line. */
const oneLine = (text: string): string =>
	text.replace(/[\p{Cc}\u2028\u2029]/gu, (c) => {
		const named: Record<string, string> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };
		return named[c] ?? `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
	});
/** Only expose fixed scheduler diagnostics, never arbitrary paths. */
export function scheduleErrorMessage(message: string): string {
	return [
		DEFERRED_JOB_ERROR,
		UNLOADED_JOB_ERROR,
		VERSIONED_NODE_ERROR,
		MIGRATION_ERROR,
		SCHEDULER_UNAVAILABLE,
	].includes(message)
		? message
		: "pi-usage scheduler failed; inspect installation and retry `pi-stats-export sync` manually.";
}
/**
 * Run `main`, converting failures to one diagnostic and a nonzero process exit code. An export refusal
 * ends with one fixed `pi-stats-refusal: {"code":...,"retry":...}` line; no such line means the cause is unclassified.
 * Diagnostics can quote raw paths, so each is escaped to one line and a path holding a newline cannot
 * forge the trailer. Only the fixed usage text and the JSON-quoted scan protocol keep their line breaks.
 */
export async function run(): Promise<void> {
	const command = process.argv[2];
	try {
		await main();
	} catch (error) {
		const message = error instanceof Error ? error.message : "Stats operation failed";
		if (command === "sync") {
			console.error(`${SYNC_ERROR_PREFIX}${oneLine(message)}`);
		} else if (command === "schedule" && message !== USAGE) {
			console.error(scheduleErrorMessage(message));
		} else {
			console.error(message === USAGE || error instanceof IncompleteScan ? message : oneLine(message));
			if (error instanceof ExportRefusal) console.error(refusalTrailer(error.refusal));
		}
		process.exitCode = 1;
	}
}

/** Importers may supply an absent or unresolvable entrypoint, which must not prevent import. */
function isEntrypoint(): boolean {
	try {
		return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
	} catch {
		return false;
	}
}

if (isEntrypoint()) void run();

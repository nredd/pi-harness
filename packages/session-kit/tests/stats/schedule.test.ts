import { execFileSync, type SpawnSyncReturns } from "node:child_process";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	type Stats,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasScheduleDefinition, main, run, SCHEDULER_UNAVAILABLE, scheduleErrorMessage } from "../../src/stats/cli.ts";
import {
	classifySyncStderr,
	DEFERRED_JOB_ERROR,
	gitConfigEnv,
	type InstallScheduleOptions,
	installSchedule as installScheduleImpl,
	launchdJobRunning,
	MIGRATION_ERROR,
	outboxSignature,
	readScheduleConfiguration,
	refreshInstalledSchedule,
	resetSchedule,
	SCHEDULE_LABEL,
	SCHEDULE_NOT_RESTORED_ERROR,
	scheduleExportArguments,
	scheduleStateDirectory,
	scheduleStatus,
	stableNodePath,
	synchronizeSchedule,
	transportWarning,
	UNLOADED_JOB_ERROR,
	unitQuote,
	VERSIONED_NODE_ERROR,
	validateScheduleConfiguration,
} from "../../src/stats/schedule.ts";
import {
	EXPORT_REFUSAL_HINTS,
	type ExportRefusalCode,
	HARNESS_ROOT_ENV_KEYS,
	type RefusalRetryPolicy,
	refusalMessage,
	refusalRetryPolicy,
	SYNC_ERROR_PREFIX,
	syncOutboxDir,
	syncStateDir,
} from "../../src/stats/sync.ts";
import { LOCKED_ERROR_MESSAGE } from "../../src/stats/sync-lock.ts";

vi.mock("node:os", async (importOriginal) => {
	const os = await importOriginal<typeof import("node:os")>();
	return { ...os, homedir: vi.fn(os.homedir) };
});

let dir: string;
const installSchedule = (options: InstallScheduleOptions): boolean =>
	installScheduleImpl({
		nodeOverride: join(dir, "fixture/node"),
		...options,
	});
const refusedLine = (code: ExportRefusalCode, retry?: RefusalRetryPolicy): string =>
	`${SYNC_ERROR_PREFIX}${refusalMessage(code, retry)}\n`;
const origArgv = process.argv;
const origExitCode = process.exitCode;
const origEnv = { ...process.env };

beforeEach(({ onTestFinished }) => {
	dir = makeTestTempDir("stats-schedule-", onTestFinished);
	mkdirSync(join(dir, "fixture/Cellar"), { recursive: true });
	writeFileSync(join(dir, "fixture/Cellar/node"), "node", { mode: 0o755 });
	symlinkSync(join(dir, "fixture/Cellar/node"), join(dir, "fixture/node"));
	process.env.PI_STATS_NODE = join(dir, "fixture/node");
	for (const key of HARNESS_ROOT_ENV_KEYS) delete process.env[key];
});

afterEach(() => {
	process.argv = origArgv;
	process.exitCode = origExitCode;
	for (const key of Object.keys(process.env)) {
		if (!(key in origEnv)) delete process.env[key];
	}
	Object.assign(process.env, origEnv);
	vi.restoreAllMocks();
});

describe("schedule config, export args, quoting and stderr classification", () => {
	it("validates configuration and builds explicit harness root forwarding args", () => {
		const claude = join(dir, "claude");
		mkdirSync(claude);
		const codex = join(dir, "codex");
		const xdg = join(dir, "xdg");
		const ocDb = join(dir, "custom-opencode.db");
		expect(
			validateScheduleConfiguration({
				source: "/tmp/source",
				harnesses: ["pi", "claude"],
				roots: { CLAUDE_CONFIG_DIR: claude },
			}),
		).toEqual({
			source: "/tmp/source",
			harnesses: ["pi", "claude"],
			roots: { CLAUDE_CONFIG_DIR: claude },
		});

		expect(scheduleExportArguments({ source: "/tmp/source" })).toEqual([]);
		expect(
			scheduleExportArguments({
				source: "/tmp/source",
				harnesses: ["pi", "claude", "codex", "opencode"],
				roots: { CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex, XDG_DATA_HOME: xdg },
			}),
		).toEqual([
			"--harness",
			"pi,claude,codex,opencode",
			"--claude-dir",
			claude,
			"--codex-dir",
			codex,
			"--opencode-db",
			join(xdg, "opencode/opencode.db"),
		]);
		expect(
			scheduleExportArguments({
				source: "/tmp/source",
				harnesses: ["opencode"],
				roots: { CLAUDE_CONFIG_DIR: claude, XDG_DATA_HOME: xdg, OPENCODE_DB: ocDb },
			}),
		).toEqual(["--harness", "opencode", "--opencode-db", ocDb]);
		expect(scheduleExportArguments({ source: "/tmp/source", harnesses: ["opencode"] })).toEqual([
			"--harness",
			"opencode",
		]);

		const sym = join(dir, "sym");
		symlinkSync(dir, sym);
		for (const bad of [
			null,
			[],
			{ source: "/ok", extra: 1 },
			{ source: "/ok", harnesses: [] },
			{ source: "/ok", harnesses: ["pi", "pi"] },
			{ source: "/ok", harnesses: ["bogus"] },
			{ source: "/ok", roots: [] },
			{ source: "/ok", roots: { UNKNOWN: "/a" } },
			{ source: "relative" },
			{ source: "/bad/\npath" },
			{ source: "/ok", roots: { CLAUDE_CONFIG_DIR: sym } },
		]) {
			expect(() => validateScheduleConfiguration(bad)).toThrow();
		}
	});

	it("quotes systemd unit arguments and classifies structured sync stderr lines", () => {
		expect(unitQuote('/srv/u/a"b\\c%d$e')).toBe('"/srv/u/a\\"b\\\\c%%d$$e"');
		expect(classifySyncStderr(`noise\n${refusedLine("watermark-ahead")}`)).toEqual({
			errorClass: "export-refused",
			refusal: "watermark-ahead",
			retry: "after-time",
		});
		// The exporter's own class, when it differs from the local policy, survives the sync message.
		expect(classifySyncStderr(refusedLine("watermark-ahead", "never-until-changed"))).toEqual({
			errorClass: "export-refused",
			refusal: "watermark-ahead",
			retry: "never-until-changed",
		});
		expect(classifySyncStderr(refusedLine("history-unreadable", "after-time"))).toEqual({
			errorClass: "export-refused",
			refusal: "history-unreadable",
			retry: "after-time",
		});
		expect(classifySyncStderr(`${SYNC_ERROR_PREFIX}${LOCKED_ERROR_MESSAGE}\n`)).toEqual({
			errorClass: "sync-locked",
			refusal: "",
		});
		expect(
			classifySyncStderr("pi-usage-sync: git add failed (128); state retained; details [git-index-locked]\n"),
		).toEqual({ errorClass: "git-index-locked", refusal: "" });
		expect(classifySyncStderr("pi-usage-sync: something else\n")).toEqual({ errorClass: "", refusal: "" });
		expect(classifySyncStderr(undefined)).toEqual({ errorClass: "", refusal: "" });
	});
});

describe("refreshInstalledSchedule", () => {
	function fixture(platform: "darwin" | "linux") {
		const home = join(dir, `home & % $`);
		mkdirSync(home);
		const entrypoint = join(home, ".local/lib/pi-stats-export.mjs");
		const old = join(home, "exporter.mjs");
		const artifact = join(dir, "candidate.mjs");
		writeFileSync(old, "legacy");
		writeFileSync(artifact, "candidate");
		const run = vi.fn((_command: string, _args: string[]) => true);
		const jobRunning = vi.fn(() => false);
		const options = { home, platform, artifact, run, jobRunning, retryDelay: () => {} };
		const install = () => installSchedule({ ...options, source: home, entrypoint: old });
		const definition =
			platform === "darwin"
				? join(home, "Library/LaunchAgents", `${SCHEDULE_LABEL}.plist`)
				: join(home, ".config/systemd/user/pi-usage-sync.service");
		return { options, install, entrypoint, definition, old, run, jobRunning };
	}

	it("uses host defaults without invoking a manager on a fresh home", () => {
		const { options, entrypoint } = fixture("darwin");
		refreshInstalledSchedule({ home: options.home, artifact: options.artifact });
		expect(readFileSync(entrypoint, "utf8")).toBe("candidate");
	});

	it.each(["darwin", "linux"] as const)("installs and updates the copy without opting in on %s", (platform) => {
		const { options, entrypoint, definition, run } = fixture(platform);
		refreshInstalledSchedule({ ...options, platform: "win32" });
		expect(() => lstatSync(entrypoint)).toThrow();
		refreshInstalledSchedule(options);
		const oldInode = lstatSync(entrypoint).ino;
		writeFileSync(options.artifact, "updated");
		refreshInstalledSchedule(options);
		expect(readFileSync(entrypoint, "utf8")).toBe("updated");
		expect(lstatSync(entrypoint).ino).not.toBe(oldInode);
		expect(() => lstatSync(definition)).toThrow();
		expect(run).not.toHaveBeenCalled();
	});

	it.each(["darwin", "linux"] as const)("retargets only the installed invocation on %s", (platform) => {
		const { options, install, entrypoint, definition, old, run } = fixture(platform);
		install();
		const state = join(scheduleStateDirectory(options.home), "config.json");
		const originalConfiguration = readFileSync(state, "utf8");
		const originalDefinition = readFileSync(definition, "utf8");
		run.mockClear();
		refreshInstalledSchedule(options);
		const encode = platform === "darwin" ? (path: string) => path.replaceAll("&", "&amp;") : unitQuote;
		expect(readFileSync(definition, "utf8")).toBe(originalDefinition.replace(encode(old), () => encode(entrypoint)));
		expect(readFileSync(state, "utf8")).toBe(originalConfiguration);
		expect(run.mock.calls.map(([, args]) => (args[0] === "--user" ? args[1] : args[0]))).toEqual(
			platform === "darwin" ? ["print", "print", "bootout", "bootstrap"] : ["show-environment", "daemon-reload"],
		);
		run.mockClear();
		refreshInstalledSchedule(options);
		expect(run).not.toHaveBeenCalled();
	});

	it.each(["darwin", "linux"] as const)("restores the definition and the previous copy on %s failure", (platform) => {
		const { options, install, entrypoint, definition, run } = fixture(platform);
		install();
		const original = readFileSync(definition, "utf8");
		mkdirSync(join(options.home, ".local/lib"), { recursive: true });
		writeFileSync(entrypoint, "previous");
		let restored = false;
		run.mockImplementation((_command, args) => {
			if (args[0] === "bootstrap" || args[1] === "daemon-reload") {
				restored = readFileSync(definition, "utf8") === original;
				return restored;
			}
			return true;
		});
		expect(() => refreshInstalledSchedule(options)).toThrow(MIGRATION_ERROR);
		expect(restored).toBe(true);
		expect(readFileSync(definition, "utf8")).toBe(original);
		expect(readFileSync(entrypoint, "utf8")).toBe("previous");
	});

	it("rejects relative homes and unrecognized jobs without altering the schedule", () => {
		const { options, install, definition, entrypoint, run } = fixture("linux");
		expect(() => refreshInstalledSchedule({ ...options, home: "relative" })).toThrow("Invalid usage scheduler paths");
		install();
		writeFileSync(definition, "ExecStart=/unrelated\n");
		run.mockClear();
		expect(() => refreshInstalledSchedule(options)).toThrow("Unrecognized usage schedule");
		expect(readFileSync(definition, "utf8")).toBe("ExecStart=/unrelated\n");
		expect(() => lstatSync(entrypoint)).toThrow();
		writeFileSync(entrypoint, "candidate");
		const originalInode = lstatSync(entrypoint).ino;
		expect(() => refreshInstalledSchedule(options)).toThrow("Unrecognized usage schedule");
		expect(lstatSync(entrypoint).ino).toBe(originalInode);
		expect(run).not.toHaveBeenCalled();
	});

	it.each(["darwin", "linux"] as const)("does not edit job files if the manager is unavailable on %s", (platform) => {
		const { options, install, definition, entrypoint, run } = fixture(platform);
		install();
		const original = readFileSync(definition, "utf8");
		run.mockClear();
		run.mockReturnValue(false);
		expect(() => refreshInstalledSchedule(options)).toThrow(MIGRATION_ERROR);
		expect(readFileSync(definition, "utf8")).toBe(original);
		expect(() => lstatSync(entrypoint)).toThrow();
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("does not alter the launchd definition if bootout fails", () => {
		const { options, install, definition, entrypoint, run } = fixture("darwin");
		install();
		const original = readFileSync(definition, "utf8");
		run.mockImplementation((_command, args) => args[0] === "print");
		expect(() => refreshInstalledSchedule(options)).toThrow(MIGRATION_ERROR);
		expect(readFileSync(definition, "utf8")).toBe(original);
		expect(() => lstatSync(entrypoint)).toThrow();
	});

	it("leaves an unloaded macOS definition unloaded and refuses to interrupt a running job", () => {
		const { options, install, entrypoint, definition, run, jobRunning } = fixture("darwin");
		install();
		const original = readFileSync(definition, "utf8");
		run.mockClear();
		jobRunning.mockReturnValue(true);
		expect(() => refreshInstalledSchedule(options)).toThrow(DEFERRED_JOB_ERROR);
		expect(readFileSync(definition, "utf8")).toBe(original);
		expect(() => lstatSync(entrypoint)).toThrow();
		run.mockClear();
		run.mockImplementation((_command, args) => args[0] === "print" && args[1]?.split("/").length === 2);
		refreshInstalledSchedule(options);
		expect(run.mock.calls.map(([, args]) => args[0])).toEqual(["print", "print"]);
		expect(readFileSync(definition, "utf8")).not.toBe(original);
	});
});

describe("installSchedule and transportWarning", () => {
	it("recognizes existing definitions on either platform", () => {
		const home = join(dir, "definitions");
		expect(hasScheduleDefinition(home, "linux")).toBe(false);
		expect(hasScheduleDefinition(home, "darwin")).toBe(false);
		const unit = join(home, ".config/systemd/user/pi-usage-sync.timer");
		const plist = join(home, `Library/LaunchAgents/${SCHEDULE_LABEL}.plist`);
		mkdirSync(join(unit, ".."), { recursive: true });
		mkdirSync(join(plist, ".."), { recursive: true });
		writeFileSync(unit, "");
		writeFileSync(plist, "");
		expect(hasScheduleDefinition(home, "linux")).toBe(true);
		expect(hasScheduleDefinition(home, "darwin")).toBe(true);
	});
	it("selects stable executable aliases and refuses version-pinned binaries", () => {
		const versioned = join(dir, "Cellar/node/1/bin/node");
		mkdirSync(join(versioned, ".."), { recursive: true });
		writeFileSync(versioned, "node", { mode: 0o755 });
		const alias = join(dir, "node");
		symlinkSync(versioned, alias);
		// Match the canonical binary path that Node supplies even when TMPDIR contains a symlink.
		const executable = realpathSync(versioned);
		expect(stableNodePath(executable, ["relative", executable, join(dir, "missing"), "/usr/bin/false", alias])).toBe(
			alias,
		);
		expect(stableNodePath("/usr/bin/node", [])).toBe("/usr/bin/node");
		expect(() => stableNodePath("/opt/fixture/.asdf/installs/nodejs/1/bin/node", [])).toThrow(VERSIONED_NODE_ERROR);
		expect(() => stableNodePath(executable, [])).toThrow(VERSIONED_NODE_ERROR);
		expect(() =>
			installScheduleImpl({ home: dir, source: "/tmp/source", nodeExecutable: executable, nodeCandidates: [] }),
		).toThrow(VERSIONED_NODE_ERROR);
	});

	it("validates explicit Node overrides", () => {
		const node = join(dir, "fixture/node");
		expect(
			installSchedule({ home: dir, source: "/tmp/source", platform: "linux", nodeOverride: node, run: () => true }),
		).toBe(true);
		for (const bad of ["relative", dir, join(dir, "missing"), "/bad/\nnode"]) {
			expect(() => installSchedule({ home: dir, source: "/tmp/source", nodeOverride: bad })).toThrow(
				VERSIONED_NODE_ERROR,
			);
		}
	});

	it("fails closed when launchctl cannot confirm a stopped job", () => {
		const command = join(dir, "launchctl");
		process.env.PATH = dir;
		writeFileSync(command, "#!/bin/sh\nprintf 'state = running\\n'\n", { mode: 0o755 });
		expect(launchdJobRunning("gui/1/test")).toBe(true);
		writeFileSync(command, "#!/bin/sh\nprintf 'state = waiting\\n'\n");
		expect(launchdJobRunning("gui/1/test")).toBe(false);
		writeFileSync(command, "#!/bin/sh\nprintf 'unknown\\n'\n");
		expect(launchdJobRunning("gui/1/test")).toBe(true);
		writeFileSync(command, "#!/bin/sh\nexit 1\n");
		expect(launchdJobRunning("gui/1/test")).toBe(true);
	});

	it("defers running jobs and retries failed bootstraps", () => {
		const home = join(dir, "deferred");
		const plist = join(home, `Library/LaunchAgents/${SCHEDULE_LABEL}.plist`);
		mkdirSync(join(plist, ".."), { recursive: true });
		writeFileSync(plist, "old wrapper");
		const calls: string[] = [];
		const base = {
			home,
			platform: "darwin",
			source: "/tmp/source",
			jobRunning: () => true,
			run: (_cmd: string, args: string[]) => {
				calls.push(args[0] ?? "");
				return true;
			},
		};
		expect(() => installSchedule(base)).toThrow(DEFERRED_JOB_ERROR);
		expect(readFileSync(plist, "utf8")).toBe("old wrapper");
		expect(calls).toEqual(["print", "print", "enable"]);
		expect(() => installSchedule({ ...base, run: (_cmd, args) => args[0] !== "enable" })).toThrow(MIGRATION_ERROR);
		let attempts = 0;
		const delays: number[] = [];
		const retry = {
			...base,
			jobRunning: () => false,
			retryDelay: (ms: number) => {
				delays.push(ms);
			},
			run: (_cmd: string, args: string[]) => args[0] !== "bootstrap" || ++attempts === 5,
		};
		expect(installSchedule(retry)).toBe(true);
		expect(attempts).toBe(5);
		expect(delays).toEqual([200, 400, 800, 1600]);
		writeFileSync(plist, "old wrapper");
		attempts = 0;
		vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
		expect(() =>
			installSchedule({ ...retry, retryDelay: undefined, run: (_cmd, args) => args[0] !== "bootstrap" }),
		).toThrow(UNLOADED_JOB_ERROR);
	});

	it("migrates loaded wrapper jobs on macOS and systemd to the resolved exporter", () => {
		for (const platform of ["darwin", "linux"]) {
			const home = join(dir, platform);
			const path =
				platform === "darwin"
					? join(home, `Library/LaunchAgents/${SCHEDULE_LABEL}.plist`)
					: join(home, ".config/systemd/user/pi-usage-sync.service");
			mkdirSync(join(path, ".."), { recursive: true });
			writeFileSync(path, "/bin/sh ~/.local/bin/pi-usage-schedule run\n");
			const calls: string[][] = [];
			expect(
				installSchedule({
					home,
					platform,
					source: "/tmp/source",
					uid: 501,
					environment: {},
					jobRunning: () => false,
					run: (_cmd, args) => {
						calls.push(args);
						return true;
					},
				}),
			).toBe(true);
			const job = readFileSync(path, "utf8");
			expect(job).not.toContain("pi-usage-schedule");
			expect(job).toContain(
				platform === "darwin"
					? `<key>ProgramArguments</key><array><string>${dir}/fixture/node</string><string>${home}/.local/lib/pi-stats-export.mjs</string><string>schedule</string><string>run</string></array>`
					: `ExecStart="${dir}/fixture/node" "${home}/.local/lib/pi-stats-export.mjs" schedule run`,
			);
			expect(job).toContain("pi-stats-export.mjs");
			expect(job).toContain("PATH");
			if (platform === "darwin")
				expect(calls.map((args) => args[0])).toEqual(["print", "print", "bootout", "enable", "bootstrap"]);
		}
	});

	it("retains the old plist when launchd cannot stop the loaded job", () => {
		const home = join(dir, "failed-stop");
		const plist = join(home, `Library/LaunchAgents/${SCHEDULE_LABEL}.plist`);
		mkdirSync(join(plist, ".."), { recursive: true });
		writeFileSync(plist, "old wrapper");
		expect(
			installSchedule({
				home,
				platform: "darwin",
				source: "/tmp/source",
				jobRunning: () => false,
				run: (_command, args) => args[0] !== "bootout",
			}),
		).toBe(false);
		expect(readFileSync(plist, "utf8")).toBe("old wrapper");
	});

	it("migrates with a stateful launchd manager and recovers disabled jobs", () => {
		for (const scenario of ["loaded", "disabled", "retry", "enable-fails"]) {
			const home = join(dir, `stateful-${scenario}`);
			const plist = join(home, `Library/LaunchAgents/${SCHEDULE_LABEL}.plist`);
			mkdirSync(join(plist, ".."), { recursive: true });
			writeFileSync(plist, "old wrapper");
			let loaded = scenario !== "disabled";
			let disabled = scenario === "disabled";
			let attempts = 0;
			const actions: string[] = [];
			const run = (_command: string, args: string[]): boolean => {
				const action = args[0] ?? "";
				actions.push(action);
				if (action === "print") return args[1]?.includes(SCHEDULE_LABEL) ? loaded : true;
				if (action === "disable") {
					disabled = true;
					return true;
				}
				if (action === "bootout") {
					loaded = false;
					return true;
				}
				if (action === "enable") {
					if (scenario === "enable-fails") return false;
					disabled = false;
					return true;
				}
				if (action === "bootstrap") {
					attempts++;
					if (disabled || scenario === "retry") return false;
					loaded = true;
					return true;
				}
				return false;
			};
			const options = {
				home,
				platform: "darwin",
				source: "/tmp/source",
				run,
				jobRunning: () => false,
				retryDelay: () => {},
			};
			if (scenario === "retry") {
				expect(() => installSchedule(options)).toThrow(UNLOADED_JOB_ERROR);
				// Five for the replacement, five for reloading the previous job.
				expect(attempts).toBe(10);
			} else if (scenario === "enable-fails") expect(() => installSchedule(options)).toThrow(MIGRATION_ERROR);
			else {
				expect(installSchedule(options)).toBe(true);
				expect(loaded).toBe(true);
				expect(disabled).toBe(false);
			}
			expect(actions).not.toContain("disable");
		}
	});

	it("restores the loaded launchd schedule when bootstrapping the replacement fails", () => {
		const home = join(dir, "rollback-mac");
		const plist = join(home, `Library/LaunchAgents/${SCHEDULE_LABEL}.plist`);
		mkdirSync(join(plist, ".."), { recursive: true });
		writeFileSync(plist, "old wrapper");
		const state = scheduleStateDirectory(home);
		const config = `${JSON.stringify({ source: "/tmp/old" })}\n`;
		writeFileSync(join(state, "config.json"), config, { mode: 0o600 });
		// The manager runs whatever the plist holds at bootstrap time; only the old definition loads.
		let job: string | undefined = "old wrapper";
		let oldLoads = true;
		const options = {
			home,
			platform: "darwin",
			source: "/tmp/source",
			environment: {},
			jobRunning: () => false,
			retryDelay: () => {},
			run: (_command: string, args: string[]): boolean => {
				if (args[0] === "print") return args[1]?.includes(SCHEDULE_LABEL) ? job !== undefined : true;
				if (args[0] === "bootout") job = undefined;
				if (args[0] === "bootstrap") {
					const text = readFileSync(args[2] ?? "", "utf8");
					if (text !== "old wrapper" || !oldLoads) return false;
					job = text;
				}
				return true;
			},
		};
		expect(() => installSchedule(options)).toThrow(new Error(UNLOADED_JOB_ERROR));
		expect(job).toBe("old wrapper");
		expect(readFileSync(plist, "utf8")).toBe("old wrapper");
		expect(readFileSync(join(state, "config.json"), "utf8")).toBe(config);

		oldLoads = false;
		expect(() => installSchedule(options)).toThrow(`${UNLOADED_JOB_ERROR}; ${SCHEDULE_NOT_RESTORED_ERROR}`);
		expect(readFileSync(plist, "utf8")).toBe("old wrapper");
	});

	it("restores the enabled systemd schedule when enabling the replacement fails", () => {
		const home = join(dir, "rollback-linux");
		const units = join(home, ".config/systemd/user");
		const service = join(units, "pi-usage-sync.service");
		const timer = join(units, "pi-usage-sync.timer");
		mkdirSync(units, { recursive: true });
		writeFileSync(service, "old service");
		writeFileSync(timer, "old timer");
		const calls: string[] = [];
		let restores = true;
		const options = {
			home,
			platform: "linux",
			source: "/tmp/source",
			environment: {},
			run: (_command: string, args: string[]): boolean => {
				calls.push(args.slice(1, -1).join(" ") || (args[1] ?? ""));
				if (args.includes("--now")) return false;
				return args[1] !== "restart" || restores;
			},
		};
		expect(installSchedule(options)).toBe(false);
		expect(readFileSync(service, "utf8")).toBe("old service");
		expect(readFileSync(timer, "utf8")).toBe("old timer");
		expect(readScheduleConfiguration(scheduleStateDirectory(home))).toBeUndefined();
		expect(calls.slice(-3)).toEqual(["daemon-reload", "enable", "restart"]);

		restores = false;
		expect(() => installSchedule(options)).toThrow(SCHEDULE_NOT_RESTORED_ERROR);
	});

	it("removes new systemd units when a fresh install cannot be enabled", () => {
		const home = join(dir, "rollback-fresh");
		const calls: string[] = [];
		expect(
			installSchedule({
				home,
				platform: "linux",
				source: "/tmp/source",
				environment: {},
				run: (_command, args) => {
					calls.push(args[1] ?? "");
					return args[1] === "show-environment" || args[1] === "daemon-reload";
				},
			}),
		).toBe(false);
		expect(hasScheduleDefinition(home, "linux")).toBe(false);
		expect(calls.slice(-3)).toEqual(["disable", "stop", "daemon-reload"]);

		// A restore that itself throws is reported, not swallowed.
		expect(() =>
			installSchedule({
				home,
				platform: "linux",
				source: "/tmp/source",
				environment: {},
				run: (_command, args) => {
					if (args[1] === "disable") throw new Error("manager crashed");
					return args[1] === "show-environment";
				},
			}),
		).toThrow(SCHEDULE_NOT_RESTORED_ERROR);
	});

	it("reports launchd enable failures", () => {
		const home = join(dir, "failed-toggle");
		const plist = join(home, `Library/LaunchAgents/${SCHEDULE_LABEL}.plist`);
		mkdirSync(join(plist, ".."), { recursive: true });
		writeFileSync(plist, "old wrapper");
		const base = { home, platform: "darwin", source: "/tmp/source", jobRunning: () => false };
		expect(() => installSchedule({ ...base, run: (_cmd, args) => args[0] !== "enable" })).toThrow(MIGRATION_ERROR);
	});

	it("propagates errors reading a systemd unit", () => {
		const home = join(dir, "bad-unit");
		mkdirSync(join(home, ".config/systemd/user/pi-usage-sync.service"), { recursive: true });
		expect(() => installSchedule({ home, platform: "linux", source: "/tmp/source", run: () => true })).toThrow();
	});

	it("installs macOS LaunchAgent and preserves roots and harnesses on reinstall", () => {
		const home = join(dir, "home-mac");
		const claude = join(dir, "claude");
		const calls: [string, string[]][] = [];
		const ok = installSchedule({
			home,
			platform: "darwin",
			source: "/tmp/source",
			uid: 501,
			harnesses: ["pi", "claude"],
			environment: { CLAUDE_CONFIG_DIR: claude },
			run: (cmd, args) => {
				calls.push([cmd, args]);
				// gui/501 exists, job not yet loaded -> bootstrap
				return !(cmd === "launchctl" && args[0] === "print" && args[1] === `gui/501/${SCHEDULE_LABEL}`);
			},
		});
		expect(ok).toBe(true);
		const plist = readFileSync(join(home, `Library/LaunchAgents/${SCHEDULE_LABEL}.plist`), "utf8");
		expect(plist).toContain(`<string>${SCHEDULE_LABEL}</string>`);
		expect(plist).toContain("<integer>900</integer>");
		expect(calls.map((c) => c[1][0])).toEqual(["print", "print", "enable", "bootstrap"]);

		// Second install with already-loaded job preserves harnesses & roots and skips bootstrap.
		calls.length = 0;
		expect(
			installSchedule({
				home,
				platform: "darwin",
				source: "/tmp/source",
				uid: 501,
				environment: {},
				run: (cmd, args) => {
					calls.push([cmd, args]);
					return true;
				},
			}),
		).toBe(true);
		expect(calls.map((c) => c[1][0])).toEqual(["print", "print"]);
		expect(readScheduleConfiguration(scheduleStateDirectory(home))).toEqual({
			source: "/tmp/source",
			harnesses: ["pi", "claude"],
			roots: { CLAUDE_CONFIG_DIR: claude },
		});

		// Unavailable GUI domain returns false; custom label is supported.
		expect(
			installSchedule({
				home,
				platform: "darwin",
				source: "/tmp/source",
				uid: 501,
				label: "io.github.nredd.custom-sync",
				environment: {},
				run: () => false,
			}),
		).toBe(false);
		expect(() => readFileSync(join(home, "Library/LaunchAgents/io.github.nredd.custom-sync.plist"), "utf8")).toThrow();
	});

	it("reads the default environment and returns false when the default manager rejects the launchd domain", () => {
		const home = join(dir, "default-environment");
		const claude = join(dir, "claude");
		mkdirSync(claude);
		process.env.CLAUDE_CONFIG_DIR = claude;
		process.env.PATH = dir;
		writeFileSync(join(dir, "launchctl"), `#!/bin/sh\nprintf "%s\\n" "$@" > "\${0%/*}/manager-args"\nexit 1\n`, {
			mode: 0o755,
		});

		expect(installSchedule({ home, platform: "darwin", source: "/tmp/source", uid: -999_999 })).toBe(false);
		expect(readFileSync(join(dir, "manager-args"), "utf8")).toBe("print\ngui/-999999\n");
		expect(readScheduleConfiguration(scheduleStateDirectory(home))).toEqual({
			source: "/tmp/source",
			roots: { CLAUDE_CONFIG_DIR: claude },
		});
	});

	it("installs Linux systemd user service/timer and returns false on unsupported platforms", () => {
		const home = join(dir, "home-linux");
		const calls: [string, string[]][] = [];
		const ok = installSchedule({
			home,
			platform: "linux",
			source: "/tmp/source",
			environment: {},
			run: (cmd, args) => {
				calls.push([cmd, args]);
				return true;
			},
		});
		expect(ok).toBe(true);
		expect(readFileSync(join(home, ".config/systemd/user/pi-usage-sync.service"), "utf8")).toMatch(
			/Type=oneshot[\s\S]*TimeoutStartSec=600\n/,
		);
		expect(readFileSync(join(home, ".config/systemd/user/pi-usage-sync.timer"), "utf8")).toContain(
			"OnUnitActiveSec=15min",
		);
		expect(calls.map((c) => c[1][1])).toEqual([
			"show-environment",
			"is-enabled",
			"is-active",
			"daemon-reload",
			"enable",
		]);

		expect(installSchedule({ home, platform: "linux", source: "/tmp/source", environment: {}, run: () => false })).toBe(
			false,
		);
		expect(
			installSchedule({
				home,
				platform: "linux",
				source: "/tmp/source",
				environment: {},
				run: (_c, a) => a[1] === "show-environment",
			}),
		).toBe(false);
		expect(installSchedule({ home, platform: "win32", source: "/tmp/source", environment: {} })).toBe(false);
		expect(() => installSchedule({ home: "relative", source: "/tmp/source" })).toThrow("Invalid usage scheduler paths");

		// Corrupt config.json and directory at config.json surface errors.
		const badCfgHome = join(dir, "bad-cfg-home");
		const badState = scheduleStateDirectory(badCfgHome);
		writeFileSync(join(badState, "config.json"), "{broken", { mode: 0o600 });
		expect(() => readScheduleConfiguration(badState)).toThrow(SyntaxError);
		mkdirSync(join(badState, "dir-target"));
		expect(() =>
			installSchedule({
				home: badCfgHome,
				platform: "win32",
				source: "/tmp/source",
				entrypoint: "/usr/bin/true",
				environment: {},
			}),
		).toThrow(SyntaxError);
		const dirCfgHome = join(dir, "dir-cfg-home");
		const dirCfgState = scheduleStateDirectory(dirCfgHome);
		mkdirSync(join(dirCfgState, "config.json"), { mode: 0o700 });
		expect(() => readScheduleConfiguration(dirCfgState)).toThrow("Unsafe usage scheduler state");

		// Unreadable root (non-ENOENT) throws during validateScheduleConfiguration.
		const blockedParent = join(dir, "blocked-parent");
		mkdirSync(blockedParent, { mode: 0o000 });
		try {
			expect(() =>
				validateScheduleConfiguration({
					source: "/tmp/source",
					roots: { CLAUDE_CONFIG_DIR: join(blockedParent, "c") },
				}),
			).toThrow();
		} finally {
			chmodSync(blockedParent, 0o755);
		}
	});

	it("propagates EISDIR when the launchd plist path is a directory", () => {
		const home = join(dir, "plist-dir-home");
		mkdirSync(join(home, `Library/LaunchAgents/${SCHEDULE_LABEL}.plist`), { recursive: true });
		process.env.CLAUDE_CONFIG_DIR = "relative-invalid-harness-root";
		expect(() =>
			installSchedule({
				home,
				platform: "darwin",
				source: "/tmp/source",
				uid: 501,
				environment: {},
				run: (command, args) => command === "launchctl" && args.join(" ") === "print gui/501",
			}),
		).toThrow(/EISDIR/);
	});

	it("rejects symlinked or group-writable scheduler state", () => {
		const home = join(dir, "unsafe-home");
		mkdirSync(join(home, ".local/state"), { recursive: true });
		symlinkSync(dir, join(home, ".local/state/pi-usage-sync"));
		expect(() => scheduleStateDirectory(home)).toThrow("Unsafe usage scheduler state");

		const home2 = join(dir, "unsafe-mode");
		const st = join(home2, ".local/state/pi-usage-sync");
		mkdirSync(st, { recursive: true });
		chmodSync(st, 0o755);
		expect(() => scheduleStateDirectory(home2)).toThrow("Unsafe usage scheduler state");

		const home3 = join(dir, "unsafe-parent");
		mkdirSync(home3, { recursive: true });
		symlinkSync(dir, join(home3, ".local"));
		expect(() => scheduleStateDirectory(home3)).toThrow("Unsafe usage scheduler state");
	});

	it("warns on non-SSH source origin without leaking credentials and allows nredd GitHub HTTPS", () => {
		const repo = join(dir, "repo");
		const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
		execFileSync("git", ["init", "--quiet", repo], { env });
		execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://github.com/nredd/example-repo.git"], { env });
		expect(transportWarning(repo, env)).toBe("");

		execFileSync("git", ["-C", repo, "remote", "set-url", "origin", "https://secret:tok@example.com/org/repo.git"], {
			env,
		});
		const warning = transportWarning(repo, env);
		expect(warning).toContain("example.com");
		expect(warning).not.toContain("secret");
		expect(warning).not.toContain("tok");

		execFileSync("git", ["-C", repo, "remote", "set-url", "origin", "http://[bad/url"], { env });
		expect(transportWarning(repo, env)).toContain("unknown host");

		expect(transportWarning(join(dir, "missing"), env)).toBe("");
		expect(transportWarning(join(dir, "missing"))).toBe("");
	});
});

describe("synchronizeSchedule and CLI sync/schedule integration", () => {
	it("runs with minimal environment, forwards roots, and records refusal/success/failure in last-run.json", () => {
		const home = join(dir, "sched-home");
		const state = scheduleStateDirectory(home);
		const claude = join(dir, "claude-root");
		writeFileSync(
			join(state, "config.json"),
			JSON.stringify({ source: "/tmp/source", harnesses: ["pi", "claude"], roots: { CLAUDE_CONFIG_DIR: claude } }),
			{ mode: 0o600 },
		);

		let capturedArgs: readonly string[] = [];
		let capturedEnv: NodeJS.ProcessEnv = {};
		const fakeSpawn = (status: number | null, stderr: string) =>
			((_cmd: string, args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
				capturedArgs = args;
				capturedEnv = opts.env ?? {};
				return { status, stderr } as unknown as SpawnSyncReturns<string>;
			}) as unknown as typeof import("node:child_process").spawnSync;

		expect(
			synchronizeSchedule({
				home,
				environment: { SECRET_TOKEN: "never-leak", USER: "testuser", SSH_AUTH_SOCK: "/tmp/sock" },
				spawn: fakeSpawn(0, ""),
			}),
		).toBe(0);
		expect(capturedArgs.slice(1)).toEqual(["sync", "--harness", "pi,claude", "--claude-dir", claude]);
		expect(capturedEnv.SECRET_TOKEN).toBeUndefined();
		expect(capturedEnv.USER).toBe("testuser");
		expect(capturedEnv.SSH_AUTH_SOCK).toBe("/tmp/sock");
		expect(capturedEnv.GIT_CONFIG_COUNT).toBe(gitConfigEnv.GIT_CONFIG_COUNT);
		expect(JSON.parse(readFileSync(join(state, "last-run.json"), "utf8"))).toMatchObject({
			status: "success",
			exitCode: 0,
		});

		for (const code of Object.keys(EXPORT_REFUSAL_HINTS)) {
			// Clear latch before testing each refusal code directly.
			rmSync(join(state, "last-run.json"), { force: true });
			const expectedRetry = code === "watermark-ahead" ? "after-time" : "never-until-changed";
			expect(
				synchronizeSchedule({
					home,
					spawn: fakeSpawn(1, refusedLine(code as ExportRefusalCode)),
				}),
			).toBe(1);
			expect(JSON.parse(readFileSync(join(state, "last-run.json"), "utf8"))).toMatchObject({
				status: "failed",
				exitCode: 1,
				errorClass: "export-refused",
				refusal: code,
				retry: expectedRetry,
			});
		}

		// Honoring never-until-changed: unchanged config skips spawning sync; after-time retries; config change resumes.
		let spawnCalls = 0;
		const countingSpawn = (status: number | null, stderr: string) =>
			((_cmd: string, args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
				spawnCalls++;
				capturedArgs = args;
				capturedEnv = opts.env ?? {};
				return { status, stderr } as unknown as SpawnSyncReturns<string>;
			}) as unknown as typeof import("node:child_process").spawnSync;

		rmSync(join(state, "last-run.json"), { force: true });
		expect(
			synchronizeSchedule({
				home,
				spawn: countingSpawn(1, refusedLine("harness-set-narrowed")),
			}),
		).toBe(1);
		expect(spawnCalls).toBe(1);
		// Second tick with unchanged config is skipped without spawning.
		expect(synchronizeSchedule({ home, spawn: countingSpawn(0, "") })).toBe(1);
		expect(spawnCalls).toBe(1);
		expect(JSON.parse(readFileSync(join(state, "last-run.json"), "utf8"))).toMatchObject({
			status: "skipped",
			exitCode: 1,
			errorClass: "export-refused",
			refusal: "harness-set-narrowed",
			retry: "never-until-changed",
		});

		// Changing config.json changes the fingerprint and resumes spawning.
		writeFileSync(
			join(state, "config.json"),
			JSON.stringify({
				source: "/tmp/source",
				harnesses: ["pi", "claude", "codex"],
				roots: { CLAUDE_CONFIG_DIR: claude },
			}),
			{ mode: 0o600 },
		);
		expect(synchronizeSchedule({ home, spawn: countingSpawn(0, "") })).toBe(0);
		expect(spawnCalls).toBe(2);
		expect(JSON.parse(readFileSync(join(state, "last-run.json"), "utf8"))).toMatchObject({
			status: "success",
			exitCode: 0,
		});

		// watermark-ahead (after-time) retries on the next tick even with unchanged config.
		expect(
			synchronizeSchedule({
				home,
				spawn: countingSpawn(1, refusedLine("watermark-ahead")),
			}),
		).toBe(1);
		expect(spawnCalls).toBe(3);
		expect(synchronizeSchedule({ home, spawn: countingSpawn(0, "") })).toBe(0);
		expect(spawnCalls).toBe(4);

		// The exporter owns the class: `after-time` for a code the kit would latch is not latched, and the reverse is.
		rmSync(join(state, "last-run.json"), { force: true });
		const spawnedBefore = spawnCalls;
		expect(
			synchronizeSchedule({ home, spawn: countingSpawn(1, refusedLine("harness-set-narrowed", "after-time")) }),
		).toBe(1);
		expect(JSON.parse(readFileSync(join(state, "last-run.json"), "utf8"))).toMatchObject({
			refusal: "harness-set-narrowed",
			retry: "after-time",
		});
		expect(synchronizeSchedule({ home, spawn: countingSpawn(0, "") })).toBe(0);
		expect(spawnCalls).toBe(spawnedBefore + 2);
		expect(
			synchronizeSchedule({ home, spawn: countingSpawn(1, refusedLine("watermark-ahead", "never-until-changed")) }),
		).toBe(1);
		expect(synchronizeSchedule({ home, spawn: countingSpawn(0, "") })).toBe(1);
		expect(spawnCalls).toBe(spawnedBefore + 3);
		rmSync(join(state, "last-run.json"), { force: true });
		spawnCalls = spawnedBefore;

		// A conflicting exporter trailer is unclassified by sync and its fixed failure cannot latch.
		expect(
			synchronizeSchedule({ home, spawn: countingSpawn(1, `${SYNC_ERROR_PREFIX}export failed (1); state retained\n`) }),
		).toBe(1);
		expect(synchronizeSchedule({ home, spawn: countingSpawn(0, "") })).toBe(0);
		spawnCalls -= 2;

		// Malformed or non-object last-run.json fails open to spawning sync.
		writeFileSync(join(state, "last-run.json"), "[]", { mode: 0o600 });
		expect(synchronizeSchedule({ home, spawn: countingSpawn(0, "") })).toBe(0);
		expect(spawnCalls).toBe(5);
		writeFileSync(join(state, "last-run.json"), "{broken", { mode: 0o600 });
		expect(synchronizeSchedule({ home, spawn: countingSpawn(0, "") })).toBe(0);
		expect(spawnCalls).toBe(6);

		// Null exit status and non-string stderr default cleanly to exitCode 1.
		expect(
			synchronizeSchedule({
				home,
				spawn: fakeSpawn(null, undefined as unknown as string),
			}),
		).toBe(1);

		// Missing config records failed status without throwing.
		const emptyHome = join(dir, "empty-home");
		expect(synchronizeSchedule({ home: emptyHome })).toBe(1);
		expect(JSON.parse(readFileSync(join(emptyHome, ".local/state/pi-usage-sync/last-run.json"), "utf8"))).toMatchObject(
			{ status: "failed", exitCode: 1 },
		);
	});

	it("dispatches sync and schedule through cli.ts main/run", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const log = vi.spyOn(console, "log").mockImplementation(() => {});

		// sync error formats with pi-usage-sync: prefix.
		process.argv = ["node", "pi-stats-export", "sync", "--replace-harnesses"];
		process.exitCode = 0;
		await run();
		expect(process.exitCode).toBe(1);
		expect(error).toHaveBeenLastCalledWith(expect.stringMatching(/^pi-usage-sync: Invalid usage export arguments/));

		// schedule invalid subcommand prints USAGE; invalid install args prints fixed scheduler failure.
		process.argv = ["node", "pi-stats-export", "schedule", "bogus"];
		process.exitCode = 0;
		await run();
		expect(process.exitCode).toBe(1);
		expect(error).toHaveBeenLastCalledWith(expect.stringMatching(/^usage: export/));

		process.argv = ["node", "pi-stats-export", "schedule", "install", "--bad"];
		process.exitCode = 0;
		await run();
		expect(process.exitCode).toBe(1);
		expect(error).toHaveBeenLastCalledWith(
			"pi-usage scheduler failed; inspect installation and retry `pi-stats-export sync` manually.",
		);

		process.argv = ["node", "", "schedule", "install"];
		delete process.argv[1];
		await expect(main(dir, () => true)).rejects.toThrow();

		expect(scheduleErrorMessage(SCHEDULER_UNAVAILABLE)).toBe(SCHEDULER_UNAVAILABLE);
		expect(scheduleErrorMessage(MIGRATION_ERROR)).toBe(MIGRATION_ERROR);
		expect(scheduleErrorMessage(DEFERRED_JOB_ERROR)).toBe(DEFERRED_JOB_ERROR);
		expect(scheduleErrorMessage(UNLOADED_JOB_ERROR)).toBe(UNLOADED_JOB_ERROR);
		expect(scheduleErrorMessage(VERSIONED_NODE_ERROR)).toBe(VERSIONED_NODE_ERROR);

		// schedule install with HTTP origin prints transportWarning; with existing config omits --harness.
		const cliHome = join(dir, "cli-sched-home");
		const cliSource = join(dir, "cli-source");
		const gitEnv = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
		execFileSync("git", ["init", "--quiet", cliSource], { env: gitEnv });
		execFileSync("git", ["-C", cliSource, "remote", "add", "origin", "https://example.com/org/repo.git"], {
			env: gitEnv,
		});
		delete process.env.PI_USAGE_SOURCE_DIR;
		process.env.CHEZMOI_SOURCE_DIR = cliSource;
		const freshHome = join(dir, "no-manager");
		process.argv = ["node", process.execPath, "schedule", "install"];
		await main(freshHome, () => false);
		expect(error).toHaveBeenCalledWith(SCHEDULER_UNAVAILABLE);
		expect(hasScheduleDefinition(freshHome, process.platform)).toBe(false);
		expect(hasScheduleDefinition(freshHome, "unsupported")).toBe(false);
		const exporter = join(dir, "exporter-link.mjs");
		symlinkSync(process.execPath, exporter);
		process.argv = ["node", exporter, "schedule", "install", "--harness", "pi", "--node", join(dir, "fixture/node")];
		process.exitCode = 0;
		await main(cliHome, (_cmd, args) => !(args[0] === "print" && args[1]?.includes(SCHEDULE_LABEL)));
		const installed =
			process.platform === "darwin"
				? join(cliHome, `Library/LaunchAgents/${SCHEDULE_LABEL}.plist`)
				: join(cliHome, ".config/systemd/user/pi-usage-sync.service");
		if (process.platform === "darwin" || process.platform === "linux")
			expect(readFileSync(installed, "utf8")).toContain(exporter);
		expect(error).toHaveBeenCalledWith(expect.stringContaining("example.com"));
		const pinnedExporter = join(dir, ".nvm/versions/node/v1/exporter.mjs");
		mkdirSync(join(pinnedExporter, ".."), { recursive: true });
		writeFileSync(pinnedExporter, "");
		process.argv = ["node", pinnedExporter, "schedule", "install"];
		await main(cliHome, (_cmd, args) => !(args[0] === "print" && args[1]?.includes(SCHEDULE_LABEL)));
		expect(error).toHaveBeenCalledWith(
			"WARNING: exporter path may be version-pinned; reinstall the schedule after upgrading it.",
		);

		// The no-override path resolves a stable alias without depending on the host Node install.
		const localNode = join(cliHome, ".local/bin/node");
		mkdirSync(join(localNode, ".."), { recursive: true });
		symlinkSync(join(dir, "fixture/Cellar/node"), localNode);
		delete process.env.PI_STATS_NODE;
		process.argv = ["node", exporter, "schedule", "install"];
		const execDescriptor = Object.getOwnPropertyDescriptor(process, "execPath");
		try {
			Object.defineProperty(process, "execPath", {
				value: realpathSync(join(dir, "fixture/Cellar/node")),
				configurable: true,
			});
			await main(cliHome, (_cmd, args) => !(args[0] === "print" && args[1]?.includes(SCHEDULE_LABEL)));
		} finally {
			if (execDescriptor) Object.defineProperty(process, "execPath", execDescriptor);
		}
		process.env.PI_STATS_NODE = join(dir, "fixture/node");

		// Second install reads source from config.json when env vars are unset.
		delete process.env.CHEZMOI_SOURCE_DIR;
		process.argv = ["node", process.execPath, "schedule", "install"];
		await main(cliHome, (_cmd, args) => !(args[0] === "print" && args[1]?.includes(SCHEDULE_LABEL)));

		// schedule run with empty argv[1], synthetic argv[1], and real argv[1].
		process.argv = ["node", "", "schedule", "run"];
		process.exitCode = 0;
		await main(cliHome);
		expect(process.exitCode).toBe(1);

		process.argv = ["node", join(dir, "nonexistent-cli"), "schedule", "run"];
		process.exitCode = 0;
		await main(cliHome);
		expect(process.exitCode).toBe(1);

		// schedule install with SSH origin (empty transportWarning) and fresh home with no source.
		execFileSync("git", ["-C", cliSource, "remote", "set-url", "origin", "git@github.com:nredd/example-repo.git"], {
			env: gitEnv,
		});
		// Install keeps the original precedence: CHEZMOI_SOURCE_DIR, never PI_USAGE_SOURCE_DIR.
		process.env.CHEZMOI_SOURCE_DIR = cliSource;
		process.env.PI_USAGE_SOURCE_DIR = join(dir, "decoy-source");
		process.argv = ["node", process.execPath, "schedule", "install"];
		await main(cliHome, (_cmd, args) => !(args[0] === "print" && args[1]?.includes(SCHEDULE_LABEL)));
		expect(JSON.parse(readFileSync(join(cliHome, ".local/state/pi-usage-sync/config.json"), "utf8")).source).toBe(
			cliSource,
		);

		delete process.env.PI_USAGE_SOURCE_DIR;
		delete process.env.CHEZMOI_SOURCE_DIR;
		process.argv = ["node", process.execPath, "schedule", "install"];
		await expect(main(join(dir, "fresh-no-source"), () => false)).rejects.toThrow("Invalid usage scheduler paths");

		const dummyEntry = join(dir, "dummy-entry.mjs");
		writeFileSync(dummyEntry, "process.exitCode = 0;\n");
		process.argv = ["node", dummyEntry, "schedule", "run"];
		process.exitCode = 0;
		await main(cliHome);
		expect(process.exitCode).toBe(0);

		// An unavailable scheduler makes installation fail rather than reporting success.
		process.argv = ["node", process.execPath, "schedule", "install"];
		await expect(main(cliHome, () => false)).rejects.toThrow(MIGRATION_ERROR);

		// sync success path via cli.ts main() prints JSON to stdout.
		const syncSource = join(dir, "cli-sync-src");
		const syncRemote = join(dir, "cli-sync-remote.git");
		const syncCheckout = join(dir, "cli-sync-checkout");
		const syncAgent = join(dir, "cli-sync-agent");
		const syncExporter = join(dir, "cli-sync-exporter.mjs");
		const mid = "11111111-1111-4111-8111-111111111111";
		const snap = join(syncAgent, "pi-session-kit/sync-outbox/machines", mid);
		execFileSync("git", ["init", "--quiet", "--bare", syncRemote], { env: gitEnv });
		execFileSync("git", ["init", "--quiet", "--initial-branch=pi-usage", syncSource], { env: gitEnv });
		execFileSync("git", ["-C", syncSource, "config", "user.name", "Cli"], { env: gitEnv });
		execFileSync("git", ["-C", syncSource, "config", "user.email", "cli@example.invalid"], { env: gitEnv });
		writeFileSync(join(syncSource, "README.md"), "ok\n");
		execFileSync("git", ["-C", syncSource, "add", "README.md"], { env: gitEnv });
		execFileSync("git", ["-C", syncSource, "commit", "--quiet", "-m", "Init"], { env: gitEnv });
		execFileSync("git", ["-C", syncSource, "push", "--quiet", syncRemote, "pi-usage"], { env: gitEnv });
		mkdirSync(snap, { recursive: true });
		writeFileSync(join(snap, "manifest.json"), JSON.stringify({ version: 3, machineId: mid, shards: [] }));
		writeFileSync(
			syncExporter,
			`if (process.argv[2] === 'export') console.log(JSON.stringify(${JSON.stringify({ machineId: mid, snapshotDir: snap })})); else console.log('{}');\n`,
		);
		process.env.PI_USAGE_SOURCE_DIR = syncSource;
		process.env.PI_USAGE_REMOTE = syncRemote;
		process.env.PI_USAGE_CHECKOUT = syncCheckout;
		process.env.PI_USAGE_AGENT_DIR = syncAgent;
		process.env.PI_USAGE_EXPORTER = syncExporter;
		process.argv = ["node", "pi-stats-export", "sync"];
		await main();
		expect(log).toHaveBeenCalledWith(expect.stringContaining(mid));
	});
});

describe("refusal latch self-clearing, status and reset", () => {
	function setup(name = "latch-home"): {
		home: string;
		state: string;
		agent: string;
		spawnCount: () => number;
		tick: (code: ExportRefusalCode | "", during?: () => void, syncEntrypoint?: string) => number;
	} {
		const home = join(dir, name);
		const state = scheduleStateDirectory(home);
		writeFileSync(join(state, "config.json"), JSON.stringify({ source: "/tmp/source" }), { mode: 0o600 });
		let calls = 0;
		const tick = (code: ExportRefusalCode | "", during?: () => void, syncEntrypoint?: string): number =>
			synchronizeSchedule({
				home,
				...(syncEntrypoint ? { syncEntrypoint } : {}),
				spawn: (() => {
					calls++;
					during?.();
					return { status: code ? 1 : 0, stderr: code ? refusedLine(code) : "" };
				}) as unknown as typeof import("node:child_process").spawnSync,
			});
		return { home, state, agent: join(home, ".pi/agent"), spawnCount: () => calls, tick };
	}

	/** Every kind of local file a `never-until-changed` refusal depends on, and how to repair it. */
	const dependencies: [string, (agent: string) => void][] = [
		[
			"a sync-outbox shard or manifest",
			(agent) => {
				const machine = join(syncOutboxDir(agent), "machines/m");
				mkdirSync(machine, { recursive: true });
				writeFileSync(join(machine, "manifest.json"), '{"repaired":true}');
			},
		],
		[
			"export-state.json",
			(agent) => {
				mkdirSync(syncStateDir(agent), { recursive: true });
				writeFileSync(join(syncStateDir(agent), "export-state.json"), '{"salt":"repaired"}');
			},
		],
		[
			"per-outbox bookkeeping in outboxes/",
			(agent) => {
				mkdirSync(join(syncStateDir(agent), "outboxes"), { recursive: true });
				writeFileSync(join(syncStateDir(agent), "outboxes/x.json"), '{"repaired":true}');
			},
		],
	];

	it("holds while the data is unchanged, and every refusal code clears when any file it depends on is repaired", () => {
		const codes = (Object.keys(EXPORT_REFUSAL_HINTS) as ExportRefusalCode[]).filter(
			(code) => refusalRetryPolicy(code) === "never-until-changed",
		);
		expect(codes).toHaveLength(Object.keys(EXPORT_REFUSAL_HINTS).length - 1);
		for (const code of codes) {
			for (const [index, [, repair]] of dependencies.entries()) {
				const { home, state, agent, spawnCount, tick } = setup(`latch-${code}-${index}`);
				expect(tick(code)).toBe(1);
				expect(JSON.parse(readFileSync(join(state, "last-run.json"), "utf8")).data).toMatch(/^[0-9a-f]{64}$/);
				expect(scheduleStatus(home)).toBe(`latched: ${code}`);
				// Unchanged data: skipped without spawning.
				expect(tick("")).toBe(1);
				expect(tick("")).toBe(1);
				expect(spawnCount()).toBe(1);
				expect(JSON.parse(readFileSync(join(state, "last-run.json"), "utf8"))).toMatchObject({ status: "skipped" });
				// Repairing the file changes the signature: the next tick retries and succeeds.
				repair(agent);
				expect(scheduleStatus(home)).toBe("not latched");
				expect(tick("")).toBe(0);
				expect(spawnCount()).toBe(2);
			}
		}
	});

	it("clears when export-state is rewritten in place and when a denied manifest regains read access", () => {
		const { home, agent, spawnCount, tick } = setup();
		const bookkeeping = join(syncStateDir(agent), "outboxes/x.json");
		mkdirSync(join(syncStateDir(agent), "outboxes"), { recursive: true });
		writeFileSync(bookkeeping, '{"bad":true}');
		expect(tick("export-state-invalid")).toBe(1);
		expect(scheduleStatus(home)).toBe("latched: export-state-invalid");
		writeFileSync(bookkeeping, '{"fixed":1}');
		expect(scheduleStatus(home)).toBe("not latched");
		expect(tick("")).toBe(0);

		// history-unreadable repaired by chmod alone: contents, size and mtime are unchanged.
		const manifest = join(syncOutboxDir(agent), "machines/m/manifest.json");
		mkdirSync(join(syncOutboxDir(agent), "machines/m"), { recursive: true });
		writeFileSync(manifest, "{}");
		chmodSync(manifest, 0o000);
		expect(tick("history-unreadable")).toBe(1);
		expect(scheduleStatus(home)).toBe("latched: history-unreadable");
		expect(tick("")).toBe(1);
		chmodSync(manifest, 0o600);
		expect(scheduleStatus(home)).toBe("not latched");
		expect(tick("")).toBe(0);
		expect(spawnCount()).toBe(4);
	});

	it("does not latch a refusal whose outbox changed while the sync ran", () => {
		const { home, state, agent, spawnCount, tick } = setup();
		const manifest = join(syncOutboxDir(agent), "machines/m/manifest.json");
		// The owner repairs the outbox from inside the run, before the refused sync returns.
		expect(
			tick("history-unreadable", () => {
				mkdirSync(join(syncOutboxDir(agent), "machines/m"), { recursive: true });
				writeFileSync(manifest, "{}");
			}),
		).toBe(1);
		const record = JSON.parse(readFileSync(join(state, "last-run.json"), "utf8"));
		expect(record).toMatchObject({ errorClass: "export-refused", refusal: "history-unreadable" });
		expect(record.data).toBeUndefined();
		expect(scheduleStatus(home)).toBe("not latched");
		expect(resetSchedule(home)).toBeUndefined();
		// The next tick re-evaluates (runs) instead of skipping, and now latches against the repaired data.
		expect(tick("history-unreadable")).toBe(1);
		expect(spawnCount()).toBe(2);
		expect(scheduleStatus(home)).toBe("latched: history-unreadable");
		expect(tick("")).toBe(1);
		expect(spawnCount()).toBe(2);
	});

	it("ignores the transient export lock but not directory permissions", () => {
		const { agent } = setup();
		const machine = join(syncOutboxDir(agent), "machines/m");
		mkdirSync(machine, { recursive: true });
		const base = outboxSignature(agent);
		mkdirSync(join(machine, ".export.lock"));
		expect(outboxSignature(agent)).toBe(base);
		rmSync(join(machine, ".export.lock"), { recursive: true });
		expect(outboxSignature(agent)).toBe(base);
		chmodSync(machine, 0o750);
		expect(outboxSignature(agent)).not.toBe(base);
	});

	it("reports the latch of the entrypoint the scheduled job used, whatever copy runs status", () => {
		const { home, tick } = setup();
		expect(tick("manifest-missing", undefined, join(dir, "installed/pi-stats-export.mjs"))).toBe(1);
		// Status takes no entrypoint: it reads the one recorded with the latch.
		expect(scheduleStatus(home)).toBe("latched: manifest-missing");
		// A tick with another entrypoint is a different job: the latch does not apply to it.
		expect(tick("", undefined, join(dir, "other/pi-stats-export.mjs"))).toBe(0);
		expect(scheduleStatus(home)).toBe("not latched");
	});

	it("never latches watermark-ahead", () => {
		const { home, spawnCount, tick } = setup();
		expect(tick("watermark-ahead")).toBe(1);
		expect(scheduleStatus(home)).toBe("not latched");
		expect(tick("")).toBe(0);
		expect(spawnCount()).toBe(2);
	});

	it("builds a total signature: vanished entries are absent and other stat or readdir failures are hashed", () => {
		const { agent } = setup();
		const outbox = syncOutboxDir(agent);
		mkdirSync(join(outbox, "machines/m"), { recursive: true });
		writeFileSync(join(outbox, "machines/m/manifest.json"), "{}");
		writeFileSync(join(outbox, "machines/m/scratch.tmp"), "");
		const base = outboxSignature(agent);
		expect(base).toMatch(/^[0-9a-f]{64}$/);
		expect(outboxSignature(agent)).toBe(base);

		const errno = (code: string) => Object.assign(new Error(code), { code });
		const failing =
			(path: string, code: string): ((p: string) => Stats) =>
			(p) => {
				if (p.endsWith(path)) throw errno(code);
				return lstatSync(p) as Stats;
			};
		// An entry that vanishes between readdir and lstat is skipped as absent: no throw, and unlike any other
		// failure it adds nothing to the hash.
		const vanished = outboxSignature(agent, failing("scratch.tmp", "ENOENT"));
		expect(vanished).toMatch(/^[0-9a-f]{64}$/);
		expect(vanished).not.toBe(base);
		expect(outboxSignature(agent, failing("scratch.tmp", "EACCES"))).not.toBe(vanished);
		// Any other stat failure never throws and changes the signature.
		const denied = outboxSignature(agent, failing("manifest.json", "EACCES"));
		expect(denied).toMatch(/^[0-9a-f]{64}$/);
		expect(denied).not.toBe(base);
		// A directory that cannot be searched contributes its error code instead of throwing.
		const machine = join(outbox, "machines/m");
		chmodSync(machine, 0o000);
		try {
			expect(outboxSignature(agent)).toMatch(/^[0-9a-f]{64}$/);
			expect(outboxSignature(agent)).not.toBe(base);
		} finally {
			chmodSync(machine, 0o755);
		}
		// A missing outbox, export state and bookkeeping hash to one stable value.
		const empty = outboxSignature(join(dir, "empty-agent"));
		expect(empty).toBe(outboxSignature(join(dir, "empty-agent")));
	});

	it("reset clears only a latch", () => {
		const { home, state, spawnCount, tick } = setup();
		expect(resetSchedule(home)).toBeUndefined();
		expect(tick("")).toBe(0);
		// A success record is not a latch and survives reset.
		expect(resetSchedule(home)).toBeUndefined();
		expect(JSON.parse(readFileSync(join(state, "last-run.json"), "utf8"))).toMatchObject({ status: "success" });

		expect(tick("harness-set-unknown")).toBe(1);
		expect(scheduleStatus(home)).toBe("latched: harness-set-unknown");
		expect(resetSchedule(home)).toBe("harness-set-unknown");
		expect(scheduleStatus(home)).toBe("not latched");
		expect(tick("")).toBe(0);
		expect(spawnCount()).toBe(3);
	});

	it("lets scheduler errors reach the caller instead of reporting `not latched`", () => {
		// No scheduler configuration, a corrupt one, and an unsafe state directory all fail every `schedule run` tick.
		expect(() => scheduleStatus(join(dir, "no-config-home"))).toThrow("Missing usage scheduler configuration");
		const { home, state } = setup("corrupt-home");
		writeFileSync(join(state, "config.json"), "{broken", { mode: 0o600 });
		expect(() => scheduleStatus(home)).toThrow();
		const unsafe = join(dir, "unsafe-home");
		mkdirSync(unsafe, { recursive: true });
		symlinkSync(dir, join(unsafe, ".local"));
		expect(() => scheduleStatus(unsafe)).toThrow("Unsafe usage scheduler state");
	});

	it("exposes `schedule status` and `schedule reset` through the CLI", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const { home, tick } = setup();
		process.env.HOME = home;
		expect(tick("history-over-budget")).toBe(1);
		process.argv = ["node", join(dir, "nonexistent-cli"), "schedule", "status"];
		await main(home);
		expect(log).toHaveBeenLastCalledWith("latched: history-over-budget");
		process.argv = ["node", "pi-stats-export", "schedule", "reset"];
		await main(home);
		expect(log).toHaveBeenLastCalledWith("latch cleared: history-over-budget");
		await main(home);
		expect(log).toHaveBeenLastCalledWith("no latch");
		process.argv = ["node", "pi-stats-export", "schedule", "status"];
		await main(home);
		expect(log).toHaveBeenLastCalledWith("not latched");
		process.argv = ["node", "pi-stats-export", "schedule", "reset", "extra"];
		await expect(main(home)).rejects.toThrow(/^usage: /);

		// A scheduler error makes `status` fail like `run`: the fixed failure line and exit status 1.
		vi.mocked(homedir).mockReturnValueOnce(home);
		writeFileSync(join(scheduleStateDirectory(home), "config.json"), "{broken", { mode: 0o600 });
		process.argv = ["node", "pi-stats-export", "schedule", "status"];
		process.exitCode = 0;
		await run();
		expect(process.exitCode).toBe(1);
		expect(error).toHaveBeenLastCalledWith(expect.stringContaining("pi-usage scheduler failed"));
	});
});

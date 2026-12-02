import { execFileSync, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main, run } from "../../src/stats/cli.ts";
import {
	classifySyncStderr,
	gitConfigEnv,
	installSchedule,
	outboxSignature,
	readScheduleConfiguration,
	resetSchedule,
	SCHEDULE_LABEL,
	scheduleExportArguments,
	scheduleStateDirectory,
	scheduleStatus,
	synchronizeSchedule,
	transportWarning,
	unitQuote,
	validateScheduleConfiguration,
} from "../../src/stats/schedule.ts";
import { EXPORT_REFUSAL_HINTS } from "../../src/stats/sync.ts";

let dir: string;
const origArgv = process.argv;
const origExitCode = process.exitCode;
const origEnv = { ...process.env };

beforeEach(({ onTestFinished }) => {
	dir = makeTestTempDir("stats-schedule-", onTestFinished);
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
		expect(
			classifySyncStderr(
				"noise\npi-usage-sync: Export refused (watermark-ahead): fixed; state retained [export-refused]\n",
			),
		).toEqual({ errorClass: "export-refused", refusal: "watermark-ahead" });
		expect(
			classifySyncStderr("pi-usage-sync: Sync locked; inspect owner before manual recovery [sync-locked]\n"),
		).toEqual({ errorClass: "sync-locked", refusal: "" });
		expect(
			classifySyncStderr("pi-usage-sync: git add failed (128); state retained; details [git-index-locked]\n"),
		).toEqual({ errorClass: "git-index-locked", refusal: "" });
		expect(classifySyncStderr("pi-usage-sync: something else\n")).toEqual({ errorClass: "", refusal: "" });
		expect(classifySyncStderr(undefined)).toEqual({ errorClass: "", refusal: "" });
	});
});

describe("installSchedule and transportWarning", () => {
	it("installs macOS LaunchAgent plist, preserves roots/harnesses, and never boots out loaded jobs", () => {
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
		expect(calls.map((c) => c[1][0])).toEqual(["print", "print", "bootstrap"]);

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
		expect(readFileSync(join(home, "Library/LaunchAgents/io.github.nredd.custom-sync.plist"), "utf8")).toContain(
			"<string>io.github.nredd.custom-sync</string>",
		);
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
		expect(calls.map((c) => c[1][1])).toEqual(["show-environment", "daemon-reload", "enable"]);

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
		// Default run/uid/environment seam (invalid negative uid fails launchctl print safely).
		expect(installSchedule({ home, platform: "darwin", source: "/tmp/source", uid: -999_999 })).toBe(false);
		expect(() => installSchedule({ home: "relative", source: "/tmp/source" })).toThrow("Invalid usage scheduler paths");

		// Corrupt config.json and directory at config.json surface errors.
		const badCfgHome = join(dir, "bad-cfg-home");
		const badState = scheduleStateDirectory(badCfgHome);
		writeFileSync(join(badState, "config.json"), "{broken", { mode: 0o600 });
		expect(() => readScheduleConfiguration(badState)).toThrow();
		mkdirSync(join(badState, "dir-target"));
		expect(() =>
			installSchedule({
				home: badCfgHome,
				platform: "win32",
				source: "/tmp/source",
				runner: "/usr/bin/true",
			}),
		).toThrow();
		const dirCfgHome = join(dir, "dir-cfg-home");
		const dirCfgState = scheduleStateDirectory(dirCfgHome);
		mkdirSync(join(dirCfgState, "config.json"), { mode: 0o700 });
		expect(() => readScheduleConfiguration(dirCfgState)).toThrow("Unsafe usage scheduler state");

		// writeAtomic throws non-ENOENT when destination is a directory (plist path).
		const plistDirHome = join(dir, "plist-dir-home");
		mkdirSync(join(plistDirHome, `Library/LaunchAgents/${SCHEDULE_LABEL}.plist`), { recursive: true });
		expect(() => installSchedule({ home: plistDirHome, platform: "darwin", source: "/tmp/source" })).toThrow();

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
					spawn: fakeSpawn(1, `pi-usage-sync: Export refused (${code}): fixed; state retained [export-refused]\n`),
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
				spawn: countingSpawn(
					1,
					"pi-usage-sync: Export refused (harness-set-narrowed): fixed; state retained [export-refused]\n",
				),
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
				spawn: countingSpawn(
					1,
					"pi-usage-sync: Export refused (watermark-ahead): fixed; state retained [export-refused]\n",
				),
			}),
		).toBe(1);
		expect(spawnCalls).toBe(3);
		expect(synchronizeSchedule({ home, spawn: countingSpawn(0, "") })).toBe(0);
		expect(spawnCalls).toBe(4);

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
			"pi-usage scheduler failed; inspect installation and retry pi-usage-sync manually.",
		);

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
		process.argv = ["node", "pi-stats-export", "schedule", "install", "--harness", "pi"];
		process.exitCode = 0;
		await main(cliHome, () => true);
		expect(error).toHaveBeenCalledWith(expect.stringContaining("example.com"));

		// Second install reads source from config.json when env vars are unset.
		delete process.env.CHEZMOI_SOURCE_DIR;
		process.argv = ["node", "pi-stats-export", "schedule", "install"];
		await main(cliHome, () => true);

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
		process.argv = ["node", "pi-stats-export", "schedule", "install"];
		await main(cliHome, () => true);
		expect(JSON.parse(readFileSync(join(cliHome, ".local/state/pi-usage-sync/config.json"), "utf8")).source).toBe(
			cliSource,
		);

		delete process.env.PI_USAGE_SOURCE_DIR;
		delete process.env.CHEZMOI_SOURCE_DIR;
		process.argv = ["node", "pi-stats-export", "schedule", "install"];
		await expect(main(join(dir, "fresh-no-source"), () => false)).rejects.toThrow("Invalid usage scheduler paths");

		const dummyEntry = join(dir, "dummy-entry.mjs");
		writeFileSync(dummyEntry, "process.exitCode = 0;\n");
		process.argv = ["node", dummyEntry, "schedule", "run"];
		process.exitCode = 0;
		await main(cliHome);
		expect(process.exitCode).toBe(0);

		// schedule install with unavailable scheduler prints warning.
		process.argv = ["node", "pi-stats-export", "schedule", "install"];
		await main(cliHome, () => false);
		expect(error).toHaveBeenCalledWith("WARNING: pi-usage scheduler unavailable; run pi-usage-sync manually.");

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
	const refusedLine = (code: string): string =>
		`pi-usage-sync: Export refused (${code}): fixed; state retained [export-refused]\n`;

	function setup(): {
		home: string;
		state: string;
		outbox: string;
		spawnCount: () => number;
		tick: (code: string) => number;
	} {
		const home = join(dir, "latch-home");
		const state = scheduleStateDirectory(home);
		writeFileSync(join(state, "config.json"), JSON.stringify({ source: "/tmp/source" }), { mode: 0o600 });
		let calls = 0;
		const tick = (code: string): number =>
			synchronizeSchedule({
				home,
				spawn: (() => {
					calls++;
					return { status: code ? 1 : 0, stderr: code ? refusedLine(code) : "" };
				}) as unknown as typeof import("node:child_process").spawnSync,
			});
		return { home, state, outbox: join(home, ".pi/agent/pi-session-kit/sync-outbox"), spawnCount: () => calls, tick };
	}

	it("holds while the outbox is unchanged and clears exactly when its data changes", () => {
		const { home, state, outbox, spawnCount, tick } = setup();
		expect(scheduleStatus({ home })).toBe("not latched");
		expect(tick("history-unreadable")).toBe(1);
		expect(JSON.parse(readFileSync(join(state, "last-run.json"), "utf8")).data).toMatch(/^[0-9a-f]{64}$/);
		expect(scheduleStatus({ home })).toBe("latched: history-unreadable");
		// Unchanged data: skipped without spawning, status unchanged.
		expect(tick("")).toBe(1);
		expect(tick("")).toBe(1);
		expect(spawnCount()).toBe(1);
		expect(JSON.parse(readFileSync(join(state, "last-run.json"), "utf8"))).toMatchObject({ status: "skipped" });

		// Repairing the outbox (a new file) changes the signature: the next tick retries and succeeds.
		mkdirSync(join(outbox, "machines/m"), { recursive: true });
		writeFileSync(join(outbox, "machines/m/manifest.json"), "{}");
		expect(scheduleStatus({ home })).toBe("not latched");
		expect(tick("")).toBe(0);
		expect(spawnCount()).toBe(2);
		expect(scheduleStatus({ home })).toBe("not latched");

		// A refusal latches against the new baseline; editing a file in place (size change) clears it again.
		expect(tick("manifest-missing")).toBe(1);
		expect(tick("")).toBe(1);
		expect(spawnCount()).toBe(3);
		writeFileSync(join(outbox, "machines/m/manifest.json"), '{"repaired":true}');
		expect(tick("")).toBe(0);
		expect(spawnCount()).toBe(4);
	});

	it("never latches watermark-ahead and fingerprints an unreadable outbox", () => {
		const { home, outbox, spawnCount, tick } = setup();
		expect(tick("watermark-ahead")).toBe(1);
		expect(scheduleStatus({ home })).toBe("not latched");
		expect(tick("")).toBe(0);
		expect(spawnCount()).toBe(2);

		// An outbox that is not a directory still has a stable signature (readdir error), distinct from a missing one.
		const missing = outboxSignature(home);
		mkdirSync(join(home, ".pi/agent/pi-session-kit"), { recursive: true });
		writeFileSync(outbox, "not a directory");
		expect(outboxSignature(home)).toMatch(/^[0-9a-f]{64}$/);
		expect(outboxSignature(home)).not.toBe(missing);
		expect(outboxSignature(home)).toBe(outboxSignature(home));
	});

	it("reset clears only a latch, and status reports not latched for missing or unsafe state", () => {
		const { home, state, spawnCount, tick } = setup();
		expect(resetSchedule(home)).toBe("");
		expect(tick("")).toBe(0);
		// A success record is not a latch and survives reset.
		expect(resetSchedule(home)).toBe("");
		expect(JSON.parse(readFileSync(join(state, "last-run.json"), "utf8"))).toMatchObject({ status: "success" });

		expect(tick("harness-set-unknown")).toBe(1);
		expect(scheduleStatus({ home })).toBe("latched: harness-set-unknown");
		expect(resetSchedule(home)).toBe("harness-set-unknown");
		expect(scheduleStatus({ home })).toBe("not latched");
		expect(tick("")).toBe(0);
		expect(spawnCount()).toBe(3);

		// No scheduler configuration, or an unsafe state directory, is simply not latched.
		expect(scheduleStatus({ home: join(dir, "no-config-home") })).toBe("not latched");
		const unsafe = join(dir, "unsafe-home");
		mkdirSync(unsafe, { recursive: true });
		symlinkSync(dir, join(unsafe, ".local"));
		expect(scheduleStatus({ home: unsafe })).toBe("not latched");
	});

	it("exposes `schedule status` and `schedule reset` through the CLI", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const { home, tick } = setup();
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
	});
});

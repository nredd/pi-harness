import { execFileSync } from "node:child_process";
import { globSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MonitorManager } from "../../src/monitor/manager.ts";
import { type MonitorProcess, type SpawnOptions, signalGroup, spawnMonitor } from "../../src/monitor/process.ts";
import type { MonitorMessage } from "../../src/monitor/types.ts";
import { running, tempDir, waitFor } from "../fixtures/monitor/helpers.ts";

// Real processes under the runtime running this suite (Node and Bun both run it), plus a fixture
// owner process launched under each runtime explicitly.

const pidfileFault = vi.hoisted(() => ({ fail: false }));
vi.mock("../../src/monitor/pidfiles.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/monitor/pidfiles.ts")>();
	return {
		...actual,
		writePidfile: (...args: Parameters<typeof actual.writePidfile>) => {
			if (pidfileFault.fail) throw new Error("injected write failure");
			return actual.writePidfile(...args);
		},
	};
});

const noop = () => {};
let tmp: ReturnType<typeof tempDir>;
let sent: MonitorMessage[];
let managers: MonitorManager[];
let leaders: number[];

beforeEach(() => {
	tmp = tempDir();
	sent = [];
	managers = [];
	leaders = [];
});
afterEach(async () => {
	pidfileFault.fail = false;
	for (const manager of managers) await manager.dispose();
	// Bound any leak from a failing assertion; a passing run already reaped these.
	for (const pid of leaders) if (await running(pid)) signalGroup(pid, "SIGKILL");
	tmp.cleanup();
});

/** A real-spawning manager that also captures every started leader for the leak check. */
function manager(): MonitorManager {
	const instance = new MonitorManager({
		sessionId: "direct-spawn",
		root: join(tmp.dir, "root"),
		killGraceMs: 300,
		send: (message) => sent.push(message),
		spawnMonitor: (argv, options) =>
			spawnMonitor(argv, {
				...options,
				onSpawn: (proc) => {
					leaders.push(proc.pid);
					options.onSpawn?.(proc);
				},
			}),
	});
	managers.push(instance);
	return instance;
}

function opts(extra: Partial<SpawnOptions> = {}): SpawnOptions {
	return { cwd: tmp.dir, onStdout: noop, onStderr: noop, ...extra };
}

function rootEntries(): string[] {
	try {
		return readdirSync(join(tmp.dir, "root"));
	} catch {
		return [];
	}
}

it("rejects a missing executable with ENOENT and never reports or records an owner", async () => {
	const onSpawn = vi.fn();
	await expect(spawnMonitor([join(tmp.dir, "missing")], opts({ onSpawn }))).rejects.toMatchObject({ code: "ENOENT" });
	expect(onSpawn).not.toHaveBeenCalled();
	const mgr = manager();
	await expect(mgr.start({ argv: [join(tmp.dir, "missing")], name: "missing" }, tmp.dir)).rejects.toThrow(
		/^cannot start ".*missing": .*ENOENT/,
	);
	expect(leaders).toEqual([]);
	expect(mgr.list()).toEqual([]);
	expect(rootEntries()).toEqual([]);
});

it("reports the exec'd target, not the runtime, to onSpawn in the caller's synchronous turn", async () => {
	let comm = "";
	let proc: MonitorProcess | undefined;
	const starting = spawnMonitor(
		["/bin/sleep", "5"],
		opts({
			onSpawn: (started) => {
				proc = started;
				leaders.push(started.pid);
				comm = execFileSync("/bin/ps", ["-o", "comm=", "-p", String(started.pid)], { encoding: "utf8" }).trim();
			},
		}),
	);
	expect(proc).toBeDefined();
	expect(comm).toMatch(/(^|\/)sleep$/);
	const started = await starting;
	expect(started).toBe(proc);
	started.killNow();
	expect(await started.exited).toEqual({ exitCode: null, signal: "SIGKILL" });
});

it("reports a real exit 125 as the target's exit, not a start failure", async () => {
	const mgr = manager();
	const info = await mgr.start({ argv: ["/bin/sh", "-c", "exit 125"], name: "code" }, tmp.dir);
	await mgr.find(info.id)?.done;
	expect(mgr.info(info.id)).toMatchObject({ status: "exited", exitCode: 125, signal: null });
	expect(sent.at(-1)?.text).toContain("exited with code 125");
	expect(globSync("*/*.json", { cwd: join(tmp.dir, "root") })).toEqual([]);
});

it("keeps the default SIGPIPE disposition the runtime gives direct children", async () => {
	const proc = await spawnMonitor(["/bin/sh", "-c", "kill -PIPE $$; exit 42"], opts());
	expect(await proc.exited).toEqual({ exitCode: null, signal: "SIGPIPE" });
});

it("kills a real leader when disposal starts in the same turn as its start", async () => {
	const mgr = manager();
	const starting = mgr.start({ argv: ["/bin/sleep", "30"], name: "raced" }, tmp.dir);
	const disposal = mgr.dispose();
	await expect(starting).rejects.toThrow("this session is shutting down");
	await disposal;
	expect(leaders).toHaveLength(1);
	expect(await running(leaders[0] as number)).toBe(false);
	expect(mgr.list()).toEqual([]);
	expect(rootEntries()).toEqual([]);
	expect(sent).toEqual([]);
});

it("kills a real started leader whose pidfile cannot be written and says it started", async () => {
	const mgr = manager();
	pidfileFault.fail = true;
	const failure = mgr.start({ argv: ["/bin/sleep", "30"], name: "unrecorded" }, tmp.dir);
	await expect(failure).rejects.toThrow(/^started pid \d+ but cannot record monitor pidfile, so killed it/);
	expect(leaders).toHaveLength(1);
	expect(await running(leaders[0] as number)).toBe(false);
	expect(mgr.list()).toEqual([]);
	expect(rootEntries()).toEqual([]);
});

// Node strips types only; `tsx` handles the parameter properties the monitor sources use.
it.each([
	["node", ["--import", import.meta.resolve("tsx")]],
	["bun", []],
])("kills the real group when a %s owner exits before the start can resume", async (runtime, flags) => {
	const fixture = fileURLToPath(new URL("../fixtures/monitor/immediate-owner-exit.ts", import.meta.url));
	execFileSync(runtime, [...flags, fixture], { cwd: tmp.dir, timeout: 10_000 });
	const pid = Number(readFileSync(join(tmp.dir, "leader"), "utf8"));
	const descendant = Number(readFileSync(join(tmp.dir, "descendant"), "utf8"));
	expect(pid).toBeGreaterThan(1);
	expect(descendant).toBeGreaterThan(1);
	leaders.push(pid);
	// The whole group goes, not just the leader: a same-group descendant must die too.
	await waitFor(async () => !(await running(pid)) && !(await running(descendant)), 2_000);
	// The owner died with the record on disk: recovery, not this process, removes it later.
	expect(globSync("*/m1.json", { cwd: tmp.dir })).toHaveLength(1);
});

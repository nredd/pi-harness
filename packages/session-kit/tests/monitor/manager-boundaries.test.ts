import { globSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COALESCE_MS, MonitorManager } from "../../src/monitor/manager.ts";
import { rootDir, sweepOrphans } from "../../src/monitor/pidfiles.ts";
import type { MonitorProcess, SpawnOptions } from "../../src/monitor/process.ts";
import type { MonitorMessage } from "../../src/monitor/types.ts";
import { tempDir } from "../fixtures/monitor/helpers.ts";
import { ControlledProcess, ControlledProcesses } from "../fixtures/session.ts";

const matcherFault = vi.hoisted(() => ({ fail: false }));
vi.mock("../../src/monitor/matcher.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/monitor/matcher.ts")>();
	return {
		...actual,
		BoundedMatcher: class extends actual.BoundedMatcher {
			constructor(source: string) {
				if (matcherFault.fail) throw new Error("worker unavailable");
				super(source);
			}
		},
	};
});

let tmp: ReturnType<typeof tempDir>;
let clock: FakeClock;
let processes: ControlledProcesses;
let managers: MonitorManager[];
let sent: MonitorMessage[];
beforeEach(() => {
	tmp = tempDir();
	clock = new FakeClock();
	processes = new ControlledProcesses(clock);
	managers = [];
	sent = [];
});
afterEach(async () => {
	matcherFault.fail = false;
	for (const manager of managers) await manager.dispose();
	vi.restoreAllMocks();
	tmp.cleanup();
});

/** Keep the production manager lifecycle and filesystem, controlling only child capabilities and time. */
function manager(overrides: Partial<ConstructorParameters<typeof MonitorManager>[0]> = {}): MonitorManager {
	const instance = new MonitorManager({
		sessionId: "boundaries",
		root: tmp.dir,
		clock,
		spawnMonitor: processes.spawn,
		send: (message) => sent.push(message),
		...overrides,
	});
	managers.push(instance);
	return instance;
}

/** Durable recovery location for this test's session and generated monitor ID. */
function pidfiles(id = "m1", root = tmp.dir): string[] {
	return globSync(`*/${id}.json`, { cwd: root }).map((file) => join(root, file));
}

describe("monitor manager spawn failure outcomes", () => {
	it("retains early stdout/stderr and flushes final fragments before reporting exit", async () => {
		let child: ControlledProcess | undefined;
		const mgr = manager({
			spawnMonitor: async (_argv, options) => {
				child = new ControlledProcess(900_001, clock.now(), options);
				await options.onStdout(Buffer.from("early stdout\nlast stdout"));
				await options.onStderr(Buffer.from("early stderr\nlast stderr"));
				return child;
			},
		});
		const info = await mgr.start({ argv: ["fixture"], name: "early" }, tmp.dir);
		expect(mgr.read(info.id)?.lines.map((line) => line.text)).toEqual(["early stdout", "early stderr"]);
		child?.exit(4);
		await mgr.find(info.id)?.done;
		expect(mgr.read(info.id)?.lines.map((line) => line.text)).toEqual([
			"early stdout",
			"early stderr",
			"last stdout",
			"last stderr",
		]);
		expect(mgr.info(info.id)).toMatchObject({ status: "exited", exitCode: 4, lines: 4, endedAt: clock.now() });
		expect(sent).toHaveLength(1);
		expect(sent[0]?.text).toContain("exited with code 4");
		expect(pidfiles()).toEqual([]);
		expect(clock.pending).toBe(0);
	});

	it("kills a child whose pending spawn resolves after disposal without registering it", async () => {
		const entered = deferred<void>();
		const gate = deferred<MonitorProcess>();
		let options: SpawnOptions | undefined;
		const mgr = manager({
			spawnMonitor: async (_argv, value) => {
				options = value;
				entered.resolve();
				return gate.promise;
			},
		});
		const starting = mgr.start({ argv: ["fixture"], name: "pending" }, tmp.dir);
		const rejected = expect(starting).rejects.toThrow("this session is shutting down");
		await entered.promise;
		const disposal = mgr.dispose();
		if (!options) throw new Error("spawn did not provide callbacks");
		const child = new ControlledProcess(900_002, clock.now(), options);
		gate.resolve(child);
		await Promise.all([rejected, disposal]);
		expect(child.kills).toBe(1);
		expect(child.alive).toBe(false);
		expect(mgr.list()).toEqual([]);
		expect(pidfiles()).toEqual([]);
		expect(clock.pending).toBe(0);
		expect(sent).toEqual([]);
	});

	it("rejects registration if disposal starts after ownership is recorded but before spawn returns", async () => {
		const release = deferred<void>();
		const mgr = manager({
			spawnMonitor: async (_argv, options) => {
				const child = new ControlledProcess(900_002, clock.now(), options);
				options.onSpawn?.(child);
				await release.promise;
				return child;
			},
		});
		const starting = mgr.start({ argv: ["fixture"], name: "recorded" }, tmp.dir);
		const registeredTimer = vi.spyOn(clock, "setTimeout");
		try {
			expect(pidfiles()).toHaveLength(1);
		} finally {
			void mgr.dispose();
			release.resolve();
		}
		await expect(starting).rejects.toThrow("this session is shutting down");
		await mgr.dispose();
		expect(registeredTimer).not.toHaveBeenCalled();
		expect(pidfiles()).toEqual([]);
		expect(mgr.list()).toEqual([]);
		expect(sent).toEqual([]);
	});

	it("joins the owned leader when timer registration reenters disposal", async () => {
		const mgr = manager({ sessionId: "a".repeat(220) });
		let disposed = false;
		const register = clock.setTimeout.bind(clock);
		vi.spyOn(clock, "setTimeout").mockImplementationOnce((cb, ms) => {
			vi.spyOn(processes.last, "killNow").mockImplementation(() => {});
			void mgr.dispose().then(() => {
				disposed = true;
			});
			return register(cb, ms);
		});
		const start = mgr.start({ argv: ["fixture"], name: "held" }, tmp.dir);
		const outcome = Promise.allSettled([start]);
		await new Promise<void>((resolve) => setImmediate(resolve));
		try {
			expect(processes.last.alive).toBe(true);
			expect(disposed).toBe(false);
			expect(pidfiles()).toHaveLength(1);
		} finally {
			processes.last.exit(null, "SIGKILL");
		}
		expect((await outcome)[0]?.status).toBe("rejected");
		await mgr.dispose();
		expect(clock.pending).toBe(0);
		expect(readdirSync(tmp.dir)).toEqual([]);
	});

	it("kills an unrecordable child, releases its name, and recovers with a valid root", async () => {
		const blocked = join(tmp.dir, "blocked");
		writeFileSync(blocked, "not a directory");
		const mgr = manager({ root: blocked });
		await expect(mgr.start({ argv: ["fixture"], name: "retry" }, tmp.dir)).rejects.toThrow(
			"cannot record monitor pidfile",
		);
		expect(processes.last.kills).toBe(1);
		expect(processes.last.alive).toBe(false);
		expect(mgr.list()).toEqual([]);
		expect(readFileSync(blocked, "utf8")).toBe("not a directory");
		expect(clock.pending).toBe(0);
		// A second attempt reaches the same filesystem failure, not a leaked name reservation.
		await expect(mgr.start({ argv: ["fixture"], name: "retry" }, tmp.dir)).rejects.toThrow(
			"cannot record monitor pidfile",
		);
		const recovered = manager();
		const info = await recovered.start({ argv: ["fixture"], name: "retry" }, tmp.dir);
		expect(recovered.info(info.id)?.status).toBe("running");
	});

	it("kills the child and removes recovery when matcher construction fails, then permits retry", async () => {
		const mgr = manager();
		matcherFault.fail = true;
		await expect(mgr.start({ argv: ["fixture"], name: "retry", match: "ERROR" }, tmp.dir)).rejects.toThrow(
			"cannot start match worker: worker unavailable",
		);
		expect(processes.last.kills).toBe(1);
		expect(processes.last.alive).toBe(false);
		expect(mgr.list()).toEqual([]);
		expect(pidfiles()).toEqual([]);
		expect(clock.pending).toBe(0);
		expect(sent).toEqual([]);
		matcherFault.fail = false;
		const info = await mgr.start({ argv: ["fixture"], name: "retry", match: "ERROR" }, tmp.dir);
		await processes.last.stdout("ERROR recovered\n");
		processes.last.exit(0);
		await mgr.find(info.id)?.done;
		expect(mgr.info(info.id)).toMatchObject({ matches: 1, status: "exited" });
		expect(sent[0]?.details.matched).toEqual([1]);
	});

	it("exit backstop kills only running children and disposal unregisters it", async () => {
		const once = vi.spyOn(process, "once");
		const mgr = manager();
		const backstop = once.mock.calls.find(([event]) => event === "exit")?.[1];
		if (!backstop) throw new Error("manager did not register an exit backstop");
		const finished = await mgr.start({ argv: ["fixture"], name: "finished" }, tmp.dir);
		const finishedChild = processes.last;
		finishedChild.exit(0);
		await mgr.find(finished.id)?.done;
		const running = await mgr.start({ argv: ["fixture"], name: "running" }, tmp.dir);
		const runningChild = processes.last;
		// Invoke only this manager's registered callback, never emit a global process exit.
		backstop(0);
		await mgr.find(running.id)?.done;
		expect(finishedChild.kills).toBe(0);
		expect(runningChild.kills).toBe(1);
		expect(mgr.info(running.id)).toMatchObject({ status: "exited", signal: "SIGKILL" });
		await mgr.dispose();
		expect(process.listeners("exit")).not.toContain(backstop);
		expect(pidfiles(running.id)).toEqual([]);
		expect(clock.pending).toBe(0);
	});
});

describe("monitor manager lookups and stop races", () => {
	it("returns the same disposal promise when terminate reenters without terminating twice", async () => {
		const mgr = manager();
		await mgr.start({ argv: ["fixture"], name: "reentrant" }, tmp.dir);
		const child = processes.last;
		let nested: Promise<void> | undefined;
		const terminate = vi.spyOn(child, "terminate").mockImplementationOnce(() => {
			nested = mgr.dispose();
			child.exit(null, "SIGTERM");
		});
		const first = mgr.dispose();
		await first;
		expect(nested).toBe(first);
		expect(terminate).toHaveBeenCalledTimes(1);
	});

	it("waits for the same owned process on concurrent disposal calls", async () => {
		let child: ControlledProcess | undefined;
		const mgr = manager({
			spawnMonitor: async (_argv, options) => {
				child = new ControlledProcess(900_003, clock.now(), options);
				child.terminate = () => {};
				return child;
			},
		});
		await mgr.start({ argv: ["fixture"], name: "held" }, tmp.dir);
		const first = mgr.dispose();
		let secondFinished = false;
		const second = mgr.dispose().then(() => {
			secondFinished = true;
		});
		await Promise.resolve();
		const finishedEarly = secondFinished;
		child?.exit(null, "SIGTERM");
		await Promise.all([first, second]);
		expect(finishedEarly).toBe(false);
		expect(mgr.list()).toEqual([]);
		expect(sent).toEqual([]);
	});

	it("records under the default per-user root when none is injected", async () => {
		vi.stubEnv("TMPDIR", tmp.dir);
		try {
			const mgr = manager({ root: undefined });
			await mgr.start({ argv: ["fixture"], name: "default-root" }, tmp.dir);
			expect(pidfiles("m1", rootDir())).toHaveLength(1);
			await mgr.dispose();
			expect(pidfiles("m1", rootDir())).toEqual([]);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("preserves recovery for overlapping managers of the same session", async () => {
		const first = manager();
		const second = manager();
		const [a, b] = await Promise.all([
			first.start({ argv: ["fixture"], name: "first" }, tmp.dir),
			second.start({ argv: ["fixture"], name: "second" }, tmp.dir),
		]);
		expect([a.id, b.id]).toEqual(["m1", "m1"]);
		const records = pidfiles();
		expect(records).toHaveLength(2);
		expect((await sweepOrphans(tmp.dir, "me")).skippedLive.sort()).toEqual(records.sort());
		await first.dispose();
		const remaining = pidfiles();
		expect(remaining).toHaveLength(1);
		expect(JSON.parse(readFileSync(remaining[0] as string, "utf8"))).toMatchObject({ childPid: b.pid });
		await second.dispose();
		expect(readdirSync(tmp.dir)).toEqual([]);
	});

	it("disposes one owner without stopping or delivering the other owner's monitor", async () => {
		const firstMessages: MonitorMessage[] = [];
		const secondMessages: MonitorMessage[] = [];
		const first = manager({ sessionId: "owner-one", send: (message) => firstMessages.push(message) });
		const second = manager({ sessionId: "owner-two", send: (message) => secondMessages.push(message) });
		await first.start({ argv: ["fixture"], name: "check" }, tmp.dir);
		const firstChild = processes.last;
		await second.start({ argv: ["fixture"], name: "check" }, tmp.dir);
		const secondChild = processes.last;
		await first.dispose();
		expect(firstChild.alive).toBe(false);
		expect(secondChild.alive).toBe(true);
		expect(firstMessages).toEqual([]);
		expect(secondMessages).toEqual([]);
		secondChild.exit(0);
		await second.find("check")?.done;
		expect(secondMessages).toHaveLength(1);
		expect(secondMessages[0]?.details.status).toBe("exited");
	});

	it("answers info by id or name and nothing for an unknown monitor", async () => {
		const mgr = manager();
		await mgr.start({ argv: ["fixture"], name: "known" }, tmp.dir);
		expect(mgr.info("known")).toMatchObject({ id: "m1", status: "running" });
		expect(mgr.info("m9")).toBeUndefined();
	});

	it("terminates once for concurrent stops and returns a finished monitor without signaling it", async () => {
		const mgr = manager();
		await mgr.start({ argv: ["fixture"], name: "w" }, tmp.dir);
		const child = processes.last;
		const [first, second] = await Promise.all([mgr.stop("w"), mgr.stop("m1")]);
		expect(child.terminations).toHaveLength(1);
		expect(first).toMatchObject({ status: "stopped" });
		expect(second).toMatchObject({ status: "stopped" });
		expect(await mgr.stop("w")).toMatchObject({ status: "stopped" });
		expect(child.terminations).toHaveLength(1);
		expect(sent).toEqual([]);
	});

	it("drops a matched batch whose coalescing window closes during shutdown", async () => {
		const mgr = manager();
		await mgr.start({ argv: ["fixture"], name: "w", match: "ERROR" }, tmp.dir);
		void processes.last.stdout("ERROR one\n");
		const disposing = mgr.dispose();
		clock.advance(COALESCE_MS);
		await disposing;
		expect(sent).toEqual([]);
		expect(clock.pending).toBe(0);
	});
});

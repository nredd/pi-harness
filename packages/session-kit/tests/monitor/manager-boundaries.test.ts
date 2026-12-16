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
const pidfileFault = vi.hoisted(() => ({ fail: false }));
vi.mock("../../src/monitor/pidfiles.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/monitor/pidfiles.ts")>();
	return {
		...actual,
		writePidfile: (...args: Parameters<typeof actual.writePidfile>) => {
			if (pidfileFault.fail) throw new Error("disk full");
			return actual.writePidfile(...args);
		},
	};
});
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
	pidfileFault.fail = false;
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

describe("monitor manager stop", () => {
	it("does not wake on buffered output while a stopped process is still exiting", async () => {
		const mgr = manager();
		await mgr.start({ argv: ["fixture"], name: "check", wake: true }, tmp.dir);
		const child = processes.last;
		vi.spyOn(child, "terminate").mockImplementation(() => {});
		await child.stdout("ready\n");
		const stopping = mgr.stopAll();
		try {
			clock.advance(COALESCE_MS);
			expect(sent).toEqual([]);
		} finally {
			child.exit(null, "SIGTERM");
			await stopping;
		}
		expect(mgr.read("check")?.lines.map((line) => line.text)).toEqual(["ready"]);
	});

	it("cancels and awaits an in-flight start when stopAll runs before spawn resolves", async () => {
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
		const starting = mgr.start({ argv: ["fixture"], name: "inflight" }, tmp.dir);
		const rejected = expect(starting).rejects.toThrow("monitor start was stopped");
		await entered.promise;
		let stoppedAll = false;
		const stopping = mgr.stopAll().then((stopped) => {
			stoppedAll = true;
			return stopped;
		});
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(stoppedAll).toBe(false);
		if (!options) throw new Error("spawn did not provide callbacks");
		const child = new ControlledProcess(900_099, clock.now(), options);
		try {
			options.onSpawn?.(child);
			expect(child.kills).toBe(1);
			expect(child.alive).toBe(false);
			expect(pidfiles()).toEqual([]);
		} finally {
			gate.resolve(child);
		}
		const [stopped] = await Promise.all([stopping, rejected]);
		expect(stopped).toEqual([]);
		expect(mgr.list()).toEqual([]);
		expect(pidfiles()).toEqual([]);
	});

	it("cancels an in-flight start if stopAll runs after spawn finishes or during setup", async () => {
		const gate = deferred<MonitorProcess>();
		let options: SpawnOptions | undefined;
		const mgr = manager({
			spawnMonitor: async (_argv, value) => {
				options = value;
				return gate.promise;
			},
		});
		const starting = mgr.start({ argv: ["fixture"], name: "after-spawn" }, tmp.dir);
		const rejected = expect(starting).rejects.toThrow("monitor start was stopped");
		await new Promise<void>((resolve) => setImmediate(resolve));
		if (!options) throw new Error("spawn did not provide callbacks");
		const child = new ControlledProcess(900_100, clock.now(), options);
		options.onSpawn?.(child);
		const stopping = mgr.stopAll();
		gate.resolve(child);
		await Promise.all([stopping, rejected]);
		expect(child.alive).toBe(false);
		expect(mgr.list()).toEqual([]);

		// stopAll invoked synchronously during setup (BoundedMatcher construction) prevents registration.
		let secondMgr!: MonitorManager;
		secondMgr = manager({
			clock: {
				now: () => clock.now(),
				setInterval: (fn, ms) => clock.setInterval(fn, ms),
				setTimeout: (fn, ms) => {
					void secondMgr.stopAll();
					return clock.setTimeout(fn, ms);
				},
			},
		});
		await expect(secondMgr.start({ argv: ["fixture"], name: "setup-stop" }, tmp.dir)).rejects.toThrow(
			"monitor start was stopped",
		);
		expect(processes.last.alive).toBe(false);
		expect(secondMgr.list()).toEqual([]);
	});
});

describe("monitor manager spawn failure outcomes", () => {
	it("retains early stdout/stderr and flushes final fragments before reporting exit", async () => {
		let child: ControlledProcess | undefined;
		const mgr = manager({
			spawnMonitor: async (_argv, options) => {
				child = new ControlledProcess(900_001, clock.now(), options);
				options.onSpawn?.(child);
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

	it("waits for a pending spawn that reports after disposal and kills it without registering or recording", async () => {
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
		let disposed = false;
		const disposal = mgr.dispose().then(() => {
			disposed = true;
		});
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(disposed).toBe(false);
		if (!options) throw new Error("spawn did not provide callbacks");
		const child = new ControlledProcess(900_002, clock.now(), options);
		try {
			options.onSpawn?.(child);
			// Killed when reported, not only once the spawner returns it.
			expect(child.kills).toBe(1);
			expect(child.alive).toBe(false);
			expect(pidfiles()).toEqual([]);
		} finally {
			// A failed assertion must not also leave teardown waiting on the closed gate.
			gate.resolve(child);
		}
		await Promise.all([rejected, disposal]);
		expect(child.alive).toBe(false);
		expect(mgr.list()).toEqual([]);
		expect(pidfiles()).toEqual([]);
		expect(clock.pending).toBe(0);
		expect(sent).toEqual([]);
	});

	it("denies before spawning when the recovery directory cannot exist, releases its name, and recovers", async () => {
		const blocked = join(tmp.dir, "blocked");
		writeFileSync(blocked, "not a directory");
		const mgr = manager({ root: blocked });
		await expect(mgr.start({ argv: ["fixture"], name: "retry" }, tmp.dir)).rejects.toThrow(
			"cannot record monitor pidfile",
		);
		expect(processes.calls).toEqual([]);
		expect(mgr.list()).toEqual([]);
		expect(readFileSync(blocked, "utf8")).toBe("not a directory");
		expect(clock.pending).toBe(0);
		// A second attempt reaches the same filesystem failure, not a leaked name reservation.
		await expect(mgr.start({ argv: ["fixture"], name: "retry" }, tmp.dir)).rejects.toThrow(
			"cannot record monitor pidfile",
		);
		expect(processes.calls).toEqual([]);
		const recovered = manager();
		const info = await recovered.start({ argv: ["fixture"], name: "retry" }, tmp.dir);
		expect(recovered.info(info.id)?.status).toBe("running");
	});

	it("reports a started child whose pidfile write fails as killed, not denied, and permits retry", async () => {
		const mgr = manager();
		pidfileFault.fail = true;
		const failed = mgr.start({ argv: ["fixture"], name: "retry" }, tmp.dir);
		await expect(failed).rejects.toThrow(
			"started pid 900000 but cannot record monitor pidfile, so killed it: disk full",
		);
		await expect(failed).rejects.toMatchObject({ cause: { message: "disk full" } });
		expect(processes.last.kills).toBeGreaterThan(0);
		expect(processes.last.alive).toBe(false);
		expect(mgr.list()).toEqual([]);
		expect(readdirSync(tmp.dir)).toEqual([]);
		pidfileFault.fail = false;
		const info = await mgr.start({ argv: ["fixture"], name: "retry" }, tmp.dir);
		expect(mgr.info(info.id)?.status).toBe("running");
		expect(pidfiles(info.id)).toHaveLength(1);
	});

	it("fails closed and kills a child the spawner returned without reporting ownership", async () => {
		let child: ControlledProcess | undefined;
		const mgr = manager({
			spawnMonitor: async (_argv, options) => {
				child = new ControlledProcess(900_004, clock.now(), options);
				return child;
			},
		});
		await expect(mgr.start({ argv: ["fixture"], name: "silent" }, tmp.dir)).rejects.toThrow(
			"monitor spawner did not report the started process",
		);
		expect(child?.kills).toBe(1);
		expect(mgr.list()).toEqual([]);
		expect(readdirSync(tmp.dir)).toEqual([]);
	});

	it("kills both the reported and the returned child when a spawner reports a different process", async () => {
		const children: ControlledProcess[] = [];
		const mgr = manager({
			spawnMonitor: async (_argv, options) => {
				children.push(new ControlledProcess(900_005, clock.now(), options));
				children.push(new ControlledProcess(900_006, clock.now(), options));
				options.onSpawn?.(children[0] as ControlledProcess);
				return children[1] as ControlledProcess;
			},
		});
		await expect(mgr.start({ argv: ["fixture"], name: "swapped" }, tmp.dir)).rejects.toThrow(
			"monitor spawner did not report the started process",
		);
		expect(children.map((c) => c.kills)).toEqual([1, 1]);
		expect(pidfiles()).toEqual([]);
		expect(readdirSync(tmp.dir)).toEqual([]);
	});

	it("kills a reported child and removes its record when the spawner then rejects", async () => {
		let child: ControlledProcess | undefined;
		let recorded: string[] = [];
		const mgr = manager({
			spawnMonitor: async (_argv, options) => {
				child = new ControlledProcess(900_007, clock.now(), options);
				options.onSpawn?.(child);
				recorded = pidfiles();
				throw new Error("late spawn failure");
			},
		});
		await expect(mgr.start({ argv: ["fixture"], name: "late" }, tmp.dir)).rejects.toThrow(
			'cannot start "fixture": late spawn failure',
		);
		expect(recorded).toHaveLength(1);
		expect(child?.kills).toBe(1);
		expect(readdirSync(tmp.dir)).toEqual([]);
	});

	it("leaves no recovery directory behind when the spawn itself fails", async () => {
		const mgr = manager();
		await expect(mgr.start({ argv: ["/nonexistent/binary"], name: "missing" }, tmp.dir)).rejects.toThrow(
			'cannot start "/nonexistent/binary"',
		);
		expect(readdirSync(tmp.dir)).toEqual([]);
	});

	it("exit backstop kills a child reported but not yet returned by the spawner", async () => {
		const once = vi.spyOn(process, "once");
		const release = deferred<void>();
		let child: ControlledProcess | undefined;
		const mgr = manager({
			spawnMonitor: async (_argv, options) => {
				child = new ControlledProcess(900_008, clock.now(), options);
				options.onSpawn?.(child);
				await release.promise;
				return child;
			},
		});
		const backstop = once.mock.calls.find(([event]) => event === "exit")?.[1];
		if (!backstop) throw new Error("manager did not register an exit backstop");
		const starting = mgr.start({ argv: ["fixture"], name: "pending" }, tmp.dir);
		// Recorded in the start's synchronous turn, before any await could let an owner exit slip in.
		expect(pidfiles()).toHaveLength(1);
		backstop(0);
		expect(child?.kills).toBe(1);
		release.resolve();
		await starting;
	});

	it("kills a recorded pending child at once when disposal starts before the spawner returns", async () => {
		const release = deferred<void>();
		let child: ControlledProcess | undefined;
		const changed = vi.fn();
		const mgr = manager({
			onChange: changed,
			spawnMonitor: async (_argv, options) => {
				child = new ControlledProcess(900_009, clock.now(), options);
				options.onSpawn?.(child);
				await release.promise;
				return child;
			},
		});
		const registered = vi.spyOn(clock, "setTimeout");
		const starting = mgr.start({ argv: ["fixture"], name: "recorded" }, tmp.dir);
		const rejected = expect(starting).rejects.toThrow("this session is shutting down");
		expect(pidfiles()).toHaveLength(1);
		const disposal = mgr.dispose();
		expect(child?.kills).toBe(1);
		release.resolve();
		await Promise.all([rejected, disposal]);
		expect(registered).not.toHaveBeenCalled();
		expect(changed).not.toHaveBeenCalled();
		expect(mgr.list()).toEqual([]);
		expect(readdirSync(tmp.dir)).toEqual([]);
		expect(sent).toEqual([]);
	});

	it("never spawns when reading the start parameters reenters disposal", async () => {
		const mgr = manager();
		const params = {
			argv: ["fixture"],
			name: "getter",
			get match(): string | undefined {
				void mgr.dispose();
				return undefined;
			},
		};
		await expect(mgr.start(params, tmp.dir)).rejects.toThrow("this session is shutting down");
		await mgr.dispose();
		expect(processes.calls).toEqual([]);
		expect(readdirSync(tmp.dir)).toEqual([]);
	});

	it("rejects a start whose widget refresh reenters disposal, and disposal reaps it", async () => {
		const mgr = manager({
			onChange: () => {
				void mgr.dispose();
			},
		});
		await expect(mgr.start({ argv: ["fixture"], name: "refresh" }, tmp.dir)).rejects.toThrow(
			"this session is shutting down",
		);
		await mgr.dispose();
		expect(processes.last.alive).toBe(false);
		expect(mgr.list()).toEqual([]);
		expect(readdirSync(tmp.dir)).toEqual([]);
		expect(sent).toEqual([]);
	});

	it("keeps the leader recorded until exit when timer registration reenters disposal", async () => {
		let child: ControlledProcess | undefined;
		const mgr = manager({
			spawnMonitor: async (_argv, options) => {
				child = new ControlledProcess(900_010, clock.now(), options);
				// Signalled but not yet reaped: exit stays unconfirmed until the test releases it.
				child.killNow = () => {
					if (child) child.kills++;
				};
				options.onSpawn?.(child);
				return child;
			},
		});
		let disposal: Promise<void> | undefined;
		const register = clock.setTimeout.bind(clock);
		vi.spyOn(clock, "setTimeout").mockImplementationOnce((cb, ms) => {
			disposal = mgr.dispose();
			return register(cb, ms);
		});
		const outcome = Promise.allSettled([mgr.start({ argv: ["fixture"], name: "held" }, tmp.dir)]);
		await new Promise<void>((resolve) => setImmediate(resolve));
		let disposed = false;
		void disposal?.then(() => {
			disposed = true;
		});
		await Promise.resolve();
		expect(child?.kills).toBeGreaterThan(0);
		expect(disposed).toBe(false);
		expect(pidfiles()).toHaveLength(1);
		expect(mgr.list()).toEqual([]);
		child?.exit(null, "SIGKILL");
		const [result] = await outcome;
		expect(result).toMatchObject({ status: "rejected", reason: { message: "this session is shutting down" } });
		await disposal;
		expect(clock.pending).toBe(0);
		expect(readdirSync(tmp.dir)).toEqual([]);
	});

	it("counts a registered start once toward the cap before its continuation runs", async () => {
		const mgr = manager();
		for (const name of ["a", "b", "c"]) await mgr.start({ argv: ["fixture"], name }, tmp.dir);
		let fifth: Promise<unknown> | undefined;
		const register = clock.setTimeout.bind(clock);
		vi.spyOn(clock, "setTimeout").mockImplementationOnce((cb, ms) => {
			// Runs after the fourth registers, before its start continuation releases the reservation.
			queueMicrotask(() => {
				fifth = mgr.start({ argv: ["fixture"], name: "e" }, tmp.dir);
			});
			return register(cb, ms);
		});
		await mgr.start({ argv: ["fixture"], name: "d" }, tmp.dir);
		await expect(fifth).resolves.toMatchObject({ name: "e", status: "running" });
		expect(mgr.running()).toHaveLength(5);
	});

	it("reports a non-Error spawner rejection without losing it", async () => {
		const mgr = manager({
			spawnMonitor: () => Promise.reject(undefined),
		});
		const failed = mgr.start({ argv: ["fixture"], name: "odd" }, tmp.dir);
		await expect(failed).rejects.toThrow('cannot start "fixture": undefined');
		await expect(failed).rejects.toHaveProperty("cause", undefined);
	});

	it("reports a spawner rejection that cannot even be stringified", async () => {
		const odd = Object.create(null) as object;
		const mgr = manager({ spawnMonitor: () => Promise.reject(odd) });
		const failed = mgr.start({ argv: ["fixture"], name: "opaque" }, tmp.dir);
		await expect(failed).rejects.toThrow('cannot start "fixture": unprintable thrown value');
		await expect(failed).rejects.toHaveProperty("cause", odd);
	});

	it("kills a started child as soon as its pidfile write fails, before the spawner returns", async () => {
		const release = deferred<void>();
		let child: ControlledProcess | undefined;
		const mgr = manager({
			spawnMonitor: async (_argv, options) => {
				child = new ControlledProcess(900_011, clock.now(), options);
				options.onSpawn?.(child);
				await release.promise;
				return child;
			},
		});
		pidfileFault.fail = true;
		const failed = mgr.start({ argv: ["fixture"], name: "unrecorded" }, tmp.dir);
		const rejected = expect(failed).rejects.toThrow("started pid 900011 but cannot record monitor pidfile");
		try {
			expect(child?.alive).toBe(false);
		} finally {
			release.resolve();
		}
		await rejected;
		expect(mgr.list()).toEqual([]);
		expect(readdirSync(tmp.dir)).toEqual([]);
	});

	it("reaps the child and keeps its record until exit when timer setup throws, then permits retry", async () => {
		let child: ControlledProcess | undefined;
		const mgr = manager({
			spawnMonitor: async (_argv, options) => {
				child = new ControlledProcess(900_012, clock.now(), options);
				child.killNow = () => {
					if (child) child.kills++;
				};
				options.onSpawn?.(child);
				return child;
			},
		});
		const failure = new Error("clock unavailable");
		vi.spyOn(clock, "setTimeout").mockImplementationOnce(() => {
			throw failure;
		});
		let settled = false;
		const failed = mgr.start({ argv: ["fixture"], name: "clockless" }, tmp.dir).finally(() => {
			settled = true;
		});
		const rejected = expect(failed).rejects.toBe(failure);
		await new Promise<void>((resolve) => setImmediate(resolve));
		try {
			expect(child?.kills).toBe(1);
			expect(settled).toBe(false);
			expect(pidfiles()).toHaveLength(1);
		} finally {
			child?.exit(null, "SIGKILL");
		}
		await rejected;
		expect(pidfiles()).toEqual([]);
		expect(mgr.list()).toEqual([]);
		expect(clock.pending).toBe(0);
		const retried = await mgr.start({ argv: ["fixture"], name: "clockless" }, tmp.dir);
		expect(retried.status).toBe("running");
	});

	it("waits for the child's exit when timer setup reenters disposal and then throws", async () => {
		let child: ControlledProcess | undefined;
		const mgr = manager({
			spawnMonitor: async (_argv, options) => {
				child = new ControlledProcess(900_013, clock.now(), options);
				child.killNow = () => {
					if (child) child.kills++;
				};
				options.onSpawn?.(child);
				return child;
			},
		});
		let disposal: Promise<void> | undefined;
		vi.spyOn(clock, "setTimeout").mockImplementationOnce(() => {
			disposal = mgr.dispose();
			throw new Error("clock unavailable");
		});
		const outcome = Promise.allSettled([mgr.start({ argv: ["fixture"], name: "reentrant", match: "x" }, tmp.dir)]);
		await new Promise<void>((resolve) => setImmediate(resolve));
		let disposed = false;
		void disposal?.then(() => {
			disposed = true;
		});
		await Promise.resolve();
		try {
			expect(child?.kills).toBeGreaterThan(0);
			expect(disposed).toBe(false);
			expect(pidfiles()).toHaveLength(1);
		} finally {
			child?.exit(null, "SIGKILL");
		}
		expect((await outcome)[0]?.status).toBe("rejected");
		await disposal;
		expect(clock.pending).toBe(0);
		expect(readdirSync(tmp.dir)).toEqual([]);
	});

	it.each([
		["a different name at the cap", "fifth", "at most 5 monitors can run at once"],
		["the same name", "outer", 'a running monitor is already named "outer"'],
	])("rejects a start whose match getter reenters with %s", async (_label, nestedName, error) => {
		const mgr = manager();
		for (const name of ["a", "b", "c", "d"]) await mgr.start({ argv: ["fixture"], name }, tmp.dir);
		let nested: Promise<unknown> | undefined;
		const params = {
			argv: ["fixture"],
			name: "outer",
			get match(): string | undefined {
				nested ??= mgr.start({ argv: ["fixture"], name: nestedName }, tmp.dir);
				return undefined;
			},
		};
		await expect(mgr.start(params, tmp.dir)).rejects.toThrow(error);
		await expect(nested).resolves.toMatchObject({ name: nestedName, status: "running" });
		expect(processes.calls).toHaveLength(5);
		expect(mgr.running()).toHaveLength(5);
	});

	it("rejects a non-array argv through the snapshot without spawning", async () => {
		const mgr = manager();
		await expect(mgr.start({ argv: "fixture" as unknown as string[], name: "scalar" }, tmp.dir)).rejects.toThrow(
			"argv must be a non-empty array",
		);
		expect(processes.calls).toEqual([]);
	});

	it("rejects a non-string match before it can run caller code", async () => {
		const mgr = manager();
		const coerce = vi.fn(() => "x");
		await expect(
			mgr.start({ argv: ["fixture"], name: "coerced", match: { toString: coerce } as unknown as string }, tmp.dir),
		).rejects.toThrow("match must be a string");
		expect(coerce).not.toHaveBeenCalled();
		expect(processes.calls).toEqual([]);
	});

	it("does not publish a registered start after disposal begins in a microtask", async () => {
		const changed = vi.fn();
		const mgr = manager({ onChange: changed });
		const register = clock.setTimeout.bind(clock);
		vi.spyOn(clock, "setTimeout").mockImplementationOnce((cb, ms) => {
			queueMicrotask(() => {
				void mgr.dispose();
			});
			return register(cb, ms);
		});
		await expect(mgr.start({ argv: ["fixture"], name: "shutdown-race" }, tmp.dir)).rejects.toThrow(
			"this session is shutting down",
		);
		await mgr.dispose();
		expect(processes.last.alive).toBe(false);
		expect(changed).not.toHaveBeenCalled();
		expect(mgr.list()).toEqual([]);
		expect(readdirSync(tmp.dir)).toEqual([]);
		expect(sent).toEqual([]);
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
				options.onSpawn?.(child);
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

	it("preserves recovery for overlapping managers with a long session ID", async () => {
		// Fits the legacy directory component, but not with a UUID appended.
		const sessionId = "s".repeat(230);
		const first = manager({ sessionId });
		const second = manager({ sessionId });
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

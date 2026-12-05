import { EventEmitter } from "node:events";
import { open, readdir, readFile, readlink, symlink, writeFile } from "node:fs/promises";
import type { CpuInfo } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { Budget, command, darwinHostMemory, linuxProcesses, pressure } from "../src/collect.js";
import {
	cpuSnapshot,
	darwinMemory,
	darwinPressureLevel,
	darwinProcess,
	darwinSwap,
	executableName,
	hostCpu,
	linuxRss,
	linuxStat,
	type ProcessCounter,
	processCpu,
	psi,
	safeName,
} from "../src/counters.js";
import type { NativeCalls } from "../src/darwin.js";
import { createResourceSampler, type SamplerOptions } from "../src/index.js";

/**
 * Build one synthetic logical core with all non-user/idle counters zero.
 * @param user Cumulative user CPU milliseconds.
 * @param idle Cumulative idle milliseconds.
 * @returns An independent CpuInfo fixture, not a host reading.
 */
const core = (user: number, idle: number): CpuInfo => ({
	model: "fixture",
	speed: 1000,
	times: { user, idle, sys: 0, nice: 0, irq: 0 },
});
/**
 * Build one stable synthetic process baseline.
 * @param cpuMs Cumulative process CPU milliseconds.
 * @param at Monotonic observation milliseconds.
 * @param identity PID/start identity used to test reuse.
 * @returns A process counter with fixed parent/name/RSS.
 */
/** Independent LP64 ABI layout literals used by the reloaded native-decoder regression. */
const RUSAGE_INFO_V0_BYTES = 96;
const PROC_BSDINFO_BYTES = 136;
const PROC_BSDINFO_PID_OFFSET = 12;
const PROC_BSDINFO_START_SECONDS_OFFSET = 120;
const RUSAGE_USER_TICKS_OFFSET = 16;
const RUSAGE_START_TICKS_OFFSET = 80;
const ROLLBACK_PID = 12;
const ROLLBACK_START_TICKS = 1n;
const ROLLBACK_BEFORE_USER_TICKS = 2n;
const ROLLBACK_AFTER_USER_TICKS = 0n;

const proc = (cpuMs: number, at: number, identity = "12:50"): ProcessCounter => ({
	pid: 12,
	parentPid: 1,
	name: "fixture",
	identity,
	rssBytes: 1024,
	cpuMs,
	at,
});

describe("honest counters", () => {
	it("warms first sample, topology changes, rollback and non-advancing counters", () => {
		expect(hostCpu(undefined, [core(1, 1)]).state).toBe("warming");
		expect(hostCpu([core(1, 1)], [core(2, 2), core(1, 1)]).state).toBe("warming");
		expect(hostCpu([core(2, 2)], [core(1, 10)]).state).toBe("warming");
		expect(hostCpu([core(2, 2)], [core(2, 2)]).state).toBe("warming");
		expect(hostCpu([core(2, 2)], [core(Number.NaN, 2)]).state).toBe("warming");
		// Same core count, different hardware: a hot-swapped or migrated host is not one interval.
		expect(hostCpu([core(1, 1)], [{ ...core(2, 2), model: "replacement" }])).toEqual({
			state: "warming",
			reason: "CPU topology changed",
		});
	});
	it("normalizes aggregate CPU but preserves multi-core process CPU", () => {
		expect(hostCpu([core(0, 0), core(0, 0)], [core(100, 100), core(0, 200)])).toEqual({
			state: "available",
			value: 25,
		});
		expect(processCpu(proc(100, 100), proc(500, 200))).toEqual({ state: "available", value: 400 });
		expect(processCpu(proc(100, 100), proc(100, 200))).toEqual({ state: "available", value: 0 });
	});
	it("snapshots Bun-style lazy os.cpus() placeholders when called, not when first read", () => {
		let now = 0;
		// Mirrors Bun's lazyCpus wrapper: the first property access on any element reads native counters.
		/** @returns Bun-like lazy cores that resolve counters at first property access. */
		const lazy = (): CpuInfo[] => {
			const array: CpuInfo[] = [];
			/** @returns Nothing; replace placeholders with current synthetic counters. */
			const populate = () => {
				for (let i = 0; i < 2; i++) array[i] = core(now, now);
			};
			for (let i = 0; i < 2; i++) {
				/** @returns Current core, forcing population on the first placeholder read. */
				const read = (): CpuInfo => {
					if (array[i] === instance) populate();
					return array[i] as CpuInfo;
				};
				const instance: CpuInfo = {
					get model() {
						return read().model;
					},
					get speed() {
						return read().speed;
					},
					get times() {
						return read().times;
					},
				};
				array[i] = instance;
			}
			return array;
		};
		const stale = lazy();
		const before = cpuSnapshot(lazy());
		now = 100;
		const after = cpuSnapshot(lazy());
		expect(hostCpu(before, after)).toEqual({ state: "available", value: 50 });
		// The 0.1.0 failure: an unread stored array describes the later instant, never the earlier one.
		expect(hostCpu(stale, after)).toEqual({ state: "warming", reason: "CPU counters have not advanced" });
	});
	it("does not fabricate zero for PID reuse, first sample, reset or invalid time", () => {
		for (const before of [undefined, proc(100, 100, "12:49"), proc(101, 50), proc(90, 100), proc(90, Number.NaN)]) {
			expect(processCpu(before, proc(100, 100)).state).toBe("warming");
		}
	});
});

describe("privacy-safe native parsers", () => {
	it("parses Linux parentheses and exact start identity without assuming page size", () => {
		const fields = Array<string>(22).fill("0");
		fields[0] = "S";
		fields[1] = "1";
		fields[11] = "20";
		fields[12] = "30";
		fields[19] = "987654321987654321";
		const parsed = linuxStat(`12 (npm exec secret) ${fields.join(" ")}`, 100, 123);
		// User comm is process-writable (process.title, PR_SET_NAME): never reported as a name.
		expect(parsed).toMatchObject({
			pid: 12,
			parentPid: 1,
			name: "",
			identity: "12:987654321987654321",
			cpuMs: 500,
			at: 123,
		});
		expect(executableName("/usr/lib/node/bin/node (deleted)")).toBe("node");
		expect(executableName("/opt/a b/\u001b[2Jtool")).toBe("?[2Jtool");
		expect(safeName("\u{1F9A9}".repeat(200))).toHaveLength(256);
		expect(linuxRss("VmRSS:\t42 kB\n")).toBe(43008);
		expect(linuxRss("no RSS")).toBeNull();
		// 2^53 KiB is beyond safe-integer bytes; an imprecise RSS is dropped, never rounded.
		expect(linuxRss(`VmRSS:\t${2 ** 53} kB\n`)).toBeNull();
		expect(linuxStat("12 malformed", 100, 1)).toBeNull();
		expect(linuxStat(`0 (name) ${fields.join(" ")}`, 100, 1)).toBeNull();
		expect(linuxStat(`12 (name) ${fields.join(" ")}`, 0, 1)).toBeNull();
	});
	it("parses measured Darwin ps precision and strips control characters", () => {
		expect(darwinProcess("    1 0 Sat Oct  3 01:49:05 2026 185:32.40 17648 launchd         ", 12)).toMatchObject({
			pid: 1,
			identity: "1:Sat Oct  3 01:49:05 2026",
			rssBytes: 18071552,
			name: "launchd",
		});
		expect(darwinProcess("48488 48487 Thu Oct 22 20:28:58 2026 0:00.41 14384 ", 12)?.name).toBe("");
		expect(darwinProcess("truncated row", 1)).toBeNull();
		expect(darwinProcess(`${"9".repeat(20)} 1 Sat Oct  3 01:49:05 2026 0:00.41 14384 node`, 1)).toBeNull();
		expect(safeName("/bin/test\u001b[2J")).toBe("test?[2J");
	});
	it("keeps native PSI semantics and rejects impossible or malformed values", () => {
		expect(
			psi("some avg10=1.25 avg60=0.00 avg300=0.05 total=42\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n")?.some,
		).toEqual({ avg10: 1.25, avg60: 0, avg300: 0.05, total: 42 });
		expect(psi("some avg10=101 avg60=0 avg300=0 total=2")).toBeNull();
		expect(psi("unknown")).toBeNull();
		// `full` alone is not a reading: `some` is the required memory pressure row.
		expect(psi("full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n")).toBeNull();
	});
});

/** Heading of the fixture's combined `sysctl` block. */
const SYSCTL_HEADING =
	"sysctl hw.memsize hw.pagesize vm.swapusage kern.memorystatus_level kern.memorystatus_vm_pressure_level";
/**
 * Slice one command's output from the synthetic same-second capture.
 * @param capture Whole fixture text.
 * @param command Heading after the `$ ` marker, e.g. `vm_stat`.
 * @returns The command's output block, without its heading.
 */
const captured = (capture: string, command: string): string =>
	capture
		.split("\n\n")
		.find((block) => block.startsWith(`$ ${command}`))
		?.split("\n")
		.slice(1)
		.join("\n")
		.concat("\n") ?? "";

describe("Darwin memory categories from one same-second capture", () => {
	const TOTAL = 17179869184;
	const PAGE = 16384;
	it("derives every category from the one vm_stat read with the documented formulas", async () => {
		const capture = await readFile(new URL("./fixtures/darwin-memory-capture.txt", import.meta.url), "utf8");
		const vm = captured(capture, "vm_stat");
		expect(vm).toContain("page size of 16384 bytes");
		// Independent hand arithmetic, in pages: app 250000-3000, wired 160000, compressor 300000.
		expect(darwinMemory(vm, TOTAL)).toEqual({
			usedBytes: 707000 * PAGE,
			availableBytes: TOTAL - 707000 * PAGE,
			basis: "app+wired+compressed",
			appBytes: 247000 * PAGE,
			wiredBytes: 160000 * PAGE,
			compressedBytes: 300000 * PAGE,
			cachedBytes: (180000 + 3000) * PAGE,
			freePagesBytes: (20000 + 6000) * PAGE,
		});
		const memory = darwinMemory(vm, TOTAL);
		expect(memory && memory.appBytes + memory.wiredBytes + memory.compressedBytes).toBe(memory?.usedBytes);
	});
	it("reads swap and the pressure level from the one sysctl read", async () => {
		const capture = await readFile(new URL("./fixtures/darwin-memory-capture.txt", import.meta.url), "utf8");
		const sysctl = captured(capture, SYSCTL_HEADING);
		const rows = sysctl.split("\n");
		expect(darwinSwap(rows.find((row) => row.startsWith("vm.swapusage:")) ?? "")).toEqual({
			usedBytes: Math.round(1024.5 * 1024 ** 2),
			totalBytes: 2048 * 1024 ** 2,
		});
		expect(rows.find((row) => row.startsWith("hw.memsize:"))).toBe(`hw.memsize: ${TOTAL}`);
		// `kern.memorystatus_level` (47 here) is memory_pressure's "% free", a different measure from the level.
		expect(darwinPressureLevel("kern.memorystatus_vm_pressure_level: 1")).toBe("normal");
		expect(darwinPressureLevel("kern.memorystatus_vm_pressure_level: 2")).toBe("warn");
		expect(darwinPressureLevel("kern.memorystatus_vm_pressure_level: 4\n")).toBe("critical");
		for (const broken of [
			"",
			"kern.memorystatus_vm_pressure_level: 3",
			"kern.memorystatus_vm_pressure_level: x",
			"kern.memorystatus_level: 47",
		])
			expect(darwinPressureLevel(broken)).toBeNull();
	});
	it("documents the gtop basis (Pages active / total) as NOT the acceptance target", async () => {
		const capture = await readFile(new URL("./fixtures/darwin-memory-capture.txt", import.meta.url), "utf8");
		const vm = captured(capture, "vm_stat");
		const active = Number(/^Pages active:\s+(\d+)\./m.exec(vm)?.[1]);
		// systeminformation <= 5.31.9 (so gtop) reported only active pages: ~19.5% here, while Activity
		// Monitor's Memory Used (App + Wired + Compressed) is ~67.4% of the same capture.
		const gtopPercent = ((active * PAGE) / TOTAL) * 100;
		const usedPercent = ((darwinMemory(vm, TOTAL)?.usedBytes ?? 0) / TOTAL) * 100;
		expect(gtopPercent).toBeCloseTo(19.55, 2);
		expect(usedPercent).toBeCloseTo(67.42, 2);
		expect(usedPercent).toBeGreaterThan(gtopPercent * 3);
	});
});

describe("Darwin host memory", () => {
	it("parses captured Apple Silicon pages, not free-only RAM or uncompressed page equivalents", async () => {
		const vm = await readFile(new URL("./fixtures/darwin-vm-stat.txt", import.meta.url), "utf8");
		// Captured pages: anonymous 241117 - purgeable 2046 + wired 180763 + compressor 393195.
		// The fixture header independently reports 16384 bytes/page, not a production page-size default.
		const usedBytes = (241117 - 2046 + 180763 + 393195) * 16384;
		expect(darwinMemory(vm, 16 * 1024 ** 3)).toEqual({
			usedBytes,
			availableBytes: 16 * 1024 ** 3 - usedBytes,
			basis: "app+wired+compressed",
			appBytes: (241117 - 2046) * 16384,
			wiredBytes: 180763 * 16384,
			compressedBytes: 393195 * 16384,
			cachedBytes: (170612 + 2046) * 16384,
			freePagesBytes: (29437 + 5006) * 16384,
		});
		for (const broken of [
			vm.replace("16384", "0"),
			vm.replace("241117", "-1"),
			vm.replace("2046", "999999"),
			`${vm}Anonymous pages: 1.\n`,
			vm.replace("Pages occupied by compressor:", "missing:"),
			// Every category shares the one read: a missing cached or free-pages counter fails all of it.
			vm.replace("File-backed pages:", "missing:"),
			vm.replace("Pages free:", "missing:"),
			vm.replace("Pages speculative:", "missing:"),
		]) {
			expect(darwinMemory(broken, 16 * 1024 ** 3)).toBeNull();
		}
		expect(darwinMemory(vm, 1)).toBeNull();
		expect(darwinMemory(vm, Number.NaN)).toBeNull();
		const comparison = await readFile(new URL("./fixtures/darwin-comparison.txt", import.meta.url), "utf8");
		const swap = comparison.split("\n").find((line) => line.startsWith("vm.swapusage:")) ?? "";
		expect(darwinSwap(swap)).toEqual({
			usedBytes: Math.round(3079.44 * 1024 ** 2),
			totalBytes: 4096 * 1024 ** 2,
		});
		for (const broken of [
			"",
			swap.replace("3079.44", "99999.00"),
			swap.replace("1016.56", "0.00"),
			swap.replace("4096.00", "Infinity"),
		])
			expect(darwinSwap(broken)).toBeNull();
	});
	it("parses the same-second AM-style kernel capture and measured fixed ps fallback rows", async () => {
		const text = await readFile(new URL("./fixtures/darwin-kernel-window.txt", import.meta.url), "utf8");
		// (203941 anonymous - 2859 purgeable + 171285 wired + 363787 compressor) * 16384 bytes/page.
		expect(darwinMemory(text, 16 * 1024 ** 3)?.usedBytes).toBe(12061147136);
		/**
		 * Extract a page count from the same-second kernel capture, without a page-size assumption.
		 * @param name Exact vm_stat field label in the captured C-locale fixture.
		 * @returns The captured number of pages, or NaN if the fixture field is absent/malformed.
		 */
		const pages = (name: string): number =>
			Number(
				text
					.split("\n")
					.find((line) => line.startsWith(`${name}:`))
					?.match(/:\s+(\d+)\./)?.[1],
			);
		expect({
			app: (pages("Anonymous pages") - pages("Pages purgeable")) * 16384,
			wired: pages("Pages wired down") * 16384,
			compressed: pages("Pages occupied by compressor") * 16384,
			cached: (pages("File-backed pages") + pages("Pages purgeable")) * 16384,
		}).toEqual({ app: 3294527488, wired: 2806333440, compressed: 5960286208, cached: 3607904256 });
		const times = (text.split("\n")[0] ?? "").split(" ").map((value) => Date.parse(value));
		expect(Math.floor((times[0] ?? 0) / 1000)).toBe(Math.floor((times[1] ?? 0) / 1000));
		expect((times[1] ?? 0) - (times[0] ?? 0)).toBe(4);
		expect(text).toContain("System-wide memory free percentage: 47%");
		expect(darwinSwap(text.split("\n").find((line) => line.startsWith("vm.swapusage:")) ?? "")?.usedBytes).toBe(
			Math.round(3490.88 * 1024 ** 2),
		);
		const ps = await readFile(new URL("./fixtures/darwin-ps.txt", import.meta.url), "utf8");
		const rows = ps
			.trim()
			.split("\n")
			.map((line) => darwinProcess(line, 1));
		expect(rows.map((row) => row?.name)).toEqual(["node", "node", "node"]);
		expect(rows.map((row) => row?.strongIdentity)).toEqual([undefined, undefined, undefined]);
	});
	it("does not spawn native readers after byte or deadline admission fails; absence is never zero", async () => {
		for (const budget of [
			new Budget(performance.now() - 1, 4096, 1, new AbortController().signal),
			new Budget(performance.now() + 1000, 0, 1, new AbortController().signal),
		]) {
			const memory = await darwinHostMemory(budget, 16 * 1024 ** 3);
			expect(memory.usage?.state).toBe("unavailable");
			expect(memory.swap?.state).toBe("unavailable");
			expect(memory.pressureLevel?.state).toBe("unavailable");
			expect(budget.bytesRead).toBe(0);
		}
	});
});

describe("bounded child lifecycle", () => {
	it("ignores late stdout after cancellation and removes the abort listener", async () => {
		const controller = new AbortController();
		const removeAbortListener = vi.spyOn(controller.signal, "removeEventListener");
		const child = new EventEmitter();
		const stdout = new EventEmitter();
		const kill = vi.fn(() => {
			queueMicrotask(() => {
				stdout.emit("data", Buffer.from("late data\n"));
				child.emit("close", 1);
			});
			return true;
		});
		Object.assign(child, { kill, stderr: new EventEmitter(), stdout });
		const spawn = vi.fn(() => child);
		vi.resetModules();
		vi.doMock("node:child_process", () => ({ spawn }));
		try {
			const { Budget: FixtureBudget, command: fixtureCommand } = await import("../src/collect.js");
			const budget = new FixtureBudget(performance.now() + 1000, 4, 1, controller.signal);
			const pending = fixtureCommand("fixture", [], budget);
			controller.abort();
			await expect(pending).resolves.toEqual({ complete: false, text: "" });
			expect(budget.bytesRead).toBe(0);
			expect([...budget.reasons]).toEqual(["cancelled"]);
			expect(spawn).toHaveBeenCalledExactlyOnceWith("fixture", [], expect.any(Object));
			expect(kill).toHaveBeenCalledOnce();
			expect(removeAbortListener).toHaveBeenCalledOnce();
			expect(removeAbortListener).toHaveBeenCalledWith("abort", expect.any(Function));
		} finally {
			vi.doUnmock("node:child_process");
			vi.resetModules();
		}
	});

	it("reaps the child on cancellation before returning", async () => {
		const controller = new AbortController();
		const budget = new Budget(performance.now() + 3000, 4096, 10, controller.signal);
		const pending = command(process.execPath, ["-e", "console.log(process.pid); setInterval(() => {}, 1000)"], budget);
		const readyDeadline = performance.now() + 2000;
		while (budget.bytesRead === 0 && performance.now() < readyDeadline) await delay(10);
		controller.abort();
		const result = await pending;
		const pid = Number(result.text.trim());
		expect(pid).toBeGreaterThan(0);
		expect(result.complete).toBe(false);
		expect(() => process.kill(pid, 0)).toThrow();
	});
	it("bounds bytes and duration for a noisy child", async () => {
		const budget = new Budget(performance.now() + 2000, 4096, 10, new AbortController().signal);
		const result = await command(
			process.execPath,
			["-e", "setInterval(() => process.stdout.write('x'.repeat(8192)), 1)"],
			budget,
		);
		expect(result.complete).toBe(false);
		expect(budget.bytesRead).toBe(4096);
		expect(budget.reasons.has("byte-limit")).toBe(true);
	});
	it("kills a silent child at the deadline and handles spawn failure", async () => {
		const budget = new Budget(performance.now() + 100, 4096, 10, new AbortController().signal);
		expect((await command(process.execPath, ["-e", "setInterval(() => {}, 1000)"], budget)).complete).toBe(false);
		expect(budget.reasons.has("deadline")).toBe(true);
		const failed = new Budget(performance.now() + 1000, 4096, 10, new AbortController().signal);
		expect((await command("/nonexistent-resource-sampler-fixture", [], failed)).complete).toBe(false);
		expect(failed.reasons.has("command-unavailable")).toBe(true);
	});
	it("captures stderr limits and nonzero helper exits", async () => {
		const noisy = await scripted((child) => {
			child.stderr.emit("data", Buffer.alloc(8192, "x"));
			child.emit("close", null);
		});
		expect(noisy.result).toEqual({ complete: false, text: "" });
		expect(noisy.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
		expect([...noisy.budget.reasons]).toEqual(["byte-limit"]);
		const failed = await scripted((child) => child.emit("close", 7));
		expect(failed.result).toEqual({ complete: false, text: "" });
		expect([...failed.budget.reasons]).toEqual(["command-failed"]);
	});
	it("charges quiet stderr to the budget without truncating a successful helper", async () => {
		const { budget, kill, result } = await scripted((child) => {
			child.stderr.emit("data", Buffer.from("warn"));
			child.stdout.emit("data", Buffer.from("ok\n"));
			child.emit("close", 0);
		});
		expect(result).toEqual({ text: "ok\n", complete: true });
		expect(kill).not.toHaveBeenCalled();
		expect({ bytesRead: budget.bytesRead, reasons: [...budget.reasons] }).toEqual({ bytesRead: 7, reasons: [] });
	});

	/**
	 * Run `command` against a fake helper child, so no host process start races the deadline.
	 * @param emit Replays the child's stream events and close code once it is spawned.
	 * @returns The capture result, the budget it charged and the child's kill spy.
	 * @sideEffects Mocks `node:child_process` for one fresh `collect.js` import, then restores it.
	 */
	async function scripted(emit: (child: EventEmitter & { stderr: EventEmitter; stdout: EventEmitter }) => void) {
		const kill = vi.fn((_signal: string) => true);
		const child = Object.assign(new EventEmitter(), { kill, stderr: new EventEmitter(), stdout: new EventEmitter() });
		const spawn = vi.fn(() => {
			queueMicrotask(() => emit(child));
			return child;
		});
		vi.resetModules();
		vi.doMock("node:child_process", () => ({ spawn }));
		try {
			const { Budget: FixtureBudget, command: fixtureCommand } = await import("../src/collect.js");
			const budget = new FixtureBudget(performance.now() + 1000, 4096, 1, new AbortController().signal);
			return { budget, kill, result: await fixtureCommand("fixture", [], budget) };
		} finally {
			vi.doUnmock("node:child_process");
			vi.resetModules();
		}
	}
});

// Real readlink, except where a test forces a runtime result no real symlink can produce.
vi.mock("node:fs/promises", async (original) => {
	const actual = await original<typeof import("node:fs/promises")>();
	return { ...actual, open: vi.fn(actual.open), readdir: vi.fn(actual.readdir), readlink: vi.fn(actual.readlink) };
});

describe("bounded executable links", () => {
	it("charges readlink to the remaining byte budget and drops names beyond it", async () => {
		const dir = makeTestTempDir("resource-sampler-", onTestFinished);
		const target = `/opt/${"d".repeat(100)}/tool`;
		const link = join(dir, "exe");
		await symlink(target, link);
		const roomy = new Budget(performance.now() + 2000, 4096, 10, new AbortController().signal);
		expect(await roomy.executable(link)).toBe("tool");
		expect(roomy.bytesRead).toBe(target.length);
		const tight = new Budget(performance.now() + 2000, 4096, 10, new AbortController().signal);
		tight.bytesRead = 4096 - 50;
		expect(await tight.executable(link)).toBe("");
		expect(tight.bytesRead).toBe(4096);
		expect([...tight.reasons]).toEqual(["byte-limit"]);
		// The scan's next `status` read is refused, so the whole process is skipped, not kept unnamed.
		await expect(tight.read(link)).rejects.toThrow("budget exhausted");
	});
	it("does not readlink once the scan budget is exhausted", async () => {
		vi.mocked(readlink).mockClear();
		const budget = new Budget(performance.now() + 2000, 4096, 10, new AbortController().signal);
		budget.bytesRead = 4096;
		expect(await budget.executable("/proc/1/exe")).toBe("");
		expect(readlink).not.toHaveBeenCalled();
		expect([...budget.reasons]).toEqual(["byte-limit"]);
	});
	it("drops a target that fills Node's PATH_MAX readlink buffer, which may be truncated", async () => {
		vi.mocked(readlink).mockResolvedValueOnce(Buffer.alloc(4096, "a"));
		const budget = new Budget(performance.now() + 2000, 1 << 20, 10, new AbortController().signal);
		expect(await budget.executable("/proc/1/exe")).toBe("");
		expect(budget.bytesRead).toBe(4096);
		expect([...budget.reasons]).toEqual(["file-byte-limit"]);
	});
});

describe("bounded proc reads and Linux process collection", () => {
	it("reads complete proc data, rejects a full bounded read, and preserves byte accounting", async () => {
		const dir = makeTestTempDir("resource-sampler-read-", onTestFinished);
		const short = join(dir, "short");
		const full = join(dir, "full");
		await writeFile(short, "ok");
		await writeFile(full, "x".repeat(4096));
		const complete = new Budget(performance.now() + 1000, 4096, 1, new AbortController().signal);
		expect(await complete.read(short)).toBe("ok");
		expect(complete.bytesRead).toBe(2);
		const truncated = new Budget(performance.now() + 1000, 4096, 1, new AbortController().signal);
		await expect(truncated.read(full)).rejects.toThrow("proc file may be truncated");
		expect(truncated.bytesRead).toBe(4096);
		expect([...truncated.reasons]).toContain("file-byte-limit");
	});
	it("closes a proc file whose open outlived the deadline without reading it", async () => {
		const close = vi.fn(async () => {});
		const read = vi.fn();
		const budget = new Budget(performance.now() + 20, 4096, 1, new AbortController().signal);
		vi.mocked(open).mockImplementationOnce(async () => {
			while (performance.now() <= budget.deadline) await delay(5);
			return { close, read } as never;
		});
		await expect(budget.read("/proc/1/stat")).rejects.toThrow("budget exhausted while opening proc file");
		expect(read).not.toHaveBeenCalled();
		expect(close).toHaveBeenCalledOnce();
		expect({ bytesRead: budget.bytesRead, reasons: [...budget.reasons] }).toEqual({
			bytesRead: 0,
			reasons: ["deadline"],
		});
	});
	it("drops an unreadable executable link without leaking its failure", async () => {
		vi.mocked(readlink).mockRejectedValueOnce(new Error("ptrace denied"));
		const budget = new Budget(performance.now() + 1000, 4096, 1, new AbortController().signal);
		expect(await budget.executable("/proc/1/exe")).toBe("");
		expect(budget.bytesRead).toBe(0);
	});
	it("reports malformed Linux PSI as unavailable, never as zero pressure", async () => {
		const budget = new Budget(performance.now() + 1000, 4096, 1, new AbortController().signal);
		vi.spyOn(budget, "read").mockResolvedValue("some avg10=garbage\n");
		expect(await pressure(budget, "linux")).toEqual({
			source: "linux-psi",
			memory: { state: "unavailable", reason: "PSI absent, invalid or scan budget exhausted" },
		});
	});
	it("returns parsed Linux PSI instead of a fabricated unavailable metric", async () => {
		const budget = new Budget(performance.now() + 1000, 4096, 1, new AbortController().signal);
		vi.spyOn(budget, "read").mockResolvedValue("some avg10=1.25 avg60=0 avg300=0 total=42\n");
		expect(await pressure(budget, "linux")).toEqual({
			source: "linux-psi",
			memory: { state: "available", value: { some: { avg10: 1.25, avg60: 0, avg300: 0, total: 42 }, full: null } },
		});
	});
	it("keeps valid Linux identity-bracketed rows and skips changed rows", async () => {
		vi.mocked(readdir).mockResolvedValueOnce(["not-a-pid", "12", "13"] as never);
		const fields = Array<string>(22).fill("0");
		fields[0] = "S";
		fields[1] = "1";
		fields[11] = "20";
		fields[12] = "30";
		fields[19] = "77";
		const stat = `12 (kernel-owned name) ${fields.join(" ")}`;
		const budget = new Budget(performance.now() + 1000, 8192, 3, new AbortController().signal);
		vi.spyOn(budget, "read")
			.mockResolvedValueOnce(stat)
			.mockResolvedValueOnce("VmRSS:\t42 kB\n")
			.mockResolvedValueOnce(stat)
			.mockResolvedValueOnce("bad");
		vi.spyOn(budget, "executable").mockResolvedValueOnce("node");
		const rows = await linuxProcesses(budget, 100);
		expect(rows).toEqual([
			expect.objectContaining({ pid: 12, parentPid: 1, name: "node", identity: "12:77", rssBytes: 43008, cpuMs: 500 }),
		]);
		expect(budget.skipped).toBe(1);
		expect([...budget.reasons]).toContain("process-unreadable-or-changed");
	});
	it("admits no PID once the scan deadline has passed", async () => {
		vi.mocked(readdir).mockResolvedValueOnce(["12"] as never);
		const budget = new Budget(performance.now() - 1, 4096, 1, new AbortController().signal);
		const read = vi.spyOn(budget, "read");
		expect(await linuxProcesses(budget, 100)).toEqual([]);
		expect(read).not.toHaveBeenCalled();
		expect({ enumerated: budget.enumerated, reasons: [...budget.reasons] }).toEqual({
			enumerated: 0,
			reasons: ["deadline"],
		});
	});
	it("stops enumeration at the PID cap and rejects a changed second identity", async () => {
		vi.mocked(readdir).mockResolvedValueOnce(["12"] as never);
		const capped = new Budget(performance.now() + 1000, 4096, 0, new AbortController().signal);
		expect(await linuxProcesses(capped, 100)).toEqual([]);
		expect([...capped.reasons]).toContain("pid-limit");

		vi.mocked(readdir).mockResolvedValueOnce(["12"] as never);
		const fields = Array<string>(22).fill("0");
		fields[0] = "S";
		fields[1] = "1";
		fields[11] = "20";
		fields[12] = "30";
		fields[19] = "77";
		const changed = new Budget(performance.now() + 1000, 4096, 1, new AbortController().signal);
		vi.spyOn(changed, "read")
			.mockResolvedValueOnce(`12 (name) ${fields.join(" ")}`)
			.mockResolvedValueOnce("VmRSS:\t42 kB\n")
			.mockResolvedValueOnce(`12 (name) ${fields.map((field, index) => (index === 19 ? "78" : field)).join(" ")}`);
		vi.spyOn(changed, "executable").mockResolvedValue("node");
		expect(await linuxProcesses(changed, 100)).toEqual([]);
		expect(changed.skipped).toBe(1);
	});
	it("skips a PID that exits mid-listing instead of failing the whole Linux scan", async () => {
		// Names-only listing, see `linuxProcesses`: the vanished PID is one skipped row, the live one after it is kept.
		vi.mocked(readdir).mockResolvedValueOnce(["11", "12"] as never);
		const fields = Array<string>(22).fill("0");
		fields[0] = "S";
		fields[1] = "1";
		fields[19] = "77";
		const stat = `12 (name) ${fields.join(" ")}`;
		const budget = new Budget(performance.now() + 1000, 8192, 2, new AbortController().signal);
		vi.spyOn(budget, "read")
			.mockRejectedValueOnce(Object.assign(new Error("ENOENT: /proc/11/stat"), { code: "ENOENT" }))
			.mockResolvedValueOnce(stat)
			.mockResolvedValueOnce("VmRSS:\t42 kB\n")
			.mockResolvedValueOnce(stat);
		vi.spyOn(budget, "executable").mockResolvedValueOnce("node");
		expect(await linuxProcesses(budget, 100)).toEqual([expect.objectContaining({ pid: 12, identity: "12:77" })]);
		expect(readdir).toHaveBeenLastCalledWith("/proc");
		expect({ enumerated: budget.enumerated, skipped: budget.skipped, reasons: [...budget.reasons] }).toEqual({
			enumerated: 2,
			skipped: 1,
			reasons: ["process-unreadable-or-changed"],
		});
	});
});

describe("platform dispatch", () => {
	const FIXTURE_DURATION_MS = 1000;
	const FIXTURE_MEMORY_TOTAL_BYTES = 16_384;
	const FIXTURE_MEMORY_FREE_BYTES = 4096;
	const FIXTURE_PID = 12;
	const FIXTURE_PID_LIMIT = 1;
	const FIXTURE_MAX_BYTES = 4096;
	const FIXTURE_CLK_TCK = "100\n";
	const FIXTURE_EXE = "/usr/bin/node";
	const FIXTURE_STAT = "12 (untrusted comm) S 1 0 0 0 0 0 0 0 0 0 20 30 0 0 0 0 0 0 77 0 0";
	const FIXTURE_STATUS = "VmRSS:\t42 kB\n";
	const FIXTURE_PSI = "some avg10=1.25 avg60=0 avg300=0 total=42\n";
	/**
	 * Provide deterministic fixed-output helper children.
	 * @param output Complete C-locale stdout fixture, or one per fixed helper executable path.
	 * @returns Spawn fake recording the executable and fixed arguments.
	 * @throws For an executable with no fixture, so an unexpected helper fails the test.
	 * @sideEffects Schedules `data` and `close` events on the returned child.
	 */
	function helper(output: string | Readonly<Record<string, string>>) {
		return vi.fn((executable: string, _args: string[]) => {
			const text = typeof output === "string" ? output : output[executable];
			if (text === undefined) throw new Error(`unexpected fixture helper: ${executable}`);
			const child = Object.assign(new EventEmitter(), {
				kill: () => true,
				stderr: new EventEmitter(),
				stdout: new EventEmitter(),
			});
			queueMicrotask(() => {
				child.stdout.emit("data", Buffer.from(text));
				child.emit("close", 0);
			});
			return child;
		});
	}
	/**
	 * Configure fixed Linux proc and getconf boundaries, never reading the host `/proc`.
	 * @param samples Number of complete scans the proc fixtures must answer.
	 * @returns Spawn fake for asserting fixed `getconf CLK_TCK` invocation.
	 * @sideEffects Replaces mocked filesystem boundaries for the next dynamically imported sampler.
	 */
	function linuxBoundaries(samples = 1) {
		/** @returns One scan's reads of `text`, repeated for every scan. */
		const perScan = (...text: string[]) => Array.from({ length: samples }, () => text).flat();
		const contents = new Map([
			["/proc/pressure/memory", perScan(FIXTURE_PSI)],
			[`/proc/${FIXTURE_PID}/stat`, perScan(FIXTURE_STAT, FIXTURE_STAT)],
			[`/proc/${FIXTURE_PID}/status`, perScan(FIXTURE_STATUS)],
		]);
		vi.mocked(readdir).mockImplementation(async () => [String(FIXTURE_PID)] as never);
		vi.mocked(readlink).mockResolvedValue(Buffer.from(FIXTURE_EXE));
		vi.mocked(open).mockImplementation(async (path) => {
			const values = contents.get(String(path));
			const text = values?.shift();
			if (text === undefined) throw new Error(`unexpected fixture read: ${path}`);
			return {
				close: vi.fn(async () => {}),
				read: vi.fn(async (buffer: Buffer) => {
					const bytes = Buffer.from(text);
					bytes.copy(buffer);
					return { bytesRead: bytes.length, buffer };
				}),
			} as never;
		});
		return helper(FIXTURE_CLK_TCK);
	}
	/**
	 * Load a sampler with fixed platform and optional fixed-helper boundaries.
	 * @param platformName Platform reported by the mocked `node:os` module.
	 * @param spawn Fake child launcher, if the platform path uses a helper.
	 * @param options Sampler limits; `null` constructs with no options argument at all.
	 * @returns Fresh sampler with no shared baselines.
	 * @sideEffects Resets modules and installs per-test runtime mocks.
	 */
	async function samplerFor(
		platformName: string,
		spawn?: ReturnType<typeof helper>,
		options: SamplerOptions | null = {
			maxBytes: FIXTURE_MAX_BYTES,
			maxDurationMs: FIXTURE_DURATION_MS,
			maxPids: FIXTURE_PID_LIMIT,
		},
		totalBytes = FIXTURE_MEMORY_TOTAL_BYTES,
	) {
		vi.resetModules();
		vi.doMock("node:os", async () => {
			const actual = await vi.importActual<typeof import("node:os")>("node:os");
			return {
				...actual,
				cpus: () => [core(0, 0)],
				freemem: () => FIXTURE_MEMORY_FREE_BYTES,
				loadavg: () => [1, 2, 3],
				platform: () => platformName,
				totalmem: () => totalBytes,
			};
		});
		if (spawn) vi.doMock("node:child_process", () => ({ spawn }));
		const { createResourceSampler: create } = await import("../src/index.js");
		return options === null ? create() : create(options);
	}
	afterEach(async () => {
		const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
		vi.mocked(open).mockImplementation(actual.open);
		vi.mocked(readdir).mockImplementation(actual.readdir);
		vi.mocked(readlink).mockImplementation(actual.readlink);
		vi.doUnmock("node:child_process");
		vi.doUnmock("node:os");
		vi.doUnmock("../src/darwin.js");
		vi.resetModules();
	});
	it("collects a complete fixed Linux snapshot through mocked proc and getconf boundaries", async () => {
		const spawn = linuxBoundaries();
		const sampler = await samplerFor("linux", spawn);
		try {
			const snapshot = await sampler.sample();
			expect(snapshot).toMatchObject({
				cpu: { state: "warming", reason: "initial sample or CPU topology changed" },
				logicalCpus: 1,
				loadAverage: [1, 2, 3],
				memory: { totalBytes: FIXTURE_MEMORY_TOTAL_BYTES, freeBytes: FIXTURE_MEMORY_FREE_BYTES },
				platform: "linux",
				processes: [
					{
						cpu: { state: "warming", reason: "initial sample or PID reused" },
						identity: "12:77",
						name: "node",
						parentPid: 1,
						pid: FIXTURE_PID,
						rssBytes: 43008,
					},
				],
				pressure: {
					source: "linux-psi",
					memory: { state: "available", value: { some: { avg10: 1.25, avg60: 0, avg300: 0, total: 42 }, full: null } },
				},
			});
			expect(snapshot.coverage).toMatchObject({ complete: true, enumerated: 1, sampled: 1, skipped: 0, reasons: [] });
			expect(spawn).toHaveBeenCalledExactlyOnceWith("/usr/bin/getconf", ["CLK_TCK"], expect.any(Object));
		} finally {
			await sampler.dispose();
		}
	});
	it("retains valid Darwin metadata and stops at the PID cap on either host OS", async () => {
		// An absent signed-int32 PID prevents native enrichment from borrowing a real host process.
		const spawn = helper(
			"2147483647 1 Sat Oct  3 01:49:05 2026 0:01.25 42 fixture\n" +
				"2147483646 1 Sat Oct  3 01:49:05 2026 0:02.00 84 extra\n",
		);
		const sampler = await samplerFor("darwin", spawn);
		try {
			const snapshot = await sampler.sample();
			expect(snapshot.processes).toEqual([
				expect.objectContaining({ pid: 2147483647, parentPid: 1, name: "fixture", rssBytes: 43008 }),
			]);
			expect(snapshot.coverage).toMatchObject({ complete: false, enumerated: 1, sampled: 1, skipped: 0 });
			expect(snapshot.coverage.reasons).toContain("pid-limit");
			expect(spawn).toHaveBeenCalledWith(
				"/bin/ps",
				["-A", "-o", "pid=,ppid=,lstart=,time=,rss=,ucomm="],
				expect.any(Object),
			);
		} finally {
			await sampler.dispose();
		}
	});
	it("records malformed Darwin ps metadata without inventing a process row", async () => {
		const sampler = await samplerFor("darwin", helper("malformed helper output\n"));
		try {
			const snapshot = await sampler.sample();
			expect(snapshot.processes).toEqual([]);
			expect(snapshot.coverage.reasons).toContain("malformed-process-row");
		} finally {
			await sampler.dispose();
		}
	});
	it("reports unavailable clock ticks when the fixed lookup cannot supply a safe integer", async () => {
		linuxBoundaries();
		const sampler = await samplerFor("linux", helper("not-a-clock-rate\n"));
		try {
			const snapshot = await sampler.sample();
			expect(snapshot.processes).toEqual([]);
			expect(snapshot.coverage.reasons).toContain("clock-ticks-unavailable");
		} finally {
			await sampler.dispose();
		}
	});
	it("reports both unavailable Linux pressure and process collection failures", async () => {
		vi.mocked(open).mockRejectedValue(new Error("fixture proc unavailable"));
		vi.mocked(readdir).mockRejectedValue(new Error("fixture proc unavailable"));
		const sampler = await samplerFor("linux", helper(FIXTURE_CLK_TCK));
		try {
			const snapshot = await sampler.sample();
			expect(snapshot.pressure).toEqual({
				source: "linux-psi",
				memory: { state: "unavailable", reason: "PSI absent, invalid or scan budget exhausted" },
			});
			expect(snapshot.coverage.reasons).toContain("process-collection-unavailable");
		} finally {
			await sampler.dispose();
		}
	});
	it("reports non-Linux, non-Darwin process collection as explicitly unsupported", async () => {
		const sampler = await samplerFor("freebsd");
		try {
			const snapshot = await sampler.sample();
			expect(snapshot.platform).toBe("freebsd");
			expect(snapshot.processes).toEqual([]);
			expect(snapshot.coverage.reasons).toContain("unsupported-platform");
			expect(snapshot.pressure).toEqual({
				source: "unsupported",
				reason: "no comparable native PSI metric on this platform",
			});
		} finally {
			await sampler.dispose();
		}
	});
	it("reports no Windows load average instead of Node's fabricated zeros", async () => {
		const sampler = await samplerFor("win32");
		try {
			const snapshot = await sampler.sample();
			expect(snapshot.loadAverage).toEqual([]);
			expect(snapshot.coverage.reasons).toEqual(["unsupported-platform"]);
		} finally {
			await sampler.dispose();
		}
	});
	it("flags an overrun scan and refuses a non-advancing monotonic interval under default limits", async () => {
		const sampler = await samplerFor("freebsd", undefined, null);
		const now = vi.spyOn(performance, "now");
		try {
			// Clock reads: scan start, the process Budget (built after host memory), then everything later.
			// The default 250 ms scan starts at 1000 and finishes 1 ms past its deadline.
			now.mockReturnValueOnce(1000).mockReturnValueOnce(1000).mockReturnValue(1251);
			const overrun = await sampler.sample();
			expect(overrun.durationMs).toBe(251);
			expect(overrun.coverage).toMatchObject({ complete: false, reasons: ["unsupported-platform", "deadline"] });
			// A clock that did not advance since the last start is no interval, even though cores look idle.
			now.mockReturnValue(1000);
			expect((await sampler.sample()).cpu).toEqual({ state: "warming", reason: "invalid monotonic interval" });
		} finally {
			now.mockRestore();
			await sampler.dispose();
		}
	});
	it("looks up CLK_TCK once per sampler and measures Linux process CPU from the second scan", async () => {
		const spawn = linuxBoundaries(2);
		const sampler = await samplerFor("linux", spawn);
		try {
			await sampler.sample();
			const second = await sampler.sample();
			// Fixture stat reports 20 + 30 ticks both times: an authenticated, idle interval.
			expect(second.processes).toEqual([
				expect.objectContaining({ pid: FIXTURE_PID, identity: "12:77", cpu: { state: "available", value: 0 } }),
			]);
			expect(second.coverage).toMatchObject({ complete: true, reasons: [] });
			expect(spawn).toHaveBeenCalledOnce();
		} finally {
			await sampler.dispose();
		}
	});
	describe("Darwin host memory budget", () => {
		/**
		 * Fixed helpers where `vm_stat` stalls (until killed, or `stallMs`) and the rest answer at once.
		 * @param stdout Fixture stdout per fixed helper executable.
		 * @param stallMs Milliseconds `vm_stat` takes before answering, or `Infinity` to never answer.
		 * @returns Spawn fake whose `kill` closes the child like a SIGKILLed process.
		 */
		function stalledVmStat(stdout: Readonly<Record<string, string>>, stallMs: number) {
			return vi.fn((executable: string, _args: string[]) => {
				const child = Object.assign(new EventEmitter(), {
					kill: () => {
						queueMicrotask(() => child.emit("close", null));
						return true;
					},
					stderr: new EventEmitter(),
					stdout: new EventEmitter(),
				});
				const answer = () => {
					child.stdout.emit("data", Buffer.from(stdout[executable] ?? ""));
					child.emit("close", 0);
				};
				if (executable !== "/usr/bin/vm_stat") queueMicrotask(answer);
				else if (Number.isFinite(stallMs)) setTimeout(answer, stallMs);
				return child;
			});
		}
		/** The committed same-second real capture: its vm_stat text and its swapusage row. */
		async function capture() {
			const text = await readFile(new URL("./fixtures/darwin-kernel-window.txt", import.meta.url), "utf8");
			const swap = text.split("\n").find((line) => line.startsWith("vm.swapusage:")) ?? "";
			return { vm: text, swap: `${swap}\n` };
		}
		const PS = "2147483647 1 Sat Oct  3 01:49:05 2026 0:01.25 42 fixture\n";
		// Scan window well clear of scheduler noise on a loaded host; only the memory phase is shortened per test.
		const OPTIONS = { maxBytes: 65_536, maxDurationMs: 1000, maxMemoryDurationMs: 2000, maxPids: 8 };

		it("reads the same-second A+W+C capture and its swap while the process scan has a far smaller budget", async () => {
			const { vm, swap } = await capture();
			// vm_stat answers after a 300ms process scan window: under the old shared budget it was killed.
			const spawn = stalledVmStat({ "/usr/bin/vm_stat": vm, "/usr/sbin/sysctl": swap, "/bin/ps": PS }, 600);
			const sampler = await samplerFor("darwin", spawn, { ...OPTIONS, maxDurationMs: 300 }, 16 * 1024 ** 3);
			try {
				const snapshot = await sampler.sample();
				expect(snapshot.memory.usage).toEqual({
					state: "available",
					value: {
						usedBytes: 12061147136,
						availableBytes: 16 * 1024 ** 3 - 12061147136,
						basis: "app+wired+compressed",
						appBytes: 3294527488,
						wiredBytes: 2806333440,
						compressedBytes: 5960286208,
						cachedBytes: 3607904256,
						freePagesBytes: expect.any(Number),
					},
				});
				expect(snapshot.memory.swap).toEqual({
					state: "available",
					value: { usedBytes: Math.round(3490.88 * 1024 ** 2), totalBytes: expect.any(Number) },
				});
				expect(snapshot.coverage.reasons).not.toContain("deadline");
			} finally {
				await sampler.dispose();
			}
		});

		it("takes swap and pressure from one sysctl spawn and reports each independently", async () => {
			const capture = await readFile(new URL("./fixtures/darwin-memory-capture.txt", import.meta.url), "utf8");
			const vm = captured(capture, "vm_stat");
			const sysctl = captured(capture, SYSCTL_HEADING);
			/**
			 * Run one Darwin sample against fixed helper answers.
			 * @param sysctlText What the fake sysctl prints.
			 * @returns The sampled memory and every helper spawn.
			 */
			const run = async (sysctlText: string) => {
				const spawn = helper({ "/usr/bin/vm_stat": vm, "/usr/sbin/sysctl": sysctlText, "/bin/ps": PS });
				const sampler = await samplerFor("darwin", spawn, OPTIONS, 16 * 1024 ** 3);
				try {
					return { memory: (await sampler.sample()).memory, spawns: spawn.mock.calls };
				} finally {
					await sampler.dispose();
				}
			};
			const full = await run(sysctl);
			expect(full.memory.pressureLevel).toEqual({ state: "available", value: "normal" });
			expect(full.memory.swap?.state).toBe("available");
			expect(
				full.spawns
					.filter(([executable]) => executable === "/usr/sbin/sysctl")
					.map(([executable, args]) => [executable, args]),
			).toEqual([["/usr/sbin/sysctl", ["-i", "vm.swapusage", "kern.memorystatus_vm_pressure_level"]]]);
			const noLevel = await run("vm.swapusage: total = 2048.00M  used = 1024.50M  free = 1023.50M\n");
			expect(noLevel.memory.pressureLevel?.state).toBe("unavailable");
			expect(noLevel.memory.swap?.state).toBe("available");
			expect(noLevel.memory.usage?.state).toBe("available");
			const noSwap = await run("kern.memorystatus_vm_pressure_level: 4\n");
			expect(noSwap.memory.pressureLevel).toEqual({ state: "available", value: "critical" });
			expect(noSwap.memory.swap?.state).toBe("unavailable");
		});

		it("makes memory unavailable, never another basis, when vm_stat misses its own budget mid-run", async () => {
			const { vm, swap } = await capture();
			const spawn = stalledVmStat(
				{ "/usr/bin/vm_stat": vm, "/usr/sbin/sysctl": swap, "/bin/ps": PS },
				Number.POSITIVE_INFINITY,
			);
			const sampler = await samplerFor("darwin", spawn, { ...OPTIONS, maxMemoryDurationMs: 20 }, 16 * 1024 ** 3);
			try {
				const snapshot = await sampler.sample();
				expect(snapshot.memory.usage?.state).toBe("unavailable");
				// Nothing is invented from free pages. `swap` is not asserted: a timer firing a hair before the
				// monotonic deadline can still admit sysctl, which is harmless either way.
				expect(spawn.mock.calls.map(([executable]) => executable)).toContain("/bin/ps");
				// The exhausted memory budget is not the process list's problem: ps ran in its own full window.
				expect(snapshot.processes.map((p) => p.name)).toEqual(["fixture"]);
				expect(snapshot.coverage.reasons).toEqual([]);
				expect(snapshot.coverage.complete).toBe(true);
			} finally {
				await sampler.dispose();
			}
		});
	});
	it("reports Darwin memory, swap, footprint and native CPU through fixed helpers and injected FFI on any host", async () => {
		const FIXTURE_DARWIN_PID = 2147483647;
		const FIXTURE_PAGE_BYTES = 4096;
		const FIXTURE_RSS_BYTES = 8192;
		const FIXTURE_FOOTPRINT_BYTES = 12288;
		const close = vi.fn();
		// Independent LP64 layouts: rusage_info_v0 resident 64, footprint 72, start ticks 80;
		// proc_bsdinfo pid 12, ppid 16, p_comm 48, start seconds 120, sizeof 136.
		const native: NativeCalls = {
			close,
			timebase: (buffer) => {
				buffer.writeUInt32LE(1, 0);
				buffer.writeUInt32LE(1, 4);
				return 0;
			},
			usage: (_pid, buffer) => {
				buffer.writeBigUInt64LE(BigInt(FIXTURE_RSS_BYTES), 64);
				buffer.writeBigUInt64LE(BigInt(FIXTURE_FOOTPRINT_BYTES), 72);
				buffer.writeBigUInt64LE(5n, 80);
				return 0;
			},
			bsd: (pid, buffer) => {
				buffer.writeUInt32LE(pid, 12);
				buffer.writeUInt32LE(1, 16);
				buffer.write("fixture", 48, "latin1");
				buffer.writeBigUInt64LE(1_700_000_000n, 120);
				return 136;
			},
		};
		vi.doMock("../src/darwin.js", async () => {
			const actual = await vi.importActual<typeof import("../src/darwin.js")>("../src/darwin.js");
			return {
				...actual,
				darwinNativeProcesses: (rows: ProcessCounter[], budget: Budget) =>
					actual.darwinNativeProcesses(rows, budget, () => native),
			};
		});
		const spawn = helper({
			"/bin/ps": `${FIXTURE_DARWIN_PID} 1 Sat Oct  3 01:49:05 2026 0:01.25 42 fixture\n`,
			"/usr/bin/vm_stat": [
				`Mach Virtual Memory Statistics: (page size of ${FIXTURE_PAGE_BYTES} bytes)`,
				"Pages free:                                       1.",
				"Pages speculative:                                1.",
				"File-backed pages:                                3.",
				"Anonymous pages:                                  2.",
				"Pages purgeable:                                  0.",
				"Pages wired down:                                 1.",
				"Pages occupied by compressor:                     0.",
				"",
			].join("\n"),
			"/usr/sbin/sysctl": [
				"vm.swapusage: total = 1024.00M  used = 256.00M  free = 768.00M  (encrypted)",
				"kern.memorystatus_vm_pressure_level: 2",
				"",
			].join("\n"),
		});
		const sampler = await samplerFor("darwin", spawn);
		try {
			const first = await sampler.sample();
			// (2 anonymous - 0 purgeable + 1 wired + 0 compressor) pages * 4096 bytes/page.
			expect(first.memory).toEqual({
				totalBytes: FIXTURE_MEMORY_TOTAL_BYTES,
				freeBytes: FIXTURE_MEMORY_FREE_BYTES,
				usage: {
					state: "available",
					value: {
						usedBytes: 12288,
						availableBytes: 4096,
						basis: "app+wired+compressed",
						appBytes: 8192,
						wiredBytes: 4096,
						compressedBytes: 0,
						cachedBytes: 12288,
						freePagesBytes: 8192,
					},
				},
				swap: { state: "available", value: { usedBytes: 256 * 1024 ** 2, totalBytes: 1024 * 1024 ** 2 } },
				pressureLevel: { state: "available", value: "warn" },
			});
			expect(first.processes).toEqual([
				{
					pid: FIXTURE_DARWIN_PID,
					parentPid: 1,
					name: "fixture",
					identity: expect.stringContaining(`${FIXTURE_DARWIN_PID}:native:5:1700000000:0:1:`),
					rssBytes: FIXTURE_RSS_BYTES,
					footprint: { state: "available", value: FIXTURE_FOOTPRINT_BYTES },
					cpu: { state: "warming", reason: "initial sample or PID reused" },
				},
			]);
			expect(first.coverage).toMatchObject({ complete: true, reasons: [] });
			expect((await sampler.sample()).processes[0]?.cpu).toEqual({ state: "available", value: 0 });
			expect(close).toHaveBeenCalledTimes(2);
			expect(spawn.mock.calls.map(([executable]) => executable)).toEqual([
				"/usr/bin/vm_stat",
				"/usr/sbin/sysctl",
				"/bin/ps",
				"/usr/bin/vm_stat",
				"/usr/sbin/sysctl",
				"/bin/ps",
			]);
		} finally {
			await sampler.dispose();
		}
	});
});

describe("reloaded native decoder", () => {
	it("rejects cumulative CPU counters that move backwards", async () => {
		const { darwinNativeCounter } = await import("../src/darwin.js");
		const before = Buffer.alloc(RUSAGE_INFO_V0_BYTES);
		const after = Buffer.alloc(RUSAGE_INFO_V0_BYTES);
		const bsd = Buffer.alloc(PROC_BSDINFO_BYTES);
		bsd.writeUInt32LE(ROLLBACK_PID, PROC_BSDINFO_PID_OFFSET);
		bsd.writeBigUInt64LE(ROLLBACK_START_TICKS, PROC_BSDINFO_START_SECONDS_OFFSET);
		before.writeBigUInt64LE(ROLLBACK_BEFORE_USER_TICKS, RUSAGE_USER_TICKS_OFFSET);
		after.writeBigUInt64LE(ROLLBACK_AFTER_USER_TICKS, RUSAGE_USER_TICKS_OFFSET);
		before.writeBigUInt64LE(ROLLBACK_START_TICKS, RUSAGE_START_TICKS_OFFSET);
		after.writeBigUInt64LE(ROLLBACK_START_TICKS, RUSAGE_START_TICKS_OFFSET);
		expect(darwinNativeCounter(ROLLBACK_PID, before, bsd, after, 1, 1)).toBeNull();
	});
});

describe("real local sampler", () => {
	it("samples the actual host twice with explicit platform semantics", async () => {
		const sampler = createResourceSampler({ maxDurationMs: 2000 });
		try {
			const first = await sampler.sample();
			expect(first.cpu.state).toBe("warming");
			await delay(60);
			const second = await sampler.sample();
			expect(second.wallTimeMs).toBeGreaterThan(0);
			expect(second.monotonicTimeMs).toBeGreaterThan(first.monotonicTimeMs);
			expect(second.cpu.state).toBe("available");
			if (second.cpu.state === "available") {
				expect(second.cpu.value).toBeGreaterThanOrEqual(0);
				expect(second.cpu.value).toBeLessThanOrEqual(100);
			}
			expect(second.processes.some((entry) => entry.pid === process.pid)).toBe(true);
			const own = second.processes.find((entry) => entry.pid === process.pid);
			const native =
				process.platform === "darwin" &&
				(Boolean(process.versions.bun) || Number(process.versions.node.split(".")[0]) >= 26);
			expect(own?.cpu.state).toBe(process.platform === "linux" || native ? "available" : "unavailable");
			if (native) expect(own?.footprint?.state).toBe("available");
			expect(second.coverage.bytesRead).toBeLessThanOrEqual(2_097_152);
			if (process.platform === "darwin") {
				expect(second.memory.usage?.state).toBe("available");
				expect(second.memory.swap?.state).toBe("available");
			} else {
				expect(second.memory.usage).toBeUndefined();
				expect(second.memory.swap).toBeUndefined();
			}
			console.info(
				JSON.stringify({
					platform: second.platform,
					durationMs: second.durationMs,
					coverage: second.coverage,
					cpu: second.cpu,
					ownProcessCpu: own?.cpu,
				}),
			);
		} finally {
			await sampler.dispose();
		}
	});
	it("exposes partial PID coverage, rejects overlap/cancellation and awaits disposal", async () => {
		const sampler = createResourceSampler({ maxPids: 1 });
		const first = sampler.sample();
		await expect(sampler.sample()).rejects.toThrow("active sample");
		const result = await first;
		expect(result.processes.length).toBeLessThanOrEqual(1);
		expect(result.coverage.complete).toBe(false);
		expect(result.coverage.reasons).toContain("pid-limit");
		const controller = new AbortController();
		controller.abort();
		await expect(sampler.sample(controller.signal)).rejects.toThrow();
		const pending = sampler.sample();
		const rejected = expect(pending).rejects.toThrow();
		await sampler.dispose();
		await rejected;
		await sampler.dispose();
		await expect(sampler.sample()).rejects.toThrow("disposed");
	});
	it("rejects unsafe budgets before doing I/O", () => {
		for (const maxPids of [0, -1, 1.5, Number.NaN, 16385])
			expect(() => createResourceSampler({ maxPids })).toThrow(RangeError);
		expect(() => createResourceSampler({ maxBytes: 1 })).toThrow(RangeError);
		expect(() => createResourceSampler({ maxDurationMs: Number.POSITIVE_INFINITY })).toThrow(RangeError);
		for (const maxMemoryDurationMs of [9, 5001, 1.5, Number.NaN])
			expect(() => createResourceSampler({ maxMemoryDurationMs })).toThrow(RangeError);
	});
});

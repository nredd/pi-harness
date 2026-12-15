import { type ChildProcess, execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFileSync, realpathSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	createResourceSampler,
	type ProcessSample,
	type ResourceSampler,
	type ResourceSnapshot,
	type SamplerOptions,
} from "@nredd/pi-resource-sampler";
import { createRecordingContext } from "@nredd/pi-test-lib/pi";
import { describe, expect, it } from "vitest";
import { type ResourceSnapshotOptions, registerResourceTools, resourceSnapshot } from "../../src/resource/index.ts";
import {
	describeProcessLoss,
	firstBadProcessField,
	type HostProbes,
	probeHost,
} from "../fixtures/process-diagnostics.ts";
import { createToolHost } from "../fixtures/tool-host.ts";

it("attempts the default Linux memory read and keeps optional failures null off Linux", async () => {
	// The real `MemAvailable` must fit the reported total, or it is rejected as nonsense: use a huge total.
	const fake = fakeSampler(fixture("linux", [], { memory: { totalBytes: 2 ** 50, freeBytes: 4_000 } }));
	const result = await resourceSnapshot(1, { createSampler: fake.createSampler }, undefined, INTERVAL_MS);
	if (process.platform === "linux") {
		expect(result.memory.availableBytes).toBeGreaterThan(0);
		expect(result.memory.usedBytes).toBeGreaterThan(0);
	} else expect(result.memory.availableBytes).toBeNull();
	expect(fake.state.disposed).toBe(1);
});

const execFileAsync = promisify(execFile);
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const INTERVAL_MS = 100;
const nativeDarwinCpu =
	process.platform === "darwin" &&
	(Boolean(process.versions.bun) ||
		Number(process.versions.node.split(".")[0]) > 26 ||
		(Number(process.versions.node.split(".")[0]) === 26 && Number(process.versions.node.split(".")[1]) >= 1));
/** What sampler 0.2.1 reports for a child exec'd from `process.execPath`: Darwin `p_comm` holds 16 bytes. */
const EXECUTABLE = basename(realpathSync(process.execPath)).slice(0, process.platform === "darwin" ? 16 : undefined);

const DARWIN_TOTAL = 17_179_869_184;
/** Synthetic Darwin accounting (16 KiB pages, invented counters): used = app + wired + compressed. */
const darwinUsage = () => ({
	usedBytes: 11_583_488_000,
	availableBytes: DARWIN_TOTAL - 11_583_488_000,
	basis: "app+wired+compressed",
	appBytes: 4_046_848_000,
	wiredBytes: 2_621_440_000,
	compressedBytes: 4_915_200_000,
	cachedBytes: 2_998_272_000,
	freePagesBytes: 425_984_000,
});
/**
 * `memory` as the pinned `0.3.0` sampler reports it. The cast keeps the fixture independent of the exact
 * published types; the code under test must read them defensively either way.
 */
const samplerMemory = () =>
	({
		totalBytes: DARWIN_TOTAL,
		freeBytes: 1024 ** 3,
		usage: { state: "available", value: darwinUsage() },
		swap: { state: "available", value: { usedBytes: 1_074_266_112, totalBytes: 2 * 1024 ** 3 } },
		pressureLevel: { state: "available", value: "normal" },
	}) as ResourceSnapshot["memory"];
/** `memory` exactly as the older `0.2.1` sampler reports it: used/available only, no categories, swap or level. */
const legacySamplerMemory = () =>
	({
		totalBytes: DARWIN_TOTAL,
		freeBytes: 1024 ** 3,
		usage: {
			state: "available",
			value: {
				usedBytes: 11_583_488_000,
				availableBytes: DARWIN_TOTAL - 11_583_488_000,
				basis: "app+wired+compressed",
			},
		},
	}) as ResourceSnapshot["memory"];

function proc(pid: number, rssBytes: number, cpu: ProcessSample["cpu"], name = "node"): ProcessSample {
	return { pid, parentPid: 1, name, identity: `${pid}:1`, rssBytes, cpu };
}

const measured = (value: number): ProcessSample["cpu"] => ({ state: "available", value });
const warming: ProcessSample["cpu"] = { state: "warming", reason: "initial sample or PID reused" };
const darwinCpu: ProcessSample["cpu"] = { state: "unavailable", reason: "ps start identity precision is one second" };

function fixture(platform: string, processes: ProcessSample[], overrides: Partial<ResourceSnapshot> = {}) {
	return (monotonicTimeMs: number): ResourceSnapshot => ({
		version: 1,
		platform,
		wallTimeMs: 1_700_000_000_000 + monotonicTimeMs,
		monotonicTimeMs,
		durationMs: 5,
		cpu: monotonicTimeMs === 0 ? { state: "warming", reason: "initial" } : { state: "available", value: 37.5 },
		logicalCpus: 8,
		loadAverage: platform === "win32" ? [] : [1.25, 2.5, 3.75],
		memory: { totalBytes: 16_000, freeBytes: 4_000 },
		processes,
		coverage: {
			complete: true,
			enumerated: processes.length,
			sampled: processes.length,
			skipped: 0,
			bytesRead: 10,
			reasons: [],
		},
		pressure:
			platform === "linux"
				? {
						source: "linux-psi",
						memory: {
							state: "available",
							value: { some: { avg10: 0.42, avg60: 0.1, avg300: 0.01, total: 1 }, full: null },
						},
					}
				: { source: "unsupported", reason: "no comparable native PSI metric on this platform" },
		...overrides,
	});
}

/** Fake sampler recording its options, sample signals and disposal; `disposeFailure` makes disposal reject. */
function fakeSampler(
	make: (monotonicTimeMs: number) => ResourceSnapshot,
	fail?: Error,
	disposeFailure?: Error,
	disposeThrowsSync = false,
) {
	const state = { options: undefined as SamplerOptions | undefined, samples: 0, disposed: 0 };
	const createSampler = (options: SamplerOptions): ResourceSampler => {
		state.options = options;
		return {
			async sample(signal) {
				signal?.throwIfAborted();
				if (fail && state.samples === 1) throw fail;
				return make(state.samples++ * 120);
			},
			dispose() {
				state.disposed++;
				if (disposeFailure && disposeThrowsSync) throw disposeFailure;
				return disposeFailure ? Promise.reject(disposeFailure) : Promise.resolve();
			},
		};
	};
	return { state, createSampler };
}

function options(make: (monotonicTimeMs: number) => ResourceSnapshot, extra: ResourceSnapshotOptions = {}) {
	const fake = fakeSampler(make);
	const resolved: ResourceSnapshotOptions = {
		createSampler: fake.createSampler,
		readFile: async (path) => {
			if (path === "/proc/meminfo") return "MemAvailable:       9 kB\n";
			throw new Error("unexpected path");
		},
		...extra,
	};
	return { fake, resolved };
}

/** Spy on the real published sampler: its raw samples, and its disposal. */
function realSampler(lose: ReadonlySet<number> = new Set(), deadlineScan?: number) {
	const state = { disposed: 0, samples: [] as ResourceSnapshot[] };
	const createSampler = (samplerOptions: SamplerOptions): ResourceSampler => {
		const sampler = createResourceSampler(samplerOptions);
		return {
			async sample(signal) {
				const pending = sampler.sample(signal);
				if (state.samples.length === deadlineScan) {
					const deadline = performance.now() + (samplerOptions.maxDurationMs ?? 1000) + 20;
					while (performance.now() < deadline) {
						/* Exhaust the real producer's scan budget, not an injected deadline snapshot. */
					}
				}
				const observed = await pending;
				// Linux can also lose its clock-tick probe when the deadline expires. Force that second
				// reason on every host so the child-discovery control covers the actual CI failure. Sampler 0.3.0
				// starts the Darwin process-scan window only after its separate host-memory read, so blocking the
				// event loop no longer exhausts it there: model that scan as the deadline-truncated listing. Linux
				// keeps the producer's own deadline and listing.
				const atDeadline = state.samples.length === deadlineScan;
				const darwin = process.platform === "darwin";
				const real = !atDeadline
					? observed
					: {
							...observed,
							...(darwin ? { processes: [] } : {}),
							coverage: {
								...observed.coverage,
								complete: false,
								reasons: [
									...new Set([
										...observed.coverage.reasons,
										...(darwin ? ["deadline"] : []),
										"clock-ticks-unavailable",
									]),
								],
							},
						};
				const sample = lose.has(state.samples.length)
					? {
							...real,
							processes: [],
							coverage: { ...real.coverage, complete: false, reasons: ["process-collection-unavailable"] },
						}
					: real;
				state.samples.push(sample);
				return sample;
			},
			async dispose() {
				state.disposed++;
				await sampler.dispose();
			},
		};
	};
	return { state, createSampler };
}

/**
 * Spawn a real idle child and check the tool's window against the sampler's own full scans. `lose` holds 0-based scan
 * indexes whose listing is replaced by a `process-collection-unavailable` scan. `deadlineScan` exhausts one real
 * scan's budget on Linux and models that deadline-truncated scan on Darwin. These controls model failure classes, not the unrecorded errno of the WSL incident.
 */
async function checkRealChildDiscovery(lose: ReadonlySet<number>, deadlineScan?: number): Promise<void> {
	// Idle and small: inclusion is asserted against the sampler's full unranked scan, not a host-dependent top-50
	// rank. The scan need not be complete (a process exiting mid-scan marks it partial); the known child must be
	// in it, and a miss reports the coverage so a truncated scan is never mistaken for a missing child.
	const child = spawn(process.execPath, ["-e", "console.log('ready'); setInterval(() => {}, 1 << 30)"], {
		stdio: ["ignore", "pipe", "ignore"],
	});
	await supervise(child, 5000, async () => {
		const pid = child.pid;
		if (pid === undefined) throw new Error("child did not start");
		const real = realSampler(lose, deadlineScan);
		const snapshot = await resourceSnapshot(50, { createSampler: real.createSampler }, undefined, 200);
		expect(real.state.disposed).toBe(1);
		expect(real.state.samples.length).toBeLessThanOrEqual(4);
		// Resampling slides the reported window to the last two scans; earlier scans may be the lost ones.
		const baseline = real.state.samples.at(-2);
		const raw = real.state.samples.at(-1);
		if (baseline === undefined || raw === undefined || snapshot.processes.status !== "available") {
			const reason = snapshot.processes.status === "unavailable" ? snapshot.processes.reason : "missing sample pair";
			throw new Error(
				`${await describeProcessLoss("processes", reason, real.state.samples)}\nchild ${pid}: exitCode=${child.exitCode}, signalCode=${child.signalCode}`,
			);
		}
		const earlier = JSON.stringify(real.state.samples.slice(0, -2).map((sample) => sample.coverage));
		expect(lose.size === 0 || real.state.samples.length > 2, "injected loss did not force a resample").toBe(true);
		// A failed baseline collection leaves every end-scan process warming; name that cause, not the symptom.
		// Sampler 0.2.1 removes the known /proc iterator race; collection failures still require a healthy pair.
		expect(baseline.coverage.reasons, `baseline of the reported window; earlier scans ${earlier}`).not.toContain(
			"process-collection-unavailable",
		);
		expect(raw.coverage.reasons, `end scan of the reported window; earlier scans ${earlier}`).not.toContain(
			"process-collection-unavailable",
		);
		const found = raw.processes.find((entry) => entry.pid === pid);
		expect(
			found,
			`child ${pid} absent from ${raw.processes.length} sampled processes, coverage ${JSON.stringify(raw.coverage)}, earlier scans ${earlier}`,
		).toBeDefined();
		expect(found?.parentPid).toBe(process.pid);
		// The kernel's executable basename (`node`), not Linux comm (`node-MainThread`) or a path.
		expect(found?.name).toBe(EXECUTABLE);
		const ps = await execFileAsync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], { env: { LC_ALL: "C" } });
		expect(Number(ps.stdout.trim())).toBe(found?.parentPid);
		// Native samplers measure the known child after a baseline; unsupported Darwin retains the RSS fallback.
		expect(found?.cpu.state).toBe(process.platform === "linux" || nativeDarwinCpu ? "available" : "unavailable");
		// The bounded tool output is exactly a projection of that same scan.
		const { entries } = snapshot.processes;
		expect(entries).toHaveLength(Math.min(50, raw.processes.length));
		const byPid = new Map(raw.processes.map((entry) => [entry.pid, entry]));
		for (const entry of entries) {
			const source = byPid.get(entry.pid);
			expect(entry).toEqual({
				pid: source?.pid,
				parentPid: source?.parentPid,
				cpu: source?.cpu,
				rssBytes: source?.rssBytes,
				executable: source?.name,
			});
		}
		if (raw.processes.length <= 50) expect(entries.map((entry) => entry.pid)).toContain(pid);
	});
}

/** Wait for this exact child's exit status, never a reusable PID probe, for at most `ms`. */
async function exitedWithin(child: ChildProcess, ms: number): Promise<boolean> {
	if (child.exitCode !== null || child.signalCode !== null) return true;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			once(child, "exit").then(() => true),
			new Promise<false>((resolve) => {
				timer = setTimeout(() => resolve(false), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Reap after the caller's SIGKILL with a deadline, rather than hanging the test worker. */
async function exited(child: ChildProcess): Promise<void> {
	if (child.pid === undefined) return;
	if (!(await exitedWithin(child, 2000))) throw new Error(`child ${child.pid} survived SIGKILL`);
}

/** Resolve a readiness line; reject silent, exited and unspawnable fixtures within `ms`. */
function ready(child: ChildProcess, ms: number): Promise<void> {
	return new Promise((resolve, reject) => {
		let output = "";
		const finish = (error?: Error) => {
			clearTimeout(timer);
			child.stdout?.off("data", data);
			child.off("exit", exit);
			child.off("error", finish);
			if (error) reject(error);
			else resolve();
		};
		const data = (chunk: Buffer) => {
			output += chunk.toString("utf8");
			if (output.includes("ready\n")) finish();
		};
		const exit = () => finish(new Error("child exited before readiness"));
		const timer = setTimeout(() => finish(new Error(`child not ready within ${ms} ms`)), ms);
		child.stdout?.on("data", data);
		child.once("exit", exit);
		child.once("error", finish);
	});
}

/** Own startup and work under the same cleanup boundary; preserve a simultaneous cleanup failure. */
async function supervise(child: ChildProcess, ms: number, body: () => Promise<void>): Promise<void> {
	let failure: { error: unknown } | undefined;
	try {
		await ready(child, ms);
		await body();
	} catch (error) {
		failure = { error };
	}
	try {
		child.kill("SIGKILL");
		await exited(child);
	} catch (cleanup) {
		if (failure) throw new AggregateError([failure.error, cleanup], "fixture and cleanup failed");
		throw cleanup;
	}
	if (failure) throw failure.error;
}

/** Live direct children of this process from an independent `ps`, excluding that `ps` itself. */
function directChildren(): number[] {
	const ps = spawnSync("/bin/ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8", env: { LC_ALL: "C" } });
	if (ps.status !== 0) throw new Error(`ps failed: ${ps.status}`);
	return ps.stdout
		.trim()
		.split("\n")
		.map((line) => line.trim().split(/\s+/).map(Number))
		.filter(([pid, ppid]) => ppid === process.pid && pid !== ps.pid)
		.map(([pid]) => pid as number);
}

describe("resource fixture ownership", () => {
	it.each([
		["silent", "setInterval(() => {}, 1000)"],
		["partial readiness", "process.stdout.write('rea'); setInterval(() => {}, 1000)"],
	])("reaps a real %s child after bounded readiness failure", async (_name, script) => {
		const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
		const started = performance.now();
		await expect(supervise(child, 300, async () => {})).rejects.toThrow("child not ready within 300 ms");
		expect(child.signalCode).toBe("SIGKILL");
		expect(performance.now() - started).toBeLessThan(3000);
	});

	it("retains a real child's exit status before readiness", async () => {
		const child = spawn(process.execPath, ["-e", "process.exit(7)"], { stdio: ["ignore", "pipe", "ignore"] });
		await expect(supervise(child, 5000, async () => {})).rejects.toThrow("child exited before readiness");
		expect(child.exitCode).toBe(7);
		expect(child.signalCode).toBeNull();
	});

	it("handles an actual spawn error without waiting for readiness", async () => {
		const child = spawn(`/nonexistent-resource-fixture-${randomBytes(16).toString("hex")}`, [], {
			stdio: ["ignore", "pipe", "ignore"],
		});
		await expect(supervise(child, 5000, async () => {})).rejects.toThrow("ENOENT");
		expect(child.pid).toBeUndefined();
	});

	it("reaps a real ready child when the body fails", async () => {
		const child = spawn(process.execPath, ["-e", "console.log('ready'); setInterval(() => {}, 1000)"], {
			stdio: ["ignore", "pipe", "ignore"],
		});
		const primary = new Error("injected body failure");
		await expect(
			supervise(child, 5000, async () => {
				throw primary;
			}),
		).rejects.toBe(primary);
		expect(child.signalCode).toBe("SIGKILL");
	});
});

describe("resource_snapshot on the real host through the published sampler", () => {
	it("resolves the exact registry sampler, never the workspace copy", async () => {
		const manifest = JSON.parse(await readFile(join(PACKAGE_ROOT, "package.json"), "utf8"));
		const version = manifest.dependencies["@nredd/pi-resource-sampler"];
		expect(version).toMatch(/^\d+\.\d+\.\d+$/);
		const { stdout } = await execFileAsync(
			process.execPath,
			["--input-type=module", "-e", "console.log(import.meta.resolve('@nredd/pi-resource-sampler'))"],
			{ cwd: PACKAGE_ROOT },
		);
		const resolved = fileURLToPath(stdout.trim());
		const installed = join(PACKAGE_ROOT, "node_modules", "@nredd", "pi-resource-sampler");
		expect(resolved).toBe(join(installed, "dist", "index.js"));
		expect((await lstat(installed)).isSymbolicLink()).toBe(false);
		expect(JSON.parse(await readFile(join(installed, "package.json"), "utf8")).version).toBe(version);
	});

	it("reports a real registry producer's interrupted Linux enumeration through the tool schema", async () => {
		// The disposable Node process forces Linux and injects an EACCES from the published producer's
		// names-only /proc readdir. On macOS this models the Linux path; it is not a native Linux execution.
		const { stdout } = await execFileAsync("node", [join(PACKAGE_ROOT, "tests", "fixtures", "resource-producer.mjs")], {
			cwd: PACKAGE_ROOT,
		});
		const output = JSON.parse(stdout);
		expect(output.samples).toHaveLength(4);
		for (const sample of output.samples) {
			expect(sample.processes).toBe(0);
			expect(sample.coverage.reasons).toContain("process-collection-unavailable");
		}
		expect(output.result.processes).toEqual({
			status: "unavailable",
			reason: "process metadata unavailable (process-collection-unavailable)",
		});
		expect(output.text).toContain("process metadata unavailable (process-collection-unavailable)");
	});

	it("reports a real registry producer's exhausted scan budget through the tool schema", async () => {
		const samples: ResourceSnapshot[] = [];
		const mock = createToolHost();
		registerResourceTools(mock.pi, {
			createSampler() {
				const sampler = createResourceSampler({ maxDurationMs: 10 });
				let count = 0;
				return {
					async sample(signal) {
						const pending = sampler.sample(signal);
						// Hold every scan after the baseline: a resample (lost listing) must still end on an over-budget scan.
						if (++count >= 2) {
							const deadline = performance.now() + 30;
							while (performance.now() < deadline) {
								/* Hold the event loop past the producer budget. */
							}
						}
						const sample = await pending;
						samples.push(sample);
						return sample;
					},
					dispose: () => sampler.dispose(),
				};
			},
		});
		const result = await mock.call("resource_snapshot", { process_limit: 50, interval_ms: INTERVAL_MS }, "/tmp");
		const snapshot = result.structuredContent as Awaited<ReturnType<typeof resourceSnapshot>>;
		const final = samples.at(-1);
		expect(final?.coverage.complete).toBe(false);
		expect(final?.coverage.reasons).toContain("deadline");
		if (snapshot.processes.status === "unavailable") expect(snapshot.processes.reason).toContain("deadline");
		else {
			expect(snapshot.processes.truncated).toBe(true);
			expect(snapshot.processes.coverage.reasons).toContain("deadline");
		}
		expect(mock.text(result)).toContain(snapshot.processes.status === "unavailable" ? "deadline" : "truncated=true");
	});

	it.each(["process-collection-unavailable", "deadline"])(
		"reports %s through tool execution and output schema",
		async (reason) => {
			const fake = fakeSampler(
				fixture("linux", [], {
					coverage: { complete: false, enumerated: 0, sampled: 0, skipped: 0, bytesRead: 0, reasons: [reason] },
				}),
			);
			const mock = createToolHost();
			registerResourceTools(mock.pi, { createSampler: fake.createSampler });
			const result = await mock.call("resource_snapshot", { process_limit: 50, interval_ms: INTERVAL_MS }, "/tmp");
			const snapshot = result.structuredContent as Awaited<ReturnType<typeof resourceSnapshot>>;
			expect(snapshot.processes).toEqual({ status: "unavailable", reason: `process metadata unavailable (${reason})` });
			expect(mock.text(result)).toContain(`process metadata unavailable (${reason})`);
			expect(fake.state.disposed).toBe(1);
		},
	);

	describe("transient process-collection failures", () => {
		const interrupted = {
			complete: false,
			enumerated: 0,
			sampled: 0,
			skipped: 0,
			bytesRead: 0,
			reasons: ["process-collection-unavailable"],
		};
		/** Scripted sampler: sample N yields `script[N]` (`true` = healthy scan, `false` = interrupted scan). */
		function scripted(script: boolean[]) {
			const state = { samples: 0, disposed: 0 };
			const createSampler = (): ResourceSampler => ({
				async sample() {
					const healthy = script[Math.min(state.samples, script.length - 1)];
					const at = state.samples++ * 120;
					return healthy
						? fixture("linux", [proc(7, 100, measured(5))])(at)
						: fixture("linux", [], { coverage: interrupted })(at);
				},
				async dispose() {
					state.disposed++;
				},
			});
			return { state, createSampler };
		}

		it.each([
			["the second scan", [true, false, true, true], 4],
			["the baseline scan", [false, true, true], 3],
		])("resamples after an interrupted %s instead of losing process metadata", async (_name, script, count) => {
			const fake = scripted(script);
			const snapshot = await resourceSnapshot(5, { createSampler: fake.createSampler }, undefined, INTERVAL_MS);
			expect(fake.state.samples).toBe(count);
			// The window slides to the latest pair, 120 ms apart in the fixture clock.
			expect(snapshot.interval.measuredMs).toBe(120);
			expect(snapshot.processes.status).toBe("available");
			if (snapshot.processes.status === "available") expect(snapshot.processes.entries.map((e) => e.pid)).toEqual([7]);
			expect(fake.state.disposed).toBe(1);
		});

		it("stops after a bounded number of resamples and reports the producer's reason", async () => {
			const fake = scripted([true, false]);
			const snapshot = await resourceSnapshot(5, { createSampler: fake.createSampler }, undefined, INTERVAL_MS);
			expect(fake.state.samples).toBe(4);
			expect(snapshot.processes).toEqual({
				status: "unavailable",
				reason: "process metadata unavailable (process-collection-unavailable)",
			});
		});

		it("rejects when cancelled during a resample and still disposes", async () => {
			const controller = new AbortController();
			const fake = scripted([true, false]);
			const createSampler = (): ResourceSampler => {
				const inner = fake.createSampler();
				return {
					sample: async (signal) => {
						if (fake.state.samples === 2) controller.abort(new Error("cancelled"));
						signal?.throwIfAborted();
						return inner.sample(signal);
					},
					dispose: () => inner.dispose(),
				};
			};
			await expect(resourceSnapshot(5, { createSampler }, controller.signal, INTERVAL_MS)).rejects.toThrow("cancelled");
			expect(fake.state.samples).toBe(2);
			expect(fake.state.disposed).toBe(1);
		});

		it("does not resample a healthy host", async () => {
			const fake = scripted([true]);
			await resourceSnapshot(5, { createSampler: fake.createSampler }, undefined, INTERVAL_MS);
			expect(fake.state.samples).toBe(2);
		});
	});

	it("smokes the real host through tool execution and output schema validation", async () => {
		const mock = createToolHost();
		const real = realSampler();
		registerResourceTools(mock.pi, { createSampler: real.createSampler });
		const result = await mock.call("resource_snapshot", { process_limit: 50, interval_ms: INTERVAL_MS }, "/tmp");
		const snapshot = result.structuredContent as Awaited<ReturnType<typeof resourceSnapshot>>;
		expect(snapshot.cpu.logicalCpus).toBeGreaterThan(0);
		expect(snapshot.memory.totalBytes).toBeGreaterThan(0);
		expect(snapshot.interval.requestedMs).toBe(INTERVAL_MS);
		expect(snapshot.interval.measuredMs).toBeGreaterThanOrEqual(INTERVAL_MS - 1);
		expect(snapshot.cpu.utilization.state).toBe("available");
		if (process.platform !== "darwin" && process.platform !== "linux") return;
		// On failure print the producer reason per scan, the raw samples and an errno-keeping re-probe of the host.
		if (snapshot.processes.status !== "available")
			throw new Error(await describeProcessLoss("processes", snapshot.processes.reason, real.state.samples));
		expect(snapshot.processes.entries.length).toBeGreaterThan(0);
		expect(snapshot.processes.entries.length).toBeLessThanOrEqual(50);
		expect(snapshot.processes.ranking).toBe(process.platform === "linux" || nativeDarwinCpu ? "interval-cpu" : "rss");
		if (process.platform === "darwin") {
			expect(snapshot.processes.entries.some((entry) => entry.cpu.state === "available")).toBe(nativeDarwinCpu);
		}
		const bad = firstBadProcessField(snapshot.processes.entries);
		if (bad !== undefined) {
			const reason = `pid ${bad.pid} has invalid ${bad.field} ${JSON.stringify(bad.value)}`;
			throw new Error(await describeProcessLoss(bad.field, reason, real.state.samples));
		}
		for (const entry of snapshot.processes.entries) {
			expect(Object.keys(entry).sort()).toEqual(["cpu", "executable", "parentPid", "pid", "rssBytes"]);
			if (entry.cpu.state === "available") expect(entry.cpu.value).toBeGreaterThanOrEqual(0);
		}
	});

	it.runIf(process.platform === "darwin" || process.platform === "linux")(
		"discovers a real child under its real parent in the full sample, matching an independent ps read",
		() => checkRealChildDiscovery(new Set()),
		20_000,
	);

	it.runIf(process.platform === "darwin" || process.platform === "linux").each([
		["baseline", 0],
		["second", 1],
	])(
		"discovers the child in the reported window after the %s scan loses its listing",
		(_name, index) => checkRealChildDiscovery(new Set([index])),
		20_000,
	);

	it.runIf(process.platform === "darwin" || process.platform === "linux").each([
		["process-collection-unavailable", new Set([1, 3]), undefined],
		["deadline", new Set([1]), 3],
	] as const)(
		"diagnoses terminal %s through the real child-discovery guard after recovery is exhausted",
		async (reason, lose, deadlineScan) => {
			const started = performance.now();
			const error = await checkRealChildDiscovery(lose, deadlineScan).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(error).toBeInstanceOf(Error);
			const message = String(error);
			const coverageLine = message.split("\n").find((line) => line.startsWith("scan 3: 0 processes, coverage "));
			expect(coverageLine).toBeDefined();
			const coverage = JSON.parse(coverageLine?.split("coverage ")[1]?.split(", durationMs=")[0] ?? "null");
			expect(coverage.reasons).toContain(reason);
			if (reason === "deadline") expect(coverage.reasons).toContain("clock-ticks-unavailable");
			expect(message).toContain(
				`missing process metadata: field \`processes\`: process metadata unavailable (${coverage.reasons.join(", ")})`,
			);
			expect(message).not.toContain("scan 4:");
			expect(message).toContain(`reason \`${reason}\``);
			expect(message).toContain('"durationMs":');
			expect(message).toContain("exitCode=null, signalCode=null");
			expect(performance.now() - started).toBeLessThan(5000);
		},
	);

	it.runIf(process.platform === "darwin" || process.platform === "linux")(
		"never exposes a child's argv[0], title or Linux comm through the installed sampler or the tool",
		async () => {
			// argv[0], process title and Linux comm all hold a random secret. The 0.1.0 name source exposed it.
			const secret = randomBytes(16).toString("hex");
			const child = spawn(
				process.execPath,
				[
					"-e",
					`process.title = process.env.S;
if (process.platform === "linux") require("node:fs").writeFileSync("/proc/self/comm", process.env.S);
console.log("ready"); setInterval(() => {}, 1 << 30);`,
				],
				{ argv0: secret, env: { S: secret }, stdio: ["ignore", "pipe", "ignore"] },
			);
			await supervise(child, 5000, async () => {
				const pid = child.pid;
				if (pid === undefined) throw new Error("child did not start");
				// Negative control: Darwin `ps -c` comm (argv[0]) or Linux comm really carries the secret.
				const legacy =
					process.platform === "linux"
						? readFileSync(`/proc/${pid}/comm`, "utf8").trim() === secret.slice(0, 15)
						: execFileSync("/bin/ps", ["-c", "-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).includes(secret);
				expect(legacy).toBe(true);
				const real = realSampler();
				const mock = createToolHost();
				registerResourceTools(mock.pi, { createSampler: real.createSampler });
				const result = await mock.call("resource_snapshot", { process_limit: 50, interval_ms: INTERVAL_MS }, "/tmp");
				expect(result.isError).toBe(false);
				const found = real.state.samples.at(-1)?.processes.find((entry) => entry.pid === pid);
				expect(found?.name).toBe(EXECUTABLE);
				// Every 12-char window: shorter than the Linux comm (15 bytes) and Darwin p_comm (16 bytes) fragments.
				const text = JSON.stringify([real.state.samples, result.structuredContent, mock.text(result)]);
				for (let i = 0; i + 12 <= secret.length; i++) expect(text).not.toContain(secret.slice(i, i + 12));
			});
		},
		20_000,
	);

	it.runIf(process.platform === "darwin" || process.platform === "linux")(
		"cancels the real sampler while its first scan is in flight, then disposes and leaves no helper",
		async () => {
			const controller = new AbortController();
			const reason = new Error("cancelled mid-sample");
			const state = {
				disposed: 0,
				pendingAtAbort: false,
				sampleCalls: 0,
				inner: undefined as { status: "fulfilled" } | { status: "rejected"; reason: unknown } | undefined,
			};
			const createSampler = (samplerOptions: SamplerOptions): ResourceSampler => {
				const sampler = createResourceSampler(samplerOptions);
				return {
					sample(signal) {
						state.sampleCalls++;
						let settled = false;
						const inner = sampler.sample(signal);
						inner.then(
							() => {
								settled = true;
								state.inner = { status: "fulfilled" };
							},
							(error: unknown) => {
								settled = true;
								state.inner = { status: "rejected", reason: error };
							},
						);
						// Let the scan start its helper or reads, then abort while it is still running.
						setImmediate(() => {
							state.pendingAtAbort = !settled;
							controller.abort(reason);
						});
						return inner;
					},
					async dispose() {
						state.disposed++;
						await sampler.dispose();
					},
				};
			};
			const before = new Set(directChildren());
			await expect(resourceSnapshot(1, { createSampler }, controller.signal, INTERVAL_MS)).rejects.toBe(reason);
			expect(state.pendingAtAbort).toBe(true);
			// The sampler's own scan must reject with the reason; a scan that ignored the signal and finished would
			// leave the later interval `delay` to reject with the same reason and hide that.
			expect(state.inner).toEqual({ status: "rejected", reason });
			expect(state.inner?.status === "rejected" && state.inner.reason).toBe(reason);
			expect(state.sampleCalls).toBe(1);
			expect(state.disposed).toBe(1);
			expect(directChildren().filter((pid) => !before.has(pid))).toEqual([]);
		},
	);

	it("rejects a pre-aborted call and disposes the real sampler", async () => {
		const real = realSampler();
		const controller = new AbortController();
		controller.abort(new Error("cancelled by caller"));
		await expect(resourceSnapshot(1, { createSampler: real.createSampler }, controller.signal)).rejects.toThrow(
			"cancelled by caller",
		);
		expect(real.state.disposed).toBe(1);
	});

	it("cancels during the interval and still disposes the real sampler", async () => {
		const real = realSampler();
		const controller = new AbortController();
		const pending = resourceSnapshot(1, { createSampler: real.createSampler }, controller.signal, 5_000);
		setTimeout(() => controller.abort(), 150);
		const started = performance.now();
		await expect(pending).rejects.toThrow();
		expect(performance.now() - started).toBeLessThan(3_000);
		expect(real.state.disposed).toBe(1);
	});

	it("propagates tool cancellation as an error rather than a partial snapshot", async () => {
		const mock = createToolHost();
		registerResourceTools(mock.pi);
		const controller = new AbortController();
		controller.abort();
		await expect(
			mock.tools
				.get("resource_snapshot")
				?.execute("cancelled", {}, controller.signal, undefined, createRecordingContext({ cwd: "/tmp" }).ctx),
		).rejects.toThrow();
	});
});

describe("resource_snapshot mapping", () => {
	it("maps a Linux sample: interval CPU first, warming never ranked as zero, PSI and MemAvailable", async () => {
		const { fake, resolved } = options(
			fixture("linux", [
				proc(7, 100, measured(12.5), "tester"),
				proc(8, 1_000_000, warming),
				proc(9, 200, measured(0)),
				proc(10, 300, measured(0)),
			]),
		);
		const snapshot = await resourceSnapshot(4, resolved, undefined, INTERVAL_MS);
		expect(fake.state.options).toEqual({ maxDurationMs: 1_000 });
		expect(fake.state.disposed).toBe(1);
		expect(snapshot).toMatchObject({
			platform: "linux",
			interval: { requestedMs: INTERVAL_MS, measuredMs: 120 },
			cpu: { logicalCpus: 8, loadAverage: [1.25, 2.5, 3.75], utilization: { state: "available", value: 37.5 } },
			memory: {
				status: "available",
				totalBytes: 16_000,
				freeBytes: 4_000,
				usedBytes: 16_000 - 9 * 1024,
				availableBytes: 9 * 1024,
				categories: null,
				swap: null,
				pressure: { source: "linux-psi", value: 0.42 },
			},
			processes: { status: "available", limit: 4, ranking: "interval-cpu", truncated: false },
		});
		if (snapshot.processes.status !== "available") throw new Error("missing metadata");
		expect(snapshot.processes.entries.map((entry) => entry.pid)).toEqual([7, 10, 9, 8]);
		expect(snapshot.processes.entries[0]).toEqual({
			pid: 7,
			parentPid: 1,
			cpu: { state: "available", value: 12.5 },
			rssBytes: 100,
			executable: "tester",
		});
		expect(snapshot.processes.cpuSemantics).toContain("interval CPU");
	});

	it('keeps an unknown executable as "" and never fills it in', async () => {
		const mock = createToolHost();
		const { resolved } = options(fixture("linux", [proc(7, 200, measured(3), ""), proc(8, 100, measured(1), "bash")]));
		registerResourceTools(mock.pi, resolved);
		const result = await mock.call("resource_snapshot", { process_limit: 2, interval_ms: INTERVAL_MS }, "/tmp");
		expect(result.structuredContent).toMatchObject({
			processes: {
				entries: [
					{ pid: 7, executable: "" },
					{ pid: 8, executable: "bash" },
				],
			},
		});
		expect(mock.text(result)).toContain("\n7 1 3.0% 200 (unknown)\n8 1 1.0% 100 bash");
	});

	it("prints a process CPU that is not measured by its state, never a number", async () => {
		// The real-host smoke only reaches this when some host process happens to be warming or unreadable between
		// its two samples, so its coverage depended on the host; these fixtures always hit it.
		const mock = createToolHost();
		const { resolved } = options(fixture("darwin", [proc(7, 200, warming, "node"), proc(8, 100, darwinCpu, "bash")]));
		registerResourceTools(mock.pi, resolved);
		const result = await mock.call("resource_snapshot", { process_limit: 2, interval_ms: INTERVAL_MS }, "/tmp");
		expect(mock.text(result)).toContain("\n7 1 warming 200 node\n8 1 unavailable 100 bash");
	});

	it("breaks an RSS tie between unmeasured processes by pid", async () => {
		// The real host only reaches the pid tiebreak when two unmeasured processes share an RSS, so it was host-dependent.
		const { resolved } = options(
			fixture("linux", [proc(9, 100, warming), proc(3, 100, warming), proc(5, 100, measured(1))]),
		);
		const snapshot = await resourceSnapshot(3, resolved, undefined, INTERVAL_MS);
		if (snapshot.processes.status !== "available") throw new Error("missing metadata");
		expect(snapshot.processes.entries.map((entry) => entry.pid)).toEqual([5, 3, 9]);
	});

	it("bounds 60 entries to the limit and reports incomplete coverage as truncated", async () => {
		const processes = Array.from({ length: 60 }, (_, i) => proc(i + 1, 10, measured(i)));
		const coverage = {
			complete: false,
			enumerated: 61,
			sampled: 60,
			skipped: 1,
			bytesRead: 10,
			reasons: ["process-unreadable-or-changed"],
		};
		const { resolved } = options(fixture("linux", processes, { coverage }));
		const snapshot = await resourceSnapshot(50, resolved, undefined, INTERVAL_MS);
		if (snapshot.processes.status !== "available") throw new Error("missing metadata");
		expect(snapshot.processes.entries).toHaveLength(50);
		expect(snapshot.processes.entries[0]?.pid).toBe(60);
		expect(snapshot.processes).toMatchObject({ truncated: true, coverage });
	});

	it("headlines Darwin used and available from the sampler's one accounting, never free pages", async () => {
		const mock = createToolHost();
		const { resolved } = options(fixture("darwin", [], { memory: samplerMemory() }));
		registerResourceTools(mock.pi, resolved);
		const result = await mock.call("resource_snapshot", { process_limit: 1, interval_ms: INTERVAL_MS }, "/tmp");
		// Synthetic categories (16 GiB, 16 KiB pages): used = app + wired + compressed.
		expect(result.structuredContent).toMatchObject({
			memory: {
				totalBytes: DARWIN_TOTAL,
				freeBytes: 1024 ** 3,
				usedBytes: 11_583_488_000,
				availableBytes: DARWIN_TOTAL - 11_583_488_000,
				categories: {
					appBytes: 4_046_848_000,
					wiredBytes: 2_621_440_000,
					compressedBytes: 4_915_200_000,
					cachedBytes: 2_998_272_000,
					freePagesBytes: 425_984_000,
				},
				swap: { usedBytes: 1_074_266_112, totalBytes: 2 * 1024 ** 3 },
				pressure: { source: "vm_pressure_level", level: "normal" },
			},
		});
		const text = mock.text(result);
		expect(text).toContain(
			"memory 10.8 GiB used, 5.2 GiB available of 16.0 GiB, app 3.8 GiB, wired 2.4 GiB, compressed 4.6 GiB, cached 2.8 GiB, swap 1.0 GiB of 2.0 GiB, pressure normal;",
		);
		// The three incompatible "free" numbers are gone: no free pages, no `% free` from memory_pressure.
		expect(text).not.toMatch(/free pages|% free|memory_pressure|vm_stat estimate/);
	});

	it("works against a sampler that predates the categories and pressure level", async () => {
		const mock = createToolHost();
		const { resolved } = options(fixture("darwin", [], { memory: legacySamplerMemory() }));
		registerResourceTools(mock.pi, resolved);
		const result = await mock.call("resource_snapshot", { process_limit: 1, interval_ms: INTERVAL_MS }, "/tmp");
		expect(result.structuredContent).toMatchObject({
			memory: { usedBytes: 11_583_488_000, categories: null, swap: null, pressure: null },
		});
		expect(mock.text(result)).toContain("memory 10.8 GiB used, 5.2 GiB available of 16.0 GiB; processes");
	});

	it("leaves every unavailable or malformed Darwin memory figure null, never zero", async () => {
		const unavailable = { state: "unavailable", reason: "vm_stat invalid, unavailable or over budget" } as const;
		const noUsage = options(
			fixture("darwin", [], {
				memory: {
					...samplerMemory(),
					usage: unavailable,
					swap: unavailable,
					pressureLevel: unavailable,
				} as ResourceSnapshot["memory"],
			}),
		);
		const missing = await resourceSnapshot(1, noUsage.resolved, undefined, INTERVAL_MS);
		expect(missing.memory).toMatchObject({
			usedBytes: null,
			availableBytes: null,
			categories: null,
			swap: null,
			pressure: null,
		});
		const mock = createToolHost();
		registerResourceTools(mock.pi, noUsage.resolved);
		const text = mock.text(
			await mock.call("resource_snapshot", { process_limit: 1, interval_ms: INTERVAL_MS }, "/tmp"),
		);
		expect(text).toContain("memory 16.0 GiB total, used/available unavailable;");
		for (const [usage, pressureLevel] of [
			[
				{ ...darwinUsage(), appBytes: -1 },
				{ state: "available", value: 3 },
			],
			[
				{ ...darwinUsage(), cachedBytes: "lots" },
				{ state: "available", value: "panic" },
			],
			[{ ...darwinUsage(), freePagesBytes: Number.NaN }, undefined],
			[
				{ usedBytes: 1, availableBytes: 2, basis: "app+wired+compressed" },
				{ state: "warming", reason: "x" },
			],
		] as const) {
			const { resolved } = options(
				fixture("darwin", [], {
					memory: {
						totalBytes: DARWIN_TOTAL,
						freeBytes: 1,
						usage: { state: "available", value: usage },
						pressureLevel,
					} as unknown as ResourceSnapshot["memory"],
				}),
			);
			const result = await resourceSnapshot(1, resolved, undefined, INTERVAL_MS);
			expect(result.memory).toMatchObject({ categories: null, pressure: null });
		}
	});

	it("reports each Darwin pressure level by name", async () => {
		for (const level of ["normal", "warn", "critical"]) {
			const { resolved } = options(
				fixture("darwin", [], {
					memory: {
						...samplerMemory(),
						pressureLevel: { state: "available", value: level },
					} as ResourceSnapshot["memory"],
				}),
			);
			const result = await resourceSnapshot(1, resolved, undefined, INTERVAL_MS);
			expect(result.memory.pressure).toEqual({ source: "vm_pressure_level", level });
		}
	});

	it("ranks Darwin by RSS and labels unavailable interval CPU without any average", async () => {
		const { resolved } = options(
			fixture("darwin", [proc(5, 50, darwinCpu, "Activity Monitor"), proc(6, 500, darwinCpu)]),
		);
		const snapshot = await resourceSnapshot(2, resolved, undefined, INTERVAL_MS);
		expect(snapshot.memory).toMatchObject({ usedBytes: null, availableBytes: null, pressure: null });
		expect(snapshot.processes).toMatchObject({
			ranking: "rss",
			entries: [{ pid: 6 }, { pid: 5, executable: "Activity Monitor", cpu: darwinCpu }],
		});
		if (snapshot.processes.status !== "available") throw new Error("missing metadata");
		expect(snapshot.processes.cpuSemantics).toContain("never a ps lifetime or decaying average");
	});

	it("keeps optional memory figures null when the probe output lacks them", async () => {
		const linux = options(fixture("linux", [proc(5, 50, warming)]), { readFile: async () => "MemTotal: 1 kB\n" });
		expect((await resourceSnapshot(1, linux.resolved, undefined, INTERVAL_MS)).memory.availableBytes).toBeNull();
		// Nonsense `MemAvailable` (more than the machine has) is absent, not an impossible negative used.
		const absurd = options(fixture("linux", [proc(5, 50, warming)]), { readFile: async () => "MemAvailable: 99 kB\n" });
		expect((await resourceSnapshot(1, absurd.resolved, undefined, INTERVAL_MS)).memory).toMatchObject({
			usedBytes: null,
			availableBytes: null,
		});
	});

	it("prints unavailable load, CPU, pressure and process metadata as words, never numbers", async () => {
		const mock = createToolHost();
		const coverage = {
			complete: false,
			enumerated: 0,
			sampled: 0,
			skipped: 0,
			bytesRead: 0,
			reasons: ["unsupported-platform"],
		};
		const { resolved } = options((ms) => ({
			...fixture("win32", [], { coverage })(ms),
			cpu: { state: "unavailable", reason: "no counters" },
		}));
		registerResourceTools(mock.pi, resolved);
		const result = await mock.call("resource_snapshot", { process_limit: 1, interval_ms: INTERVAL_MS }, "/tmp");
		expect(mock.text(result)).toMatch(
			/^host win32: CPU 8 logical CPUs, load unavailable, interval utilization unavailable over 120ms; memory 0\.0 GiB total, used\/available unavailable; processes unavailable \(bounded process metadata is unsupported on win32\)\. /,
		);
	});

	it("prints Linux PSI and an empty process sample as unavailable", async () => {
		const mock = createToolHost();
		const { resolved } = options(fixture("linux", []));
		registerResourceTools(mock.pi, resolved);
		const text = mock.text(
			await mock.call("resource_snapshot", { process_limit: 1, interval_ms: INTERVAL_MS }, "/tmp"),
		);
		expect(text).toContain("load 1.25/2.50/3.75");
		expect(text).toContain(
			"memory 0.0 GiB used, 0.0 GiB available of 0.0 GiB, pressure 0.42% some avg10 (linux-psi); processes unavailable (process metadata unavailable (empty)). Executables",
		);
	});

	it("prints the Darwin pressure level, never a percent free", async () => {
		const mock = createToolHost();
		const { resolved } = options(
			fixture("darwin", [proc(6, 500, darwinCpu)], {
				memory: {
					...samplerMemory(),
					pressureLevel: { state: "available", value: "critical" },
				} as ResourceSnapshot["memory"],
			}),
		);
		registerResourceTools(mock.pi, resolved);
		const text = mock.text(
			await mock.call("resource_snapshot", { process_limit: 1, interval_ms: INTERVAL_MS }, "/tmp"),
		);
		expect(text).toContain("swap 1.0 GiB of 2.0 GiB, pressure critical; processes 1 bounded entries ranked by rss");
		expect(text).toContain("\n6 1 unavailable 500 node.");
	});

	it.runIf(process.platform === "darwin" || process.platform === "linux")(
		"samples the real host with every default option",
		async () => {
			const snapshot = await resourceSnapshot(1);
			expect(snapshot.platform).toBe(process.platform);
			expect(snapshot.interval.requestedMs).toBe(500);
			expect(snapshot.memory.totalBytes).toBeGreaterThan(0);
		},
	);

	it("keeps base memory figures when optional probes throw", async () => {
		const linux = options(fixture("linux", [proc(5, 50, warming)]), {
			readFile: async () => {
				throw new Error("EACCES");
			},
		});
		expect((await resourceSnapshot(1, linux.resolved, undefined, INTERVAL_MS)).memory).toMatchObject({
			totalBytes: 16_000,
			freeBytes: 4_000,
			availableBytes: null,
			pressure: { source: "linux-psi", value: 0.42 },
		});
	});

	it("keeps unavailable PSI absent, not zero", async () => {
		const { resolved } = options(
			fixture("linux", [proc(5, 50, warming)], {
				pressure: { source: "linux-psi", memory: { state: "unavailable", reason: "PSI absent" } },
			}),
		);
		expect((await resourceSnapshot(1, resolved, undefined, INTERVAL_MS)).memory.pressure).toBeNull();
	});

	it("reports no pressure when a Linux sample carries no PSI source", async () => {
		const { resolved } = options(
			fixture("linux", [proc(5, 50, warming)], { pressure: { source: "unsupported", reason: "no PSI" } }),
		);
		expect((await resourceSnapshot(1, resolved, undefined, INTERVAL_MS)).memory.pressure).toBeNull();
	});

	it("is explicit about unavailable Windows load and process metadata", async () => {
		const coverage = {
			complete: false,
			enumerated: 0,
			sampled: 0,
			skipped: 0,
			bytesRead: 0,
			reasons: ["unsupported-platform"],
		};
		const { resolved } = options(fixture("win32", [], { coverage }));
		const snapshot = await resourceSnapshot(12, resolved, undefined, INTERVAL_MS);
		expect(snapshot.cpu.loadAverage).toBeNull();
		expect(snapshot.processes).toEqual({
			status: "unavailable",
			reason: "bounded process metadata is unsupported on win32",
		});
	});

	it("reports failed process collection as unavailable with its finite reasons", async () => {
		const coverage = {
			complete: false,
			enumerated: 0,
			sampled: 0,
			skipped: 0,
			bytesRead: 0,
			reasons: ["command-failed"],
		};
		const { resolved } = options(fixture("darwin", [], { coverage }));
		expect((await resourceSnapshot(1, resolved, undefined, INTERVAL_MS)).processes).toEqual({
			status: "unavailable",
			reason: "process metadata unavailable (command-failed)",
		});
	});

	it("propagates sampler failures and always disposes", async () => {
		const fake = fakeSampler(fixture("linux", []), new Error("sampler exploded"));
		await expect(resourceSnapshot(1, { createSampler: fake.createSampler }, undefined, INTERVAL_MS)).rejects.toThrow(
			"sampler exploded",
		);
		expect(fake.state.disposed).toBe(1);
	});

	it("rejects a Linux cancellation that lands during the MemAvailable read after the second sample", async () => {
		const controller = new AbortController();
		const reason = new Error("cancelled after sampling");
		const { fake, resolved } = options(fixture("linux", [proc(5, 50, warming)]), {
			readFile: async () => {
				controller.abort(reason);
				throw new Error("read interrupted");
			},
		});
		await expect(resourceSnapshot(1, resolved, controller.signal, INTERVAL_MS)).rejects.toBe(reason);
		expect(fake.state.samples).toBe(2);
		expect(fake.state.disposed).toBe(1);
	});

	it("keeps the sampler failure, not a later disposal failure", async () => {
		const fake = fakeSampler(fixture("linux", []), new Error("sampler exploded"), new Error("dispose exploded"));
		await expect(resourceSnapshot(1, { createSampler: fake.createSampler }, undefined, INTERVAL_MS)).rejects.toThrow(
			"sampler exploded",
		);
		expect(fake.state.disposed).toBe(1);
	});

	it("keeps the sampler failure when an injected dispose throws synchronously", async () => {
		const fake = fakeSampler(fixture("linux", []), new Error("sampler exploded"), new Error("dispose exploded"), true);
		await expect(resourceSnapshot(1, { createSampler: fake.createSampler }, undefined, INTERVAL_MS)).rejects.toThrow(
			"sampler exploded",
		);
		expect(fake.state.disposed).toBe(1);
	});

	it("keeps the cancellation, not a later disposal failure", async () => {
		const fake = fakeSampler(fixture("linux", []), undefined, new Error("dispose exploded"));
		const controller = new AbortController();
		const reason = new Error("cancelled by caller");
		controller.abort(reason);
		await expect(
			resourceSnapshot(1, { createSampler: fake.createSampler }, controller.signal, INTERVAL_MS),
		).rejects.toBe(reason);
		expect(fake.state.disposed).toBe(1);
	});

	it("rejects with the disposal failure when the snapshot itself succeeded", async () => {
		const fake = fakeSampler(fixture("linux", [proc(5, 50, warming)]), undefined, new Error("dispose exploded"));
		const { resolved } = options(fixture("linux", []), { createSampler: fake.createSampler });
		await expect(resourceSnapshot(1, resolved, undefined, INTERVAL_MS)).rejects.toThrow("dispose exploded");
		expect(fake.state.disposed).toBe(1);
	});

	it.each([
		[0, INTERVAL_MS],
		[-1, INTERVAL_MS],
		[51, INTERVAL_MS],
		[1.5, INTERVAL_MS],
		[Number.NaN, INTERVAL_MS],
		[Number.POSITIVE_INFINITY, INTERVAL_MS],
		[1, 99],
		[1, 5_001],
		[1, 150.5],
	])("rejects invalid direct limit %s or interval %s before sampling", async (limit, interval) => {
		await expect(
			resourceSnapshot(
				limit,
				{
					createSampler: () => {
						throw new Error("must not sample");
					},
				},
				undefined,
				interval,
			),
		).rejects.toThrow(RangeError);
	});

	it("registers a read-only tool with bounded input and privacy guidance", async () => {
		const mock = createToolHost();
		const { resolved } = options(fixture("linux", [proc(7, 102_400, measured(12.5), "tester")]));
		registerResourceTools(mock.pi, resolved);
		const tool = mock.tools.get("resource_snapshot");
		expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
		expect(tool?.description).toContain(
			"never command arguments, process titles, Linux comm or environments. Whoever names the executable file chooses it",
		);
		expect(tool?.description).toContain("cannot attribute OS processes to agents");
		const result = await mock.call("resource_snapshot", { process_limit: 1, interval_ms: INTERVAL_MS }, "/tmp");
		expect(result.isError).toBe(false);
		expect(mock.text(result)).toContain("7 1 12.5% 102400 tester");
		expect(mock.text(result)).toContain("interval utilization 37.5% over 120ms");
		expect(mock.text(result)).toContain(
			"Executables are untrusted kernel-reported basenames ((unknown) when unreadable), never arguments, titles or environments; no process-to-agent attribution",
		);
		for (const params of [{ process_limit: 51 }, { process_limit: 0 }, { interval_ms: 99 }, { interval_ms: 5_001 }]) {
			await expect(mock.call("resource_snapshot", params, "/tmp")).rejects.toThrow("params rejected");
		}
	});

	it("adds structured awareness guidance only for observable or discoverable tool loadouts", () => {
		const mock = createToolHost();
		registerResourceTools(mock.pi);
		const [hook] = mock.handlers.get("before_agent_start") ?? [];
		const sections: Record<string, string> = {};
		hook?.(
			{ systemPrompt: "base", systemPromptOptions: { selectedTools: ["search_tools"], sections } },
			createRecordingContext().ctx,
		);
		expect(sections.resource_awareness).toContain("Before knowingly starting a large test or compile");
		expect(sections.resource_awareness).toContain("not a lock, serialization rule, or fixed threshold");

		const unavailable: Record<string, string> = {};
		hook?.(
			{ systemPrompt: "base", systemPromptOptions: { selectedTools: ["read"], sections: unavailable } },
			createRecordingContext().ctx,
		);
		expect(unavailable).not.toHaveProperty("resource_awareness");
	});

	it("does not duplicate awareness guidance inherited by an append-mode child", () => {
		const mock = createToolHost();
		registerResourceTools(mock.pi);
		const [hook] = mock.handlers.get("before_agent_start") ?? [];
		const parentSections: Record<string, string> = {};
		hook?.(
			{ systemPrompt: "base", systemPromptOptions: { selectedTools: ["resource_snapshot"], sections: parentSections } },
			createRecordingContext().ctx,
		);
		const sections: Record<string, string> = {};
		hook?.(
			{
				systemPrompt: parentSections.resource_awareness ?? "",
				systemPromptOptions: { selectedTools: ["resource_snapshot"], sections },
			},
			createRecordingContext().ctx,
		);
		expect(sections).not.toHaveProperty("resource_awareness");
	});
});

describe("process metadata loss diagnostics", () => {
	const probes = (overrides: Partial<HostProbes> = {}): HostProbes => ({
		platform: "linux",
		pid: 42,
		countDir: async () => 2,
		readlink: async () => "/usr/bin/node",
		stat: async () => ({}),
		readFile: async () => "x".repeat(10),
		...overrides,
	});
	const enoent = Object.assign(new Error("no such file"), { code: "ENOENT", syscall: "readlink" });
	const lost = (): ResourceSnapshot => ({
		...fixture("linux", [])(1),
		coverage: {
			complete: false,
			enumerated: 0,
			sampled: 0,
			skipped: 0,
			bytesRead: 0,
			reasons: ["process-collection-unavailable", "mystery"],
		},
	});

	it("names the failing field, each reason's meaning, the raw sample and the failing errno", async () => {
		const message = await describeProcessLoss(
			"processes",
			"process metadata unavailable (process-collection-unavailable)",
			[lost()],
			probes({
				readlink: async () => {
					throw enoent;
				},
				countDir: async () => {
					throw "plain";
				},
			}),
		);
		expect(message).toContain("field `processes`: process metadata unavailable (process-collection-unavailable)");
		expect(message).toContain("reason `process-collection-unavailable`: the whole process listing failed");
		expect(message).toContain("reason `mystery`: unknown to this harness");
		expect(message).toContain("FAIL readlink /proc/42/exe: ENOENT readlink no such file");
		expect(message).toContain("FAIL readdir /proc: plain");
		expect(message).toContain("ok   read /proc/42/stat: 10 bytes");
		expect(message).toContain('"processes":[]');
	});

	it("prints only the executable basename from the exe readlink", async () => {
		const results = await probeHost(probes({ readlink: async () => "/opt/hostedtoolcache/node/26.12.0/x64/bin/node" }));
		const exe = results.find((result) => result.step === "readlink /proc/42/exe");
		expect(exe).toEqual({ step: "readlink /proc/42/exe", ok: true, detail: "-> node" });
		expect(JSON.stringify(results)).not.toContain("hostedtoolcache");
	});

	it("reports a run with no completed scan and skips probes off Linux", async () => {
		const message = await describeProcessLoss("processes", "x", [], probes({ platform: "darwin" }));
		expect(message).toContain("no sampler scan completed");
		expect(message).not.toContain("independent host probes");
		expect(await probeHost(probes({ platform: "darwin" }))).toEqual([]);
	});

	it("probes the real host without throwing", async () => {
		const results = await probeHost();
		if (process.platform === "linux") {
			// Shape only: a transient /proc failure is what this probe reports, so it must not fail here.
			expect(results.length, JSON.stringify(results)).toBe(6);
			for (const result of results) {
				expect(typeof result.step, JSON.stringify(result)).toBe("string");
				expect(typeof result.ok, JSON.stringify(result)).toBe("boolean");
				expect(typeof result.detail, JSON.stringify(result)).toBe("string");
			}
		} else expect(results).toEqual([]);
	});

	it("prints every raw process, not a prefix", async () => {
		const sample = fixture(
			"linux",
			Array.from({ length: 8 }, (_, index) => proc(100 + index, 1, measured(0))),
		)(1);
		const message = await describeProcessLoss("rssBytes", "x", [sample], probes({ platform: "darwin" }));
		expect(message).toContain('"pid":107');
	});

	it("names the first bad process field", () => {
		const entry = { pid: 7, executable: "node", rssBytes: 1, parentPid: 1 };
		expect(firstBadProcessField([entry])).toBeUndefined();
		expect(firstBadProcessField([{ ...entry, executable: "/bin/node" }])).toEqual({
			field: "executable",
			pid: 7,
			value: "/bin/node",
		});
		expect(firstBadProcessField([entry, { ...entry, pid: 8, rssBytes: Number.NaN }])?.field).toBe("rssBytes");
		expect(firstBadProcessField([{ ...entry, parentPid: -1 }])?.field).toBe("parentPid");
	});

	it("keeps the unavailable reason when a real sampler loses its listing", async () => {
		const real = realSampler(new Set([0, 1, 2, 3]));
		const mock = createToolHost();
		registerResourceTools(mock.pi, { createSampler: real.createSampler });
		const result = await mock.call("resource_snapshot", { interval_ms: INTERVAL_MS }, "/tmp");
		const snapshot = result.structuredContent as Awaited<ReturnType<typeof resourceSnapshot>>;
		expect(snapshot.processes.status).toBe("unavailable");
		if (snapshot.processes.status === "available") return;
		const message = await describeProcessLoss("processes", snapshot.processes.reason, real.state.samples, probes());
		expect(message).toContain("process-collection-unavailable");
		expect(message).toContain("scan 3:");
	});
});

import { type CpuInfo, cpus, freemem, loadavg, platform, totalmem } from "node:os";
import { performance } from "node:perf_hooks";
import { Budget, command, darwinHostMemory, darwinProcesses, linuxProcesses, pressure } from "./collect.js";
import { cpuSnapshot, hostCpu, type ProcessCounter, processCpu } from "./counters.js";
import type { ResourceSampler, ResourceSnapshot, SamplerOptions } from "./types.js";

export type { DarwinMemory, PressureLevel } from "./counters.js";
export type { Metric, ProcessSample, PsiLine, ResourceSampler, ResourceSnapshot, SamplerOptions } from "./types.js";

/**
 * Validate bounded integers before collecting host information.
 * @param value Requested bound, if supplied.
 * @param fallback Default bound when absent.
 * @param min Inclusive lower bound.
 * @param max Inclusive upper bound.
 * @returns Validated integer; throws RangeError for invalid input.
 */
function bounded(value: number | undefined, fallback: number, min: number, max: number): number {
	const result = value ?? fallback;
	if (!Number.isInteger(result) || result < min || result > max)
		throw new RangeError(`Sampler bound must be an integer from ${min} to ${max}`);
	return result;
}

/**
 * Create an isolated, passive sampler. No timers or children exist until sample().
 * @param options Optional validated scan limits.
 * @returns Sampler owning its own baselines and awaited collection/disposal lifecycle.
 */
export function createResourceSampler(options: SamplerOptions = {}): ResourceSampler {
	const duration = bounded(options.maxDurationMs, 250, 10, 5000);
	const memoryDuration = bounded(options.maxMemoryDurationMs, 1000, 10, 5000);
	const maxPids = bounded(options.maxPids, 2048, 1, 16384);
	const maxBytes = bounded(options.maxBytes, 2_097_152, 4096, 16_777_216);
	const host = platform();
	let previousCpus: CpuInfo[] | undefined;
	let previousTime: number | undefined;
	let previousProcesses = new Map<number, ProcessCounter>();
	let hz: number | undefined;
	let active: Promise<ResourceSnapshot> | undefined;
	let controller: AbortController | undefined;
	let disposed = false;

	/**
	 * Collect one scan and advance baselines only after successful completion.
	 * @param signal Combined caller/disposal cancellation signal.
	 * @returns Typed snapshot with explicit coverage and metric availability; aborts reject.
	 */
	async function collect(signal: AbortSignal): Promise<ResourceSnapshot> {
		const start = performance.now();
		const wallTimeMs = Date.now();
		signal.throwIfAborted();
		const currentCpus = cpuSnapshot(cpus());
		const cpu =
			previousTime !== undefined && start <= previousTime
				? { state: "warming" as const, reason: "invalid monotonic interval" }
				: hostCpu(previousCpus, currentCpus);
		const totalBytes = totalmem();
		// Host memory runs under its own budget before the process scan, which then starts with its full
		// window: a slow `vm_stat` on a loaded host can neither be starved by the scan nor starve it.
		// Its limit reasons stay out of process coverage, which describes the process list only.
		const nativeMemory =
			host === "darwin"
				? await darwinHostMemory(new Budget(performance.now() + memoryDuration, maxBytes, maxPids, signal), totalBytes)
				: {};
		const budget = new Budget(performance.now() + duration, maxBytes, maxPids, signal);
		const nativePressure = await pressure(budget, host);
		let counters: ProcessCounter[] = [];
		try {
			if (host === "linux") {
				if (hz === undefined) {
					const result = await command("/usr/bin/getconf", ["CLK_TCK"], budget);
					const value = Number(result.text.trim());
					if (result.complete && Number.isSafeInteger(value) && value > 0) hz = value;
				}
				if (hz !== undefined && budget.ready()) counters = await linuxProcesses(budget, hz);
				else budget.reasons.add("clock-ticks-unavailable");
			} else if (host === "darwin") counters = await darwinProcesses(budget);
			else budget.reasons.add("unsupported-platform");
		} catch {
			signal.throwIfAborted();
			budget.reasons.add("process-collection-unavailable");
		}
		signal.throwIfAborted();
		const processes = counters.map((counter) => ({
			pid: counter.pid,
			parentPid: counter.parentPid,
			name: counter.name,
			identity: counter.identity,
			rssBytes: counter.rssBytes,
			...(host === "darwin"
				? {
						footprint:
							counter.footprintBytes === undefined
								? { state: "unavailable" as const, reason: "native footprint inaccessible or builtin FFI unavailable" }
								: { state: "available" as const, value: counter.footprintBytes },
					}
				: {}),
			cpu:
				host === "darwin" && !counter.strongIdentity
					? {
							state: "unavailable" as const,
							reason: "native counters inaccessible or builtin FFI unavailable; ps identity has only whole seconds",
						}
					: processCpu(previousProcesses.get(counter.pid), counter),
		}));
		// Only successfully completed scans advance baselines. Missing processes lose their baselines.
		previousCpus = currentCpus;
		previousTime = start;
		previousProcesses = new Map(counters.map((counter) => [counter.pid, counter]));
		if (performance.now() > budget.deadline) budget.reasons.add("deadline");
		return {
			version: 1,
			platform: host,
			wallTimeMs,
			monotonicTimeMs: start,
			durationMs: performance.now() - start,
			cpu,
			logicalCpus: currentCpus.length,
			loadAverage: host === "win32" ? [] : loadavg(),
			memory: { totalBytes, freeBytes: freemem(), ...nativeMemory },
			processes,
			coverage: {
				complete: budget.reasons.size === 0,
				enumerated: budget.enumerated,
				sampled: processes.length,
				skipped: budget.skipped,
				bytesRead: budget.bytesRead,
				reasons: [...budget.reasons],
			},
			pressure: nativePressure,
		};
	}
	return {
		/**
		 * Start the sole active sample.
		 * @param signal Optional caller cancellation signal.
		 * @returns Snapshot promise, rejecting on concurrent/disposed use or cancellation.
		 */
		sample(signal) {
			if (disposed) return Promise.reject(new Error("Resource sampler is disposed"));
			if (active) return Promise.reject(new Error("Resource sampler already has an active sample"));
			controller = new AbortController();
			const local = controller;
			/** @returns Nothing; forward caller cancellation to this scan. */
			const abort = () => local.abort(signal?.reason);
			if (signal?.aborted) abort();
			signal?.addEventListener("abort", abort, { once: true });
			active = collect(local.signal).finally(() => {
				signal?.removeEventListener("abort", abort);
				active = undefined;
				controller = undefined;
			});
			return active;
		},
		/** @returns Cleanup completion after aborting any scan and clearing baselines. */
		async dispose() {
			disposed = true;
			controller?.abort();
			try {
				await active;
			} catch {
				/* The sample caller receives the cancellation. Disposal waits for cleanup. */
			}
			previousCpus = undefined;
			previousProcesses.clear();
		},
	};
}

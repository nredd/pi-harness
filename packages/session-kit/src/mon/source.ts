/** Production /mon source: a thin mapping over the published shared sampler. No collector lives here. */
import {
	createResourceSampler,
	type ResourceSampler,
	type ResourceSnapshot,
	type SamplerOptions,
} from "@nredd/pi-resource-sampler";
import type { MonSnapshot } from "./model.ts";
import type { MonSource } from "./poll.ts";

/** Bounded so a notice line stays readable even with many coverage reasons. */
const MAX_REASONS = 3;
/** macOS keeps at most this many bytes of the executable name (`p_comm`). */
const DARWIN_NAME_BYTES = 16;
/** Skips every Linux scan expects: kernel threads have no RSS, and processes exit mid-scan. */
const ROUTINE_SKIP = "process-unreadable-or-changed";
const REASONS: Readonly<Record<string, string>> = {
	deadline: "time budget",
	"pid-limit": "process cap",
	"byte-limit": "read budget",
	"file-byte-limit": "read budget",
	[ROUTINE_SKIP]: "unreadable or exited",
	"command-unavailable": "OS reader unavailable",
	"command-failed": "OS reader failed",
	"malformed-process-row": "unparsed rows",
	"process-collection-unavailable": "process list unavailable",
};
const utf8 = new TextEncoder();
/**
 * Oldest last-good host memory reading still shown (flagged stale) when a later collection fails.
 * Past this the view shows unknown: a frozen number must not outlive a real change.
 */
export const MEMORY_STALE_MAX_MS = 30_000;

/** Last successful macOS A+W+C reading, kept per source so a failed read never flips the basis. */
export interface RetainedMemory {
	/** Monotonic capture time of the reading, from the sampler's clock. */
	atMs: number;
	/** Wall-clock capture time: the monotonic clock pauses during macOS sleep, so age needs both clocks. */
	wallMs: number;
	usedBytes: number;
}

/**
 * Convert nonfinite producer values to the view's unknown sentinel.
 * @param value Producer number.
 * @returns Finite value or null.
 */
function finite(value: number): number | null {
	return Number.isFinite(value) ? value : null;
}

const PRESSURE_LEVELS = ["normal", "warn", "critical"] as const;

/**
 * Read the sampler's macOS cached-files and pressure-level figures. The exactly pinned sampler may predate
 * them, so they are validated at runtime rather than trusted from its types; absent or malformed is unknown.
 * @param snapshot Producer snapshot.
 * @returns Cached bytes and pressure level, each null when not provided or invalid.
 */
function darwinExtras(snapshot: ResourceSnapshot): Pick<MonSnapshot, "memoryCachedBytes" | "memoryPressure"> {
	const { usage, pressureLevel } = snapshot.memory as {
		usage?: { state?: unknown; value?: { cachedBytes?: unknown } };
		pressureLevel?: { state?: unknown; value?: unknown };
	};
	const cached = usage?.state === "available" ? usage.value?.cachedBytes : undefined;
	const level = pressureLevel?.state === "available" ? pressureLevel.value : undefined;
	return {
		memoryCachedBytes: typeof cached === "number" && Number.isFinite(cached) && cached >= 0 ? cached : null,
		memoryPressure: PRESSURE_LEVELS.find((known) => known === level) ?? null,
	};
}

/**
 * Distinguish unavailable process CPU from initial warming.
 * @param snapshot Producer snapshot.
 * @returns Whether a nonempty process list has no supported interval CPU metrics.
 */
function processCpuUnavailable(snapshot: ResourceSnapshot): boolean {
	return snapshot.processes.length > 0 && snapshot.processes.every((p) => p.cpu.state === "unavailable");
}

/**
 * Annotate unknown or potentially truncated executable names.
 * @param snapshot Snapshot supplying platform semantics.
 * @param name Producer's sanitized executable basename.
 * @returns Unknown/truncated marker, or undefined for a complete known name.
 */
function nameState(snapshot: ResourceSnapshot, name: string): "unknown" | "truncated" | undefined {
	if (name === "") return "unknown";
	return snapshot.platform === "darwin" && utf8.encode(name).length >= DARWIN_NAME_BYTES ? "truncated" : undefined;
}

/**
 * Explain budget caps, collector failures and unavailable host CPU.
 * @param snapshot Producer snapshot and coverage.
 * @param baseline Whether this is the first observation.
 * @returns User-facing limit notice, or undefined when unnecessary.
 */
function notice(snapshot: ResourceSnapshot, baseline: boolean): string | undefined {
	const parts: string[] = [];
	const { coverage } = snapshot;
	const limits = coverage.reasons.filter((reason) => reason !== ROUTINE_SKIP);
	if (!coverage.complete && (limits.length || !coverage.reasons.length)) {
		const reasons = [...new Set(coverage.reasons.map((reason) => REASONS[reason] ?? reason))];
		const text = reasons.slice(0, MAX_REASONS).join(", ") || "unknown";
		parts.push(`Partial list: ${coverage.sampled} of ${coverage.enumerated} seen (${text})`);
	}
	if (snapshot.cpu.state === "unavailable") parts.push("Host CPU unavailable");
	// The first observation is always a baseline; persistent warming (e.g. frozen counters) is explained.
	else if (snapshot.cpu.state === "warming" && !baseline) parts.push(`Host CPU warming: ${snapshot.cpu.reason}`);
	return parts.length ? parts.join(" · ") : undefined;
}

/**
 * Explain expected platform limits so unknown metrics are not mistaken for zero.
 * @param snapshot Producer snapshot and availability states.
 * @returns User-facing platform hint, or undefined when unnecessary.
 */
function hint(snapshot: ResourceSnapshot): string | undefined {
	const parts: string[] = [];
	const { coverage } = snapshot;
	if (!coverage.complete && coverage.reasons.length && coverage.reasons.every((reason) => reason === ROUTINE_SKIP))
		parts.push(`${coverage.enumerated - coverage.sampled} skipped: kernel threads, exited or unreadable`);
	const unknown = snapshot.processes.filter((p) => p.name === "").length;
	if (unknown) parts.push(`${unknown} ${unknown === 1 ? "name" : "names"} unknown (no access, e.g. other users)`);
	if (processCpuUnavailable(snapshot))
		parts.push(snapshot.platform === "darwin" ? "macOS: process CPU unavailable (see ?)" : "Process CPU unavailable");
	return parts.length ? parts.join(" · ") : undefined;
}

/**
 * Map one typed sampler snapshot without inventing zeros for warming/unavailable values.
 * `baseline` marks a source's first observation, whose warming CPU needs no explanation.
 * @param snapshot Typed producer snapshot including optional native metrics.
 * @param baseline Whether this is the source's first observation.
 * @returns View snapshot preserving unknown/failed metrics and measurement basis.
 */
export function toMonSnapshot(snapshot: ResourceSnapshot, baseline = true): MonSnapshot {
	// One decision for value and label, so they cannot drift apart: macOS (or any producer that reports
	// native usage) is A+W+C, with unknown when the reading failed.
	const usesAppWiredCompressed = snapshot.platform === "darwin" || snapshot.memory.usage !== undefined;
	const total = finite(snapshot.memory.totalBytes);
	const free = finite(snapshot.memory.freeBytes);
	const usage = snapshot.memory.usage;
	const swap = snapshot.memory.swap;
	const measuredUsed = usage?.state === "available" ? finite(usage.value.usedBytes) : null;
	const nativeUsed =
		measuredUsed !== null && measuredUsed >= 0 && total !== null && total > 0 && measuredUsed <= total
			? measuredUsed
			: null;
	const swapUsed = swap?.state === "available" ? finite(swap.value.usedBytes) : null;
	const swapTotal = swap?.state === "available" ? finite(swap.value.totalBytes) : null;
	const validSwap = swapUsed !== null && swapTotal !== null && swapUsed >= 0 && swapTotal >= swapUsed;
	const text = notice(snapshot, baseline);
	const note = hint(snapshot);
	return {
		cpuPercent: snapshot.cpu.state === "available" ? finite(snapshot.cpu.value) : null,
		logicalCpus: snapshot.logicalCpus,
		// total-free is a Linux basis only: macOS keeps free pages near zero, so it would read ~95%+. On
		// macOS a missing or failed native reading is unknown, never a different basis.
		memoryUsedBytes: usesAppWiredCompressed
			? nativeUsed
			: total !== null && total > 0 && free !== null && free >= 0 && free <= total
				? total - free
				: null,
		memoryTotalBytes: total !== null && total > 0 ? total : null,
		memoryBasis: usesAppWiredCompressed ? "app+wired+compressed" : "total-free",
		memoryFreeBytes: free !== null && free >= 0 ? free : null,
		...darwinExtras(snapshot),
		swapUsedBytes: validSwap ? swapUsed : null,
		swapTotalBytes: validSwap ? swapTotal : null,
		load: snapshot.loadAverage,
		processes: snapshot.processes.map((p) => {
			const state = nameState(snapshot, p.name);
			return {
				identity: p.identity,
				pid: p.pid,
				name: p.name,
				...(state ? { nameState: state } : {}),
				cpuPercent: p.cpu.state === "available" ? finite(p.cpu.value) : null,
				rssBytes: finite(p.rssBytes),
				footprintBytes: p.footprint?.state === "available" && p.footprint.value >= 0 ? finite(p.footprint.value) : null,
			};
		}),
		capturedAt: snapshot.wallTimeMs,
		sampledAtMs: snapshot.monotonicTimeMs,
		scanMs: finite(snapshot.durationMs),
		// A resolved sample is a successful collection, whatever its CPU state.
		status: "live",
		cpuState: snapshot.cpu.state,
		...(processCpuUnavailable(snapshot) ? { processCpu: "unavailable" as const } : {}),
		...(text ? { notice: text } : {}),
		...(note ? { hint: note } : {}),
	};
}

/**
 * Keep the last good A+W+C reading and fill a capture that lost it, for at most `MEMORY_STALE_MAX_MS`.
 * Only the macOS basis is retained; the Linux total-free basis is derived from free pages every time.
 * Swap is not retained: it has no stale marker, so a failed read stays unknown.
 * @param view Freshly mapped snapshot.
 * @param last Previously retained reading, if any.
 * @returns The view (with `memoryUsedBytes` and `memoryStaleMs` set when a retained reading filled it)
 * and the reading to retain next. An over-age (on either clock), future-dated or missing reading leaves used unknown.
 */
export function retainMemory(
	view: MonSnapshot,
	last: RetainedMemory | undefined,
): { view: MonSnapshot; retained: RetainedMemory | undefined } {
	if (view.memoryBasis !== "app+wired+compressed") return { view, retained: undefined };
	if (view.memoryUsedBytes !== null)
		return { view, retained: { atMs: view.sampledAtMs, wallMs: view.capturedAt, usedBytes: view.memoryUsedBytes } };
	// The monotonic age is shown; the wall age only vetoes (sleep or a clock jump can shrink one, never both).
	const age = last ? view.sampledAtMs - last.atMs : Number.NaN;
	const wallAge = last ? view.capturedAt - last.wallMs : Number.NaN;
	if (last && age >= 0 && age <= MEMORY_STALE_MAX_MS && wallAge >= 0 && wallAge <= MEMORY_STALE_MAX_MS)
		return { view: { ...view, memoryUsedBytes: last.usedBytes, memoryStaleMs: age }, retained: last };
	return { view, retained: undefined };
}

/**
 * Own one sampler per open interaction; its baseline/cleanup end with the view.
 * @param create Sampler factory, injectable for lifecycle tests.
 * @returns Disposable view source with first-observation baseline tracking.
 */
export function createSamplerSource(
	create: (options?: SamplerOptions) => ResourceSampler = createResourceSampler,
): MonSource {
	const sampler = create();
	let observed = 0;
	let retained: RetainedMemory | undefined;
	return {
		sample: async (signal) => {
			const next = retainMemory(toMonSnapshot(await sampler.sample(signal), observed++ === 0), retained);
			retained = next.retained;
			return next.view;
		},
		dispose: () => sampler.dispose(),
	};
}

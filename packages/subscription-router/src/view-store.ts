import { randomUUID } from "node:crypto";
import { lstat, mkdir, opendir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { UsageMeter, UsageService, UsageSnapshot, UsageSpanSource, UsageWindow } from "./usage.ts";

// The boundary test exercises this limit against the real /stats reader.
export const MAX_VIEW_BYTES = 1024 * 1024;
const MAX_PROVIDER_BYTES = MAX_VIEW_BYTES / 4;
/** A sidecar is the view plus a small envelope. */
export const MAX_SIDECAR_BYTES = MAX_VIEW_BYTES + 1024;
/** `/stats` ignores readings retrieved longer ago than this. */
export const VIEW_RETENTION_MS = 24 * 60 * 60_000;
/** Far past retention, so cleanup never touches a file that a writer is still using. */
const CLEANUP_AGE_MS = 7 * VIEW_RETENTION_MS;
/** Directory entries examined per scan, by the cleanup here and by the `/stats` reader. */
const MAX_SCANNED_ENTRIES = 1024;
/** The sidecars and temporaries publishers create; cleanup touches nothing else. */
const MANAGED_NAME =
	/^(?:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.\d+\.json|\.view-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.tmp)$/;

async function ensureDirectory(path: string): Promise<void> {
	await mkdir(path, { recursive: true, mode: 0o700 });
	if (!(await lstat(path)).isDirectory()) throw new Error("Expected a router state directory");
}

/** Publish only a complete file. Never follow a symlink at the destination. */
async function writeView(dir: string, name: string, json: string): Promise<void> {
	const temp = join(dir, `.view-${randomUUID()}.tmp`);
	try {
		await writeFile(temp, json, { mode: 0o600, flag: "wx" });
		await rename(temp, join(dir, name));
	} finally {
		await rm(temp, { force: true });
	}
}

/**
 * Best effort: unlink other writers' sidecars and orphaned temporaries long after `/stats` stopped reading
 * them. A sidecar name is written once, so a publication cannot land on a file being removed.
 */
async function removeExpired(dir: string, own: string): Promise<void> {
	const cutoff = Date.now() - CLEANUP_AGE_MS;
	let scanned = 0;
	for await (const { name } of await opendir(dir)) {
		if (++scanned > MAX_SCANNED_ENTRIES) break;
		if (name === own || !MANAGED_NAME.test(name)) continue;
		const path = join(dir, name);
		// A concurrent removal ends this pass; the next publication scans again.
		const info = await lstat(path);
		if (info.isFile() && info.mtimeMs < cutoff) await rm(path, { force: true });
	}
}

function bucketFields({
	name,
	families,
	basis,
	spanSource,
	resetAt,
	resetRule,
}: UsageWindow<UsageSpanSource> | UsageMeter) {
	return { name, families, basis, spanSource, resetAt, resetRule: resetRule && { timeZone: resetRule.timeZone } };
}

/** Only fields consumed by /stats go on disk. The v1 RPC still uses the original snapshots. */
function snapshotFields(snapshot: UsageSnapshot) {
	const { status, retrievedAt, expiresAt, windows, meters, pools } = snapshot;
	return {
		snapshot: {
			status,
			retrievedAt,
			expiresAt,
			windows: windows.map((window) => ({ ...bucketFields(window), usedPercent: window.usedPercent })),
		},
		meters: meters?.map((meter) => ({
			...bucketFields(meter),
			quantity: {
				unit: meter.quantity.unit,
				used: meter.quantity.used,
				limit: meter.quantity.limit,
				remaining: meter.quantity.remaining,
			},
		})),
		pools: pools?.map(({ name, unit, balance, unlimited }) => ({ name, unit, balance, unlimited })),
	};
}

function displayName(usage: UsageService, snapshot: UsageSnapshot): string {
	try {
		const full = usage.displayForSnapshot(snapshot)?.full;
		const trimmed = typeof full === "string" ? full.trim() : "";
		if (trimmed) return trimmed.slice(0, 256);
	} catch {
		// A broken display accessor should not suppress quota data.
	}
	return snapshot.provider;
}

function fitsBudget(row: string, bytes: number, hasRows: boolean): number | undefined {
	const size = Buffer.byteLength(row);
	const cost = size + Number(hasRows);
	return size <= MAX_PROVIDER_BYTES && bytes + cost <= MAX_VIEW_BYTES ? cost : undefined;
}

interface EncodedView {
	/** The `view.json` array. */
	json: string;
	/** Readings dropped for budget, so `/stats` can say so. */
	omitted?: { count: number; retrievedAt: number };
}

/** Give each provider a separate budget; one oversized provider must not suppress the others. */
function encodeView(usage: UsageService, snapshots: UsageSnapshot[]): EncodedView {
	const readings = new Map(snapshots.map((snapshot) => [snapshot.provider, snapshot]));
	const rows: string[] = [];
	let bytes = 2; // Array delimiters.
	let omitted: EncodedView["omitted"];
	for (const [provider, reading] of readings) {
		const base = {
			provider,
			display: { full: displayName(usage, reading) },
		};
		const row = JSON.stringify({ ...base, ...snapshotFields(reading) });
		const cost = fitsBudget(row, bytes, rows.length > 0);
		if (cost === undefined) {
			omitted = {
				count: (omitted?.count ?? 0) + 1,
				retrievedAt: Math.max(omitted?.retrievedAt ?? 0, reading.retrievedAt),
			};
			continue;
		}
		rows.push(row);
		bytes += cost;
	}
	return { json: `[${rows.join(",")}]`, omitted };
}

/** Process-local publication queue for one agent directory. */
export interface ViewStore {
	/** Queue a best-effort write of the current cache, coalescing concurrent updates. */
	schedule(): Promise<void>;
	/** Wait for queued work, without scheduling another write. */
	flush(): Promise<void>;
}

/** Coalesce updates from the process-wide router; disk failures must not affect routing. */
export function bindViewStore(agentDir: string, usage: UsageService): ViewStore {
	const root = join(agentDir, "router-state");
	const dir = join(root, "v1");
	const views = join(dir, "views");
	// Random per publisher: names no account or credential.
	const writer = randomUUID();
	let generation = 0;
	let own = "";
	let publishedSidecar = false;
	let publishedView = false;
	let dirty = false;
	let pending: Promise<void> | undefined;
	const drain = async (): Promise<void> => {
		while (dirty) {
			dirty = false;
			try {
				await ensureDirectory(root);
				await ensureDirectory(dir);
				const { json, omitted } = encodeView(usage, usage.cachedSnapshots());
				// A cold process publishes nothing. After writing real data to a file, this
				// process can clear its last row there (e.g. after /router reset).
				const empty = json === "[]";
				if (!empty || omitted || publishedSidecar) {
					try {
						await ensureDirectory(views);
						const name = `${writer}.${generation++}.json`;
						await writeView(views, name, JSON.stringify({ rows: JSON.parse(json), omitted }));
						publishedSidecar = true;
						// The newer generation, empty or not, is complete before the older one goes.
						const previous = own;
						own = name;
						if (previous) await rm(join(views, previous), { force: true });
						await removeExpired(views, own);
					} catch {
						// The shared view below must not depend on the sidecar.
					}
				}
				// The shared view, for older readers. Keep it until this process has a row for it.
				if (empty && !publishedView) continue;
				await writeView(dir, "view.json", json);
				publishedView = true;
			} catch {
				// Optional projection. A later cache change can retry.
			}
		}
		pending = undefined;
	};
	const schedule = (): Promise<void> => {
		dirty = true;
		pending ??= Promise.resolve().then(drain);
		return pending;
	};
	usage.subscribe(schedule);
	return { schedule, flush: () => pending ?? Promise.resolve() };
}

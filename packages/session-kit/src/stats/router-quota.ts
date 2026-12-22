import { constants } from "node:fs";
import { lstat, open, opendir } from "node:fs/promises";
import { join } from "node:path";
import { duration } from "./format.ts";
import { asRecordOf } from "./harness/common.ts";
import { clipLabel, QUOTA_DIM_AFTER_MS, type QuotaRow } from "./quota.ts";

type Fields = Record<string, unknown>;
const MAX_VIEW_BYTES = 1024 * 1024;
// Writer-owned sidecars: the router's per-file cap and retention, plus this reader's scan bounds.
const MAX_SIDECAR_BYTES = MAX_VIEW_BYTES + 1024;
const RETENTION_MS = 24 * 60 * 60_000;
const MAX_SCANNED_ENTRIES = 1024;
const MAX_SIDECAR_TOTAL_BYTES = 8 * MAX_VIEW_BYTES;
/** `<writer>.<generation>.json`; a writer's highest generation supersedes the rest. */
const SIDECAR_NAME = /^([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\.(\d+)\.json$/;
/**
 * Columns per provider, model-family or bucket name. Three parts plus the span and stale qualifiers stay
 * under `QUOTA_LABEL_MAX`, so clipping a long name never hides the qualifiers.
 */
const LABEL_PART_MAX = 40;
const part = (value: string): string => clipLabel(value, LABEL_PART_MAX);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): value is string => typeof value === "string";
const number = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const timestamp = (value: unknown): value is number => number(value) && Math.abs(value) <= 8.64e15;
function basis(value: unknown, reported: "reported" | "read" = "reported"): QuotaRow["basis"] {
	if (value === "observed" || value === "inferred") return value;
	return value === undefined || value === reported ? "reported" : undefined;
}

function label(provider: string, families: unknown, window: string): string {
	const models = list(families).filter(text).join(", ");
	return `${provider}${models ? `/${part(models)}` : ""} ${window}`;
}

/** Span provenance is separate from the quantity basis: a reported count over an inferred span says so. */
function spanName(bucket: Fields): string {
	const source = bucket.spanSource;
	const name = part(String(bucket.name));
	return source === "assumed" || source === "inferred" ? `${name} (${source} span)` : name;
}

/** Stale rows say so in their label, so dimming is never the only signal and print output carries it too. */
const staleName = (name: string, old: boolean): string => (old ? `${name} (stale)` : name);

function resetDetail(window: Fields, now: number): string | undefined {
	if (!timestamp(window.resetAt)) return undefined;
	if (window.resetAt <= now) return `reset ${duration(now - window.resetAt)} ago, no newer reading`;
	const zone = asRecordOf(window.resetRule).timeZone;
	if (text(zone)) {
		try {
			const time = new Intl.DateTimeFormat("en-US", {
				timeZone: zone,
				hour: "2-digit",
				minute: "2-digit",
				hourCycle: "h23",
				timeZoneName: "shortGeneric",
			}).format(window.resetAt);
			return `resets ${time}`;
		} catch {
			// An invalid time zone does not invalidate the absolute reset timestamp.
		}
	}
	return `resets in ${duration(window.resetAt - now)}`;
}

function meterText(value: unknown): string | undefined {
	const { unit, used, limit, remaining } = asRecordOf(value);
	const quantity = (n: number): string => (unit === "usd" ? `$${n.toFixed(2)}` : String(n));
	if (unit !== "requests" && unit !== "tokens" && unit !== "usd" && unit !== "credits") return undefined;
	const suffix = unit === "usd" ? "" : ` ${unit}`;
	if (number(used)) return `${quantity(used)}${number(limit) ? `/${quantity(limit)}` : ""}${suffix}`;
	return number(remaining) ? `${quantity(remaining)}${suffix} left` : undefined;
}

/** Project the ProviderView wire data, without requiring the router package or persisting its rows. */
function projectViews(value: unknown, now: number): QuotaRow[] {
	const rows: QuotaRow[] = [];
	for (const view of list(value).map(asRecordOf)) {
		if (!text(view.provider)) continue;
		const display = asRecordOf(view.display).full;
		const provider = part(text(display) ? display : view.provider);
		const snapshot = asRecordOf(view.snapshot);
		const old =
			snapshot.status === "stale" ||
			(timestamp(snapshot.expiresAt) && snapshot.expiresAt <= now) ||
			(timestamp(snapshot.retrievedAt) && now - snapshot.retrievedAt > QUOTA_DIM_AFTER_MS);
		const start = rows.length;
		const read = snapshot.status === "available" || snapshot.status === "stale";
		if (read) {
			for (const window of list(snapshot.windows).map(asRecordOf)) {
				const utilization = basis(window.basis);
				if (!text(window.name) || !number(window.usedPercent) || utilization === undefined) continue;
				const expired = timestamp(window.resetAt) && window.resetAt <= now;
				rows.push({
					label: label(provider, window.families, staleName(spanName(window), old)),
					head: expired ? { kind: "text", text: "" } : { kind: "gauge", percent: window.usedPercent },
					basis: utilization,
					reset: resetDetail(window, now),
					expired,
					old,
				});
			}
		}
		// One staleness predicate for every row kind: an aged snapshot without windows still says so.
		if (snapshot.status === "error" || (read && old && rows.length === start)) {
			rows.push({
				label: provider,
				head: { kind: "text", text: `quota read ${snapshot.status === "error" ? "error" : "stale"}` },
				expired: false,
				old: true,
			});
		}
		for (const meter of list(view.meters).map(asRecordOf)) {
			if (!text(meter.name) || (timestamp(meter.resetAt) && meter.resetAt <= now)) continue;
			const count = meterText(meter.quantity);
			const utilization = basis(meter.basis);
			if (count === undefined || utilization === undefined) continue;
			rows.push({
				label: label(provider, meter.families, staleName(spanName(meter), old)),
				head: { kind: "text", text: count },
				basis: utilization,
				reset: resetDetail(meter, now),
				expired: false,
				old,
			});
		}
		for (const pool of list(view.pools).map(asRecordOf)) {
			if (!text(pool.name) || (pool.unit !== "credits" && pool.unit !== "usd")) continue;
			const balance = meterText({ unit: pool.unit, used: pool.balance });
			if (pool.unlimited !== true && balance === undefined) continue;
			rows.push({
				label: `${provider} ${staleName(part(pool.name), old)}`,
				head: { kind: "text", text: pool.unlimited === true ? "unlimited balance" : `${balance} balance` },
				expired: false,
				old,
			});
		}
		for (const mark of list(view.marks).map(asRecordOf)) {
			if (!text(mark.window) || !timestamp(mark.until) || mark.until <= now) continue;
			const evidence = basis(mark.evidence, "read");
			if (evidence === undefined) continue;
			const until = new Date(mark.until)
				.toISOString()
				.replace("T", " ")
				.replace(/:\d\d\.\d{3}Z$/, " UTC");
			rows.push({
				label: label(provider, mark.families, part(mark.window)),
				head: { kind: "text", text: `blocked until ${until}` },
				basis: evidence,
				expired: false,
				old: false,
			});
		}
	}
	return rows;
}

/** A complete regular file within `limit`, never through a symlink; otherwise nothing. */
async function readBounded(path: string, limit: number): Promise<string | undefined> {
	try {
		const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const info = await file.stat();
			if (!info.isFile() || info.size > limit) return undefined;
			const buffer = Buffer.alloc(limit + 1);
			let offset = 0;
			// Short reads do not establish EOF, and the file can grow after stat.
			while (offset < buffer.length) {
				const { bytesRead } = await file.read({ buffer, offset, length: buffer.length - offset, position: offset });
				if (bytesRead === 0) return buffer.toString("utf8", 0, offset);
				offset += bytesRead;
			}
			return undefined;
		} finally {
			await file.close();
		}
	} catch {
		return undefined;
	}
}

interface Sidecars {
	/** Newest first by modification time, so the byte bound drops the oldest. */
	files: { path: string; size: number; mtimeMs: number }[];
	/** The entry bound stopped the scan. */
	partial: boolean;
}

/** Nothing when no writer-owned file exists, which alone permits the shared-view fallback. */
async function findSidecars(dir: string): Promise<Sidecars | undefined> {
	try {
		if (!(await lstat(dir)).isDirectory()) return undefined;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const latest = new Map<string, { name: string; generation: number }>();
	let scanned = 0;
	let partial = false;
	for await (const { name } of await opendir(dir)) {
		if (++scanned > MAX_SCANNED_ENTRIES) {
			partial = true;
			break;
		}
		const [, writer, generation] = SIDECAR_NAME.exec(name) ?? [];
		if (!writer) continue;
		const prior = latest.get(writer);
		if (!prior || Number(generation) > prior.generation) latest.set(writer, { name, generation: Number(generation) });
	}
	if (latest.size === 0 && !partial) return undefined;
	const files: Sidecars["files"] = [];
	for (const { name } of latest.values()) {
		const path = join(dir, name);
		try {
			const { size, mtimeMs } = await lstat(path);
			files.push({ path, size, mtimeMs });
		} catch {
			// Superseded or cleaned up since the listing.
		}
	}
	return { files: files.sort((a, b) => b.mtimeMs - a.mtimeMs), partial };
}

const notice = (text: string): QuotaRow => ({
	label: "router quota truncated",
	head: { kind: "text", text },
	expired: false,
	old: false,
});

const isReading = (view: Fields): boolean => {
	const { status } = asRecordOf(view.snapshot);
	return status === "available" || status === "stale";
};

/** A failed read never displaces data; within a kind the later retrieval wins. */
function supersedes(next: Fields, prior: Fields): boolean {
	if (isReading(next) !== isReading(prior)) return isReading(next);
	return Number(asRecordOf(next.snapshot).retrievedAt) > Number(asRecordOf(prior.snapshot).retrievedAt);
}

/** Select the newest retained reading per provider across every writer. */
async function mergeSidecars({ files, partial }: Sidecars, now: number): Promise<QuotaRow[]> {
	const current = (retrievedAt: unknown): boolean => timestamp(retrievedAt) && now - retrievedAt <= RETENTION_MS;
	const newest = new Map<string, Fields>();
	let omitted = 0;
	let unread = partial;
	let budget = MAX_SIDECAR_TOTAL_BYTES;
	for (const { path, size } of files) {
		if (size > budget) {
			unread = true;
			continue;
		}
		const json = await readBounded(path, Math.min(MAX_SIDECAR_BYTES, budget));
		if (json === undefined) continue;
		budget -= Buffer.byteLength(json);
		let sidecar: Fields;
		try {
			sidecar = asRecordOf(JSON.parse(json));
		} catch {
			continue;
		}
		const dropped = asRecordOf(sidecar.omitted);
		if (number(dropped.count) && current(dropped.retrievedAt)) omitted = Math.max(omitted, dropped.count);
		for (const view of list(sidecar.rows).map(asRecordOf)) {
			if (!text(view.provider) || !current(asRecordOf(view.snapshot).retrievedAt)) continue;
			const prior = newest.get(view.provider);
			if (!prior || supersedes(view, prior)) newest.set(view.provider, view);
		}
	}
	const rows = projectViews([...newest.values()], now);
	// Writers usually see the same providers, so the largest count is a lower bound, not a sum.
	if (omitted > 0) rows.push(notice(`at least ${omitted} provider reading(s) omitted (file budget)`));
	if (unread) rows.push(notice("some publisher files not read (scan budget)"));
	return rows;
}

/**
 * Optional local view: writer-owned sidecars, else the shared `view.json` of older routers. Missing,
 * oversized, unreadable and malformed files contribute no rows.
 */
export async function readRouterQuota(agentDir: string, now: number): Promise<readonly QuotaRow[]> {
	try {
		const root = join(agentDir, "router-state");
		const dir = join(root, "v1");
		// The router publishes nothing through a linked state directory, so read nothing there either.
		for (const path of [root, dir]) if (!(await lstat(path)).isDirectory()) return [];
		const sidecars = await findSidecars(join(dir, "views"));
		if (sidecars) return await mergeSidecars(sidecars, now);
		const json = await readBounded(join(dir, "view.json"), MAX_VIEW_BYTES);
		return json === undefined ? [] : projectViews(JSON.parse(json), now);
	} catch {
		return [];
	}
}

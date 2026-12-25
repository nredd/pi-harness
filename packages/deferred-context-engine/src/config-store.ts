import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { classifyAlwaysActive, mergeConfig, packageDefaults } from "./config.ts";
import { isJsonObject, parseUserConfig } from "./config-parse.ts";
import { readConfigText, userConfigPath } from "./config-paths.ts";
import { uniqueNames } from "./decode.ts";
import type { Dict, UserConfig } from "./types.ts";

// Resolve once before reading and replacing: a configured symlink is not the file
// to replace. Dangling links fail rather than being detached by a first write.
function configFile(file: string): string {
	return fs.lstatSync(file, { throwIfNoEntry: false }) ? fs.realpathSync(file) : file;
}

function readUserConfig(file: string): { raw: Dict; user: UserConfig } {
	if (!fs.existsSync(file)) return { raw: {}, user: {} };
	const raw = JSON.parse(readConfigText(file));
	const parsed = parseUserConfig(raw, { strict: true });

	if (!parsed.ok) throw new Error(`Invalid deferred-tools config at ${file}: ${parsed.error}`);

	return { raw, user: parsed.value };
}

// Atomic replacement protects readers, not concurrent read-modify-write snapshots.
// Cooperating writers hold the canonical-path lock through both read and rename.
function withConfigLock<T>(file: string, update: (file: string) => T): T {
	file = configFile(file);

	if (/\.lock$/i.test(file)) {
		throw Object.assign(new Error(`Config paths must not use the reserved .lock suffix: ${file}`), { code: "usage" });
	}

	fs.mkdirSync(path.dirname(file), { recursive: true });
	const lock = `${file}.lock`;
	let fd: number;

	try {
		fd = fs.openSync(lock, "wx", 0o600);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") {
			const since = fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
			throw Object.assign(
				new Error(`Config busy; retry after the writer finishes. Inspect any stale lock before removing it: ${lock}`),
				// A writer is done in milliseconds, a crash leaves the lock for good.
				{ code: Date.now() - since > 60_000 ? "stale" : "busy" },
			);
		}

		throw error;
	}

	try {
		try {
			fs.writeFileSync(fd, `${JSON.stringify({ pid: process.pid, created: new Date().toISOString() })}\n`);
		} finally {
			fs.closeSync(fd);
		}

		return update(file);
	} finally {
		fs.unlinkSync(lock);
	}
}

function updateUserConfig<T>(file: string, update: (file: string, loaded: { raw: Dict; user: UserConfig }) => T): T {
	return withConfigLock(file, (resolved) => update(resolved, readUserConfig(resolved)));
}

function writeUserConfig(file: string, raw: Dict): void {
	const mode = fs.statSync(file, { throwIfNoEntry: false })?.mode ?? 0o600;
	const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;

	fs.writeFileSync(temp, `${JSON.stringify(raw, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
	// chmod restores the original basic permissions even under a tighter umask.
	fs.chmodSync(temp, mode & 0o777);
	fs.renameSync(temp, file);
}

/** Atomic exact-name unblock; prefixes stay operator-owned. */
export function removeBlockedTools(
	names: unknown[],
	configPath: string = userConfigPath(),
): { removed: string[]; missing: string[] } {
	const clean = uniqueNames(names);

	if (clean.length === 0) return { removed: [], missing: [] };

	return updateUserConfig(configPath, (file, { raw }) => {
		const existing = Array.isArray(raw.blockedTools) ? raw.blockedTools : [];
		const existingSet = new Set(existing);
		const removed = clean.filter((name) => existingSet.has(name));
		const missing = clean.filter((name) => !existingSet.has(name));

		if (removed.length === 0) return { removed, missing };
		const removeSet = new Set(removed);

		raw.blockedTools = existing.filter((name) => !removeSet.has(name));
		writeUserConfig(file, raw);

		return { removed, missing };
	});
}

/** Outcome of a locked attempt to pin names. */
export interface PinResult {
	added: string[];
	alreadyPinned: string[];
	skipped: string[];
}

/** Persist pins under lock against live on-disk policy; mirrors an explicitly maintained neverDefer list. */
export function persistAlwaysActive(
	names: unknown[],
	{ configPath = userConfigPath() }: { configPath?: string } = {},
): PinResult {
	const clean = uniqueNames(names);

	if (clean.length === 0) return { added: [], alreadyPinned: [], skipped: [] };

	return updateUserConfig(configPath, (file, { raw, user }) => {
		const live = mergeConfig(packageDefaults(), user);

		if (!live.enabled) return { added: [], alreadyPinned: [], skipped: clean };

		const rawAlways = Array.isArray(raw.alwaysActive) ? raw.alwaysActive : [];
		const result = classifyAlwaysActive(clean, live);

		if (result.added.length === 0) return result;
		raw.alwaysActive = [...rawAlways, ...result.added];

		if (Array.isArray(raw.neverDefer)) raw.neverDefer = [...new Set([...raw.neverDefer, ...result.added])];
		writeUserConfig(file, raw);

		return result;
	});
}

/** New pins mirror an explicitly maintained neverDefer list, never create one. */
export function addAlwaysActive(names: unknown[], configPath: string = userConfigPath()): string[] {
	return persistAlwaysActive(names, { configPath }).added;
}

/*
 * Pins made without a prompt (`promotionLifetime: "persist"`) live in a record next to the config, not
 * in `alwaysActive`, so only they can lapse. It holds the day each tool was last called, or recorded.
 */

/** Days without a use after which new sessions no longer hold a recorded pin. */
const PIN_IDLE_DAYS = 30;

/** The UTC day `daysAgo` days back, as `YYYY-MM-DD`; these compare as strings. */
export const utcDay = (daysAgo = 0): string => new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);

const pinRecordPath = (configPath: string): string => {
	const { dir, name } = path.parse(configPath);

	return path.join(dir, `${name}.pins.json`);
};

function readPins(file: string): Map<string, string> {
	if (!fs.existsSync(file)) return new Map();
	let raw: unknown;

	try {
		raw = JSON.parse(readConfigText(file));
	} catch (cause) {
		throw new Error(`Invalid pin record at ${file}: ${(cause as Error).message}`, { cause });
	}

	if (!isJsonObject(raw) || !isJsonObject(raw.pins)) {
		throw new Error(`Invalid pin record at ${file}: expected a "pins" object`);
	}

	return new Map(
		Object.entries(raw.pins).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(entry[1]),
		),
	);
}

// The record is written under the config's lock. Renewing doesn't read the config itself, so a key
// this version doesn't know can't stop it.
function updatePins<T>(configPath: string, change: (pins: Map<string, string>, config: string) => T): T {
	return withConfigLock(configPath, (config) => {
		const file = configFile(pinRecordPath(configPath));
		const pins = readPins(file);
		const before = JSON.stringify([...pins]);
		const result = change(pins, config);

		if (JSON.stringify([...pins]) !== before) writeUserConfig(file, { pins: Object.fromEntries(pins) });

		return result;
	});
}

const oldestHeldDay = (): string => utcDay(PIN_IDLE_DAYS);

/** Recorded pins used recently enough to hold, with their day. A day in the future is recent. */
export function heldPins(configPath: string = userConfigPath()): [name: string, day: string][] {
	const oldest = oldestHeldDay();

	return [...readPins(pinRecordPath(configPath))].filter(([, day]) => day >= oldest);
}

/** Set a recorded pin's day to today. Reads without the lock first: most tools need no write. */
export function renewPin(name: string, configPath: string = userConfigPath()): void {
	const today = utcDay();
	const day = readPins(pinRecordPath(configPath)).get(name);

	if (day === undefined || day === today) return;

	updatePins(configPath, (pins) => {
		if (pins.has(name)) pins.set(name, today);
	});
}

/** Record promoted names as used today, under the live policy. `alwaysActive` stays untouched. */
export function recordPins(
	names: unknown[],
	configPath: string = userConfigPath(),
): PinResult & { recorded: string[] } {
	const clean = uniqueNames(names);

	if (clean.length === 0) return { added: [], alreadyPinned: [], skipped: [], recorded: [] };

	return updatePins(configPath, (pins, config) => {
		const live = mergeConfig(packageDefaults(), readUserConfig(config).user);

		if (!live.enabled || live.promotionLifetime !== "persist") {
			return { added: [], alreadyPinned: [], skipped: clean, recorded: [] };
		}

		const { added, alreadyPinned, skipped } = classifyAlwaysActive(clean, live);
		const oldest = oldestHeldDay();
		const held = (name: string) => (pins.get(name) ?? "") >= oldest;
		const result = {
			added: added.filter((name) => !held(name)),
			alreadyPinned: [...alreadyPinned, ...added.filter(held)],
			skipped,
			// What the record now holds; a name found in `alwaysActive` follows the config instead.
			recorded: added,
		};

		for (const name of added) pins.set(name, utcDay());

		return result;
	});
}

/** The config's `alwaysActive` entries and the recorded pins still held, for `/deferred pins`. */
export function listPins(configPath: string): { always: string[]; recorded: [name: string, day: string][] } {
	const { user } = readUserConfig(configFile(configPath));

	return { always: uniqueNames(user.alwaysActive ?? []), recorded: heldPins(configPath) };
}

/** Drop names from the record and `alwaysActive`; only a name from there loses its `neverDefer` entry. */
export function removePins(names: unknown[], configPath: string): { removed: string[]; missing: string[] } {
	const clean = uniqueNames(names);

	return updatePins(configPath, (pins, config) => {
		const { raw } = readUserConfig(config);
		const always: unknown[] = Array.isArray(raw.alwaysActive) ? raw.alwaysActive : [];
		const removed = clean.filter((name) => pins.has(name) || always.includes(name));
		const unpinned = new Set<unknown>(removed.filter((name) => always.includes(name)));

		for (const name of removed) pins.delete(name);

		if (unpinned.size > 0) {
			raw.alwaysActive = always.filter((name) => !unpinned.has(name));

			if (Array.isArray(raw.neverDefer)) raw.neverDefer = raw.neverDefer.filter((name) => !unpinned.has(name));
			writeUserConfig(config, raw);
		}

		return { removed, missing: clean.filter((name) => !removed.includes(name)) };
	});
}

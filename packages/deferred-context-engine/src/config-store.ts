import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { classifyAlwaysActive, mergeConfig, packageDefaults, SPINE_NAMES } from "./config.ts";
import { parseUserConfig } from "./config-parse.ts";
import { readConfigText, userConfigPath } from "./config-paths.ts";
import { isObject, isString, uniqueNames } from "./decode.ts";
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
function updateUserConfig<T>(file: string, update: (file: string, loaded: { raw: Dict; user: UserConfig }) => T): T {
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
			throw Object.assign(
				new Error(`Config busy; retry after the writer finishes. Inspect any stale lock before removing it: ${lock}`),
				{ code: "busy" },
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

		return update(file, readUserConfig(file));
	} finally {
		fs.unlinkSync(lock);
	}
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
export interface PersistAlwaysActiveResult {
	added: string[];
	alreadyPinned: string[];
	skipped: string[];
}

/** Persist pins under lock against live on-disk policy; mirrors an explicitly maintained neverDefer list. */
export function persistAlwaysActive(
	names: unknown[],
	{ configPath = userConfigPath() }: { configPath?: string } = {},
): PersistAlwaysActiveResult {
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
 * Pins the engine makes itself (`promotionLifetime: "persist"`) live in a record next to the config,
 * apart from `alwaysActive`, so only they can expire. The record holds, per tool, how many prompted
 * sessions have started since the last call. Counting sessions leaves the wall clock out of it, and an
 * older version of the engine or of the installer ignores the file instead of rejecting a config key.
 */

/** Prompted sessions without a call after which the next session drops a recorded pin. */
export const IDLE_SESSION_LIMIT = 30;

const sibling = (configPath: string, kind: "pins" | "preset"): string => {
	const { dir, name } = path.parse(configPath);

	return path.join(dir, `${name}.${kind}.json`);
};

const isMap = (value: unknown): value is Dict => value !== null && isObject(value) && !Array.isArray(value);

function readPinRecord(file: string): Map<string, number> {
	if (!fs.existsSync(file)) return new Map();
	const raw: unknown = JSON.parse(readConfigText(file));

	if (!isMap(raw) || !isMap(raw.pins)) throw new Error(`Invalid pin record at ${file}: expected a "pins" object`);

	return new Map(
		Object.entries(raw.pins).filter((entry): entry is [string, number] => Number.isInteger(entry[1]) && entry[1] >= 0),
	);
}

// The record shares the config's lock: every writer of either goes through `updateUserConfig`.
function updatePins<T>(
	configPath: string,
	change: (pins: Map<string, number>, file: string, loaded: { raw: Dict; user: UserConfig }) => T,
): T {
	return updateUserConfig(configPath, (file, loaded) => {
		const record = configFile(sibling(configPath, "pins"));
		const pins = readPinRecord(record);
		const before = JSON.stringify([...pins]);
		const result = change(pins, file, loaded);

		if (JSON.stringify([...pins]) !== before) writeUserConfig(record, { pins: Object.fromEntries(pins) });

		return result;
	});
}

/** Names in the pin record; an unreadable record pins nothing, and the next write reports it. */
export function recordedPins(configPath: string = userConfigPath()): string[] {
	try {
		return [...readPinRecord(sibling(configPath, "pins")).keys()];
	} catch {
		return [];
	}
}

/** Drop recorded pins that sat unused for `IDLE_SESSION_LIMIT` sessions, and return the rest. */
export function expirePins(configPath: string = userConfigPath()): string[] {
	if (!fs.existsSync(sibling(configPath, "pins"))) return [];

	return updatePins(configPath, (pins) => {
		for (const [name, idle] of pins) if (idle >= IDLE_SESSION_LIMIT) pins.delete(name);

		return [...pins.keys()];
	});
}

/** Count one more session against every recorded pin; a call sets its own count back to zero. */
export function agePins(configPath: string = userConfigPath()): void {
	if (!fs.existsSync(sibling(configPath, "pins"))) return;

	updatePins(configPath, (pins) => {
		for (const [name, idle] of pins) pins.set(name, idle + 1);
	});
}

/** Record a call of a recorded pin. Writes only when the count isn't zero already. */
export function notePinUse(name: string, configPath: string = userConfigPath()): void {
	// Read without the lock first: most calls find zero and need no write.
	if (!readPinRecord(sibling(configPath, "pins")).get(name)) return;

	updatePins(configPath, (pins) => {
		if (pins.has(name)) pins.set(name, 0);
	});
}

/** Pin promoted names in the record, under the live policy. `alwaysActive` stays the user's. */
export function recordPins(names: unknown[], configPath: string = userConfigPath()): PersistAlwaysActiveResult {
	const clean = uniqueNames(names);

	if (clean.length === 0) return { added: [], alreadyPinned: [], skipped: [] };

	return updatePins(configPath, (pins, _file, { user }) => {
		const live = mergeConfig(packageDefaults(), user);

		if (!live.enabled || live.promotionLifetime !== "persist") {
			return { added: [], alreadyPinned: [], skipped: clean };
		}

		const { added, alreadyPinned, skipped } = classifyAlwaysActive(clean, live);
		const fresh = added.filter((name) => !pins.has(name));
		const recorded = added.filter((name) => pins.has(name));

		for (const name of added) pins.set(name, 0);

		return { added: fresh, alreadyPinned: [...alreadyPinned, ...recorded], skipped };
	});
}

/** A list a preset shipped, as its installer recorded it. Missing or unreadable: empty. */
function shippedNames(configPath: string, key: "alwaysActive" | "neverDefer"): Set<string> {
	try {
		return new Set(uniqueNames(JSON.parse(readConfigText(sibling(configPath, "preset")))[key] ?? []));
	} catch {
		return new Set();
	}
}

/** A pin that no preset shipped; `idle` is set for the engine's own pins. */
export interface ListedPin {
	name: string;
	idle?: number;
}

/**
 * Pins the preset didn't ship: the user's `alwaysActive` entries, then the engine's own.
 * `preset` is false when no installer recorded what it shipped, so every pin is listed.
 */
export function listPins(configPath: string): { preset: boolean; pins: ListedPin[] } {
	const shipped = shippedNames(configPath, "alwaysActive");
	const user = uniqueNames(readUserConfig(configFile(configPath)).user.alwaysActive ?? []).filter(isString);
	const recorded = readPinRecord(sibling(configPath, "pins"));
	const own = (name: string) => !shipped.has(name) && !SPINE_NAMES.has(name);

	return {
		preset: shipped.size > 0,
		pins: [
			...user.filter(own).map((name) => ({ name })),
			...[...recorded].filter(([name]) => own(name) && !user.includes(name)).map(([name, idle]) => ({ name, idle })),
		],
	};
}

/** Take names out of the record, `alwaysActive` and its `neverDefer` mirror. Preset pins and guards stay. */
export function removePins(
	names: unknown[],
	configPath: string,
): { removed: string[]; shipped: string[]; missing: string[] } {
	const clean = uniqueNames(names);
	const preset = new Set([...shippedNames(configPath, "alwaysActive"), ...SPINE_NAMES]);
	const guards = shippedNames(configPath, "neverDefer");

	return updatePins(configPath, (pins, file, { raw }) => {
		const always: unknown[] = Array.isArray(raw.alwaysActive) ? raw.alwaysActive : [];
		const shipped = clean.filter((name) => preset.has(name));
		const removed = clean.filter((name) => !preset.has(name) && (pins.has(name) || always.includes(name)));
		const missing = clean.filter((name) => !shipped.includes(name) && !removed.includes(name));
		const gone = new Set<unknown>(removed);

		for (const name of removed) pins.delete(name);

		if (always.some((name) => gone.has(name))) {
			raw.alwaysActive = always.filter((name) => !gone.has(name));

			if (Array.isArray(raw.neverDefer)) {
				raw.neverDefer = raw.neverDefer.filter((name) => !gone.has(name) || guards.has(name as string));
			}

			writeUserConfig(file, raw);
		}

		return { removed, shipped, missing };
	});
}

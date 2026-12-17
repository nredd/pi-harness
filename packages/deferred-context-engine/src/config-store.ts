import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isBlocked, mergeConfig, packageDefaults, SPINE_NAMES } from "./config.ts";
import { parseUserConfig } from "./config-parse.ts";
import { readConfigText, userConfigPath } from "./config-paths.ts";
import { uniqueNames } from "./decode.ts";
import type { Dict, PromotionLifetime, UserConfig } from "./types.ts";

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

/** Options for persisting `alwaysActive` pins against the live on-disk policy. */
export interface PersistAlwaysActiveOptions {
	configPath?: string;
	requireLifetime?: PromotionLifetime;
}

/** Outcome of a locked `alwaysActive` persistence attempt. */
export interface PersistAlwaysActiveResult {
	added: string[];
	alreadyPinned: string[];
	skipped: string[];
}

/** Persist pins under lock against live on-disk policy; mirrors an explicitly maintained neverDefer list. */
export function persistAlwaysActive(
	names: unknown[],
	options: PersistAlwaysActiveOptions = {},
): PersistAlwaysActiveResult {
	const clean = uniqueNames(names);

	if (clean.length === 0) return { added: [], alreadyPinned: [], skipped: [] };

	return updateUserConfig(options.configPath ?? userConfigPath(), (file, { raw, user }) => {
		const live = mergeConfig(packageDefaults(), user);

		if (
			!live.enabled ||
			(options.requireLifetime !== undefined && live.promotionLifetime !== options.requireLifetime)
		) {
			return { added: [], alreadyPinned: [], skipped: clean };
		}

		const rawAlways = Array.isArray(raw.alwaysActive) ? raw.alwaysActive : [];
		const liveAlways = new Set(live.alwaysActive);
		const liveNeverDeferOnly = new Set(live.neverDefer.filter((name) => !liveAlways.has(name)));
		const added: string[] = [];
		const alreadyPinned: string[] = [];
		const skipped: string[] = [];

		for (const name of clean) {
			if (SPINE_NAMES.has(name) || isBlocked(name, live) || liveNeverDeferOnly.has(name)) skipped.push(name);
			else if (liveAlways.has(name)) alreadyPinned.push(name);
			else added.push(name);
		}

		if (added.length === 0) return { added, alreadyPinned, skipped };
		raw.alwaysActive = [...rawAlways, ...added];

		if (Array.isArray(raw.neverDefer)) raw.neverDefer = [...new Set([...raw.neverDefer, ...added])];
		writeUserConfig(file, raw);

		return { added, alreadyPinned, skipped };
	});
}

/** New pins mirror an explicitly maintained neverDefer list, never create one. */
export function addAlwaysActive(names: unknown[], configPath: string = userConfigPath()): string[] {
	return persistAlwaysActive(names, { configPath }).added;
}

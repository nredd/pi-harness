/** Reads machine-local model aliases from `<agent dir>/enterprise.local.json`; nothing else is read. */

import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import { agentDir as defaultAgentDir } from "../agent-dir.ts";
import { type ModelAliases, parseModelAliases } from "./logic.ts";

const MANIFEST_NAME = "enterprise.local.json";
// O_NONBLOCK keeps a FIFO from stalling the open; Windows lacks it, and `undefined | x` is `x`.
const BASE_OPEN_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK;
// Fatal like Python's strict decode, and BOM-preserving so a BOM reaches JSON.parse and is refused.
const DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Open without following a symlink, like `pi_release.enterprise_local`. Where `O_NOFOLLOW` is
 * unavailable (Windows) a symlink is refused by an explicit `lstat` first, never silently followed.
 * `noFollow` is an explicit argument (not a default, which `undefined` would trigger) so that fallback is
 * testable on any platform. Throws on refusal.
 */
export function openManifest(file: string, noFollow: number | undefined): number {
	if (noFollow === undefined && lstatSync(file).isSymbolicLink()) throw new Error("symlink");
	// `x | undefined` is `x`: the unavailable flag adds nothing once the lstat above has refused links.
	return openSync(file, BASE_OPEN_FLAGS | (noFollow as number));
}

/** Aliases from the manifest in `agentDir`; empty when missing, unreadable, or invalid. Never logs. */
export function loadModelAliases(agentDir = defaultAgentDir()): ModelAliases {
	try {
		const fd = openManifest(path.join(agentDir, MANIFEST_NAME), constants.O_NOFOLLOW);
		try {
			const info = fstatSync(fd);
			// Judge the descriptor before reading: a refused file is never loaded into memory.
			if (!info.isFile() || (info.mode & 0o077) !== 0) return {};
			return parseModelAliases(DECODER.decode(readFileSync(fd)), info.mode & 0o777);
		} finally {
			closeSync(fd);
		}
	} catch {
		return {};
	}
}

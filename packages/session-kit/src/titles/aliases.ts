/** Reads machine-local model aliases from `<agent dir>/enterprise.local.json`; nothing else is read. */

import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import { agentDir as defaultAgentDir } from "../agent-dir.ts";
import { type ModelAliases, parseModelAliases } from "./logic.ts";

const MANIFEST_NAME = "enterprise.local.json";
// Open once without following a symlink and judge the opened file, like `pi_release.enterprise_local`.
// O_NONBLOCK keeps a FIFO from stalling the open. Windows lacks both constants; `undefined | x` is `x`.
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
// Fatal like Python's strict decode, and BOM-preserving so a BOM reaches JSON.parse and is refused.
const DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Aliases from the manifest in `agentDir`; empty when missing, unreadable, or invalid. Never logs. */
export function loadModelAliases(agentDir = defaultAgentDir()): ModelAliases {
	try {
		const fd = openSync(path.join(agentDir, MANIFEST_NAME), OPEN_FLAGS);
		try {
			const info = fstatSync(fd);
			if (!info.isFile()) return {};
			return parseModelAliases(DECODER.decode(readFileSync(fd)), info.mode & 0o777);
		} finally {
			closeSync(fd);
		}
	} catch {
		return {};
	}
}

/** Reads machine-local model aliases from `<agent dir>/enterprise.local.json`; nothing else is read. */

import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { agentDir as defaultAgentDir } from "../agent-dir.ts";
import { type ModelAliases, parseModelAliases } from "./logic.ts";

const MANIFEST_NAME = "enterprise.local.json";

/** Aliases from the manifest in `agentDir`; empty when missing, unreadable, or invalid. Never logs. */
export function loadModelAliases(agentDir = defaultAgentDir()): ModelAliases {
	try {
		const file = path.join(agentDir, MANIFEST_NAME);
		// lstat, never stat: a symlinked manifest is refused, like `pi_release.enterprise_local`.
		const info = lstatSync(file);
		if (!info.isFile()) return {};
		return parseModelAliases(readFileSync(file, "utf8"), info.mode & 0o777);
	} catch {
		return {};
	}
}

/**
 * Optional machine-local enterprise overlay.
 *
 * This extension deliberately knows no enterprise provider, endpoint, model, or
 * credential. A user-provisioned manifest lives beside Pi's other private state
 * at `<agentDir>/enterprise.local.json`; it is never read from a project.
 */

import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { errorMessage } from "./error-message.ts";
import { resolveAgentDir } from "./home-paths.ts";

const MANIFEST_VERSION = 1;
const MANIFEST_NAME = "enterprise.local.json";
// Open without following a symlink and judge the opened file, matching `pi_release.enterprise_local`.
// O_NONBLOCK keeps a FIFO from stalling the open. Windows lacks both constants; `undefined | x` is `x`.
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export interface EnterpriseLocalManifest {
	version: number;
	settings?: Record<string, unknown>;
	models?: { providers?: Record<string, unknown> };
	subagents?: Record<string, unknown>;
}

/** Return the target-local manifest path without reading it. */
export function enterpriseLocalPath(homeDir?: string): string {
	return join(resolveAgentDir(homeDir), MANIFEST_NAME);
}

/**
 * Read and minimally validate the machine-local manifest. It never exposes its
 * contents in diagnostics: providers can include command-backed credentials.
 */
export function readEnterpriseLocalManifest(homeDir?: string): EnterpriseLocalManifest | undefined {
	const path = enterpriseLocalPath(homeDir);
	try {
		const fd = openSync(path, OPEN_FLAGS);
		let text: string;
		try {
			const info = fstatSync(fd);
			if (!info.isFile()) throw new Error("must be a regular file");
			const mode = info.mode & 0o777;
			if ((mode & 0o077) !== 0) {
				console.warn(`[pi-subagents] Ignoring ${path}: permissions must not grant group or other access.`);
				return undefined;
			}
			text = readFileSync(fd, "utf-8");
		} finally {
			closeSync(fd);
		}
		let raw: unknown;
		try {
			raw = JSON.parse(text);
		} catch {
			// V8's SyntaxError message quotes a slice of the input: never forward it.
			throw new Error("not valid JSON");
		}
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			throw new Error("expected a JSON object");
		}
		const manifest = raw as Record<string, unknown>;
		if (manifest.version !== MANIFEST_VERSION) {
			throw new Error(`unsupported manifest version (expected ${MANIFEST_VERSION})`);
		}
		for (const section of ["settings", "models", "subagents"] as const) {
			const value = manifest[section];
			if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))) {
				throw new Error(`section "${section}" must be an object`);
			}
		}
		const models = manifest.models as Record<string, unknown> | undefined;
		if (
			models?.providers !== undefined &&
			(!models.providers || typeof models.providers !== "object" || Array.isArray(models.providers))
		) {
			throw new Error('section "models.providers" must be an object');
		}
		return manifest as unknown as EnterpriseLocalManifest;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		const reason = errorMessage(error);
		console.warn(`[pi-subagents] Ignoring invalid ${path}: ${reason}`);
		return undefined;
	}
}

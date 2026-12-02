/**
 * Optional machine-local enterprise overlay.
 *
 * This extension deliberately knows no enterprise provider, endpoint, model, or
 * credential. A user-provisioned manifest lives beside Pi's other private state
 * at `<agentDir>/enterprise.local.json`; it is never read from a project.
 */

import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveAgentDir } from "./home-paths.ts";

const MANIFEST_VERSION = 1;
const MANIFEST_NAME = "enterprise.local.json";
// Open without following a symlink and judge the opened file, matching `pi_release.enterprise_local`.
// O_NONBLOCK keeps a FIFO from stalling the open. Windows lacks both constants; `undefined | x` is `x`.
const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
// Fatal like Python's strict decode, and BOM-preserving so a BOM reaches JSON.parse and is refused.
const DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** `open(O_NOFOLLOW)` on a symlink: ELOOP on Linux and macOS, EMLINK on FreeBSD. */
const SYMLINK_ERRNO: ReadonlySet<string> = new Set(["ELOOP", "EMLINK"]);

/** A refusal with a fixed reason; the only text a diagnostic may carry, since providers hold credentials. */
class Refusal extends Error {}

function refuse(reason: string): never {
	throw new Refusal(reason);
}

/** Map any failure to a fixed reason: never the errno text, the path or any parser excerpt. */
function reasonOf(error: unknown): string {
	if (error instanceof Refusal) return error.message;
	return SYMLINK_ERRNO.has(String((error as NodeJS.ErrnoException).code))
		? "must be a regular file, not a symlink"
		: "cannot be read";
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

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
 * Read and validate the machine-local manifest with the rules of `pi_release.enterprise_local`
 * (documented in the README). A refusal warns with a fixed reason only: never manifest text, an
 * errno message or an excerpt, because providers can include command-backed credentials.
 */
export function readEnterpriseLocalManifest(homeDir?: string): EnterpriseLocalManifest | undefined {
	const path = enterpriseLocalPath(homeDir);
	try {
		return parseManifest(readManifestText(path));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		console.warn(`[pi-subagents] Ignoring invalid ${path}: ${reasonOf(error)}`);
		return undefined;
	}
}

/** Open once without following a symlink, judge the opened file, and decode it strictly. */
function readManifestText(path: string): string {
	const fd = openSync(path, OPEN_FLAGS);
	try {
		const info = fstatSync(fd);
		if (!info.isFile()) refuse("must be a regular file");
		if ((info.mode & 0o077) !== 0) refuse("permissions must not grant group or other access");
		try {
			return DECODER.decode(readFileSync(fd));
		} catch {
			return refuse("cannot be read");
		}
	} finally {
		closeSync(fd);
	}
}

function parseManifest(text: string): EnterpriseLocalManifest {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		// V8's SyntaxError message quotes a slice of the input: never forward it.
		return refuse("not valid JSON");
	}
	if (!isObject(raw)) return refuse("expected a JSON object");
	if (raw.version !== MANIFEST_VERSION) return refuse(`unsupported manifest version (expected ${MANIFEST_VERSION})`);
	for (const section of ["settings", "models", "subagents"] as const) {
		if (raw[section] !== undefined && !isObject(raw[section])) refuse(`section "${section}" must be an object`);
	}
	const models = raw.models as Record<string, unknown> | undefined;
	if (models?.providers !== undefined && !isObject(models.providers)) {
		refuse('section "models.providers" must be an object');
	}
	return raw as unknown as EnterpriseLocalManifest;
}

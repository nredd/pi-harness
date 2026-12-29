import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { access, lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

/** Shared platform architecture contract version across all host backends. */
export const PLATFORM_ARCHITECTURE_VERSION = 1;
/** Architecture invariants required from every native computer-use host helper. */
export const REQUIRED_PLATFORM_INVARIANTS = Object.freeze([
	"state-scoped-observations",
	"bounded-observation-history",
	"multi-root-forest",
	"progressive-disclosure",
	"atomic-physical-input",
	"concurrent-requests",
	"transactional-batching",
]);

/** Required protocol version spoken by the Windows native helper. */
export const WINDOWS_HELPER_PROTOCOL_VERSION = 7;
/** The longest helper command timeout: Node's timers cannot wait longer. */
export const MAX_TIMER_MS = 2 ** 31 - 1;
/** The Windows helper commands a client may send without the input capabilities and a budget: all others need both. */
export const WINDOWS_READ_ONLY_COMMANDS = new Set(["diagnostics", "listRoots", "uiaReadText", "uiaWaitFor"]);
/** Capability confirming fail-closed target validation before input or UIA reads. */
export const WINDOWS_LIVE_TARGET_CAPABILITY = "fail-closed-live-target-v1";
/** The helper refuses a command that can post, raise or write when it carries no `budgetMs` (#2099). */
export const WINDOWS_REQUEST_DEADLINE_CAPABILITY = "request-deadline-v1";
/** Capability confirming interactive WinSta0/Default session diagnostics. */
export const WINDOWS_SESSION_DIAGNOSTICS_CAPABILITY = "read-only-session-diagnostics-v1";
/** Capability confirming blocklist enforcement at effect time inside the Windows helper. */
export const WINDOWS_EFFECT_TIME_BLOCKLIST_CAPABILITY = "effect-time-blocklist-v1";

/** Maximum accepted byte size for `extensions/pi-computer-use.json` and descriptor files. */
export const WSL_HOST_MAX_CONFIG_BYTES = 1024 * 1024;
/** Maximum accepted byte size for the provisioned Windows bridge executable. */
export const WSL_HOST_MAX_HELPER_BYTES = 64 * 1024 * 1024;
/** Rust cross-compilation target triple for the WSL2 Windows host helper. */
export const WSL_HOST_WINDOWS_TARGET = "x86_64-pc-windows-gnu";
/** Expected mingw-w64 cross-compiler binary path on Linux/WSL hosts. */
export const WSL_HOST_MINGW_GCC = "/usr/bin/x86_64-w64-mingw32-gcc";
/** Exact required property set for pinned `wsl_host` configuration objects. */
export const WSL_HOST_KEYS = Object.freeze(["enabled", "helper", "sha256", "lock"]);

const HOST_PATH_PATTERN = /^\/mnt\/[a-z]\/[^\r\n\0]+$/i;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;
const WSL_BINFMT_PATHS = ["/proc/sys/fs/binfmt_misc/WSLInterop", "/proc/sys/fs/binfmt_misc/WSLInterop-late"];
const DEFAULT_FS_OPS = { access, lstat, open, realpath };
const defaultExecFile = promisify(execFileCallback);
const DEFAULT_BUILD_PREREQ_OPS = { access, execFile: defaultExecFile };

/** Fixed developer-authored contract error safe to display without leaking host paths or data. */
export class WslHelperContractError extends Error {
	/** @param {string} message Fixed diagnostic text. */
	constructor(message) {
		super(message);
		this.name = "WslHelperContractError";
	}
}

/**
 * Validate shared platform architecture version and invariants on a helper diagnostics payload.
 * @param {string} platform Human-readable platform label.
 * @param {{ architectureVersion?: unknown; invariants?: unknown } | null | undefined} diagnostics Diagnostics reply.
 * @returns {void}
 */
export function assertPlatformArchitecture(platform, diagnostics) {
	if (diagnostics?.architectureVersion !== PLATFORM_ARCHITECTURE_VERSION) {
		// The helper chooses the value: only a number reaches the message. Inline, as this file cannot import TypeScript.
		const version = diagnostics?.architectureVersion;
		const got = Number.isSafeInteger(version) && version >= 0 ? version : "unknown";
		throw new WslHelperContractError(
			`${platform} helper architecture mismatch: expected ${PLATFORM_ARCHITECTURE_VERSION}, got ${got}. Rebuild and restart the helper.`,
		);
	}
	const reported = new Set(Array.isArray(diagnostics.invariants) ? diagnostics.invariants : []);
	const missing = REQUIRED_PLATFORM_INVARIANTS.filter((invariant) => !reported.has(invariant));
	if (missing.length > 0) {
		throw new WslHelperContractError(
			`${platform} helper does not satisfy the shared computer-use contract: ${missing.join(", ")}.`,
		);
	}
}

/**
 * Return true when `value` is an explicit canonical `/mnt/<drive>/...` path without traversal segments.
 * @param {unknown} value Candidate path string.
 * @returns {value is string}
 */
export function isWslHostPath(value) {
	return (
		typeof value === "string" &&
		HOST_PATH_PATTERN.test(value) &&
		!value
			.split("/")
			.slice(1)
			.some((part) => part === ".." || part === "." || part === "")
	);
}

/**
 * Detect whether the current Linux process runs inside a WSL guest.
 * @param {Record<string, string | undefined>} [env] Environment map.
 * @param {{ existsSync?: (target: string) => boolean; readFileSync?: (target: string, encoding: BufferEncoding) => string }} [probes] Optional fs probes.
 * @returns {boolean}
 */
export function detectWsl(env = process.env, probes = {}) {
	if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
	const checkExists = probes.existsSync ?? existsSync;
	if (WSL_BINFMT_PATHS.some((entry) => checkExists(entry))) return true;
	const readText = probes.readFileSync ?? readFileSync;
	try {
		return /microsoft|wsl/i.test(readText("/proc/version", "utf8"));
	} catch {
		return false;
	}
}

/**
 * Resolve the user-global `extensions/pi-computer-use.json` path from `PI_CODING_AGENT_DIR` or `HOME`.
 * @param {Record<string, string | undefined>} env Environment map.
 * @returns {string | undefined}
 */
export function userWslConfigPath(env) {
	const explicit = env.PI_CODING_AGENT_DIR?.trim();
	const home = env.HOME?.trim();
	let agentDir;
	if (explicit) {
		if (explicit === "~") agentDir = home;
		else if (explicit.startsWith("~/")) agentDir = home ? path.join(home, explicit.slice(2)) : undefined;
		else agentDir = explicit;
	} else if (home) {
		agentDir = path.join(home, ".pi", "agent");
	}
	return agentDir ? path.join(agentDir, "extensions", "pi-computer-use.json") : undefined;
}

/**
 * Read and validate an enabled `wsl_host` descriptor from user-global `extensions/pi-computer-use.json`, refusing symlinks.
 * Returns `undefined` when absent, malformed JSON/root object, or explicitly disabled (`enabled: false`).
 * @param {Record<string, string | undefined>} env Environment map.
 * @returns {{ enabled: true; helper: string; sha256: string; lock: string } | undefined}
 */
export function readUserWslHostConfig(env) {
	const configPath = userWslConfigPath(env);
	if (!configPath) return undefined;
	const extDir = path.dirname(configPath);
	let extStat;
	try {
		extStat = lstatSync(extDir);
	} catch (error) {
		if (/** @type {{ code?: unknown }} */ (error)?.code === "ENOENT") return undefined;
		throw new WslHelperContractError("extensions directory cannot be inspected");
	}
	if (extStat.isSymbolicLink()) {
		throw new WslHelperContractError("refusing a linked extensions directory");
	}
	if (!extStat.isDirectory()) {
		throw new WslHelperContractError("extensions path is not a directory");
	}
	let fd;
	try {
		fd = openSync(configPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if (/** @type {{ code?: unknown }} */ (error)?.code === "ELOOP") {
			throw new WslHelperContractError("refusing a linked computer-use configuration");
		}
		return undefined;
	}
	let rawText;
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > WSL_HOST_MAX_CONFIG_BYTES) return undefined;
		rawText = readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
	let parsed;
	try {
		parsed = JSON.parse(rawText);
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	const rawHost = /** @type {Record<string, unknown>} */ (parsed).wsl_host;
	if (rawHost === undefined) return undefined;
	if (
		rawHost &&
		typeof rawHost === "object" &&
		!Array.isArray(rawHost) &&
		/** @type {Record<string, unknown>} */ (rawHost).enabled === false
	) {
		return undefined;
	}
	return validateWslHostDescriptor(rawHost);
}

/**
 * Shared field validator for WSL helper executable path, lowercase SHA-256 digest, and lease directory.
 * @param {unknown} helper Helper path candidate.
 * @param {unknown} sha256 Digest candidate.
 * @param {unknown} lock Lease directory candidate.
 * @param {{ helper: string; sha256: string; lock: string }} messages Fixed diagnostic error strings.
 * @returns {{ path: string; sha256: string; lock: string }}
 */
function validateWslHostFields(helper, sha256, lock, messages) {
	if (!isWslHostPath(helper) || !/\.exe$/i.test(helper)) {
		throw new WslHelperContractError(messages.helper);
	}
	if (typeof sha256 !== "string" || !SHA256_HEX_PATTERN.test(sha256)) {
		throw new WslHelperContractError(messages.sha256);
	}
	if (!isWslHostPath(lock) || lock === helper || helper.startsWith(`${lock}/`)) {
		throw new WslHelperContractError(messages.lock);
	}
	return { path: helper, sha256: sha256.toLowerCase(), lock };
}

/**
 * Validate a pinned `wsl_host` descriptor without touching the filesystem.
 * @param {unknown} raw Candidate descriptor object.
 * @returns {{ enabled: true; helper: string; sha256: string; lock: string }}
 */
export function validateWslHostDescriptor(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new WslHelperContractError("invalid WSL host configuration");
	}
	const record = /** @type {Record<string, unknown>} */ (raw);
	const keys = Object.keys(record);
	if (keys.length !== WSL_HOST_KEYS.length || !WSL_HOST_KEYS.every((key) => Object.hasOwn(record, key))) {
		throw new WslHelperContractError("invalid WSL host configuration keys");
	}
	if (record.enabled !== true) {
		throw new WslHelperContractError("WSL host configuration must be enabled");
	}
	const verified = validateWslHostFields(record.helper, record.sha256, record.lock, {
		helper: "invalid WSL host helper path",
		sha256: "invalid WSL host helper digest",
		lock: "invalid WSL host lock path",
	});
	return { enabled: true, helper: verified.path, sha256: verified.sha256, lock: verified.lock };
}

/**
 * Verify WSL2 Windows cross-compilation prerequisites (`x86_64-w64-mingw32-gcc`, `cargo`, and
 * the `x86_64-pc-windows-gnu` rustup target) before compilation and resolve `cargo` plus its env.
 * @param {{
 *   env?: Record<string, string | undefined>;
 *   ops?: {
 *     access?: (target: string, mode?: number) => Promise<void>;
 *     execFile?: (
 *       command: string,
 *       args: string[],
 *       options?: { env?: Record<string, string | undefined> },
 *     ) => Promise<{ stdout: string; stderr: string }>;
 *   };
 * }} options Environment and process/filesystem seams.
 * @returns {Promise<{ cargoCommand: string; cargoEnv?: Record<string, string | undefined> }>}
 */
export async function verifyWslHostBuildPrerequisites(options) {
	const env = options.env ?? process.env;
	const ops = { ...DEFAULT_BUILD_PREREQ_OPS, ...options.ops };
	/** @type {string[]} */
	const missing = [];

	try {
		await ops.access(WSL_HOST_MINGW_GCC, constants.X_OK);
	} catch {
		missing.push(
			`Missing mingw cross-compiler (${WSL_HOST_MINGW_GCC}). Install gcc-mingw-w64-x86-64 (for example: sudo apt install gcc-mingw-w64-x86-64).`,
		);
	}

	let cargoCommand = "cargo";
	let cargoEnv;
	let rustupAvailable = false;
	try {
		const { stdout } = await ops.execFile("rustup", ["which", "cargo"], { env });
		rustupAvailable = true;
		const resolved = stdout.trim();
		if (resolved) {
			cargoCommand = resolved;
			const toolchainBin = path.dirname(resolved);
			cargoEnv = { ...env, PATH: env.PATH ? `${toolchainBin}${path.delimiter}${env.PATH}` : toolchainBin };
		}
	} catch (error) {
		if (/** @type {{ code?: unknown }} */ (error)?.code !== "ENOENT") {
			rustupAvailable = true;
		}
	}

	const probeEnv = cargoEnv ?? env;
	let cargoAvailable = false;
	try {
		await ops.execFile(cargoCommand, ["--version"], { env: probeEnv });
		cargoAvailable = true;
	} catch {
		missing.push(
			`Missing Rust toolchain ('cargo' is unavailable). Install Rust via rustup (https://rustup.rs) and add the Windows target: rustup target add ${WSL_HOST_WINDOWS_TARGET}.`,
		);
	}

	if (cargoAvailable && rustupAvailable) {
		let targetInstalled = false;
		try {
			const { stdout } = await ops.execFile("rustup", ["target", "list", "--installed"], { env: probeEnv });
			targetInstalled = stdout
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter(Boolean)
				.includes(WSL_HOST_WINDOWS_TARGET);
		} catch {
			targetInstalled = false;
		}
		if (!targetInstalled) {
			missing.push(
				`Missing Rust target '${WSL_HOST_WINDOWS_TARGET}'. Install it with: rustup target add ${WSL_HOST_WINDOWS_TARGET}.`,
			);
		}
	}

	if (missing.length > 0) {
		throw new WslHelperContractError(missing.join("\n"));
	}

	return { cargoCommand, cargoEnv };
}

/**
 * Validate runtime WSL host opt-in fields from environment overrides.
 * @param {Record<string, string | undefined>} env Environment map.
 * @param {unknown} helper Helper path.
 * @param {unknown} sha256 Pinned SHA-256 hex digest.
 * @param {unknown} lock Shared input-lease directory.
 * @param {() => boolean} isWslFn WSL guest detector.
 * @returns {{ path: string; sha256: string; lock: string }}
 */
export function validateWslHostConfig(env, helper, sha256, lock, isWslFn) {
	if (env.CI || !isWslFn()) {
		throw new WslHelperContractError("WSL host control requires an interactive WSL guest, never a CI runner.");
	}
	return validateWslHostFields(helper, sha256, lock, {
		helper: "PI_COMPUTER_USE_WSL_HOST_HELPER must name an absolute /mnt/<drive>/...exe on the Windows host.",
		sha256: "PI_COMPUTER_USE_WSL_HOST_SHA256 must pin the provisioned helper's SHA-256.",
		lock: "PI_COMPUTER_USE_WSL_HOST_LOCK must name a shared host-volume lease directory, not the helper.",
	});
}

/**
 * Verify a Windows helper executable without following symlinks and return its lowercase SHA-256 digest.
 * Preserves the cancellation-check cadence used by runtime deadline tests.
 * @param {string} filePath Executable path.
 * @param {{
 *   expectedSha256?: string;
 *   requireCanonical?: boolean;
 *   requireExecutable?: boolean;
 *   requirePeHeader?: boolean;
 *   signal?: AbortSignal;
 *   check?: (signal?: AbortSignal) => void;
 *   fsOps?: Partial<typeof DEFAULT_FS_OPS>;
 * }} [options] Verification options.
 * @returns {Promise<string>}
 */
export async function verifyWslHelperExecutable(filePath, options = {}) {
	const {
		expectedSha256,
		requireCanonical = true,
		requireExecutable = true,
		requirePeHeader = false,
		signal,
		check,
		fsOps,
	} = options;
	const ops = { ...DEFAULT_FS_OPS, ...fsOps };
	if (requireCanonical) {
		check?.(signal);
		if ((await ops.realpath(filePath)) !== filePath) {
			throw new WslHelperContractError("WSL host helper must be a canonical file, without symlinks.");
		}
	}
	if (requireExecutable) {
		check?.(signal);
		await ops.access(filePath, constants.X_OK);
	}
	check?.(signal);
	const file = await ops.open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	let digestHex;
	try {
		check?.(signal);
		const stat = await file.stat();
		check?.(signal);
		if (!stat.isFile() || stat.size > WSL_HOST_MAX_HELPER_BYTES) {
			throw new WslHelperContractError("WSL host helper must be a regular file of at most 64MiB.");
		}
		const hash = createHash("sha256");
		const buffer = Buffer.alloc(64 * 1024);
		let total = 0;
		for (;;) {
			check?.(signal);
			const { bytesRead } = await file.read(buffer);
			check?.(signal);
			if (!bytesRead) break;
			if (requirePeHeader && total === 0) {
				if (bytesRead < 2 || buffer[0] !== 0x4d || buffer[1] !== 0x5a) {
					throw new WslHelperContractError("WSL host helper is not a Windows PE executable.");
				}
			}
			total += bytesRead;
			if (total > WSL_HOST_MAX_HELPER_BYTES) {
				throw new WslHelperContractError("WSL host helper exceeded 64MiB while reading.");
			}
			hash.update(buffer.subarray(0, bytesRead));
		}
		if (requirePeHeader && total < 2) {
			throw new WslHelperContractError("WSL host helper is not a Windows PE executable.");
		}
		digestHex = hash.digest("hex");
	} finally {
		await file.close();
	}
	check?.(signal);
	if (expectedSha256 !== undefined && digestHex !== expectedSha256.toLowerCase()) {
		throw new WslHelperContractError("WSL host helper SHA-256 mismatch; verify the provisioned executable.");
	}
	return digestHex;
}

/**
 * Verify that `targetPath` and every existing ancestor component contain no symlinks.
 * @param {string} targetPath Candidate path.
 * @param {string} label Role label for fixed diagnostics.
 * @param {Partial<Pick<typeof DEFAULT_FS_OPS, "lstat" | "realpath">>} [fsOps] Optional fs overrides.
 * @returns {Promise<void>}
 */
export async function assertNoSymlinkPath(targetPath, label, fsOps = {}) {
	const lstatFn = fsOps.lstat ?? lstat;
	const realpathFn = fsOps.realpath ?? realpath;
	let cursor = targetPath;
	let nearestExisting;
	for (;;) {
		try {
			const stats = await lstatFn(cursor);
			if (stats.isSymbolicLink()) {
				throw new WslHelperContractError(`${label} must not use symlinks.`);
			}
			nearestExisting ??= cursor;
		} catch (error) {
			if (error instanceof WslHelperContractError) throw error;
			const code = /** @type {{ code?: unknown }} */ (error)?.code;
			if (code !== "ENOENT") {
				throw new WslHelperContractError(`${label} cannot be inspected.`);
			}
		}
		const parent = path.dirname(cursor);
		if (parent === cursor) break;
		cursor = parent;
	}
	if (nearestExisting !== undefined && (await realpathFn(nearestExisting)) !== nearestExisting) {
		throw new WslHelperContractError(`${label} must not traverse symlinks.`);
	}
}

/**
 * Inspect the shared host-volume input-lease path without ever removing or stealing an existing lease.
 * @param {string} lockPath Canonical `/mnt/<drive>/...` lock directory path.
 * @param {Partial<Pick<typeof DEFAULT_FS_OPS, "lstat" | "realpath">>} [fsOps] Optional fs overrides.
 * @returns {Promise<{ retainedLease: boolean }>}
 */
export async function inspectWslHostLock(lockPath, fsOps = {}) {
	if (!isWslHostPath(lockPath)) {
		throw new WslHelperContractError("invalid WSL host lock path");
	}
	const lstatFn = fsOps.lstat ?? lstat;
	const realpathFn = fsOps.realpath ?? realpath;
	const parent = path.dirname(lockPath);
	let parentStat;
	try {
		parentStat = await lstatFn(parent);
	} catch {
		throw new WslHelperContractError("WSL host input lease parent directory does not exist.");
	}
	if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
		throw new WslHelperContractError("WSL host input lease parent must be a real directory.");
	}
	if ((await realpathFn(parent)) !== parent) {
		throw new WslHelperContractError("WSL host input lease parent must not traverse symlinks.");
	}
	try {
		const lockStat = await lstatFn(lockPath);
		if (lockStat.isSymbolicLink()) {
			throw new WslHelperContractError("WSL host input lease must not use symlinks.");
		}
		if (!lockStat.isDirectory()) {
			throw new WslHelperContractError("WSL host input lease is not a directory.");
		}
		if ((await realpathFn(lockPath)) !== lockPath) {
			throw new WslHelperContractError("WSL host input lease must not traverse symlinks.");
		}
		return { retainedLease: true };
	} catch (error) {
		if (error instanceof WslHelperContractError) throw error;
		if (/** @type {{ code?: unknown }} */ (error)?.code === "ENOENT") {
			return { retainedLease: false };
		}
		throw new WslHelperContractError("WSL host input lease cannot be inspected.");
	}
}

/**
 * Validate Windows helper `diagnostics` payload for protocol, architecture, capabilities and session identity.
 * @param {unknown} rawDiagnostics Decoded `diagnostics.result`.
 * @param {{ requireEffectTimeBlocklist?: boolean }} [options] Validation options.
 * @returns {{ hasEffectTimeBlocklist: boolean }}
 */
export function assertWslHostDiagnostics(rawDiagnostics, options = {}) {
	const diagnostics = /** @type {Record<string, unknown> | null | undefined} */ (
		rawDiagnostics && typeof rawDiagnostics === "object" ? rawDiagnostics : undefined
	);
	if (diagnostics?.protocolVersion !== WINDOWS_HELPER_PROTOCOL_VERSION) {
		throw new WslHelperContractError("WSL host helper diagnostics protocol mismatch.");
	}
	assertPlatformArchitecture("Windows", diagnostics);
	const capabilities = diagnostics.capabilities;
	if (
		!Array.isArray(capabilities) ||
		!capabilities.every((capability) => typeof capability === "string") ||
		!capabilities.includes(WINDOWS_LIVE_TARGET_CAPABILITY)
	) {
		throw new WslHelperContractError(
			"WSL host helper requires diagnostics capability fail-closed-live-target-v1; provision a compatible helper.",
		);
	}
	if (!capabilities.includes(WINDOWS_REQUEST_DEADLINE_CAPABILITY)) {
		throw new WslHelperContractError(
			"WSL host helper requires diagnostics capability request-deadline-v1; provision a compatible helper " +
				"(update it with `setup-helper.mjs --platform wsl-windows` and `harness-config`, or your dotfiles " +
				"update, then restart Pi).",
		);
	}
	if (
		!capabilities.includes(WINDOWS_SESSION_DIAGNOSTICS_CAPABILITY) ||
		!Number.isSafeInteger(diagnostics.pid) ||
		Number(diagnostics.pid) < 1 ||
		!Number.isSafeInteger(diagnostics.session_id) ||
		Number(diagnostics.session_id) < 1 ||
		diagnostics.window_station !== "WinSta0" ||
		diagnostics.input_desktop !== "Default" ||
		!Number.isSafeInteger(diagnostics.integrity_level) ||
		Number(diagnostics.integrity_level) < 1
	) {
		throw new WslHelperContractError("WSL host helper session diagnostics are missing or incompatible.");
	}
	const hasEffectTimeBlocklist = capabilities.includes(WINDOWS_EFFECT_TIME_BLOCKLIST_CAPABILITY);
	if (options.requireEffectTimeBlocklist && !hasEffectTimeBlocklist) {
		throw new WslHelperContractError(
			"WSL host helper requires diagnostics capability effect-time-blocklist-v1; provision a compatible helper.",
		);
	}
	return { hasEffectTimeBlocklist };
}

/**
 * Read a bounded, non-symlink JSON object file using `fsOps`.
 * @param {string} filePath File to read.
 * @param {string} label Role label for fixed diagnostics.
 * @param {Partial<typeof DEFAULT_FS_OPS>} [fsOps] Optional fs overrides.
 * @returns {Promise<Record<string, unknown>>}
 */
async function readBoundedJsonObject(filePath, label, fsOps = {}) {
	const openFn = fsOps.open ?? open;
	const handle = await openFn(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	let rawText;
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > WSL_HOST_MAX_CONFIG_BYTES) {
			throw new WslHelperContractError(`${label} must be a regular file of at most 1 MiB.`);
		}
		const chunks = [];
		const buffer = Buffer.alloc(64 * 1024);
		let total = 0;
		for (;;) {
			const { bytesRead } = await handle.read(buffer);
			if (!bytesRead) break;
			total += bytesRead;
			if (total > WSL_HOST_MAX_CONFIG_BYTES) {
				throw new WslHelperContractError(`${label} exceeds 1 MiB.`);
			}
			chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
		}
		rawText = Buffer.concat(chunks).toString("utf8");
	} finally {
		await handle.close();
	}
	let parsed;
	try {
		parsed = JSON.parse(rawText);
	} catch {
		throw new WslHelperContractError(`invalid JSON in ${label}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new WslHelperContractError(`expected a JSON object in ${label}`);
	}
	return /** @type {Record<string, unknown>} */ (parsed);
}

/**
 * Read-only verification of a pinned WSL host descriptor or agent directory without spawning the helper.
 * Returns only fixed developer-authored diagnostic messages safe for doctor output.
 * @param {{
 *   agentDir?: string;
 *   descriptorPath?: string;
 *   fsOps?: Partial<typeof DEFAULT_FS_OPS>;
 * }} options Target selector and optional filesystem seams.
 * @returns {Promise<{
 *   status: "skip" | "pass" | "warn" | "fail";
 *   reason: string;
 *   verified: number;
 *   descriptor?: { enabled: true; helper: string; sha256: string; lock: string };
 * }>}
 */
export async function verifyWslHostAgentConfig(options) {
	const { agentDir, descriptorPath, fsOps } = options;
	const lstatFn = fsOps?.lstat ?? lstat;
	let rawHost;
	try {
		if (descriptorPath !== undefined) {
			let stat;
			try {
				stat = await lstatFn(descriptorPath);
			} catch {
				return { status: "fail", reason: "missing or unreadable WSL host descriptor", verified: 0 };
			}
			if (stat.isSymbolicLink()) {
				return { status: "fail", reason: "refusing a linked WSL host descriptor", verified: 0 };
			}
			rawHost = await readBoundedJsonObject(descriptorPath, "WSL host descriptor", fsOps);
		} else if (agentDir !== undefined) {
			const extDir = path.join(agentDir, "extensions");
			let extStat;
			try {
				extStat = await lstatFn(extDir);
			} catch (error) {
				if (/** @type {{ code?: unknown }} */ (error)?.code === "ENOENT") {
					return { status: "skip", reason: "not configured", verified: 0 };
				}
				return { status: "fail", reason: "extensions directory cannot be inspected", verified: 0 };
			}
			if (extStat.isSymbolicLink()) {
				return { status: "fail", reason: "refusing a linked extensions directory", verified: 0 };
			}
			if (!extStat.isDirectory()) {
				return { status: "fail", reason: "extensions path is not a directory", verified: 0 };
			}
			const cfgPath = path.join(extDir, "pi-computer-use.json");
			let cfgStat;
			try {
				cfgStat = await lstatFn(cfgPath);
			} catch (error) {
				if (/** @type {{ code?: unknown }} */ (error)?.code === "ENOENT") {
					return { status: "skip", reason: "not configured", verified: 0 };
				}
				return { status: "fail", reason: "computer-use configuration cannot be inspected", verified: 0 };
			}
			if (cfgStat.isSymbolicLink()) {
				return { status: "fail", reason: "refusing a linked computer-use configuration", verified: 0 };
			}
			const doc = await readBoundedJsonObject(cfgPath, "computer-use configuration", fsOps);
			if (!Object.hasOwn(doc, "wsl_host")) {
				return { status: "skip", reason: "not configured", verified: 0 };
			}
			const candidate = doc.wsl_host;
			if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
				return { status: "fail", reason: "invalid WSL host configuration", verified: 0 };
			}
			if (/** @type {Record<string, unknown>} */ (candidate).enabled === false) {
				return { status: "skip", reason: "not configured", verified: 0 };
			}
			rawHost = candidate;
		} else {
			return { status: "fail", reason: "missing verification target", verified: 0 };
		}

		const descriptor = validateWslHostDescriptor(rawHost);
		try {
			await verifyWslHelperExecutable(descriptor.helper, {
				expectedSha256: descriptor.sha256,
				requireCanonical: true,
				requireExecutable: true,
				requirePeHeader: true,
				fsOps,
			});
		} catch (error) {
			if (error instanceof WslHelperContractError) throw error;
			return { status: "fail", reason: "WSL host helper is missing, linked, or not executable", verified: 0 };
		}
		const { retainedLease } = await inspectWslHostLock(descriptor.lock, fsOps);
		return retainedLease
			? { status: "warn", reason: "retained WSL input lease present", verified: 1, descriptor }
			: { status: "pass", reason: "verified", verified: 1, descriptor };
	} catch (error) {
		if (error instanceof WslHelperContractError) {
			return { status: "fail", reason: error.message, verified: 0 };
		}
		return { status: "fail", reason: "missing, unreadable, or malformed WSL host configuration", verified: 0 };
	}
}

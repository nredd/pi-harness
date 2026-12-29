import type fsPromises from "node:fs/promises";

/** Shared platform architecture contract version across all host backends. */
export const PLATFORM_ARCHITECTURE_VERSION: 1;
/** Architecture invariants required from every native computer-use host helper. */
export const REQUIRED_PLATFORM_INVARIANTS: readonly [
	"state-scoped-observations",
	"bounded-observation-history",
	"multi-root-forest",
	"progressive-disclosure",
	"atomic-physical-input",
	"concurrent-requests",
	"transactional-batching",
];

/** Required protocol version spoken by the Windows native helper. */
export const WINDOWS_HELPER_PROTOCOL_VERSION: 7;
/** The longest helper command timeout: Node's timers cannot wait longer. */
export const MAX_TIMER_MS: number;
/** The Windows helper commands a client may send without the input capabilities and a budget: all others need both. */
export const WINDOWS_READ_ONLY_COMMANDS: ReadonlySet<string>;
/** Capability confirming fail-closed target validation before input or UIA reads. */
export const WINDOWS_LIVE_TARGET_CAPABILITY: "fail-closed-live-target-v1";
/** Advertised by a helper that refuses a post or write command without a request deadline. */
export const WINDOWS_REQUEST_DEADLINE_CAPABILITY: "request-deadline-v1";
/** Capability confirming interactive WinSta0/Default session diagnostics. */
export const WINDOWS_SESSION_DIAGNOSTICS_CAPABILITY: "read-only-session-diagnostics-v1";
/** Capability confirming blocklist enforcement at effect time inside the Windows helper. */
export const WINDOWS_EFFECT_TIME_BLOCKLIST_CAPABILITY: "effect-time-blocklist-v1";

/** Maximum accepted byte size for `extensions/pi-computer-use.json` and descriptor files. */
export const WSL_HOST_MAX_CONFIG_BYTES: number;
/** Maximum accepted byte size for the provisioned Windows bridge executable. */
export const WSL_HOST_MAX_HELPER_BYTES: number;
/** Rust cross-compilation target triple for the WSL2 Windows host helper. */
export const WSL_HOST_WINDOWS_TARGET: "x86_64-pc-windows-gnu";
/** Expected mingw-w64 cross-compiler binary path on Linux/WSL hosts. */
export const WSL_HOST_MINGW_GCC: "/usr/bin/x86_64-w64-mingw32-gcc";
/** Exact required property set for pinned `wsl_host` configuration objects. */
export const WSL_HOST_KEYS: readonly ["enabled", "helper", "sha256", "lock"];

/** Validated pinned `wsl_host` descriptor written for Pi configuration and doctor checks. */
export interface WslHostDescriptor {
	enabled: true;
	helper: string;
	sha256: string;
	lock: string;
}

/** Structured result returned by read-only `verifyWslHostAgentConfig`. */
export interface WslHostVerificationResult {
	status: "skip" | "pass" | "warn" | "fail";
	reason: string;
	verified: number;
	descriptor?: WslHostDescriptor;
}

/** Injectible filesystem seams for testing contract checks without touching the host volume. */
export interface WslContractFsOps {
	access?: (target: string, mode?: number) => Promise<void>;
	lstat?: (target: string) => Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean }>;
	open?: (target: string, flags: number, mode?: number) => Promise<fsPromises.FileHandle>;
	realpath?: (target: string) => Promise<string>;
}

/** Injectible process and filesystem seams for checking WSL2 Windows cross-compilation prerequisites. */
export interface WslBuildPrereqOps {
	access?: (target: string, mode?: number) => Promise<void>;
	execFile?: (
		command: string,
		args: string[],
		options?: { env?: Record<string, string | undefined> },
	) => Promise<{ stdout: string; stderr: string }>;
}

/** Fixed developer-authored contract error safe to display without leaking host paths or data. */
export class WslHelperContractError extends Error {
	constructor(message: string);
}

/** Validate shared platform architecture version and invariants on a helper diagnostics payload. */
export function assertPlatformArchitecture(
	platform: string,
	diagnostics: { architectureVersion?: unknown; invariants?: unknown } | null | undefined,
): void;
/** Return true when `value` is an explicit canonical `/mnt/<drive>/...` path without traversal segments. */
export function isWslHostPath(value: unknown): value is string;
/** Detect whether the current Linux process runs inside a WSL guest. */
export function detectWsl(
	env?: Record<string, string | undefined>,
	probes?: {
		existsSync?: (target: string) => boolean;
		readFileSync?: (target: string, encoding: BufferEncoding) => string;
	},
): boolean;
/** Resolve the user-global `extensions/pi-computer-use.json` path from `PI_CODING_AGENT_DIR` or `HOME`. */
export function userWslConfigPath(env: Record<string, string | undefined>): string | undefined;
/** Read and validate an enabled `wsl_host` object from user-global `extensions/pi-computer-use.json`, refusing symlinks. */
export function readUserWslHostConfig(env: Record<string, string | undefined>): WslHostDescriptor | undefined;
/** Validate a pinned `wsl_host` descriptor without touching the filesystem. */
export function validateWslHostDescriptor(raw: unknown): WslHostDescriptor;
/** Validate runtime WSL host opt-in fields from environment overrides. */
export function validateWslHostConfig(
	env: Record<string, string | undefined>,
	helper: unknown,
	sha256: unknown,
	lock: unknown,
	isWslFn: () => boolean,
): { path: string; sha256: string; lock: string };
/** Verify WSL2 Windows cross-compilation prerequisites (`x86_64-w64-mingw32-gcc`, `cargo`, and `x86_64-pc-windows-gnu`) and resolve `cargo`. */
export function verifyWslHostBuildPrerequisites(options: {
	env?: Record<string, string | undefined>;
	ops?: WslBuildPrereqOps;
}): Promise<{ cargoCommand: string; cargoEnv?: Record<string, string | undefined> }>;
/** Verify a Windows helper executable without following symlinks and return its lowercase SHA-256 digest. */
export function verifyWslHelperExecutable(
	filePath: string,
	options?: {
		expectedSha256?: string;
		requireCanonical?: boolean;
		requireExecutable?: boolean;
		requirePeHeader?: boolean;
		signal?: AbortSignal;
		check?: (signal?: AbortSignal) => void;
		fsOps?: WslContractFsOps;
	},
): Promise<string>;
/** Verify that `targetPath` and every existing ancestor component contain no symlinks. */
export function assertNoSymlinkPath(
	targetPath: string,
	label: string,
	fsOps?: Pick<WslContractFsOps, "lstat" | "realpath">,
): Promise<void>;
/** Inspect the shared host-volume input-lease path without ever removing or stealing an existing lease. */
export function inspectWslHostLock(
	lockPath: string,
	fsOps?: Pick<WslContractFsOps, "lstat" | "realpath">,
): Promise<{ retainedLease: boolean }>;
/** Validate Windows helper `diagnostics` payload for protocol, architecture, capabilities and session identity. */
export function assertWslHostDiagnostics(
	rawDiagnostics: unknown,
	options?: { requireEffectTimeBlocklist?: boolean },
): { hasEffectTimeBlocklist: boolean };
/** Read-only verification of a pinned WSL host descriptor or agent directory without spawning the helper. */
export function verifyWslHostAgentConfig(options: {
	agentDir?: string;
	descriptorPath?: string;
	fsOps?: WslContractFsOps;
}): Promise<WslHostVerificationResult>;

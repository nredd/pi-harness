import type fsPromises from "node:fs/promises";
import type { PlatformDiagnostics } from "./types.ts";

export const PLATFORM_ARCHITECTURE_VERSION: 1;
export const REQUIRED_PLATFORM_INVARIANTS: readonly [
	"state-scoped-observations",
	"bounded-observation-history",
	"multi-root-forest",
	"progressive-disclosure",
	"atomic-physical-input",
	"concurrent-requests",
	"transactional-batching",
];

export const WINDOWS_HELPER_PROTOCOL_VERSION: 6;
export const WINDOWS_LIVE_TARGET_CAPABILITY: "fail-closed-live-target-v1";
export const WINDOWS_SESSION_DIAGNOSTICS_CAPABILITY: "read-only-session-diagnostics-v1";
export const WINDOWS_EFFECT_TIME_BLOCKLIST_CAPABILITY: "effect-time-blocklist-v1";

export const WSL_HOST_MAX_CONFIG_BYTES: number;
export const WSL_HOST_MAX_HELPER_BYTES: number;
export const WSL_HOST_WINDOWS_TARGET: "x86_64-pc-windows-gnu";
export const WSL_HOST_MINGW_GCC: "/usr/bin/x86_64-w64-mingw32-gcc";
export const WSL_HOST_KEYS: readonly ["enabled", "helper", "sha256", "lock"];

export interface WslHostDescriptor {
	enabled: true;
	helper: string;
	sha256: string;
	lock: string;
}

export interface WslHostVerificationResult {
	status: "skip" | "pass" | "warn" | "fail";
	reason: string;
	verified: number;
	descriptor?: WslHostDescriptor;
}

export interface WslContractFsOps {
	access?: (target: string, mode?: number) => Promise<void>;
	lstat?: (target: string) => Promise<{ isSymbolicLink(): boolean; isDirectory(): boolean }>;
	open?: (target: string, flags: number, mode?: number) => Promise<fsPromises.FileHandle>;
	realpath?: (target: string) => Promise<string>;
}

export class WslHelperContractError extends Error {
	constructor(message: string);
}

export function assertPlatformArchitecture(platform: string, diagnostics: PlatformDiagnostics): void;
export function isWslHostPath(value: unknown): value is string;
export function detectWsl(
	env?: Record<string, string | undefined>,
	probes?: {
		existsSync?: (target: string) => boolean;
		readFileSync?: (target: string, encoding: BufferEncoding) => string;
	},
): boolean;
export function userWslConfigPath(env: Record<string, string | undefined>): string | undefined;
export function readUserWslHostConfig(env: Record<string, string | undefined>): Record<string, unknown> | undefined;
export function validateWslHostDescriptor(raw: unknown): WslHostDescriptor;
export function validateWslHostConfig(
	env: Record<string, string | undefined>,
	helper: unknown,
	sha256: unknown,
	lock: unknown,
	isWslFn: () => boolean,
): { path: string; sha256: string; lock: string };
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
export function assertNoSymlinkPath(
	targetPath: string,
	label: string,
	fsOps?: Pick<WslContractFsOps, "lstat" | "realpath">,
): Promise<void>;
export function inspectWslHostLock(
	lockPath: string,
	fsOps?: Pick<WslContractFsOps, "lstat" | "realpath">,
): Promise<{ retainedLease: boolean }>;
export function assertWslHostDiagnostics(
	rawDiagnostics: unknown,
	options?: { requireEffectTimeBlocklist?: boolean },
): { hasEffectTimeBlocklist: boolean };
export function verifyWslHostAgentConfig(options: {
	agentDir?: string;
	descriptorPath?: string;
	fsOps?: WslContractFsOps;
}): Promise<WslHostVerificationResult>;

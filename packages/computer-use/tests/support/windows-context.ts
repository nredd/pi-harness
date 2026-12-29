import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { vi } from "vitest";
import type { executeFind } from "../../src/bridge.ts";
import { currentPlatformBackend, platformBackendForRuntime } from "../../src/platform/index.ts";

/**
 * Run a test on the real Windows backend, without its readiness checks, in its own agent dir.
 * @param onTestFinished Test cleanup hook, which restores the backend, mocks and environment.
 * @param prefix Temp dir prefix.
 * @returns The extension context to hand the tool executors.
 */
export function setupWindowsTestContext(onTestFinished: (fn: () => void) => void, prefix: string) {
	const original = { ...currentPlatformBackend };
	const cwd = makeTestTempDir(prefix, onTestFinished);
	onTestFinished(() => {
		Object.assign(currentPlatformBackend, original);
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});
	vi.stubEnv("PI_CODING_AGENT_DIR", cwd);
	vi.stubEnv("PI_COMPUTER_USE_BLOCKED_APPS", undefined);
	vi.stubEnv("PI_COMPUTER_USE_CDP_PORT", undefined);
	Object.assign(currentPlatformBackend, platformBackendForRuntime("win32"), {
		ensureReady: async (_ctx: unknown, state: unknown) => state,
	});
	return {
		cwd,
		hasUI: false,
		ui: { notify() {} },
		sessionManager: { getBranch: () => [] },
	} as unknown as Parameters<typeof executeFind>[4];
}

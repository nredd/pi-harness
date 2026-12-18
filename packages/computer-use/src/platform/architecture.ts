import {
	assertPlatformArchitecture as assertContractArchitecture,
	PLATFORM_ARCHITECTURE_VERSION,
	REQUIRED_PLATFORM_INVARIANTS,
} from "./helper-contract.mjs";
import type { PlatformDiagnostics } from "./types.ts";

export { PLATFORM_ARCHITECTURE_VERSION, REQUIRED_PLATFORM_INVARIANTS };

export function assertPlatformArchitecture(platform: string, diagnostics: PlatformDiagnostics): void {
	assertContractArchitecture(platform, diagnostics);
}

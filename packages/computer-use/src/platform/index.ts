import { linuxBackend } from "./linux/backend.ts";
import {
	createWslWindowsBackend,
	resolveWslHostHelperConfig,
	type WslHostHelperConfig,
	wslHostHelperConfig,
} from "./linux/wsl-helper.ts";
import { macosBackend } from "./macos/backend.ts";
import { isBrowserApp, isChromeFamilyApp, openBrowserLocationWithAppleScript } from "./macos/browser.ts";
import { ensureMacosReady } from "./macos/permissions.ts";
import type { ComputerUsePlatformBackend, PlatformName } from "./types.ts";
import { windowsBackend } from "./windows/backend.ts";

const macosPlatformBackend: ComputerUsePlatformBackend = {
	name: "macos",
	shutdown: macosBackend.shutdown,
	setActivity: macosBackend.setActivity,
	ensureReady: ensureMacosReady,
	listApps: macosBackend.listApps,
	listRoots: macosBackend.listRoots,
	getFrontmost: macosBackend.getFrontmost,
	focusWindow: macosBackend.focusWindow,
	observe: macosBackend.observe,
	act: macosBackend.act,
	actBatch: macosBackend.actBatch,
	readText: macosBackend.readText,
	waitFor: macosBackend.waitFor,
	isBrowserApp: ({ appName, bundleId }) => isBrowserApp(appName, bundleId),
	isChromeFamilyApp: ({ appName, bundleId }) => isChromeFamilyApp(appName, bundleId),
	openBrowserLocation: openBrowserLocationWithAppleScript,
};

class UnsupportedPlatformBackend implements ComputerUsePlatformBackend {
	// `win32`, `linux` and `darwin` never reach this class, so the label is always the Linux fallback.
	readonly name: PlatformName = "linux";

	constructor(
		private readonly platform: NodeJS.Platform,
		private readonly customMessage?: string,
	) {}

	private unsupported(): never {
		throw new Error(this.customMessage ?? `pi-computer-use does not support platform '${this.platform}' yet.`);
	}

	async ensureReady(): Promise<never> {
		this.unsupported();
	}
	async listApps(): Promise<never> {
		this.unsupported();
	}
	async listRoots(): Promise<never> {
		this.unsupported();
	}
	async getFrontmost(): Promise<never> {
		this.unsupported();
	}
	async focusWindow(): Promise<never> {
		this.unsupported();
	}
	async observe(): Promise<never> {
		this.unsupported();
	}
	async act(): Promise<never> {
		this.unsupported();
	}
	async readText(): Promise<never> {
		this.unsupported();
	}
	async waitFor(): Promise<never> {
		this.unsupported();
	}
	isBrowserApp(): never {
		this.unsupported();
	}
	isChromeFamilyApp(): never {
		this.unsupported();
	}
	async openBrowserLocation(): Promise<boolean> {
		this.unsupported();
	}
}

/** Return the resolved WSL host helper config on Linux, or undefined outside WSL host mode. */
export function wslHostConfigForRuntime(platform: NodeJS.Platform = process.platform): WslHostHelperConfig | undefined {
	return platform === "linux" ? wslHostHelperConfig() : undefined;
}

/** Return non-throwing WSL host helper resolution status on Linux for extension load and status display. */
export function wslHostConfigStatusForRuntime(platform: NodeJS.Platform = process.platform): {
	config?: WslHostHelperConfig;
	error?: string;
} {
	return platform === "linux" ? resolveWslHostHelperConfig() : {};
}

/** Resolve the runtime platform backend name without throwing on invalid user config. */
export function platformNameForRuntime(platform: NodeJS.Platform = process.platform): PlatformName {
	if (platform === "darwin") return "macos";
	if (platform === "win32") return "windows";
	if (platform === "linux") return resolveWslHostHelperConfig().config ? "windows" : "linux";
	return "linux";
}

export function platformBackendForRuntime(platform: NodeJS.Platform = process.platform): ComputerUsePlatformBackend {
	if (platform === "darwin") return macosPlatformBackend;
	if (platform === "win32") return windowsBackend;
	if (platform === "linux") {
		const helperConfig = wslHostHelperConfig();
		return helperConfig ? createWslWindowsBackend(helperConfig) : linuxBackend;
	}
	return new UnsupportedPlatformBackend(platform);
}

/** Return the active backend safely for module initialization, failing closed via UnsupportedPlatformBackend on invalid user `wsl_host` config. */
export function safeCurrentPlatformBackend(platform: NodeJS.Platform = process.platform): ComputerUsePlatformBackend {
	if (platform === "linux") {
		const resolved = resolveWslHostHelperConfig();
		if (resolved.error) return new UnsupportedPlatformBackend(platform, resolved.error);
		return resolved.config ? createWslWindowsBackend(resolved.config) : linuxBackend;
	}
	return platformBackendForRuntime(platform);
}

/** Active backend initialized safely at module load so invalid user `wsl_host` config fails at tool execution instead of crashing import. */
export const currentPlatformBackend: ComputerUsePlatformBackend = safeCurrentPlatformBackend();

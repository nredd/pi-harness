import { type LookResponse, parseLookResponse } from "../../outline.ts";
import { assertPlatformArchitecture } from "../architecture.ts";
import { toBoolean, toFiniteNumber, toOptionalString } from "../coerce.ts";
import type {
	BrowserAppIdentity,
	ComputerUsePlatformBackend,
	FramePoints,
	HelperActResult,
	PlatformActRequest,
	PlatformApp,
	PlatformFocusWindowResult,
	PlatformFrontmostResult,
	PlatformObserveRequest,
	PlatformReadTextRequest,
	PlatformReadTextResponse,
	PlatformReadyState,
	PlatformRoot,
	PlatformRootKind,
	PlatformRootList,
	PlatformRootQuery,
	PlatformTarget,
	PlatformWaitForRequest,
	PlatformWaitForResponse,
} from "../types.ts";
import { WINDOWS_HELPER_PROTOCOL_VERSION, windowsHelper } from "./helper.ts";

function normalizedProcessName(appName: string): string {
	return appName.toLowerCase().replace(/\.exe$/i, "");
}

function classifyBrowser(appName: string): false | "chrome" | "edge" | "brave" | "firefox" | "vivaldi" | "opera" {
	switch (normalizedProcessName(appName)) {
		case "chrome":
		case "chromium":
			return "chrome";
		case "msedge":
		case "edge":
			return "edge";
		case "brave":
		case "brave-browser":
			return "brave";
		case "firefox":
			return "firefox";
		case "vivaldi":
			return "vivaldi";
		case "opera":
		case "opera_gx":
			return "opera";
		default:
			return false;
	}
}

function parseFramePoints(raw: unknown): FramePoints {
	const frame = (raw as any)?.framePoints ?? (raw as any)?.bounds ?? {};
	return {
		x: toFiniteNumber(frame.x, 0),
		y: toFiniteNumber(frame.y, 0),
		w: Math.max(1, toFiniteNumber(frame.w ?? frame.width, 1)),
		h: Math.max(1, toFiniteNumber(frame.h ?? frame.height, 1)),
	};
}

function parseRootKind(raw: unknown): PlatformRootKind {
	return raw === "menu" || raw === "dialog" || raw === "popover" || raw === "window" ? raw : "window";
}

function parseRoots(result: unknown): PlatformRoot[] {
	const array = Array.isArray(result) ? result : (result as any)?.roots;
	if (!Array.isArray(array)) return [];
	return array.map((raw: any, index): PlatformRoot => {
		return {
			kind: parseRootKind(raw?.kind),
			rootRef: toOptionalString(raw?.rootRef ?? raw?.windowRef ?? raw?.ref),
			windowRef: toOptionalString(raw?.windowRef ?? raw?.rootRef ?? raw?.ref),
			windowId: Number.isFinite(raw?.windowId) ? Math.trunc(raw.windowId) : undefined,
			pid: Number.isFinite(raw?.pid) ? Math.trunc(raw.pid) : undefined,
			appName: toOptionalString(raw?.appName ?? raw?.processName),
			appId: toOptionalString(raw?.processName),
			title: toOptionalString(raw?.title) ?? "",
			role: toOptionalString(raw?.role),
			subrole: toOptionalString(raw?.subrole),
			zOrder: Math.trunc(toFiniteNumber(raw?.zOrder, index)),
			framePoints: parseFramePoints(raw),
			scaleFactor: Math.max(1, toFiniteNumber(raw?.scaleFactor, 1)),
			isOnscreen: raw?.isOnscreen === undefined ? true : toBoolean(raw?.isOnscreen),
			isFocused: toBoolean(raw?.isFocused),
			isMinimized: toBoolean(raw?.isMinimized),
			isMain: toBoolean(raw?.isMain ?? raw?.isFocused),
			isModal: toBoolean(raw?.isModal),
			...(raw?.instanceUnavailable === true ? { instanceUnavailable: true as const } : {}),
			metadata: raw?.metadata,
		};
	});
}

function appsFromRoots(roots: PlatformRoot[]): PlatformApp[] {
	const seen = new Set<number>();
	return roots.flatMap((root) => {
		if (!root.pid || seen.has(root.pid)) return [];
		seen.add(root.pid);
		return [{ appName: root.appName ?? "Unknown", appId: root.appId, pid: root.pid, isFrontmost: root.isFocused }];
	});
}

function helperAction(request: PlatformActRequest): Record<string, unknown> {
	if (!("focus" in request.target)) return { ...request };
	return { ...request, target: request.target.focus, params: { ...request.params, preserveFocus: true } };
}

async function ensureReadyWithTransport(
	windowsHelper: WindowsHelperTransport,
	state: PlatformReadyState,
	signal?: AbortSignal,
): Promise<PlatformReadyState> {
	await windowsHelper.ensureInstalled(signal);
	const diagnostics = await windowsHelper.command<any>("diagnostics", {}, { signal, timeoutMs: 5_000 });
	if (diagnostics?.protocolVersion !== WINDOWS_HELPER_PROTOCOL_VERSION) {
		throw new Error(
			`Windows helper protocol mismatch: expected ${WINDOWS_HELPER_PROTOCOL_VERSION}, got ${diagnostics?.protocolVersion ?? "unknown"}. Restart Pi to use the installed helper.`,
		);
	}
	assertPlatformArchitecture("Windows", diagnostics);
	return { ...state, lastPermissionCheckAt: Date.now(), helperDiagnostics: diagnostics };
}

/** Existing native helper surface, also used by the explicit WSL stdio transport. */
export interface WindowsHelperTransport {
	ensureInstalled(signal?: AbortSignal): Promise<void>;
	command<T>(
		cmd: string,
		args?: Record<string, unknown>,
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<T>;
	dispose(): void;
}

/** Reuse Windows command mapping without guest coordinate conversions or installation. */
export function createWindowsBackend(windowsHelper: WindowsHelperTransport): ComputerUsePlatformBackend {
	return {
		name: "windows",
		shutdown(): void {
			windowsHelper.dispose();
		},
		ensureReady: (_ctx, state, signal) => ensureReadyWithTransport(windowsHelper, state, signal),
		async listApps(signal?: AbortSignal): Promise<PlatformApp[]> {
			return appsFromRoots(parseRoots(await windowsHelper.command("listRoots", {}, { signal })));
		},
		async listRoots(query: PlatformRootQuery, signal?: AbortSignal): Promise<PlatformRootList> {
			const pid = typeof query.pid === "number" && Number.isFinite(query.pid) ? Math.trunc(query.pid) : undefined;
			const reply = await windowsHelper.command<unknown>("listRoots", pid === undefined ? {} : { pid }, { signal });
			// A partial listing still resolves the roots it names by identity, but its omissions never prove closure.
			const complete = (reply as { complete?: unknown } | undefined)?.complete === true;
			if (query.authoritative && !complete)
				throw Object.assign(
					new Error(
						`The Windows root inventory${pid === undefined ? "" : ` of pid ${pid}`} is not known to be complete; its missing roots are unknown, not closed.`,
					),
					{ code: "inventory_incomplete" },
				);
			const parsed = parseRoots(reply);
			const title = query.title?.trim().toLowerCase();
			const roots: PlatformRootList = title
				? parsed.filter((root) => root.title.trim().toLowerCase().includes(title))
				: parsed;
			// A reply without `complete: true`, e.g. from an older external helper, is partial.
			if (!complete) roots.complete = false;
			return roots;
		},
		async getFrontmost(signal?: AbortSignal): Promise<PlatformFrontmostResult> {
			const roots = parseRoots(await windowsHelper.command("listRoots", {}, { signal }));
			const focused = roots.find((root) => root.isFocused) ?? roots[0];
			if (!focused?.pid) throw new Error("No frontmost window was available.");
			return {
				appName: focused.appName ?? "Unknown",
				appId: focused.appId,
				pid: focused.pid,
				windowTitle: focused.title,
				windowId: focused.windowId,
				rootRef: focused.rootRef,
			};
		},
		async focusWindow(target: PlatformTarget, signal?: AbortSignal): Promise<PlatformFocusWindowResult> {
			return await windowsHelper.command<PlatformFocusWindowResult>("focusWindow", { ...target }, { signal });
		},
		async observe(
			request: PlatformObserveRequest,
			options?: { timeoutMs?: number; signal?: AbortSignal },
		): Promise<LookResponse> {
			return parseLookResponse(
				await windowsHelper.command(
					"look",
					{
						...request.target,
						baseLookId: request.baseLookId,
						maxDimension: request.maxDimension,
						readText: request.readText,
						scopeRef: request.scopeRef,
						includeImage: request.includeImage,
					},
					options,
				),
			);
		},
		async act(
			request: PlatformActRequest,
			options?: { timeoutMs?: number; signal?: AbortSignal },
		): Promise<HelperActResult> {
			return await windowsHelper.command<HelperActResult>("act", helperAction(request), options);
		},
		async actBatch(
			requests: PlatformActRequest[],
			options?: { timeoutMs?: number; signal?: AbortSignal },
		): Promise<HelperActResult> {
			return await windowsHelper.command<HelperActResult>("actBatch", { actions: requests.map(helperAction) }, options);
		},
		async readText(
			args: PlatformReadTextRequest,
			options?: { timeoutMs?: number; signal?: AbortSignal },
		): Promise<PlatformReadTextResponse> {
			return await windowsHelper.command("uiaReadText", { ...args }, options);
		},
		async waitFor(
			args: PlatformWaitForRequest,
			options?: { timeoutMs?: number; signal?: AbortSignal },
		): Promise<PlatformWaitForResponse> {
			const reply = await windowsHelper.command<PlatformWaitForResponse & { complete?: unknown }>(
				"uiaWaitFor",
				{ ...args },
				options,
			);
			// Only a helper that reports `complete` walked and read the whole scope; anything else fails closed.
			if (args.gone && reply?.found && reply.complete !== true) {
				const { gone: _gone, ...rest } = reply;
				return { ...rest, found: false, incomplete: true };
			}
			return reply;
		},
		isBrowserApp({ appName }: BrowserAppIdentity): boolean {
			return classifyBrowser(appName) !== false;
		},
		isChromeFamilyApp({ appName }: BrowserAppIdentity): boolean {
			return (
				classifyBrowser(appName) === "chrome" ||
				classifyBrowser(appName) === "edge" ||
				classifyBrowser(appName) === "brave"
			);
		},
		async openBrowserLocation(
			target: { appName: string; bundleId?: string },
			url: string,
			signal?: AbortSignal,
		): Promise<boolean> {
			await windowsHelper.command("openBrowserLocation", { ...target, url }, { signal, timeoutMs: 10_000 });
			return true;
		},
	};
}

export const windowsBackend = createWindowsBackend(windowsHelper);

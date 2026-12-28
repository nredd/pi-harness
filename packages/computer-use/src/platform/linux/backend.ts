import { type LookResponse, parseLookResponse } from "../../outline.ts";
import { assertPlatformArchitecture } from "../architecture.ts";
import { boundedInteger, toBoolean, toFiniteNumber, toOptionalString } from "../coerce.ts";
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
	PlatformRootQuery,
	PlatformTarget,
	PlatformWaitForRequest,
	PlatformWaitForResponse,
} from "../types.ts";
import {
	assertLinuxHelperFeatures,
	isHelperDeadline,
	LINUX_HELPER_PROTOCOL_VERSION,
	linuxHelper,
	resetLinuxHelper,
} from "./helper.ts";
import { wslNoWindowsHint } from "./wsl.ts";

/**
 * Classifies a root by its executable basename (`appId`), never the app-controlled accessible app name, so a renamed
 * app neither escapes `browser_use: false` nor turns into a browser. An unidentified root (no `appId`) is no browser
 * here; app policy already refuses it (#1295).
 */
function classifyBrowser(appId: string | undefined): false | "chromium" | "firefox" {
	switch (appId?.toLowerCase()) {
		case "chrome":
		case "google-chrome":
		case "google-chrome-stable":
		case "chromium":
		case "chromium-browser":
		case "msedge":
		case "microsoft-edge":
		case "microsoft-edge-stable":
		case "brave":
		case "brave-browser":
		case "vivaldi":
		case "vivaldi-bin":
		case "vivaldi-stable":
		case "opera":
			return "chromium";
		case "firefox":
		case "firefox-bin":
		case "firefox-esr":
			return "firefox";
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
	return raw === "menu" || raw === "sheet" || raw === "dialog" || raw === "popover" || raw === "window"
		? raw
		: "window";
}

/** A process id the helper can report: a positive safe integer. */
function isPid(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) > 0;
}

/** Block-only names: the helper's ambiguous `exe` link and interpreter script names plus the X11 `WM_CLASS` pair. */
function parseBlockAliases(raw: any): { blockAliases?: string[] } {
	const wmClass = raw?.metadata?.wmClass;
	const aliases = [...(Array.isArray(raw?.blockAliases) ? raw.blockAliases : []), wmClass?.instance, wmClass?.class]
		.map(toOptionalString)
		.filter((alias) => alias !== undefined);
	return aliases.length ? { blockAliases: aliases } : {};
}

function parseRoots(result: unknown): PlatformRoot[] {
	const roots = Array.isArray(result) ? result : (result as any)?.roots;
	if (!Array.isArray(roots)) return [];
	return roots.map(
		(raw: any, index): PlatformRoot => ({
			kind: parseRootKind(raw?.kind),
			rootRef: toOptionalString(raw?.rootRef ?? raw?.windowRef ?? raw?.ref),
			windowRef: toOptionalString(raw?.windowRef ?? raw?.rootRef ?? raw?.ref),
			windowId: Number.isFinite(raw?.windowId) ? Math.trunc(raw.windowId) : undefined,
			pid: Number.isFinite(raw?.pid) ? Math.trunc(raw.pid) : undefined,
			appName: toOptionalString(raw?.appName ?? raw?.processName),
			// The executable basename; the accessible app name is presentation only (#1180).
			appId: toOptionalString(raw?.appId),
			...parseBlockAliases(raw),
			title: toOptionalString(raw?.title) ?? "",
			role: toOptionalString(raw?.role),
			subrole: toOptionalString(raw?.subrole),
			zOrder: Math.trunc(toFiniteNumber(raw?.zOrder, index)),
			framePoints: parseFramePoints(raw),
			scaleFactor: Math.max(1, toFiniteNumber(raw?.scaleFactor, 1)),
			isOnscreen: raw?.isOnscreen === undefined ? true : toBoolean(raw.isOnscreen),
			isFocused: toBoolean(raw?.isFocused),
			isMinimized: toBoolean(raw?.isMinimized),
			isMain: toBoolean(raw?.isMain ?? raw?.isFocused),
			isModal: toBoolean(raw?.isModal),
			metadata: raw?.metadata,
		}),
	);
}

/**
 * `x11Pairing` values (`listRoots` and `atspiLookRoot`) under which a root's X11 class aliases are complete: the
 * listing ran (`paired`, `ambiguous`, `unpaired`) or no X display exists (`absent`). Anything else, e.g. `unavailable`
 * for a failed, timed-out or still-stuck listing, is missing evidence, never a clean check.
 */
export const LINUX_X11_CHECKED: ReadonlySet<unknown> = new Set(["paired", "ambiguous", "unpaired", "absent"]);

/**
 * A root inventory for discovery and target resolution. `WM_CLASS` can only add a block, so a root whose class
 * evidence is missing has an incomplete policy identity: it is listed without `appId`, i.e. unidentified and refused
 * like an unreadable executable, never admitted on its executable alone while the X server stalls (#1311).
 */
async function listedRoots(args: Record<string, unknown>, signal?: AbortSignal): Promise<PlatformRoot[]> {
	return parseRoots(await linuxHelper.command("listRoots", args, { signal })).map((root) =>
		LINUX_X11_CHECKED.has(root.metadata?.x11Pairing) ? root : { ...root, appId: undefined },
	);
}

function appsFromRoots(roots: PlatformRoot[]): PlatformApp[] {
	const seen = new Set<number>();
	return roots.flatMap((root) => {
		if (!root.pid || seen.has(root.pid)) return [];
		seen.add(root.pid);
		return [
			{
				appName: root.appName ?? "Unknown",
				appId: root.appId,
				pid: root.pid,
				isFrontmost: root.isFocused,
			},
		];
	});
}

function helperAction(request: PlatformActRequest): Record<string, unknown> {
	if (!("focus" in request.target)) return { ...request };
	return { ...request, target: request.target.focus, params: { ...request.params, preserveFocus: true } };
}

async function ensureReady(
	_ctx: unknown,
	state: PlatformReadyState,
	signal?: AbortSignal,
): Promise<PlatformReadyState> {
	await linuxHelper.ensureInstalled(signal);
	const diagnostics = await linuxHelper.command<any>("diagnostics", {}, { signal, timeoutMs: 5_000 });
	if (diagnostics?.protocolVersion !== LINUX_HELPER_PROTOCOL_VERSION) {
		throw new Error(
			`Linux helper protocol mismatch: expected ${LINUX_HELPER_PROTOCOL_VERSION}, got ${boundedInteger(diagnostics?.protocolVersion, Number.MAX_SAFE_INTEGER) ?? "unknown"}. Restart Pi to use the installed helper.`,
		);
	}
	assertPlatformArchitecture("Linux", diagnostics);
	assertLinuxHelperFeatures(diagnostics);
	if (diagnostics?.accessibility === false) {
		throw new Error(
			"Linux accessibility is unavailable. Ensure AT-SPI is enabled and a D-Bus desktop accessibility bus is running.",
		);
	}
	return { ...state, lastPermissionCheckAt: Date.now(), helperDiagnostics: diagnostics };
}

export const linuxBackend: ComputerUsePlatformBackend = {
	name: "linux",
	async shutdown(): Promise<string | undefined> {
		return await resetLinuxHelper();
	},
	ensureReady,
	async listApps(signal?: AbortSignal): Promise<PlatformApp[]> {
		return appsFromRoots(await listedRoots({}, signal));
	},
	async listRoots(query: PlatformRootQuery, signal?: AbortSignal): Promise<PlatformRoot[]> {
		const roots = await listedRoots(Number.isFinite(query.pid) ? { pid: Math.trunc(query.pid!) } : {}, signal);
		const title = query.title?.trim().toLowerCase();
		return title ? roots.filter((root) => root.title.trim().toLowerCase().includes(title)) : roots;
	},
	async listRootsOfPids(pids: readonly number[], signal?: AbortSignal): Promise<PlatformRoot[]> {
		// One request and one X11 listing for every app a filtered `find_roots` matched (#1311).
		return pids.length === 0 ? [] : await listedRoots({ pids: pids.map(Math.trunc) }, signal);
	},
	emptyRootsHint: () => wslNoWindowsHint(),
	async getFrontmost(signal?: AbortSignal): Promise<PlatformFrontmostResult> {
		const roots = await listedRoots({}, signal);
		const focused = roots.find((root) => root.isFocused) ?? roots[0];
		// The WSL hint is only for an empty guest: roots without a pid are a Linux-side problem.
		if (!focused?.pid)
			throw new Error(
				["No frontmost window was available.", roots.length === 0 ? wslNoWindowsHint() : undefined]
					.filter(Boolean)
					.join(" "),
			);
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
		return await linuxHelper.command("focusWindow", { ...target }, { signal });
	},
	async observe(
		request: PlatformObserveRequest,
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<LookResponse> {
		return parseLookResponse(
			await linuxHelper.command(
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
			// The AT-SPI2 helper marks every node; a node without the marker was not proven read. Its text boxes repeat
			// the node's own value (`atspi.rs`), they are not OCR.
			{ unmarkedNodesUnread: true, ownValueText: true },
		);
	},
	async act(
		request: PlatformActRequest,
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<HelperActResult> {
		return await linuxHelper.command("act", helperAction(request), options);
	},
	async actBatch(
		requests: PlatformActRequest[],
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<HelperActResult> {
		return await linuxHelper.command("actBatch", { actions: requests.map(helperAction) }, options);
	},
	async readText(
		args: PlatformReadTextRequest,
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<PlatformReadTextResponse> {
		return await linuxHelper.command("atspiReadText", { ...args }, options);
	},
	async lookRoot(
		lookId: string,
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<PlatformRoot | undefined> {
		const result = await linuxHelper
			.command<{ root?: unknown }>("atspiLookRoot", { lookId }, options)
			.catch((error: unknown) => {
				// No reply by the client deadline (e.g. a stalled lookup) is an unfinished lookup like a helper
				// `timeout`; an abort or a helper exit stays a lost reply.
				if (!isHelperDeadline(error)) throw error;
				throw Object.assign(new Error((error as Error).message, { cause: error }), { code: "timeout" });
			});
		// Only an explicit `null` proves absence; a malformed reply is not evidence either way.
		if (result?.root === null) return undefined;
		// An array, or an object without a positive integer `pid`, cannot name a live root either.
		const root = result?.root as { pid?: unknown } | undefined;
		if (!isPid(root?.pid)) throw new Error("Linux helper atspiLookRoot reply has no root with a valid pid.");
		return parseRoots([root])[0];
	},
	async waitFor(
		args: PlatformWaitForRequest,
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<PlatformWaitForResponse> {
		return await linuxHelper.command("atspiWaitFor", { ...args }, options);
	},
	isBrowserApp(app: BrowserAppIdentity): boolean {
		return classifyBrowser(app.appId) !== false;
	},
	isChromeFamilyApp(app: BrowserAppIdentity): boolean {
		return classifyBrowser(app.appId) === "chromium";
	},
	async openBrowserLocation(
		target: { appName: string; bundleId?: string },
		url: string,
		signal?: AbortSignal,
	): Promise<boolean> {
		await linuxHelper.command("openBrowserLocation", { ...target, url }, { signal, timeoutMs: 10_000 });
		return true;
	},
};

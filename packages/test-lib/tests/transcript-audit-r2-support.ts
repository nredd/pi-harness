/** Shared observation helpers for the r2 transcript-audit probes: live screen, session entries and next request, read independently. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionContext, type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import { fauxAssistantMessage } from "../src/harness.ts";
import { createInteractiveHarness, type InteractiveHarness } from "../src/interactive.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";

/** One probe host: stock TUI plus independent observers of screen, session and requests. */
export interface R2Probe {
	host: InteractiveHarness;
	manager: SessionManager;
	root: string;
	/** Painted viewport joined; wrapped rows are not rejoined. */
	screen(): string;
	/** Whitespace-collapsed painted viewport, for wrapped sentinels. */
	flat(): string;
	/** Persisted JSONL if the file exists, plus in-memory entries. */
	session(): string;
	/** Context JSON of each outgoing model request, in order. */
	requests: string[];
	/** Each outgoing request split the way stock Pi 1.10 sends it: the system message (sections) and the conversation. */
	contexts: Array<{ system: string; convo: string }>;
	/** Text written to process.stderr / process.stdout while the probe is open. */
	stderr: string[];
	stdout: string[];
	/** Record one outgoing request (for hand-written response steps). */
	record(context: { messages: unknown[] }): void;
	/** Queue model answers; each records its request. */
	answer(...replies: string[]): void;
}

/** Open the real extension(s) in the stock TUI host with the faux provider. */
export async function openProbe(
	onTestFinished: (fn: () => void | Promise<void>) => void,
	extensionFactories: ExtensionFactory[],
	options: { columns?: number; rows?: number; cwd?: string; toolNames?: string[] } = {},
): Promise<R2Probe> {
	const root = options.cwd ?? makeTestTempDir("transcript-r2-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const stderr: string[] = [];
	const stdout: string[] = [];
	const capture = (sink: string[]) =>
		((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
			sink.push(String(chunk));
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") done();
			return true;
		}) as typeof process.stderr.write;
	const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(capture(stderr));
	const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(capture(stdout));
	let host: InteractiveHarness;
	try {
		host = await createInteractiveHarness({
			cwd: root,
			sessionManager: manager,
			extensionFactories,
			// The stock harness defaults to no active tools; probes that call tools name them here.
			...(options.toolNames ? { initialActiveToolNames: options.toolNames, allowedToolNames: options.toolNames } : {}),
			columns: options.columns ?? 140,
			rows: options.rows ?? 60,
		});
	} catch (error) {
		errSpy.mockRestore();
		outSpy.mockRestore();
		throw error;
	}
	const requests: string[] = [];
	const contexts: R2Probe["contexts"] = [];
	const record = (context: { messages: unknown[] }) => {
		requests.push(JSON.stringify(context));
		contexts.push(splitContext(context));
	};
	onTestFinished(async () => {
		await host.dispose();
		errSpy.mockRestore();
		outSpy.mockRestore();
	});
	return {
		host,
		manager,
		root,
		requests,
		contexts,
		stderr,
		stdout,
		screen: () => host.viewport().join("\n"),
		flat: () => host.viewport().join(" ").replace(/\s+/g, " "),
		session() {
			const file = manager.getSessionFile();
			const disk = file && existsSync(file) ? readFileSync(file, "utf8") : "";
			return `${disk}\n${JSON.stringify(manager.getEntries())}`;
		},
		record,
		answer(...replies) {
			host.harness.setResponses(
				replies.map((reply) => (context: { messages: unknown[] }) => {
					record(context);
					return fauxAssistantMessage(reply);
				}),
			);
		},
	};
}

/** Split a faux-provider context into the stock system message and the remaining conversation. */
export function splitContext(context: { messages: unknown[] }): { system: string; convo: string } {
	const [first, ...rest] = context.messages as Array<{ role?: string }>;
	if (first?.role === "system") return { system: JSON.stringify(first), convo: JSON.stringify(rest) };
	return { system: "", convo: JSON.stringify(context.messages) };
}

export type ComputerUsePermissionKind = "accessibility" | "screenRecording";

export interface ComputerUsePermissionStatus {
	accessibility: boolean;
	screenRecording: boolean;
	screenRecordingPreflight?: boolean;
}

export interface ComputerUsePermissionBridge {
	kinds: Array<{ kind: ComputerUsePermissionKind; openOption: string }>;
	copy: {
		nonInteractiveError(helperPath: string): string;
		prompt(status: ComputerUsePermissionStatus, helperPath: string, hint?: string): string;
		incompleteError(helperPath: string): string;
		readyMessage: string;
		stillMissing(kinds: ComputerUsePermissionKind[]): string;
	};
	checkPermissions(signal?: AbortSignal): Promise<ComputerUsePermissionStatus>;
	registerPermissions(signal?: AbortSignal): Promise<void>;
	openPermissionPane(kind: ComputerUsePermissionKind, signal?: AbortSignal): Promise<void>;
	restartHelper?(signal?: AbortSignal): Promise<void>;
	permissionHint?: string;
}

export interface ComputerUseIndexModule {
	default: ExtensionFactory;
	shutdownWarner(
		reason: string | undefined,
		ctx: { hasUI?: boolean; ui: { notify(message: string, level: "warning"): void } },
		writeStderr?: (text: string) => void,
	): (message: string) => void;
}

export interface ComputerUsePermissionsModule {
	ensurePermissions(
		ctx: ExtensionContext,
		bridge: ComputerUsePermissionBridge,
		helperPath: string,
		signal?: AbortSignal,
	): Promise<ComputerUsePermissionStatus>;
}

export interface ComputerUsePlatformBackend extends Record<string, unknown> {
	ensureReady?: () => Promise<unknown>;
}

export interface ComputerUsePlatformModule {
	currentPlatformBackend: ComputerUsePlatformBackend;
}

export interface ComputerUseBridgeModule {
	shutdownComputerUseSession(warn?: (message: string) => void): Promise<void>;
}

export interface ComputerUseOutlineModule {
	parseLookResponse(raw: unknown, options?: Record<string, unknown>): unknown;
}

export interface FakeDesktop {
	tree: Record<string, unknown>[];
	readyCalls: number;
	looks: unknown[];
}

export interface FakeDesktopModule {
	desktopRoot(fields?: { pid?: number } & Record<string, unknown>): Record<string, unknown>;
	wireButton(ref: string, title: string, extra?: Record<string, unknown>): Record<string, unknown>;
	installFakeDesktop(
		onTestFinished: (fn: () => void | Promise<void>) => void,
		options?: { roots?: Record<string, unknown>[] },
	): Promise<FakeDesktop>;
}

/** Dynamically load a sibling module with an explicit contract so computer-use stays under its own tsconfig. */
async function loadTypedModule<T>(relativePath: string): Promise<T> {
	return (await import(/* @vite-ignore */ new URL(relativePath, import.meta.url).href)) as T;
}

export const loadComputerUseIndex = (): Promise<ComputerUseIndexModule> =>
	loadTypedModule<ComputerUseIndexModule>("../../computer-use/src/index.ts");

export const loadComputerUsePermissions = (): Promise<ComputerUsePermissionsModule> =>
	loadTypedModule<ComputerUsePermissionsModule>("../../computer-use/src/permissions.ts");

export const loadComputerUsePlatform = (): Promise<ComputerUsePlatformModule> =>
	loadTypedModule<ComputerUsePlatformModule>("../../computer-use/src/platform/index.ts");

export const loadComputerUseBridge = (): Promise<ComputerUseBridgeModule> =>
	loadTypedModule<ComputerUseBridgeModule>("../../computer-use/src/bridge.ts");

export const loadComputerUseOutline = (): Promise<ComputerUseOutlineModule> =>
	loadTypedModule<ComputerUseOutlineModule>("../../computer-use/src/outline.ts");

export const loadFakeDesktop = (): Promise<FakeDesktopModule> =>
	loadTypedModule<FakeDesktopModule>("../../computer-use/tests/support/fake-desktop.mjs");

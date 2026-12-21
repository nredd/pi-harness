/** Additional real-host probes for r2 unresolved/source-only rows: C5, C11, M3, M8, D10. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentSessionRuntime, runPrintMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createDevTools } from "../../dev-tools/src/index.ts";
import registerMemory, {
	_clearEmbedInFlight,
	_clearQmdStatusCaches,
	_clearUpdateTimer,
	_resetBaseDir,
	_resetExecFileForTest,
	_resetMemorySnapshot,
	_setBaseDir,
	_setExecFileForTest,
	_setQmdAvailable,
	dailyPath,
	todayStr,
} from "../../memory/src/index.ts";
import { toolCall } from "../src/faux.ts";
import { createHarness, fauxAssistantMessage } from "../src/harness.ts";
import { makeOwnedTempDir, makeTestTempDir } from "../src/temp-dir.ts";
import { runStockRpc } from "./stock-rpc-support.ts";
import { openProbe } from "./transcript-audit-r2-support.ts";

// biome-ignore lint/suspicious/noExplicitAny: computer-use is loaded untyped like transcript-audit-r2-computer-use.test.ts
const load = (path: string) => import(/* @vite-ignore */ new URL(path, import.meta.url).href) as Promise<any>;
const cuIndex = await load("../../computer-use/src/index.ts");
const cuPlatform = await load("../../computer-use/src/platform/index.ts");
const cuBridge = await load("../../computer-use/src/bridge.ts");
const cuOutline = await load("../../computer-use/src/outline.ts");
const registerComputerUse = cuIndex.default as (pi: never) => void;
const { currentPlatformBackend } = cuPlatform;
const { parseLookResponse } = cuOutline;

function installMiniBackend(
	onTestFinished: (fn: () => void | Promise<void>) => void,
	buttons: Array<{ ref: string; title: string }>,
) {
	const keys = [
		"name",
		"ensureReady",
		"listApps",
		"listRoots",
		"listRootsOfPids",
		"getFrontmost",
		"observe",
		"isBrowserApp",
		"isChromeFamilyApp",
		"setActivity",
		"shutdown",
	];
	const saved = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(currentPlatformBackend, key)]));
	onTestFinished(async () => {
		await cuBridge.shutdownComputerUseSession();
		for (const [key, desc] of saved) {
			if (desc) Object.defineProperty(currentPlatformBackend, key, desc);
			else delete currentPlatformBackend[key];
		}
	});
	const root = {
		kind: "window",
		rootRef: "ax:w1",
		windowRef: "ax:w1",
		windowId: 100,
		pid: 1,
		appName: "App1",
		bundleId: "com.example.app1",
		title: "Main",
		zOrder: 1,
		framePoints: { x: 0, y: 0, w: 300, h: 200 },
		scaleFactor: 1,
		isOnscreen: true,
		isFocused: true,
		isMinimized: false,
		isMain: true,
		isModal: false,
	};
	Object.assign(currentPlatformBackend, {
		name: "macos",
		ensureReady: async () => ({
			permissionStatus: { accessibility: true, screenRecording: true },
			lastPermissionCheckAt: Date.now(),
		}),
		listApps: async () => [{ pid: 1, appName: "App1", bundleId: "com.example.app1", isFrontmost: true }],
		listRoots: async () => [root],
		listRootsOfPids: async () => [root],
		getFrontmost: async () => ({ appName: "App1", bundleId: "com.example.app1", pid: 1, windowId: 100 }),
		observe: async () =>
			parseLookResponse({
				lookId: "look1",
				capturedAt: 1,
				window: {
					windowId: 100,
					rootRef: "ax:w1",
					kind: "window",
					framePoints: { x: 0, y: 0, w: 300, h: 200 },
					scaleFactor: 1,
					isModal: false,
					role: "AXWindow",
					subrole: "AXStandardWindow",
					metadata: {},
				},
				outline: {
					ref: "w",
					wireRef: "w",
					role: "AXWindow",
					subrole: "AXStandardWindow",
					title: "Main",
					label: "",
					value: "",
					actions: [],
					truncated: false,
					rect: { x: 0, y: 0, w: 300, h: 200 },
					children: buttons.map((b) => ({
						ref: b.ref,
						wireRef: b.ref,
						role: "AXButton",
						subrole: "",
						title: b.title,
						label: b.title,
						value: "",
						actions: ["AXPress"],
						rect: { x: 10, y: 10, w: 50, h: 20 },
						children: [],
					})),
				},
				timings: { captureMs: 0, describeMs: 0, readTextMs: 0 },
			}),
		isBrowserApp: () => false,
		isChromeFamilyApp: () => false,
		setActivity: async () => {},
		shutdown: async () => {},
	});
}

vi.setConfig({ testTimeout: 60_000 });

function captureWrite(append: (text: string) => void) {
	return ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
		append(String(chunk));
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}) as typeof process.stdout.write;
}

function withPlatform<T>(platform: NodeJS.Platform, fn: () => Promise<T>): Promise<T> {
	const original = Object.getOwnPropertyDescriptor(process, "platform");
	Object.defineProperty(process, "platform", { value: platform, configurable: true });
	return fn().finally(() => {
		if (original) Object.defineProperty(process, "platform", original);
	});
}

let memoryTeardown: (() => void) | null = null;
beforeEach(() => {
	const { dir, remove } = makeOwnedTempDir("pi-memory-sk-r2-");
	_setBaseDir(dir);
	_setQmdAvailable(false);
	_clearQmdStatusCaches();
	_clearEmbedInFlight();
	_resetMemorySnapshot();
	_setExecFileForTest(((_file: string, _args: readonly string[], _options: unknown, callback: never) => {
		(callback as (e: Error | null, o: string, s: string) => void)(new Error("spawn qmd ENOENT"), "", "");
	}) as never);
	vi.stubEnv("PI_MEMORY_NO_SEARCH", "1");
	memoryTeardown = () => {
		_clearUpdateTimer();
		_resetExecFileForTest();
		_setQmdAvailable(false);
		_clearQmdStatusCaches();
		_clearEmbedInFlight();
		_resetBaseDir();
		remove();
	};
});
afterEach(() => {
	memoryTeardown?.();
	memoryTeardown = null;
	vi.unstubAllEnvs();
});

test("r2 C5: Linux blocked_apps whitespace warning notifies in TUI and writes stderr in print mode", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-r2-c5-", onTestFinished);
	mkdirSync(join(root, ".pi"), { recursive: true });
	writeFileSync(join(root, ".pi", "computer-use.json"), JSON.stringify({ blocked_apps: [" padded-app "] }));
	installMiniBackend(onTestFinished, [{ ref: "b1", title: "Go" }]);

	await withPlatform("linux", async () => {
		// TUI (hasUI=true): warning notify, empty stderr, absent from session and next request.
		const probe = await openProbe(onTestFinished, [registerComputerUse as never], { cwd: root });
		await probe.host.settle();
		expect(probe.flat()).toContain("blocked_apps warning:");
		expect(probe.flat()).toContain("Linux preserves whitespace");
		expect(probe.stderr.join("")).toBe("");
		expect(probe.session()).not.toContain("blocked_apps warning");
		probe.answer("ok");
		await probe.host.submit("hello");
		expect(probe.requests.join("")).not.toContain("blocked_apps warning");

		// Print (hasUI=false): pi-computer-use diagnostic on stderr, absent from stdout/session/request.
		const manager = SessionManager.create(root, join(root, "print-sessions"));
		const harness = await createHarness({
			cwd: root,
			sessionManager: manager,
			extensionFactories: [registerComputerUse as never],
		});
		let outgoing = "";
		harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("ok-print");
			},
		]);
		let stdout = "";
		let stderr = "";
		const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(
			captureWrite((t) => {
				stdout += t;
			}),
		);
		const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(
			captureWrite((t) => {
				stderr += t;
			}),
		);
		const runtime = {
			session: harness.session,
			setRebindSession() {},
			takeUnreportedDiagnostics: () => [],
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;
		try {
			expect(await runPrintMode(runtime, { mode: "text", initialMessage: "hello-print" })).toBe(0);
			expect(stderr).toContain("pi-computer-use: blocked_apps warning:");
			expect(stderr).toContain("Linux preserves whitespace");
			expect(stdout).not.toContain("blocked_apps warning");
			const file = manager.getSessionFile();
			expect(file && existsSync(file) ? readFileSync(file, "utf8") : "").not.toContain("blocked_apps warning");
			expect(outgoing).not.toContain("blocked_apps warning");
		} finally {
			outSpy.mockRestore();
			errSpy.mockRestore();
			harness.cleanup();
		}
	});
});

test("r2 C11: computer-use bounded/truncated tool result emits output_ref through standard toolResult", async ({
	onTestFinished,
}) => {
	// Build a single button with >48 KiB title (MODEL_TEXT_MAX_BYTES) so observe_ui triggers applyOutputEnvelope.
	installMiniBackend(onTestFinished, [{ ref: "b0", title: `Synthetic large button ${"x".repeat(52_000)}` }]);
	const probe = await openProbe(onTestFinished, [registerComputerUse as never], {
		toolNames: ["find_roots", "observe_ui"],
	});
	await probe.host.settle();
	probe.host.harness.setResponses([
		toolCall("find_roots", {}),
		toolCall("observe_ui", { root_id: "root:1" }),
		(context) => {
			probe.record(context);
			return fauxAssistantMessage("done-c11");
		},
	]);
	await probe.host.submit("inspect large tree");
	expect(probe.flat()).toContain("output truncated:");
	expect(probe.stderr.join("")).toBe("");
	const convo = probe.contexts[0]?.convo ?? "";
	expect(convo).toContain("output truncated:");
	expect(convo).toContain("@o1");
	expect(probe.session()).toContain("output truncated:");
	expect(probe.session()).toContain("@o1");
});

test("r2 M3 + M8: Ctrl+D onTerminalInput sets exit reason and session_shutdown generates exit summary with stub auth", async ({
	onTestFinished,
}) => {
	// Path A: default model (faux-1) with createHarness's configured stub auth -> generates exit summary on Ctrl+D shutdown.
	vi.stubEnv("PI_MEMORY_EXIT_SUMMARY", "1");
	vi.stubEnv("PI_MEMORY_EXIT_SUMMARY_MODEL", "");
	let shutdownFired = false;
	const probe = await openProbe(onTestFinished, [
		registerMemory,
		(pi) => {
			pi.on("session_shutdown", () => {
				shutdownFired = true;
			});
		},
	]);
	await probe.host.settle();

	const summaryText =
		"### Decisions\n- synthetic-exit-decision-r2\n### Lessons Learned\n- None.\n### Notes\n- None.\n### Follow-ups\n- None.";
	probe.host.harness.setResponses([
		(context) => {
			probe.record(context);
			return fauxAssistantMessage("reply-one");
		},
		(context) => {
			probe.record(context);
			return fauxAssistantMessage("reply-two");
		},
		() => fauxAssistantMessage(summaryText),
	]);
	await probe.host.submit("turn-one");
	await probe.host.submit("turn-two");

	// M3 + M8: send Ctrl+D while idle with empty editor; onTerminalInput records exitSummaryReason="ctrl+d"
	// and stock InteractiveMode.shutdown() emits session_shutdown -> generateExitSummary() through stubbed auth.
	const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
	try {
		probe.host.input("\x04");
		await vi.waitFor(() => {
			expect(exitSpy).toHaveBeenCalled();
		});
		await probe.host.settle();
	} finally {
		exitSpy.mockRestore();
	}

	expect(shutdownFired).toBe(true);
	expect(probe.host.harness.getPendingResponseCount()).toBe(0);
	const daily = dailyPath(todayStr());
	expect(existsSync(daily)).toBe(true);
	const dailyText = readFileSync(daily, "utf8");
	expect(dailyText).toContain("## Session Summary (auto, exit: ctrl+d)");
	expect(dailyText).toContain("synthetic-exit-decision-r2");

	// Exit summary text does not paint to transcript or stderr; session JSONL gets usage entry only.
	expect(probe.flat()).not.toContain("synthetic-exit-decision-r2");
	expect(probe.stderr.join("")).toBe("");
	expect(probe.session()).not.toContain("synthetic-exit-decision-r2");
	expect(probe.session()).toContain("memory_exit_summary");
});

test("r2 M8: unresolvable PI_MEMORY_EXIT_SUMMARY_MODEL warns via transient notify without transcript or stderr bleed", async ({
	onTestFinished,
}) => {
	vi.stubEnv("PI_MEMORY_EXIT_SUMMARY", "1");
	vi.stubEnv("PI_MEMORY_EXIT_SUMMARY_MODEL", "synthetic-missing/model");
	const warnProbe = await openProbe(onTestFinished, [registerMemory]);
	await warnProbe.host.settle();
	warnProbe.host.harness.setResponses([
		() => fauxAssistantMessage("warn-reply-1"),
		() => fauxAssistantMessage("warn-reply-2"),
		() => fauxAssistantMessage("### Decisions\n- fallback-summary\n"),
	]);
	await warnProbe.host.submit("warn-turn-1");
	await warnProbe.host.submit("warn-turn-2");
	await warnProbe.host.harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" } as never);
	await warnProbe.host.settle();
	expect(warnProbe.flat()).toContain('PI_MEMORY_EXIT_SUMMARY_MODEL "synthetic-missing/model" not resolved');
	expect(warnProbe.stderr.join("")).toBe("");
	expect(warnProbe.session()).not.toContain("synthetic-missing/model");
});

test("r2 D10: dev-tools git_status across print text, print JSON, and RPC", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-r2-d10-", onTestFinished);
	const work = join(root, "work");
	mkdirSync(work);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: work, stdio: "ignore" });
	git("init", "-q", "-b", "main");
	git("config", "user.email", "synthetic@example.invalid");
	git("config", "user.name", "Synthetic");
	git("config", "commit.gpgsign", "false");
	writeFileSync(join(work, "a.txt"), "synthetic-d10\n");
	git("add", "a.txt");
	git("commit", "-q", "-m", "init");

	// Print text & JSON modes.
	for (const mode of ["text", "json"] as const) {
		const manager = SessionManager.create(work, join(root, `sessions-${mode}`));
		const harness = await createHarness({
			cwd: work,
			sessionManager: manager,
			extensionFactories: [createDevTools()],
			initialActiveToolNames: ["git_status"],
			allowedToolNames: ["git_status"],
		});
		let secondRequest = "";
		harness.setResponses([
			toolCall("git_status", {}),
			(context) => {
				secondRequest = JSON.stringify(context);
				return fauxAssistantMessage(`dt-done-${mode}`);
			},
		]);
		let stdout = "";
		let stderr = "";
		const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(
			captureWrite((t) => {
				stdout += t;
			}),
		);
		const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(
			captureWrite((t) => {
				stderr += t;
			}),
		);
		const runtime = {
			session: harness.session,
			setRebindSession() {},
			takeUnreportedDiagnostics: () => [],
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;
		try {
			expect(await runPrintMode(runtime, { mode, initialMessage: "check git" })).toBe(0);
			expect(stderr).toBe("");
			expect(stdout).toContain(`dt-done-${mode}`);
			if (mode === "json") expect(stdout).toContain("git_status");
			const file = manager.getSessionFile();
			const persisted = file && existsSync(file) ? readFileSync(file, "utf8") : "";
			expect(persisted).toContain('"toolResult"');
			expect(persisted).toContain("git_status");
			expect(secondRequest).toContain('"toolResult"');
			expect(secondRequest).toContain("git_status");
		} finally {
			outSpy.mockRestore();
			errSpy.mockRestore();
			harness.cleanup();
		}
	}

	// RPC mode.
	const rpcManager = SessionManager.create(work, join(root, "sessions-rpc"));
	const rpcHarness = await createHarness({
		cwd: work,
		sessionManager: rpcManager,
		extensionFactories: [createDevTools()],
		initialActiveToolNames: ["git_status"],
		allowedToolNames: ["git_status"],
	});
	let rpcSecondRequest = "";
	rpcHarness.setResponses([
		toolCall("git_status", {}),
		(context) => {
			rpcSecondRequest = JSON.stringify(context);
			return fauxAssistantMessage("dt-done-rpc");
		},
	]);
	try {
		const rpc = await runStockRpc(rpcHarness, [
			{ message: "check git rpc", settled: (o) => o.lines.some((l) => l.type === "agent_end") },
		]);
		expect(rpc.stderr).toBe("");
		expect(rpc.stdout).toContain("git_status");
		expect(rpc.stdout).toContain("dt-done-rpc");
		const file = rpcManager.getSessionFile();
		const persisted = file && existsSync(file) ? readFileSync(file, "utf8") : "";
		expect(persisted).toContain('"toolResult"');
		expect(persisted).toContain("git_status");
		expect(rpcSecondRequest).toContain('"toolResult"');
		expect(rpcSecondRequest).toContain("git_status");
	} finally {
		rpcHarness.cleanup();
	}
});

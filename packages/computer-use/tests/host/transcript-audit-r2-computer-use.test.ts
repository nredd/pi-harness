/** r2 transcript audit: pi-computer-use in the stock TUI and print hosts, real extension, scripted platform backend, faux model. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AgentSessionRuntime,
	type ExtensionContext,
	type ExtensionFactory,
	runPrintMode,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { openProbe, splitContext } from "@nredd/pi-test-lib/probe";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";

interface FakeDesktopHandle {
	tree: unknown[];
	readyCalls: number;
	looks: unknown[];
}

interface FakeDesktopModule {
	desktopRoot: (fields?: { pid?: number }) => unknown;
	wireButton: (ref: string, title: string) => unknown;
	installFakeDesktop: (
		onTestFinished: (fn: () => void | Promise<void>) => void,
		options?: { roots?: unknown[] },
	) => Promise<FakeDesktopHandle>;
}

interface ComputerUseIndexModule {
	default: ExtensionFactory;
	shutdownWarner: (
		reason: string | undefined,
		ctx: { hasUI: boolean; ui: { notify: (message: string, level?: "info" | "warning" | "error") => void } },
		writeStderr?: (text: string) => void,
	) => (message: string) => void;
}

interface PermissionsModule {
	ensurePermissions: (
		ctx: ExtensionContext,
		bridge: {
			kinds: readonly { kind: string; openOption: string }[];
			copy: {
				prompt: (missing: readonly string[]) => string;
				readyMessage: string;
				stillMissing: (missing: readonly string[]) => string;
				incompleteError: (missing: readonly string[]) => string;
				nonInteractiveError: (missing: readonly string[]) => string;
			};
			permissionHint: string;
			checkPermissions: () => Promise<{ accessibility: boolean; screenRecording: boolean }>;
			registerPermissions: () => Promise<void>;
			openPermissionPane: (kind: string) => Promise<void>;
			restartHelper: () => Promise<void>;
		},
		helperPath: string,
	) => Promise<void>;
}

interface PlatformIndexModule {
	currentPlatformBackend: {
		ensureReady: () => Promise<unknown>;
	};
}

const { default: registerComputerUse, shutdownWarner } = (await import(
	new URL("../../src/index.ts", import.meta.url).href
)) as ComputerUseIndexModule;
const { ensurePermissions } = (await import(
	new URL("../../src/permissions.ts", import.meta.url).href
)) as PermissionsModule;
const { currentPlatformBackend } = (await import(
	new URL("../../src/platform/index.ts", import.meta.url).href
)) as PlatformIndexModule;
const { desktopRoot, installFakeDesktop, wireButton } = (await import(
	new URL("../support/fake-desktop.mjs", import.meta.url).href
)) as FakeDesktopModule;

vi.setConfig({ testTimeout: 60_000 });

const TOOLS = [
	"find_roots",
	"observe_ui",
	"search_ui",
	"expand_ui",
	"inspect_ui",
	"act_ui",
	"read_text",
	"wait_for",
	"launch_browser",
	"navigate_browser",
	"evaluate_browser",
	"desktop_screenshot",
	"desktop_input",
];

async function cuProbe(onTestFinished: Parameters<typeof openProbe>[0], extra: ExtensionFactory[] = []) {
	const fake = await installFakeDesktop(onTestFinished, {
		roots: [desktopRoot({ pid: 1 }), desktopRoot({ pid: 2 })],
	});
	fake.tree = [wireButton("b1", "Go"), wireButton("b2", "Stop")];
	const probe = await openProbe(onTestFinished, [registerComputerUse, ...extra], {
		toolNames: TOOLS,
	});
	await probe.host.settle();
	return { fake, probe };
}

/** Last toolResult text in a faux request. */
function lastToolText(context: { messages: unknown[] }): string {
	const results = (context.messages as Array<{ role: string; content: unknown }>).filter(
		(m) => m.role === "toolResult",
	);
	return JSON.stringify(results.at(-1)?.content ?? "");
}

test("session_start in the TUI runs the backend readiness check once; nothing painted, nothing persisted", async ({
	onTestFinished,
}) => {
	const { fake, probe } = await cuProbe(onTestFinished);
	expect(fake.readyCalls).toBe(1);
	expect(probe.session()).not.toContain("computer-use");
	expect(probe.stderr.join("")).toBe("");
	expect(probe.flat()).not.toContain("pi-computer-use");
});

test("session_start readiness failure notifies a transient warning only", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	currentPlatformBackend.ensureReady = async () => {
		throw new Error("synthetic-permission-failure-r2");
	};
	const probe = await openProbe(onTestFinished, [registerComputerUse], { toolNames: TOOLS });
	await probe.host.settle();
	void fake;
	expect(probe.flat()).toContain("synthetic-permission-failure-r2");
	expect(probe.session()).not.toContain("synthetic-permission-failure-r2");
	probe.answer("a");
	await probe.host.submit("q");
	expect(probe.requests.join("")).not.toContain("synthetic-permission-failure-r2");
	expect(probe.stderr.join("")).toBe("");
});

test("reload repeats session_start: readiness runs again, still no rows, session or request residue", async ({
	onTestFinished,
}) => {
	const { fake, probe } = await cuProbe(onTestFinished);
	await probe.host.harness.session.reload();
	await probe.host.settle();
	expect(fake.readyCalls).toBeGreaterThanOrEqual(2);
	expect(probe.session()).not.toContain("computer-use");
	probe.answer("a");
	await probe.host.submit("q");
	expect(probe.requests.join("")).not.toContain("pi-computer-use configuration");
});

test("/computer-use RPC report stays out of the session and next request", async ({ onTestFinished }) => {
	await installFakeDesktop(onTestFinished);
	const root = makeTestTempDir("rpc-computer-use-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [registerComputerUse],
	});
	let request = "";
	harness.setResponses([
		(context) => {
			request = JSON.stringify(context);
			return fauxAssistantMessage("after report");
		},
	]);
	try {
		const output = await runStockRpc(harness, [
			{
				message: "/computer-use",
				settled: (o) =>
					o.lines.some(
						(line) => line.method === "notify" && String(line.message).includes("pi-computer-use configuration"),
					),
			},
			{ message: "next synthetic request", settled: (o) => o.lines.some((line) => line.type === "agent_end") },
		]);
		expect(
			output.lines.some(
				(line) =>
					line.type === "extension_ui_request" &&
					line.method === "notify" &&
					String(line.message).includes("pi-computer-use configuration"),
			),
		).toBe(true);
		expect(readFileSync(manager.getSessionFile() as string, "utf8")).not.toContain("pi-computer-use configuration");
		expect(request).not.toContain("pi-computer-use configuration");
		expect(request).toContain("next synthetic request");
	} finally {
		harness.cleanup();
	}
});

test("/computer-use prints config status as a transient notice, not in session or the next request", async ({
	onTestFinished,
}) => {
	const { probe } = await cuProbe(onTestFinished);
	probe.answer("a");
	await probe.host.submit("/computer-use");
	expect(probe.requests).toHaveLength(0);
	expect(probe.flat()).toContain("pi-computer-use configuration");
	expect(probe.session()).not.toContain("pi-computer-use configuration");
	await probe.host.submit("next");
	expect(probe.requests.join("")).not.toContain("pi-computer-use configuration");
	probe.host.resize(50, 30);
	await probe.host.settle();
	expect(probe.stderr.join("")).toBe("");
});

test("/computer-use with a malformed project config surfaces the error in the notice only", async ({
	onTestFinished,
}) => {
	const fake = await installFakeDesktop(onTestFinished);
	const { mkdirSync, writeFileSync } = await import("node:fs");
	const root = makeTestTempDir("transcript-r2-cu-cfg-", onTestFinished);
	mkdirSync(join(root, ".pi"));
	writeFileSync(join(root, ".pi", "computer-use.json"), "{not json");
	const probe = await openProbe(onTestFinished, [registerComputerUse], { cwd: root, toolNames: TOOLS });
	void fake;
	await probe.host.submit("/computer-use");
	expect(probe.flat()).toContain("error:");
	expect(probe.session()).not.toContain("computer-use.json");
});

test("blocked_apps warning is Linux-only: on this host session_start prints none", async ({ onTestFinished }) => {
	const { mkdirSync, writeFileSync } = await import("node:fs");
	const fake = await installFakeDesktop(onTestFinished);
	const root = makeTestTempDir("transcript-r2-cu-pad-", onTestFinished);
	mkdirSync(join(root, ".pi"));
	writeFileSync(join(root, ".pi", "computer-use.json"), JSON.stringify({ blocked_apps: [" padded "] }));
	const probe = await openProbe(onTestFinished, [registerComputerUse], { cwd: root, toolNames: TOOLS });
	void fake;
	await probe.host.settle();
	expect(probe.flat()).not.toContain("blocked_apps warning");
	expect(probe.stderr.join("")).toBe("");
});

test("every observation and action tool: row, session toolResult and next request agree", async ({
	onTestFinished,
}) => {
	const { fake, probe } = await cuProbe(onTestFinished);
	const steps: ((context: { messages: unknown[] }) => unknown)[] = [];
	const seen: Record<string, string> = {};
	const ref = (text: string) => /@e\d+/.exec(text)?.[0] ?? "@e1";
	const state = (text: string) =>
		/state[A-Za-z]*["':= ]+([\w:.-]+)/i.exec(text)?.[1] ?? /st_[\w-]+/.exec(text)?.[0] ?? "";
	let stateId = "";
	let eref = "@e1";
	const call = (name: string, args: (text: string) => Record<string, unknown>) =>
		steps.push((context) => {
			probe.record(context);
			const text = lastToolText(context);
			if (steps.length && Object.keys(seen).length) {
				// remember refs from the observation
			}
			if (text.includes("@e")) eref = ref(text);
			stateId = state(text) || stateId;
			seen[name] = text;
			return toolCall(name, args(text) as never);
		});
	call("find_roots", () => ({}));
	call("observe_ui", () => ({ mode: "semantic" }));
	call("search_ui", () => ({ text: "Go", stateId }));
	call("expand_ui", () => ({ ref: eref, stateId }));
	call("inspect_ui", () => ({ ref: eref, stateId }));
	call("read_text", () => ({ ref: eref, stateId }));
	call("wait_for", () => ({ stateId, text: "Go" }));
	call("act_ui", () => ({ stateId, actions: [{ type: "click", ref: eref }] }));
	steps.push((context) => {
		probe.record(context);
		seen.final = lastToolText(context);
		return fauxAssistantMessage("done");
	});
	probe.host.harness.setResponses(steps as never);
	await probe.host.submit("drive the desktop");
	const session = probe.session();
	for (const name of [
		"find_roots",
		"observe_ui",
		"search_ui",
		"expand_ui",
		"inspect_ui",
		"read_text",
		"wait_for",
		"act_ui",
	]) {
		expect(session, name).toContain(`"toolName":"${name}"`);
	}
	// the viewport is the tail of a long transcript: the last tool row and the answer are painted
	expect(probe.flat()).toContain("act_ui");
	expect(probe.flat()).toContain("done");
	expect(fake.looks.length).toBeGreaterThan(0);
	// the last request carries every toolResult
	const convo = probe.contexts.at(-1)?.convo ?? "";
	expect((convo.match(/"role":"toolResult"/g) ?? []).length).toBe(8);
	expect(probe.stderr.join("")).toBe("");
	expect(probe.stdout.join("")).toBe("");
	// activity glow state is a backend side channel, never a transcript fact
	expect(session).not.toContain("setActivity");
});

const ERROR_CASES: [string, Record<string, unknown>][] = [
	["find_roots", { pid: 424242 }],
	["observe_ui", { root: "@r99" }],
	["search_ui", { text: "x", stateId: "missing-state-r2" }],
	["expand_ui", { ref: "@e1", stateId: "missing-state-r2" }],
	["inspect_ui", { ref: "@e1", stateId: "missing-state-r2" }],
	["read_text", { ref: "@e1", stateId: "missing-state-r2" }],
	["wait_for", { stateId: "missing-state-r2", text: "x" }],
	["act_ui", { stateId: "missing-state-r2", actions: [{ type: "click", ref: "@e1" }] }],
	["launch_browser", {}],
	["navigate_browser", { url: "https://example.invalid/", stateId: "missing-state-r2" }],
	["evaluate_browser", { expression: "1+1", stateId: "missing-state-r2" }],
];
for (const [name, args] of ERROR_CASES) {
	test(`tool ${name} with unusable input: failure rides the toolResult path, no stderr bleed`, async ({
		onTestFinished,
	}) => {
		const { probe } = await cuProbe(onTestFinished);
		probe.host.harness.setResponses([
			toolCall(name, args as never),
			(context) => {
				probe.record(context);
				return fauxAssistantMessage("after");
			},
		]);
		await probe.host.submit("go");
		expect(probe.flat()).toContain(name);
		expect(probe.session()).toContain(`"toolName":"${name}"`);
		expect(probe.contexts[0]?.convo).toContain('"role":"toolResult"');
		expect(probe.contexts[0]?.convo).not.toMatch(/Tool \S+ not found/);
		expect(probe.stderr.join("")).toBe("");
		expect(probe.stdout.join("")).toBe("");
	});
}

for (const [name, args] of [
	["desktop_screenshot", {}],
	["desktop_input", { action: "readClipboard" }],
] as const) {
	test(`tool ${name} with desktop_control off: refuses before touching the real helper`, async ({ onTestFinished }) => {
		vi.stubEnv("PI_COMPUTER_USE_DESKTOP_CONTROL", "0");
		onTestFinished(() => void vi.unstubAllEnvs());
		const { probe } = await cuProbe(onTestFinished);
		probe.host.harness.setResponses([
			toolCall(name, args as never),
			(context) => {
				probe.record(context);
				return fauxAssistantMessage("after");
			},
		]);
		await probe.host.submit("go");
		expect(probe.flat()).toContain(name);
		expect(probe.contexts[0]?.convo).toContain("Desktop control is disabled");
		expect(probe.session()).toContain("Desktop control is disabled");
		expect(probe.stderr.join("")).toBe("");
	});
}

test("ensurePermissions in the TUI: select prompt is transient; Escape fails the command, Recheck notifies ready", async ({
	onTestFinished,
}) => {
	let granted = false;
	const bridge: Parameters<typeof ensurePermissions>[1] = {
		kinds: [{ kind: "accessibility", openOption: "Open Accessibility settings" }],
		copy: {
			prompt: () => "synthetic-permission-prompt-r2",
			readyMessage: "synthetic-ready-r2",
			stillMissing: () => "synthetic-still-missing-r2",
			incompleteError: () => "synthetic-incomplete-r2",
			nonInteractiveError: () => "synthetic-noninteractive-r2",
		},
		permissionHint: "",
		checkPermissions: async () => ({ accessibility: granted, screenRecording: true }),
		registerPermissions: async () => undefined,
		openPermissionPane: async () => undefined,
		restartHelper: async () => {
			granted = true;
		},
	};
	const probe = await openProbe(
		onTestFinished,
		[
			(pi) => {
				pi.registerCommand("cu-perm", {
					description: "r2 probe",
					handler: async (_args, ctx) => {
						await ensurePermissions(ctx, bridge, "/synthetic/helper");
					},
				});
			},
		],
		{},
	);
	const pending = probe.host.submit("/cu-perm");
	await vi.waitFor(() => expect(probe.flat()).toContain("synthetic-permission-prompt-r2"), { timeout: 10_000 });
	// (a) the select is a transient editor-area component
	expect(probe.session()).not.toContain("synthetic-permission-prompt-r2");
	probe.host.input("\x1b[B");
	probe.host.input("\r");
	await pending;
	await probe.host.settle();
	expect(probe.flat()).toContain("synthetic-ready-r2");
	expect(probe.session()).not.toContain("synthetic-ready-r2");
	expect(probe.requests).toHaveLength(0);
	// Escape path
	granted = false;
	const second = probe.host.submit("/cu-perm");
	await vi.waitFor(() => expect(probe.flat()).toContain("synthetic-permission-prompt-r2"), { timeout: 10_000 });
	probe.host.input("\x1b");
	await second.catch(() => undefined);
	await probe.host.settle();
	expect(probe.flat()).toContain("synthetic-incomplete-r2");
	expect(probe.session()).not.toContain("synthetic-incomplete-r2");
	expect(probe.stderr.join("")).toBe("");
});

test("shutdownWarner: quit or no UI writes stderr and notifies; a UI reset only notifies", () => {
	for (const [reason, hasUI, stderr] of [
		["quit", true, true],
		["reload", true, false],
		["reload", false, true],
		[undefined, false, true],
	] as const) {
		const written: string[] = [];
		const notified: string[] = [];
		shutdownWarner(reason, { hasUI, ui: { notify: (message: string) => notified.push(message) } }, (text: string) =>
			written.push(text),
		)("synthetic-key-held-r2");
		expect(written.join("") !== "", `${reason}/${hasUI}`).toBe(stderr);
		expect(notified).toEqual(["synthetic-key-held-r2"]);
	}
});

for (const mode of ["text", "json"] as const) {
	test(`print mode ${mode}: no UI so no readiness prompt; a tool call keeps stdout to the transcript`, async ({
		onTestFinished,
	}) => {
		const fake = await installFakeDesktop(onTestFinished);
		const root = makeTestTempDir("transcript-r2-cu-print-", onTestFinished);
		const manager = SessionManager.create(root, join(root, "sessions"));
		const harness = await createHarness({
			cwd: root,
			sessionManager: manager,
			extensionFactories: [registerComputerUse],
			initialActiveToolNames: TOOLS,
			allowedToolNames: TOOLS,
		});
		let outgoing = "";
		harness.setResponses([
			toolCall("find_roots", {}),
			(context) => {
				outgoing = splitContext(context).convo;
				return fauxAssistantMessage("print-answer");
			},
		]);
		let stdout = "";
		const spy = vi.spyOn(process.stdout, "write").mockImplementation(((
			chunk: string | Uint8Array,
			encodingOrCallback?: unknown,
			callback?: unknown,
		) => {
			stdout += String(chunk);
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") done();
			return true;
		}) as typeof process.stdout.write);
		const runtime = {
			session: harness.session,
			setRebindSession() {},
			takeUnreportedDiagnostics: () => [],
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;
		try {
			expect(await runPrintMode(runtime, { mode, initialMessage: "find windows" })).toBe(0);
			expect(stdout).toContain("print-answer");
			if (mode === "text") expect(stdout).not.toContain("find_roots");
			else expect(stdout).toContain("find_roots");
			// no session_start readiness prompt without a UI; the one call is the tool's own lazy ensureReady
			expect(fake.readyCalls).toBe(1);
			expect(outgoing).toContain('"role":"toolResult"');
			expect(readFileSync(manager.getSessionFile() as string, "utf8")).toContain('"toolName":"find_roots"');
		} finally {
			spy.mockRestore();
			harness.cleanup();
		}
	});
}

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

test("r2 C5: Linux blocked_apps whitespace warning notifies in TUI and writes stderr in print mode", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-r2-c5-", onTestFinished);
	mkdirSync(join(root, ".pi"), { recursive: true });
	writeFileSync(join(root, ".pi", "computer-use.json"), JSON.stringify({ blocked_apps: [" padded-app "] }));
	const fake = await installFakeDesktop(onTestFinished, { roots: [desktopRoot({ pid: 1 })] });
	fake.tree = [wireButton("b1", "Go")];

	await withPlatform("linux", async () => {
		const probe = await openProbe(onTestFinished, [registerComputerUse], { cwd: root });
		await probe.host.settle();
		expect(probe.flat()).toContain("blocked_apps warning:");
		expect(probe.flat()).toContain("Linux preserves whitespace");
		expect(probe.stderr.join("")).toBe("");
		expect(probe.session()).not.toContain("blocked_apps warning");
		probe.answer("ok");
		await probe.host.submit("hello");
		expect(probe.requests.join("")).not.toContain("blocked_apps warning");

		const manager = SessionManager.create(root, join(root, "print-sessions"));
		const harness = await createHarness({
			cwd: root,
			sessionManager: manager,
			extensionFactories: [registerComputerUse],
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
	const fake = await installFakeDesktop(onTestFinished, { roots: [desktopRoot({ pid: 1 })] });
	fake.tree = [wireButton("b0", `Synthetic large button ${"x".repeat(52_000)}`)];
	const probe = await openProbe(onTestFinished, [registerComputerUse], {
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

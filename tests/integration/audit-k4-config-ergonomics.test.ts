import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { build } from "esbuild";
import { expect, test, vi } from "vitest";
import { createSessionKit } from "../../packages/session-kit/src/index.ts";
import {
	onlyFeatures,
	runPrintCapture,
} from "../../packages/session-kit/tests/host/transcript-audit/transcript-audit-k4-more-support.ts";

const repoRoot = resolve(import.meta.dirname, "../..");

test("config non-ENOENT read failure (EISDIR) writes stderr out of band, absent from TUI, session, reload, and next request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k4-more-eisdir-", onTestFinished);
	mkdirSync(join(root, "pi-session-kit.json"));
	const manager = SessionManager.create(root, join(root, "sessions"));
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createSessionKit({ agentDir: root })],
	});
	try {
		expect(errors.mock.calls.some((c) => String(c[0]).includes("cannot read"))).toBe(true);
		let request = "";
		host.harness.setResponses([
			(ctx) => {
				request = JSON.stringify(ctx);
				return fauxAssistantMessage("eisdir-reply");
			},
		]);
		await host.submit("eisdir-question");
		expect(host.viewport().join("\n")).not.toContain("cannot read");
		const file = manager.getSessionFile() as string;
		expect(readFileSync(file, "utf8")).not.toContain("cannot read");
		expect(request).not.toContain("cannot read");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("cannot read");
	} finally {
		await host.dispose();
		errors.mockRestore();
	}

	// Real PTY capture verifies out-of-band stderr emission outside the virtual TUI.
	const extension = resolve(repoRoot, "packages/session-kit/src/index.ts");
	const interactive = resolve(repoRoot, "packages/test-lib/src/interactive.ts");
	const program = `
import { createSessionKit } from ${JSON.stringify(extension)};
import { createInteractiveHarness } from ${JSON.stringify(interactive)};
const root = ${JSON.stringify(root)};
const host = await createInteractiveHarness({ cwd: root, extensionFactories: [createSessionKit({ agentDir: root })] });
try {
  console.log("SCREEN_HAS_CANNOT_READ=" + host.viewport().join("\\n").includes("cannot read"));
} finally { await host.dispose(); }
`;
	const probe = join(root, "pty-probe.mjs");
	symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"), "dir");
	await build({
		stdin: { contents: program, resolveDir: repoRoot, loader: "ts" },
		outfile: probe,
		bundle: true,
		platform: "node",
		format: "esm",
		packages: "external",
		plugins: [
			{
				name: "workspace-src",
				setup(b) {
					b.onResolve({ filter: /^@nredd\/pi-resource-sampler$/ }, () => ({
						path: resolve(repoRoot, "packages/resource-sampler/src/index.ts"),
					}));
				},
			},
		],
		logLevel: "silent",
	});
	const ptyRunner = `
import os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], [sys.argv[1], sys.argv[2]])
try:
    while True:
        data = os.read(fd, 65536)
        if not data: break
        sys.stdout.buffer.write(data)
except OSError:
    pass
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
`;
	const terminal = execFileSync("python3", ["-c", ptyRunner, process.execPath, probe], {
		cwd: repoRoot,
		encoding: "utf8",
		timeout: 20_000,
	});
	expect(terminal).toContain("cannot read");
	expect(terminal).toContain("SCREEN_HAS_CANNOT_READ=false");
});

test("missing config (ENOENT) and valid config feature dispatch emit no direct output or entries", async ({
	onTestFinished,
}) => {
	// ENOENT: no config file -> no stderr, defaults enabled
	const missingRoot = makeTestTempDir("transcript-k4-more-enoent-", onTestFinished);
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	const missingManager = SessionManager.create(missingRoot, join(missingRoot, "sessions"));
	const missingHost = await createInteractiveHarness({
		cwd: missingRoot,
		sessionManager: missingManager,
		extensionFactories: [createSessionKit({ agentDir: missingRoot })],
	});
	try {
		expect(errors).not.toHaveBeenCalled();
		expect(missingHost.harness.session.extensionRunner.getCommand("btw")).toBeDefined();
		expect(missingHost.harness.session.extensionRunner.getCommand("goal")).toBeDefined();
		expect(missingManager.getBranch()).toHaveLength(0);
	} finally {
		await missingHost.dispose();
	}

	// Valid JSON enabling only ergonomics -> only /btw and /handoff registered, no /goal
	const validRoot = makeTestTempDir("transcript-k4-more-valid-", onTestFinished);
	writeFileSync(
		join(validRoot, "pi-session-kit.json"),
		JSON.stringify({
			titles: { enabled: false },
			rules: { enabled: false },
			goal: { enabled: false },
			loop: { enabled: false },
			monitor: { enabled: false },
			tasks: { enabled: false },
			compaction: { enabled: false },
			ergonomics: { enabled: true },
			inspector: { enabled: false },
			diff: { enabled: false },
			stats: { enabled: false },
			mon: { enabled: false },
			watchdog: { enabled: false },
		}),
	);
	const validManager = SessionManager.create(validRoot, join(validRoot, "sessions"));
	const validHost = await createInteractiveHarness({
		cwd: validRoot,
		sessionManager: validManager,
		extensionFactories: [createSessionKit({ agentDir: validRoot })],
	});
	try {
		expect(errors).not.toHaveBeenCalled();
		expect(validHost.harness.session.extensionRunner.getCommand("btw")).toBeDefined();
		expect(validHost.harness.session.extensionRunner.getCommand("handoff")).toBeDefined();
		expect(validHost.harness.session.extensionRunner.getCommand("goal")).toBeUndefined();
		expect(validHost.harness.session.extensionRunner.getCommand("stats")).toBeUndefined();
		expect(validManager.getBranch()).toHaveLength(0);
		let request = "";
		validHost.harness.setResponses([
			(ctx) => {
				request = JSON.stringify(ctx);
				return fauxAssistantMessage("valid-config-reply");
			},
		]);
		await validHost.submit("valid-config-question");
		expect(request).toContain("valid-config-question");
		expect(request).not.toContain("pi-session-kit");
	} finally {
		await validHost.dispose();
		errors.mockRestore();
	}
});

test("btw model error notifies UI in TUI and RPC without persisting or entering next request", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k4-more-btw-err-", onTestFinished);
	const config = onlyFeatures("ergonomics");
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config, agentDir: root })],
	});
	try {
		host.harness.setResponses([
			() => ({
				...fauxAssistantMessage(""),
				stopReason: "error" as const,
				errorMessage: "synthetic-btw-boom",
			}),
		]);
		await host.submit("/btw failing-question");
		expect(host.viewport().join("\n")).toContain("/btw failed: synthetic-btw-boom");

		let request = "";
		host.harness.setResponses([
			(ctx) => {
				request = JSON.stringify(ctx);
				return fauxAssistantMessage("after-btw-err");
			},
		]);
		await host.submit("main-turn-after-btw-err");
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).not.toContain("synthetic-btw-boom");
		expect(persisted).not.toContain("failing-question");
		expect(request).not.toContain("synthetic-btw-boom");
		expect(request).not.toContain("failing-question");
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain("synthetic-btw-boom");
	} finally {
		await host.dispose();
	}

	// RPC mode: /btw error emits extension_ui_request notify, absent from session and next request
	const rpcRoot = makeTestTempDir("transcript-k4-more-btw-rpc-", onTestFinished);
	const rpcManager = SessionManager.create(rpcRoot, join(rpcRoot, "sessions"));
	const rpcHarness = await createHarness({
		cwd: rpcRoot,
		sessionManager: rpcManager,
		extensionFactories: [createSessionKit({ config, agentDir: rpcRoot })],
	});
	let rpcRequest = "";
	rpcHarness.setResponses([
		() => ({
			...fauxAssistantMessage(""),
			stopReason: "error" as const,
			errorMessage: "synthetic-rpc-btw-boom",
		}),
		(ctx) => {
			rpcRequest = JSON.stringify(ctx);
			return fauxAssistantMessage("rpc-after-btw");
		},
	]);
	try {
		const out = await runStockRpc(rpcHarness, [
			{
				message: "/btw rpc-fail-q",
				settled: (o) =>
					o.lines.some((l) => l.method === "notify" && String(l.message).includes("synthetic-rpc-btw-boom")),
			},
			{ message: "rpc-next-turn", settled: (o) => o.lines.some((l) => l.type === "agent_end") },
		]);
		expect(
			out.lines.some(
				(l) =>
					l.type === "extension_ui_request" &&
					l.method === "notify" &&
					String(l.message).includes("synthetic-rpc-btw-boom"),
			),
		).toBe(true);
		expect(readFileSync(rpcManager.getSessionFile() as string, "utf8")).not.toContain("synthetic-rpc-btw-boom");
		expect(rpcRequest).not.toContain("synthetic-rpc-btw-boom");
	} finally {
		rpcHarness.cleanup();
	}
});

test("ergonomics overlay scrolling (j/k/PageDown/PageUp) and handoff edit/offline-fallback/headless paths", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k4-more-overlay-", onTestFinished);
	const config = onlyFeatures("ergonomics");
	const manager = SessionManager.create(root, join(root, "sessions"));
	let notifyMounted: (() => void) | undefined;
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		allowNewSession: true,
		extensionFactories: [
			createSessionKit({ config, agentDir: root }),
			(pi) => {
				pi.events.on("pi-harness:steps:v1:query", (payload: unknown) => {
					const q = payload as { reply?: (snap: unknown) => void };
					q.reply?.({ version: 1, steps: [{ title: "Pending synthetic step", status: "in_progress" }] });
				});
				pi.on("session_start", (_event, ctx) => {
					const custom = ctx.ui.custom.bind(ctx.ui);
					ctx.ui.custom = (factory, options) =>
						custom((...args) => {
							const component = factory(...args);
							notifyMounted?.();
							return component;
						}, options);
					ctx.ui.editor = async (_title, prefill) => `${prefill ?? ""}\nEDITED_BY_USER_LINE`;
				});
			},
		],
	});
	try {
		// 1. Multi-line /btw overlay scrolling
		const longBody = Array.from({ length: 30 }, (_, i) => `OVERLAY_LINE_${String(i + 1).padStart(2, "0")}`).join("\n");
		host.harness.setResponses([fauxAssistantMessage(longBody)]);
		let mounted = new Promise<void>((r) => {
			notifyMounted = r;
		});
		const btwCmd = host.harness.session.prompt("/btw long-scroll-question");
		await mounted;
		await host.settle();
		const initialScreen = host.viewport().join("\n");
		expect(initialScreen).toContain("OVERLAY_LINE_01");
		expect(initialScreen).toContain("[1-18/30]");

		// Scroll down with j and PageDown
		host.input("j");
		await host.settle();
		expect(host.viewport().join("\n")).toContain("[2-19/30]");
		host.input("\x1b[6~"); // PageDown
		await host.settle();
		expect(host.viewport().join("\n")).toContain("OVERLAY_LINE_30");
		// Scroll up with k and PageUp
		host.input("k");
		await host.settle();
		expect(host.viewport().join("\n")).toContain("[12-29/30]");
		host.input("\x1b[5~"); // PageUp
		await host.settle();
		expect(host.viewport().join("\n")).toContain("OVERLAY_LINE_01");
		host.input("\x1b"); // Esc dismiss
		await btwCmd;

		// 2. /handoff with offline fallback (synthesis error) + edit key ('e') + pre-turn durability + pending steps
		host.harness.setResponses([fauxAssistantMessage("seed-turn-answer")]);
		await host.submit("seed-turn-question");
		host.harness.setResponses([
			() => ({
				...fauxAssistantMessage(""),
				stopReason: "error" as const,
				errorMessage: "synthesis-unavailable",
			}),
		]);
		mounted = new Promise<void>((r) => {
			notifyMounted = r;
		});
		const handoffCmd = host.harness.session.prompt("/handoff offline-focus");
		await mounted;
		await host.settle();
		expect(host.viewport().join("\n")).toContain("# Session Handoff");
		expect(host.viewport().join("\n")).toContain("offline-focus");

		// Press 'e' to edit; overlay remounts with edited content (scroll to bottom to see appended line)
		mounted = new Promise<void>((r) => {
			notifyMounted = r;
		});
		host.input("e");
		await mounted;
		await host.settle();
		host.input("\x1b[6~"); // PageDown to bottom of brief
		await host.settle();
		expect(host.viewport().join("\n")).toContain("EDITED_BY_USER_LINE");

		// Confirm with Enter
		host.input("\r");
		await handoffCmd;
		await host.settle();

		const newFile = host.harness.session.sessionManager.getSessionFile() as string;
		// Pre-turn durability finding: new session file is NOT written until the next turn!
		expect(existsSync(newFile)).toBe(false);

		let nextReq = "";
		host.harness.setResponses([
			(ctx) => {
				nextReq = JSON.stringify(ctx);
				return fauxAssistantMessage("post-handoff-reply");
			},
		]);
		await host.submit("post-handoff-turn");
		expect(existsSync(newFile)).toBe(true);
		const newLog = readFileSync(newFile, "utf8");
		expect(newLog).toContain("session-kit:handoff");
		expect(newLog).toContain("EDITED_BY_USER_LINE");
		expect(newLog).toContain("pi-steps-state");
		expect(newLog).toContain("Pending synthetic step");
		expect(nextReq).toContain("EDITED_BY_USER_LINE");
	} finally {
		await host.dispose();
	}
});

test("child.ts hides parent-only tools from model schema and blocks child tool execution", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k4-more-child-guard-", onTestFinished);
	const config = onlyFeatures("goal");
	const manager = SessionManager.create(root, join(root, "sessions"));
	manager.appendSessionInfo("worker#1234abcd");
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [createSessionKit({ config, agentDir: root })],
	});
	try {
		let seenToolNames: string[] = [];
		let afterToolResult = "";
		host.harness.setResponses([
			(ctx) => {
				seenToolNames = ((ctx as { tools?: Array<{ name: string }> }).tools ?? []).map((t) => t.name);
				// Even if a model hallucinates a call to the hidden parent-only tool, child guard blocks it
				return toolCall("goal_update", { status: "done" });
			},
			(ctx) => {
				afterToolResult = JSON.stringify(ctx);
				return fauxAssistantMessage("child-after-blocked-call");
			},
		]);
		await host.submit("child-turn");
		expect(seenToolNames).not.toContain("goal_update");
		// Hidden exposure removes the tool from schema and dispatch; host returns not-found error result
		expect(afterToolResult).toContain("Tool goal_update not found");
		const persisted = readFileSync(manager.getSessionFile() as string, "utf8");
		expect(persisted).toContain("session-kit:child");
	} finally {
		await host.dispose();
	}
});

test("report.ts (formerly output.ts) routes /diff across TUI inspector, TUI notify, print stderr, JSON custom_message, and RPC notify", async ({
	onTestFinished,
}) => {
	// Not a git repo -> /diff emits an error report across every mode
	// 1. TUI with inspector enabled -> opens transient overlay, absent from session/request
	const tuiRoot = makeTestTempDir("transcript-k4-more-report-tui-", onTestFinished);
	const tuiManager = SessionManager.create(tuiRoot, join(tuiRoot, "sessions"));
	let inspectorMounted!: () => void;
	const ready = new Promise<void>((r) => {
		inspectorMounted = r;
	});
	const tuiHost = await createInteractiveHarness({
		cwd: tuiRoot,
		sessionManager: tuiManager,
		extensionFactories: [
			createSessionKit({ config: onlyFeatures("diff", "inspector"), agentDir: tuiRoot }),
			(pi) => {
				pi.on("session_start", (_e, ctx) => {
					const custom = ctx.ui.custom.bind(ctx.ui);
					ctx.ui.custom = (factory, options) =>
						custom((...args) => {
							const comp = factory(...args);
							inspectorMounted();
							return comp;
						}, options);
				});
			},
		],
	});
	try {
		const cmd = tuiHost.harness.session.prompt("/diff");
		await ready;
		await tuiHost.settle();
		expect(tuiHost.viewport().join("\n")).toContain("/diff:");
		tuiHost.input("q");
		await cmd;
		let req = "";
		tuiHost.harness.setResponses([
			(ctx) => {
				req = JSON.stringify(ctx);
				return fauxAssistantMessage("after-diff-inspector");
			},
		]);
		await tuiHost.submit("after-diff-q");
		expect(readFileSync(tuiManager.getSessionFile() as string, "utf8")).not.toContain("/diff:");
		expect(req).not.toContain("/diff:");
	} finally {
		await tuiHost.dispose();
	}

	// 2. Print text mode -> writes error to stderr (stdout empty), absent from session & next request
	const printRoot = makeTestTempDir("transcript-k4-more-report-print-", onTestFinished);
	const printManager = SessionManager.create(printRoot, join(printRoot, "sessions"));
	const printHarness = await createHarness({
		cwd: printRoot,
		sessionManager: printManager,
		extensionFactories: [createSessionKit({ config: onlyFeatures("diff"), agentDir: printRoot })],
	});
	try {
		const res = await runPrintCapture(printHarness, "text", "/diff");
		expect(res.exitCode).toBe(0);
		expect(res.stderr).toContain("/diff:");
		expect(res.stdout).toBe("");
		let req = "";
		printHarness.setResponses([
			(ctx) => {
				req = JSON.stringify(ctx);
				return fauxAssistantMessage("after-print-diff");
			},
		]);
		await printHarness.session.prompt("after-print-q");
		expect(readFileSync(printManager.getSessionFile() as string, "utf8")).not.toContain("session-kit:diff");
		expect(req).not.toContain("/diff:");
	} finally {
		printHarness.cleanup();
	}

	// 3. JSON mode -> sends displayed custom_message, persisted & enters next request
	const jsonRoot = makeTestTempDir("transcript-k4-more-report-json-", onTestFinished);
	const jsonManager = SessionManager.create(jsonRoot, join(jsonRoot, "sessions"));
	const jsonHarness = await createHarness({
		cwd: jsonRoot,
		sessionManager: jsonManager,
		extensionFactories: [createSessionKit({ config: onlyFeatures("diff"), agentDir: jsonRoot })],
	});
	try {
		const res = await runPrintCapture(jsonHarness, "json", "/diff");
		expect(res.exitCode).toBe(0);
		expect(res.stdout).toContain("session-kit:diff");
		let req = "";
		jsonHarness.setResponses([
			(ctx) => {
				req = JSON.stringify(ctx);
				return fauxAssistantMessage("after-json-diff");
			},
		]);
		await jsonHarness.session.prompt("after-json-q");
		expect(readFileSync(jsonManager.getSessionFile() as string, "utf8")).toContain("session-kit:diff");
		expect(req).toContain("/diff:");
	} finally {
		jsonHarness.cleanup();
	}

	// 4. RPC mode -> emits extension_ui_request notify, absent from session & next request
	const rpcRoot = makeTestTempDir("transcript-k4-more-report-rpc-", onTestFinished);
	const rpcManager = SessionManager.create(rpcRoot, join(rpcRoot, "sessions"));
	const rpcHarness = await createHarness({
		cwd: rpcRoot,
		sessionManager: rpcManager,
		extensionFactories: [createSessionKit({ config: onlyFeatures("diff"), agentDir: rpcRoot })],
	});
	let rpcReq = "";
	rpcHarness.setResponses([
		(ctx) => {
			rpcReq = JSON.stringify(ctx);
			return fauxAssistantMessage("after-rpc-diff");
		},
	]);
	try {
		const out = await runStockRpc(rpcHarness, [
			{
				message: "/diff",
				settled: (o) => o.lines.some((l) => l.method === "notify" && String(l.message).includes("/diff:")),
			},
			{ message: "after-rpc-q", settled: (o) => o.lines.some((l) => l.type === "agent_end") },
		]);
		expect(
			out.lines.some(
				(l) => l.type === "extension_ui_request" && l.method === "notify" && String(l.message).includes("/diff:"),
			),
		).toBe(true);
		expect(readFileSync(rpcManager.getSessionFile() as string, "utf8")).not.toContain("session-kit:diff");
		expect(rpcReq).not.toContain("/diff:");
	} finally {
		rpcHarness.cleanup();
	}
});

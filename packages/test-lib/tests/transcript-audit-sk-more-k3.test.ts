import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentSessionRuntime, runPrintMode, SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import type { Clock } from "../../session-kit/src/clock.ts";
import { defaultConfig, FEATURES } from "../../session-kit/src/config.ts";
import { createSessionKit } from "../../session-kit/src/index.ts";
import { deferred } from "../src/deferred.ts";
import { createHarness, fauxAssistantMessage } from "../src/harness.ts";
import { createInteractiveHarness } from "../src/interactive.ts";
import { makeTestTempDir } from "../src/temp-dir.ts";
import { runStockRpc } from "./stock-rpc-support.ts";
import { kit, QUESTION, repo, seedUsage, tui } from "./transcript-audit-k3-support.ts";

function capture(append: (text: string) => void) {
	return ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
		append(String(chunk));
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}) as typeof process.stdout.write;
}

function throwingClock(message: string): Clock {
	return {
		now() {
			throw new Error(message);
		},
		setTimeout: globalThis.setTimeout.bind(globalThis),
		clearTimeout: globalThis.clearTimeout.bind(globalThis),
		setInterval: globalThis.setInterval.bind(globalThis),
		clearInterval: globalThis.clearInterval.bind(globalThis),
	};
}

function statsKitWithClock(root: string, clock: Clock) {
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = feature === "stats";
	return createSessionKit({ config, agentDir: root, clock });
}

test("k3 P1 streaming: /diff usage warning mid-stream stays transient and out of session/requests", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k3-p1-stream-", onTestFinished);
	const env = await tui(root, ["diff"]);
	const gate = deferred<void>();
	let inFlightOutgoing = "";
	env.host.harness.setResponses([
		async (context) => {
			inFlightOutgoing = JSON.stringify(context);
			await gate.promise;
			return fauxAssistantMessage("streamed-answer");
		},
	]);
	try {
		const turn = env.host.submit("start-streaming");
		await vi.waitFor(() => {
			expect(inFlightOutgoing).toContain("start-streaming");
		});
		await env.host.harness.session.prompt("/diff synthetic-one synthetic-two");
		await env.host.settle();
		expect(env.host.viewport().join("\n")).toContain("usage: /diff [ref]");
		gate.resolve();
		await turn;

		const { outgoing, persisted } = await env.next();
		expect(inFlightOutgoing).not.toContain("usage: /diff [ref]");
		expect(outgoing).not.toContain("usage: /diff [ref]");
		expect(persisted).not.toContain("usage: /diff [ref]");
		await env.host.harness.session.reload();
		expect(JSON.stringify(env.host.harness.session.messages)).not.toContain("usage: /diff [ref]");
	} finally {
		gate.resolve();
		await env.host.dispose();
	}
});

test("k3 P10 cross-mode resume: JSON-mode /diff and /stats custom messages render with stock default renderer in TUI", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-k3-p10-resume-", onTestFinished);
	repo(root, true);
	seedUsage(root);
	const sessionDir = join(root, "own");
	const manager = SessionManager.create(root, sessionDir);
	const harness = await createHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [kit(root, "diff", "stats")],
	});
	harness.setResponses([() => fauxAssistantMessage("flush-session")]);
	const stderrChunks: string[] = [];
	const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(capture(() => {}));
	const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(capture((text) => stderrChunks.push(text)));
	const runtime = {
		session: harness.session,
		setRebindSession() {},
		takeUnreportedDiagnostics: () => [],
		dispose: async () => {},
	} as unknown as AgentSessionRuntime;
	let sessionFile: string;
	try {
		const code = await runPrintMode(runtime, {
			mode: "json",
			initialMessage: "/diff",
			messages: ["/stats", "flush-turn"],
		});
		expect(code).toBe(0);
		const file = manager.getSessionFile();
		if (!file) throw new Error("session file missing");
		sessionFile = file;
	} finally {
		outSpy.mockRestore();
		errSpy.mockRestore();
		harness.cleanup();
	}

	const persisted = readFileSync(sessionFile, "utf8");
	expect(persisted).toContain("session-kit:diff");
	expect(persisted).toContain("session-kit:stats");

	// Resume the JSON-mode session in the stock TUI host.
	const resumedManager = SessionManager.open(sessionFile, sessionDir);
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: resumedManager,
		extensionFactories: [kit(root, "diff", "stats")],
	});
	try {
		await host.settle();
		const viewport = host.viewport().join("\n");
		// Stock default custom-message renderer paints the persisted custom_message content.
		expect(viewport).toContain("synthetic-model");
		expect(stderrChunks.join("")).toBe("");
		const resumedMessages = JSON.stringify(resumedManager.buildSessionContext().messages);
		expect(resumedMessages).toContain("untracked-synthetic.txt");
		expect(resumedMessages).toContain("synthetic-model");

		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("resumed-answer");
			},
		]);
		await host.submit(QUESTION);
		expect(outgoing).toContain("untracked-synthetic.txt");
		expect(outgoing).toContain("synthetic-model");
	} finally {
		await host.dispose();
	}
});

test("k3 P14: /stats loader throw across TUI, print, JSON, and RPC", async ({ onTestFinished }) => {
	const root = makeTestTempDir("transcript-k3-p14-throw-", onTestFinished);
	const marker = "synthetic-stats-loader-boom";

	// TUI: notify error, status cleared, absent from JSONL/reload/request.
	const tuiManager = SessionManager.create(root, join(root, "own-tui"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: tuiManager,
		extensionFactories: [statsKitWithClock(root, throwingClock(marker))],
	});
	try {
		await host.submit("/stats");
		const screen = host.viewport().join("\n");
		expect(screen).toContain(`/stats: ${marker}`);
		expect(screen).not.toContain("stats: loading");
		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("ok");
			},
		]);
		await host.submit(QUESTION);
		const file = tuiManager.getSessionFile();
		expect(file ? readFileSync(file, "utf8") : "").not.toContain(marker);
		expect(outgoing).not.toContain(marker);
		await host.harness.session.reload();
		expect(JSON.stringify(host.harness.session.messages)).not.toContain(marker);
	} finally {
		await host.dispose();
	}

	// Print text & JSON.
	for (const mode of ["text", "json"] as const) {
		const manager = SessionManager.create(root, join(root, `own-${mode}`));
		const harness = await createHarness({
			cwd: root,
			sessionManager: manager,
			extensionFactories: [statsKitWithClock(root, throwingClock(marker))],
		});
		let outgoing = "";
		harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("ok");
			},
		]);
		let stdout = "";
		let stderr = "";
		const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(
			capture((text) => {
				stdout += text;
			}),
		);
		const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(
			capture((text) => {
				stderr += text;
			}),
		);
		const runtime = {
			session: harness.session,
			setRebindSession() {},
			takeUnreportedDiagnostics: () => [],
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;
		try {
			expect(await runPrintMode(runtime, { mode, initialMessage: "/stats", messages: [QUESTION] })).toBe(0);
			const file = manager.getSessionFile();
			const persisted = file ? readFileSync(file, "utf8") : "";
			if (mode === "text") {
				expect(stderr).toContain(`/stats: ${marker}`);
				expect(stdout).not.toContain(marker);
				expect(persisted).not.toContain(marker);
				expect(outgoing).not.toContain(marker);
			} else {
				expect(stdout).toContain("session-kit:stats");
				expect(stdout).toContain(marker);
				expect(stderr).toBe("");
				expect(persisted).toContain("session-kit:stats");
				expect(persisted).toContain(marker);
				expect(outgoing).toContain(marker);
			}
		} finally {
			outSpy.mockRestore();
			errSpy.mockRestore();
			harness.cleanup();
		}
	}

	// RPC: extension_ui_request notify error, absent from JSONL and next request.
	const rpcManager = SessionManager.create(root, join(root, "own-rpc"));
	const rpcHarness = await createHarness({
		cwd: root,
		sessionManager: rpcManager,
		extensionFactories: [statsKitWithClock(root, throwingClock(marker))],
	});
	let rpcOutgoing = "";
	rpcHarness.setResponses([
		(context) => {
			rpcOutgoing = JSON.stringify(context);
			return fauxAssistantMessage("ok");
		},
	]);
	try {
		const rpc = await runStockRpc(rpcHarness, [
			{ message: "/stats", settled: (o) => o.stdout.includes("extension_ui_request") && o.stdout.includes(marker) },
			{ message: QUESTION, settled: (o) => o.lines.some((l) => l.type === "agent_end") },
		]);
		const notifies = rpc.lines.filter((l) => l.type === "extension_ui_request" && l.method === "notify");
		expect(notifies.some((n) => n.notifyType === "error" && String(n.message).includes(marker))).toBe(true);
		expect(rpc.stderr).toBe("");
		const file = rpcManager.getSessionFile();
		expect(file ? readFileSync(file, "utf8") : "").not.toContain(marker);
		expect(rpcOutgoing).not.toContain(marker);
	} finally {
		rpcHarness.cleanup();
	}
});

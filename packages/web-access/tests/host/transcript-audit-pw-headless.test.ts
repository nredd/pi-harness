import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
	type AgentSessionRuntime,
	type ExtensionFactory,
	runRpcMode,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { captureStream } from "@nredd/pi-test-lib/capture";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { sandboxAgentDir } from "@nredd/pi-test-lib/sandbox";
import { runStockPrint } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";

test("real empty search in print and JSON modes does not enter the next request", async ({ onTestFinished }) => {
	const sandbox = sandboxAgentDir();
	onTestFinished(() => sandbox.restore());
	writeFileSync(join(sandbox.dir, "web-search.json"), "{}\n");
	// Load via runtime URL so test-lib's stricter tsconfig does not typecheck web-access/src
	// (which has its own tsconfig with noUncheckedIndexedAccess: false and module: NodeNext).
	const webAccessEntry = new URL("../../src/index.ts", import.meta.url).href;
	const { default: webAccess } = (await import(webAccessEntry)) as { default: ExtensionFactory };
	for (const mode of ["text", "json"] as const) {
		const root = makeTestTempDir(`transcript-pw-${mode}-`, onTestFinished);
		const manager = SessionManager.create(root, join(root, "sessions"));
		const harness = await createHarness({ cwd: root, sessionManager: manager, extensionFactories: [webAccess] });
		try {
			const searchRun = await runStockPrint(harness, { mode, initialMessage: "/search" });
			expect(searchRun.exitCode).toBe(0);
			expect(searchRun.stderr).toContain("No stored search results");
			let outgoing = "";
			harness.setResponses([
				(context) => {
					outgoing = JSON.stringify(context);
					return fauxAssistantMessage("synthetic answer");
				},
			]);
			await harness.session.prompt("synthetic question");
			expect(searchRun.stdout).not.toContain("No stored search results");
			expect(outgoing).not.toContain("No stored search results");
			expect(JSON.stringify(manager.getBranch())).not.toContain("No stored search results");
			const curatorRun = await runStockPrint(harness, { mode, initialMessage: "/curator off" });
			expect(curatorRun.exitCode).toBe(0);
			expect(JSON.stringify(manager.getBranch())).not.toContain("Curator disabled");
			expect(curatorRun.stderr).toContain("Curator disabled");
			expect(curatorRun.stdout).not.toContain("Curator disabled");
			const accountRun = await runStockPrint(harness, { mode, initialMessage: "/google-account" });
			expect(accountRun.exitCode).toBe(0);
			expect(accountRun.stderr).toContain("browser cookie access is disabled");
			expect(accountRun.stdout).not.toContain("browser cookie access is disabled");
			expect(JSON.stringify(manager.getBranch())).not.toContain("browser cookie access is disabled");
			let curatorRequest = "";
			harness.setResponses([
				(context) => {
					curatorRequest = JSON.stringify(context);
					return fauxAssistantMessage("synthetic curator answer");
				},
			]);
			await harness.session.prompt("synthetic curator question");
			expect(curatorRequest).not.toBe("");
			expect(curatorRequest).not.toContain("Curator disabled");
			expect(curatorRequest).not.toContain("browser cookie access is disabled");
		} finally {
			harness.cleanup();
		}
	}
});

test("real /curator in RPC mode notifies without a session entry", async ({ onTestFinished }) => {
	const sandbox = sandboxAgentDir();
	onTestFinished(() => sandbox.restore());
	writeFileSync(join(sandbox.dir, "web-search.json"), "{}\n");
	const webAccessEntry = new URL("../../src/index.ts", import.meta.url).href;
	const { default: webAccess } = (await import(webAccessEntry)) as { default: ExtensionFactory };
	const root = makeTestTempDir("transcript-pw-rpc-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const harness = await createHarness({ cwd: root, sessionManager: manager, extensionFactories: [webAccess] });
	let rawStdout = "";
	const realStdoutWrite = process.stdout.write;
	const realStderrWrite = process.stderr.write;
	process.stdout.write = captureStream((text) => {
		rawStdout += text;
	});
	process.stderr.write = captureStream(() => {});
	const stdin = new PassThrough();
	const savedStdin = Object.getOwnPropertyDescriptor(process, "stdin");
	Object.defineProperty(process, "stdin", { value: stdin, configurable: true });
	const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
	const listeners = new Map(["SIGTERM", "SIGHUP"].map((name) => [name, new Set(process.listeners(name))]));
	const runtime = {
		session: harness.session,
		setRebindSession() {},
		takeUnreportedDiagnostics: () => [],
		dispose: async () => {},
	} as unknown as AgentSessionRuntime;
	try {
		void runRpcMode(runtime);
		stdin.write(`${JSON.stringify({ id: "c0", type: "prompt", message: "/curator off" })}\n`);
		await vi.waitFor(
			() => {
				const lines = rawStdout
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line) as Record<string, unknown>);
				const notification = lines.some(
					(line) =>
						line.type === "extension_ui_request" &&
						line.method === "notify" &&
						String(line.message).includes("Curator disabled"),
				);
				if (!notification) throw new Error("Waiting for RPC curator notification");
			},
			{ timeout: 15000, interval: 10 },
		);
		expect(rawStdout).toContain("Curator disabled");
		expect(JSON.stringify(manager.getBranch())).not.toContain("curator-config");
	} finally {
		stdin.end();
		try {
			await vi.waitFor(
				() => {
					if (!exit.mock.calls.length) throw new Error("Waiting for RPC shutdown");
				},
				{ timeout: 5000, interval: 10 },
			);
		} finally {
			for (const [name, before] of listeners) {
				for (const listener of process.listeners(name)) {
					if (!before.has(listener)) process.removeListener(name, listener);
				}
			}
			if (savedStdin) Object.defineProperty(process, "stdin", savedStdin);
			exit.mockRestore();
			process.stdout.write = realStdoutWrite;
			process.stderr.write = realStderrWrite;
			harness.cleanup();
		}
	}
});

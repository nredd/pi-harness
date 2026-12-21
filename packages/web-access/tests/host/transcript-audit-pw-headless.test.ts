import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
	type AgentSessionRuntime,
	type ExtensionFactory,
	runPrintMode,
	runRpcMode,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { sandboxAgentDir } from "@nredd/pi-test-lib/sandbox";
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
		let output = "";
		const writer = ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
			output += String(chunk);
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") done();
			return true;
		}) as typeof process.stdout.write;
		const spy = vi.spyOn(process.stdout, "write").mockImplementation(writer);
		const runtime = {
			session: harness.session,
			setRebindSession() {},
			takeUnreportedDiagnostics: () => [],
			dispose: async () => {},
		} as unknown as AgentSessionRuntime;
		try {
			expect(await runPrintMode(runtime, { mode, initialMessage: "/search" })).toBe(0);
			let outgoing = "";
			harness.setResponses([
				(context) => {
					outgoing = JSON.stringify(context);
					return fauxAssistantMessage("synthetic answer");
				},
			]);
			await harness.session.prompt("synthetic question");
			expect(output).not.toContain("No stored search results");
			expect(outgoing).not.toContain("No stored search results");
			expect(JSON.stringify(manager.getBranch())).not.toContain("No stored search results");
			expect(await runPrintMode(runtime, { mode, initialMessage: "/curator off" })).toBe(0);
			expect(JSON.stringify(manager.getBranch())).toContain("Curator disabled");
			if (mode === "json") expect(output).toContain("Curator disabled");
			else expect(output).not.toContain("Curator disabled");
			let curatorRequest = "";
			harness.setResponses([
				(context) => {
					curatorRequest = JSON.stringify(context);
					return fauxAssistantMessage("synthetic curator answer");
				},
			]);
			await harness.session.prompt("synthetic curator question");
			expect(curatorRequest).toContain("Curator disabled");
		} finally {
			spy.mockRestore();
			harness.cleanup();
		}
	}
});

test("real /curator in RPC mode keeps curator-config wire delivery unchanged", async ({ onTestFinished }) => {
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
	const captureStdout = ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
		rawStdout += String(chunk);
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}) as typeof process.stdout.write;
	const captureStderr = ((_chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}) as typeof process.stderr.write;
	process.stdout.write = captureStdout;
	process.stderr.write = captureStderr;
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
				const hasCuratorMessage = lines.some(
					(line) =>
						line.type === "message_end" &&
						(line.message as { customType?: string } | undefined)?.customType === "curator-config",
				);
				if (!hasCuratorMessage) throw new Error("Waiting for RPC curator-config message");
			},
			{ timeout: 15000, interval: 10 },
		);
		expect(rawStdout).toContain("Curator disabled");
		expect(JSON.stringify(manager.getBranch())).toContain("curator-config");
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

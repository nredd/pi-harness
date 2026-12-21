import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type AgentSessionRuntime, runRpcMode } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import type { Harness } from "../src/harness.ts";

/** Captured stock RPC protocol and writes redirected by the stock stdout guard. */
export interface StockRpcOutput {
	stdout: string;
	stderr: string;
	lines: Record<string, unknown>[];
}

/** One RPC input and a predicate identifying its completion in the accumulated output. */
export interface StockRpcCommand {
	message: string;
	settled: (output: Readonly<StockRpcOutput>) => boolean;
}

/** Run stock RPC over fake stdin. This owns process streams and cannot run concurrently in one process. */
export async function runStockRpc(harness: Harness, commands: StockRpcCommand[]): Promise<StockRpcOutput> {
	const output: StockRpcOutput = { stdout: "", stderr: "", lines: [] };
	const capture = (append: (text: string) => void) =>
		((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
			append(String(chunk));
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") done();
			return true;
		}) as typeof process.stdout.write;
	const stdout = vi.spyOn(process.stdout, "write").mockImplementation(
		capture((text) => {
			output.stdout += text;
		}),
	);
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation(
		capture((text) => {
			output.stderr += text;
		}),
	);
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
	const refresh = () => {
		output.lines = output.stdout
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	};
	try {
		void runRpcMode(runtime);
		for (const [index, command] of commands.entries()) {
			stdin.write(`${JSON.stringify({ id: `c${index}`, type: "prompt", message: command.message })}\n`);
			await vi.waitFor(
				() => {
					refresh();
					if (!command.settled(output)) throw new Error(`Waiting for RPC output of '${command.message}'`);
				},
				{ timeout: 15000, interval: 10 },
			);
		}
		refresh();
		return { ...output, lines: [...output.lines] };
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
			try {
				const guard = await import(
					pathToFileURL(
						join(
							dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))),
							"core/output-guard.js",
						),
					).href
				);
				(guard as { restoreStdout(): void }).restoreStdout();
			} finally {
				for (const [name, before] of listeners) {
					for (const listener of process.listeners(name))
						if (!before.has(listener)) process.removeListener(name, listener);
				}
				if (savedStdin) Object.defineProperty(process, "stdin", savedStdin);
				exit.mockRestore();
				stdout.mockRestore();
				stderr.mockRestore();
			}
		}
	}
}

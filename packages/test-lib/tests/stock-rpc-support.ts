import { PassThrough } from "node:stream";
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

type StreamSink = (text: string) => void;

/**
 * In-process stream dispatcher for `runStockRpc`.
 *
 * Callers pass an already-constructed in-process `Harness` with faux provider callbacks,
 * fake clocks, or `vi.spyOn` assertions that cannot cross a process boundary. Stock
 * `runRpcMode` calls Pi's internal stdout guard once per process and binds the current
 * `process.stdout.write` / `process.stderr.write` as raw protocol/diagnostic writers.
 * Installing a module-level dispatcher before the first `runRpcMode` call lets us capture
 * each run cleanly and restore the real streams after every call without importing Pi's
 * private `core/output-guard.js` module.
 */
let activeStdout: StreamSink | undefined;
let activeStderr: StreamSink | undefined;
let stdoutGuardPrimed = false;
let realStdoutWrite: typeof process.stdout.write | undefined;
let realStderrWrite: typeof process.stderr.write | undefined;

const dispatchStdout: typeof process.stdout.write = ((
	chunk: string | Uint8Array,
	encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
	callback?: (error?: Error | null) => void,
) => {
	if (activeStdout) {
		activeStdout(String(chunk));
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}
	const target = process.stdout.write !== dispatchStdout ? process.stdout.write : realStdoutWrite;
	if (!target) return false;
	return target.call(process.stdout, chunk as never, encodingOrCallback as never, callback as never);
}) as typeof process.stdout.write;

const dispatchStderr: typeof process.stderr.write = ((
	chunk: string | Uint8Array,
	encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
	callback?: (error?: Error | null) => void,
) => {
	if (activeStderr) {
		activeStderr(String(chunk));
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}
	const target = process.stderr.write !== dispatchStderr ? process.stderr.write : realStderrWrite;
	if (!target) return false;
	return target.call(process.stderr, chunk as never, encodingOrCallback as never, callback as never);
}) as typeof process.stderr.write;

/** Run stock RPC over fake stdin. This owns process streams and cannot run concurrently in one process. */
export async function runStockRpc(harness: Harness, commands: StockRpcCommand[]): Promise<StockRpcOutput> {
	const output: StockRpcOutput = { stdout: "", stderr: "", lines: [] };
	if (!realStdoutWrite) realStdoutWrite = process.stdout.write;
	if (!realStderrWrite) realStderrWrite = process.stderr.write;
	activeStdout = (text) => {
		output.stdout += text;
	};
	activeStderr = (text) => {
		output.stderr += text;
	};
	// On the first call, `runRpcMode` binds `dispatchStdout` as the raw RPC frame writer and
	// replaces `process.stdout.write` with a redirect to `dispatchStderr`. On subsequent calls
	// the guard is already primed, so redirect `process.stdout.write` to `dispatchStderr`
	// explicitly to preserve the same stdout-guard semantics during the run.
	process.stdout.write = stdoutGuardPrimed ? dispatchStderr : dispatchStdout;
	process.stderr.write = dispatchStderr;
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
		stdoutGuardPrimed = true;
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
			for (const [name, before] of listeners) {
				for (const listener of process.listeners(name))
					if (!before.has(listener)) process.removeListener(name, listener);
			}
			if (savedStdin) Object.defineProperty(process, "stdin", savedStdin);
			exit.mockRestore();
			activeStdout = undefined;
			activeStderr = undefined;
			process.stdout.write = realStdoutWrite;
			process.stderr.write = realStderrWrite;
		}
	}
}

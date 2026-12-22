/** In-process stock RPC runner over fake stdin with stdout-guard capture and UI frame handling. */

import { PassThrough } from "node:stream";
import {
	type AgentSessionRuntime,
	type PrintModeOptions,
	runPrintMode,
	runRpcMode,
} from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import { captureStream } from "./capture.js";
import type { Harness } from "./harness.js";

/** One `extension_ui_request` frame observed on stock RPC stdout. */
export interface StockRpcUiRequest {
	type: "extension_ui_request";
	id: string;
	method: string;
	title?: string;
	message?: string;
	options?: string[];
	prefill?: string;
	placeholder?: string;
	notifyType?: string;
}

/** Captured stock RPC protocol, UI request frames, and writes redirected by the stock stdout guard. */
export interface StockRpcOutput {
	stdout: string;
	stderr: string;
	lines: Record<string, unknown>[];
	uiRequests: StockRpcUiRequest[];
}

/** One RPC input and a predicate identifying its completion in the accumulated output. */
export interface StockRpcCommand {
	/** RPC command type. Default: `prompt`. Others, such as `get_commands`, ignore `message`. */
	type?: string;
	message: string;
	settled: (output: Readonly<StockRpcOutput>) => boolean;
}

/** Optional UI response handler for interactive `extension_ui_request` frames. */
export interface StockRpcOptions {
	onUiRequest?: (req: StockRpcUiRequest) => Record<string, unknown> | undefined;
}

/** Decode one stdout line as a protocol frame; anything but a JSON object is a protocol violation. */
export function decodeStockRpcLine(line: string): Record<string, unknown> {
	const parsed: unknown = JSON.parse(line);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error(`Stock RPC stdout line is not a JSON object: ${line}`);
	}
	return parsed as Record<string, unknown>;
}

const OPTIONAL_STRING_FIELDS = ["title", "message", "prefill", "placeholder", "notifyType"] as const;

/**
 * Narrow a decoded frame to a UI request. Frames without string `id` and `method`, or whose
 * optional typed fields (`title`, `message`, `prefill`, `placeholder`, `notifyType` strings,
 * `options` an array of strings) have the wrong type, are not valid requests.
 */
export function asStockRpcUiRequest(frame: Record<string, unknown>): StockRpcUiRequest | undefined {
	if (frame.type !== "extension_ui_request") return undefined;
	if (typeof frame.id !== "string" || typeof frame.method !== "string") return undefined;
	for (const key of OPTIONAL_STRING_FIELDS) {
		if (frame[key] !== undefined && typeof frame[key] !== "string") return undefined;
	}
	const { options } = frame;
	if (options !== undefined && !(Array.isArray(options) && options.every((o) => typeof o === "string"))) {
		return undefined;
	}
	return frame as unknown as StockRpcUiRequest;
}

const FIRE_AND_FORGET_UI_METHODS = new Set(["notify", "setStatus", "setWidget", "setTitle", "setEditorText"]);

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
const realStdoutWrite = process.stdout.write;
const realStderrWrite = process.stderr.write;

function createPassthrough(stream: NodeJS.WriteStream): typeof process.stdout.write {
	return ((
		chunk: string | Uint8Array,
		encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
		callback?: (error?: Error | null) => void,
	) =>
		stream.write.call(
			stream,
			chunk as never,
			encodingOrCallback as never,
			callback as never,
		)) as typeof process.stdout.write;
}

const passthroughStdout = createPassthrough(process.stdout);
const passthroughStderr = createPassthrough(process.stderr);
let stdoutTarget: typeof process.stdout.write = passthroughStdout;
let stderrTarget: typeof process.stdout.write = passthroughStderr;
let stdoutGuardPrimed = false;

const dispatchStdout: typeof process.stdout.write = ((
	chunk: string | Uint8Array,
	encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
	callback?: (error?: Error | null) => void,
) =>
	stdoutTarget.call(
		process.stdout,
		chunk as never,
		encodingOrCallback as never,
		callback as never,
	)) as typeof process.stdout.write;

const dispatchStderr: typeof process.stderr.write = ((
	chunk: string | Uint8Array,
	encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
	callback?: (error?: Error | null) => void,
) =>
	stderrTarget.call(
		process.stderr,
		chunk as never,
		encodingOrCallback as never,
		callback as never,
	)) as typeof process.stdout.write;

/** Captured stdout, stderr, and exit code from an in-process stock print-mode run. */
export interface StockPrintOutput {
	exitCode: number;
	stdout: string;
	stderr: string;
}

/** The runtime a stock mode drives: a given one, which can replace its session, or a stub over `host`'s. */
function toRuntime(host: Harness | Harness["session"] | AgentSessionRuntime): AgentSessionRuntime {
	if ("newSession" in host) return host as AgentSessionRuntime;
	return {
		session: "session" in host ? host.session : host,
		setRebindSession() {},
		dispose: async () => {},
	} as unknown as AgentSessionRuntime;
}

/**
 * Run stock print mode (`text` or `json`) in-process while capturing stdout and stderr.
 *
 * `onStderr` sees each stderr write as it arrives, for a test that must act mid-run.
 */
export async function runStockPrint(
	host: Harness | Harness["session"] | AgentSessionRuntime,
	options: PrintModeOptions,
	onStderr?: (text: string) => void,
): Promise<StockPrintOutput> {
	let stdout = "";
	let stderr = "";
	const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(
		captureStream((text) => {
			stdout += text;
		}),
	);
	const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(
		captureStream((text) => {
			stderr += text;
			onStderr?.(text);
		}),
	);
	try {
		const exitCode = await runPrintMode(toRuntime(host), options);
		return { exitCode, stdout, stderr };
	} finally {
		outSpy.mockRestore();
		errSpy.mockRestore();
	}
}

/** Run stock RPC over fake stdin. This owns process streams and cannot run concurrently in one process. */
export async function runStockRpc(
	host: Harness | AgentSessionRuntime,
	commands: StockRpcCommand[],
	options: StockRpcOptions = {},
): Promise<StockRpcOutput> {
	const output: StockRpcOutput = { stdout: "", stderr: "", lines: [], uiRequests: [] };
	const responded = new Set<string>();
	stdoutTarget = captureStream((text) => {
		output.stdout += text;
	});
	stderrTarget = captureStream((text) => {
		output.stderr += text;
	});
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
	const runtime = toRuntime(host);
	const refresh = () => {
		output.lines = output.stdout.split("\n").filter(Boolean).map(decodeStockRpcLine);
		for (const line of output.lines) {
			const req = asStockRpcUiRequest(line);
			if (!req || responded.has(req.id)) continue;
			output.uiRequests.push(req);
			responded.add(req.id);
			if (FIRE_AND_FORGET_UI_METHODS.has(req.method)) continue;
			const reply = options.onUiRequest?.(req) ?? { cancelled: true };
			stdin.write(`${JSON.stringify({ type: "extension_ui_response", id: req.id, ...reply })}\n`);
		}
	};
	try {
		void runRpcMode(runtime);
		stdoutGuardPrimed = true;
		for (const [index, command] of commands.entries()) {
			stdin.write(`${JSON.stringify({ id: `c${index}`, type: command.type ?? "prompt", message: command.message })}\n`);
			await vi.waitFor(
				() => {
					refresh();
					if (!command.settled(output)) throw new Error(`Waiting for RPC output of '${command.message}'`);
				},
				{ timeout: 15000, interval: 10 },
			);
		}
		refresh();
		return { ...output, lines: [...output.lines], uiRequests: [...output.uiRequests] };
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
			Object.defineProperty(process, "stdin", savedStdin as PropertyDescriptor);
			exit.mockRestore();
			stdoutTarget = passthroughStdout;
			stderrTarget = passthroughStderr;
			process.stdout.write = realStdoutWrite;
			process.stderr.write = realStderrWrite;
		}
	}
}

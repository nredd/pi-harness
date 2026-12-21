import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AgentSessionRuntime,
	type ExtensionFactory,
	runPrintMode,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { runStockRpc, type StockRpcCommand, type StockRpcOutput } from "@nredd/pi-test-lib/stock-rpc";
import { vi } from "vitest";
import { defaultConfig, FEATURES, type Feature } from "../../session-kit/src/config.ts";
import { createSessionKit, type SessionKitOptions } from "../../session-kit/src/index.ts";
import { createHarness, fauxAssistantMessage, type Harness } from "../src/harness.ts";

export const QUESTION = "synthetic-question";

/** Build a session-kit config with only the named features enabled. */
export function kitConfig(...on: Feature[]) {
	const config = defaultConfig();
	for (const feature of FEATURES) config.features[feature] = on.includes(feature);
	return config;
}

/** Create a session-kit extension factory with only the named features enabled. */
export function kit(root: string, features: Feature[], options: Omit<SessionKitOptions, "config" | "agentDir"> = {}) {
	return createSessionKit({ config: kitConfig(...features), agentDir: root, ...options });
}

/** Read the session JSONL file from disk. */
export function readSession(manager: SessionManager): string {
	const file = manager.getSessionFile();
	if (!file) throw new Error("session file missing");
	return readFileSync(file, "utf8");
}

function captureStream(append: (text: string) => void) {
	return ((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
		append(String(chunk));
		const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
		if (typeof done === "function") done();
		return true;
	}) as typeof process.stdout.write;
}

export interface StreamCapture {
	stdout: string;
	stderr: string;
	restore(): void;
}

/** Spy on stdout and stderr writes. */
export function spyStreams(): StreamCapture {
	const state = { stdout: "", stderr: "" };
	const out = vi.spyOn(process.stdout, "write").mockImplementation(
		captureStream((text) => {
			state.stdout += text;
		}),
	);
	const err = vi.spyOn(process.stderr, "write").mockImplementation(
		captureStream((text) => {
			state.stderr += text;
		}),
	);
	return {
		get stdout() {
			return state.stdout;
		},
		get stderr() {
			return state.stderr;
		},
		restore() {
			out.mockRestore();
			err.mockRestore();
		},
	};
}

/** Spy on stderr only (safe to use around interactive TUI harness). */
export function spyStderr(): { readonly stderr: string; restore(): void } {
	let stderr = "";
	const err = vi.spyOn(process.stderr, "write").mockImplementation(
		captureStream((text) => {
			stderr += text;
		}),
	);
	return {
		get stderr() {
			return stderr;
		},
		restore() {
			err.mockRestore();
		},
	};
}

export interface HeadlessResult {
	stdout: string;
	stderr: string;
	persisted: string;
	requests: string[];
	code: number;
}

export interface HeadlessOptions {
	root: string;
	factories: ExtensionFactory[];
	commands: string[];
	allowedToolNames?: string[];
	setup?: (harness: Harness) => void | Promise<void>;
	responses?: Parameters<Harness["setResponses"]>[0];
}

/** Run stock print or JSON mode with captured stdout, stderr, JSONL and outgoing provider requests. */
export async function runHeadless(mode: "text" | "json", options: HeadlessOptions): Promise<HeadlessResult> {
	const manager = SessionManager.create(options.root, join(options.root, "sessions"));
	const harness = await createHarness({
		cwd: options.root,
		sessionManager: manager,
		extensionFactories: options.factories,
		allowedToolNames: options.allowedToolNames,
	});
	const requests: string[] = [];
	if (options.responses) {
		harness.setResponses(options.responses);
	} else {
		harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
	}
	if (options.setup) await options.setup(harness);
	const spy = spyStreams();
	const runtime = {
		session: harness.session,
		setRebindSession() {},
		takeUnreportedDiagnostics: () => [],
		dispose: async () => {},
	} as unknown as AgentSessionRuntime;
	try {
		const [first = "", ...rest] = options.commands;
		const code = await runPrintMode(runtime, { mode, initialMessage: first, messages: rest });
		return {
			stdout: spy.stdout,
			stderr: spy.stderr,
			persisted: manager.getSessionFile() ? readSession(manager) : "",
			requests,
			code,
		};
	} finally {
		spy.restore();
		harness.cleanup();
	}
}

export interface RpcRunResult extends StockRpcOutput {
	persisted: string;
	requests: string[];
}

export interface RpcRunOptions {
	root: string;
	factories: ExtensionFactory[];
	commands: StockRpcCommand[];
	allowedToolNames?: string[];
	setup?: (harness: Harness) => void | Promise<void>;
	responses?: Parameters<Harness["setResponses"]>[0];
}

/** Run stock RPC mode with captured frames, stderr, JSONL and outgoing provider requests. */
export async function runRpc(options: RpcRunOptions): Promise<RpcRunResult> {
	const manager = SessionManager.create(options.root, join(options.root, "sessions"));
	const harness = await createHarness({
		cwd: options.root,
		sessionManager: manager,
		extensionFactories: options.factories,
		allowedToolNames: options.allowedToolNames,
	});
	const requests: string[] = [];
	if (options.responses) {
		harness.setResponses(options.responses);
	} else {
		harness.setResponses([
			(context) => {
				requests.push(JSON.stringify(context));
				return fauxAssistantMessage("synthetic-rpc-answer");
			},
		]);
	}
	if (options.setup) await options.setup(harness);
	try {
		const output = await runStockRpc(harness, options.commands);
		return {
			...output,
			persisted: manager.getSessionFile() ? readSession(manager) : "",
			requests,
		};
	} finally {
		harness.cleanup();
	}
}

export const rpcNotify = (needle: string) => (o: Readonly<StockRpcOutput>) =>
	o.lines.some(
		(line) => line.type === "extension_ui_request" && line.method === "notify" && String(line.message).includes(needle),
	);

export const rpcAgentEnd =
	(minCount = 1) =>
	(o: Readonly<StockRpcOutput>) =>
		o.lines.filter((line) => line.type === "agent_end").length >= minCount;

export const rpcResponse = (id: string) => (o: Readonly<StockRpcOutput>) =>
	o.lines.some((line) => line.type === "response" && line.id === id);

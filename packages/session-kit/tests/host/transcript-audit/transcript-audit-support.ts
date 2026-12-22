import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { captureStream } from "@nredd/pi-test-lib/capture";
import { createHarness, fauxAssistantMessage, type Harness } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { runStockPrint, runStockRpc, type StockRpcCommand, type StockRpcOutput } from "@nredd/pi-test-lib/stock-rpc";
import { vi } from "vitest";
import { defaultConfig, FEATURES, type Feature } from "../../../src/config.ts";
import { createSessionKit, type SessionKitOptions } from "../../../src/index.ts";
import { assistantLine, at, sessionFile } from "../../fixtures/stats/fixtures.ts";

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
	sessionName: string | undefined;
	stdout: string;
	stderr: string;
	persisted: string;
	requests: string[];
	code: number;
}

export interface HeadlessOptions {
	root: string;
	sessionDir?: string;
	models?: Array<{ id: string }>;
	initialActiveToolNames?: string[];
	factories: ExtensionFactory[];
	commands: string[];
	allowedToolNames?: string[];
	setup?: (harness: Harness) => void | Promise<void>;
	responses?: Parameters<Harness["setResponses"]>[0];
}

/** Run stock print or JSON mode with captured stdout, stderr, JSONL and outgoing provider requests. */
export async function runHeadless(mode: "text" | "json", options: HeadlessOptions): Promise<HeadlessResult> {
	const manager = SessionManager.create(options.root, join(options.root, options.sessionDir ?? "sessions"));
	const harness = await createHarness({
		cwd: options.root,
		sessionManager: manager,
		extensionFactories: options.factories,
		allowedToolNames: options.allowedToolNames,
		models: options.models,
		initialActiveToolNames: options.initialActiveToolNames,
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
	try {
		const [first = "", ...rest] = options.commands;
		const {
			exitCode: code,
			stdout,
			stderr,
		} = await runStockPrint(harness, {
			mode,
			initialMessage: first,
			messages: rest,
		});
		return {
			stdout,
			stderr,
			persisted: manager.getSessionFile() ? readSession(manager) : "",
			requests,
			code,
			sessionName: harness.session.sessionName,
		};
	} finally {
		harness.cleanup();
	}
}

export interface RpcRunResult extends StockRpcOutput {
	persisted: string;
	requests: string[];
}

export interface RpcRunOptions {
	root: string;
	sessionDir?: string;
	factories: ExtensionFactory[];
	commands: StockRpcCommand[];
	allowedToolNames?: string[];
	setup?: (harness: Harness) => void | Promise<void>;
	responses?: Parameters<Harness["setResponses"]>[0];
}

/** Run stock RPC mode with captured frames, stderr, JSONL and outgoing provider requests. */
export async function runRpc(options: RpcRunOptions): Promise<RpcRunResult> {
	const manager = SessionManager.create(options.root, join(options.root, options.sessionDir ?? "sessions"));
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

export const captureStreams = spyStreams;

export function readSessionFile(manager: SessionManager): string {
	try {
		return readSession(manager);
	} catch {
		return "";
	}
}

export interface HeadlessRunOptions {
	root: string;
	mode: "text" | "json";
	extensionFactories: ExtensionFactory[];
	commands: string[];
	models?: Array<{ id: string }>;
	initialActiveToolNames?: string[];
	setupHarness?: (harness: Harness) => void;
	sessionDir?: string;
}

export interface HeadlessObserved {
	stdout: string;
	stderr: string;
	persisted: string;
	outgoing: string[];
	sessionName: string | undefined;
}

export async function runHeadlessMode(options: HeadlessRunOptions): Promise<HeadlessObserved> {
	const result = await runHeadless(options.mode, {
		root: options.root,
		factories: options.extensionFactories,
		commands: options.commands,
		models: options.models,
		initialActiveToolNames: options.initialActiveToolNames,
		setup: options.setupHarness,
		sessionDir: options.sessionDir,
	});
	if (result.code !== 0) throw new Error(`print mode exited ${result.code}`);
	return { ...result, outgoing: result.requests };
}

/** Real session-kit with exactly the audited features on. */
export function kitK3(root: string, ...on: Feature[]) {
	return kit(root, on);
}

export function git(root: string, ...args: string[]): void {
	execFileSync(
		"git",
		["-c", "user.name=synthetic", "-c", "user.email=synthetic@example.invalid", "-c", "commit.gpgsign=false", ...args],
		{ cwd: root, stdio: "ignore" },
	);
}

/** A committed repo; `dirty` leaves a modified tracked file and one untracked file. */
export function repo(root: string, dirty: boolean): void {
	git(root, "init", "-q");
	writeFileSync(join(root, "synthetic.txt"), "old\n");
	// The host's own session and usage directories live in the repo root and must not look like changes.
	writeFileSync(join(root, ".gitignore"), "sessions/\nown/\n");
	git(root, "add", "synthetic.txt", ".gitignore");
	git(root, "commit", "-qm", "synthetic");
	if (dirty) {
		writeFileSync(join(root, "synthetic.txt"), "unique-synthetic-diff-content\n");
		writeFileSync(join(root, "untracked-synthetic.txt"), "fresh\n");
	}
}

/** One synthetic usage session under `<root>/sessions`, yesterday so it is never in the future. */
export function seedUsage(root: string, extra: string[] = []): void {
	const day = new Date(Date.now() - 86_400_000);
	const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
	sessionFile(join(root, "sessions", "--proj--", "a.jsonl"), {
		startMs: at(key, 1),
		lines: [
			assistantLine({
				ms: at(key, 2),
				provider: "synthetic-provider",
				model: "synthetic-model",
				input: 1234,
				output: 567,
				cost: 0.25,
			}),
			...extra,
		],
	});
}

export interface Observed {
	stdout: string;
	stderr: string;
	/** Session JSONL after the run. */
	persisted: string;
	/** Serialized provider context of the request that follows the command. */
	outgoing: string;
	/** RPC only: parsed stdout lines. */
	lines: Record<string, unknown>[];
}

export interface RunOptions {
	root: string;
	features: (typeof FEATURES)[number][];
	/** Commands, one prompt each, then the synthetic question. */
	commands: string[];
}

/** Stock print / JSON host with the real extension; the question after the commands exposes the next request. */
export async function runHeadlessK3(
	mode: "text" | "json",
	{ root, features, commands }: RunOptions,
): Promise<Observed> {
	const result = await runHeadlessMode({
		root,
		mode,
		extensionFactories: [kit(root, features)],
		commands: [...commands, QUESTION],
		sessionDir: "own",
	});
	return {
		stdout: result.stdout,
		stderr: result.stderr,
		persisted: result.persisted,
		outgoing: result.outgoing.at(-1) ?? "",
		lines: [],
	};
}

/** Run stock RPC commands followed by a model request, retaining all three evidence channels. */
export async function runRpcK3(
	{ root, features, commands }: RunOptions,
	settled: Array<(o: { stdout: string; stderr: string }) => boolean>,
): Promise<Observed> {
	const output = await runRpc({
		root,
		factories: [kit(root, features)],
		sessionDir: "own",
		commands: [
			...commands.map((message, index) => ({ message, settled: settled[index] ?? (() => true) })),
			{ message: QUESTION, settled: (o) => o.lines.some((line) => line.type === "agent_end") },
		],
	});
	return { ...output, outgoing: output.requests.at(-1) ?? "" };
}

export function emptyDir(root: string, name: string): string {
	const path = join(root, name);
	mkdirSync(path, { recursive: true });
	return path;
}

/** Stock TUI host with the real extension; `mounted()` resolves when a `ui.custom` overlay is built. */
export async function tui(root: string, features: (typeof FEATURES)[number][]) {
	const manager = SessionManager.create(root, join(root, "own"));
	let mounts = 0;
	let waiter: (() => void) | undefined;
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			kitK3(root, ...features),
			(pi) => {
				pi.on("session_start", (_event, ctx) => {
					const custom = ctx.ui.custom.bind(ctx.ui);
					ctx.ui.custom = (factory, options) =>
						custom((...args) => {
							const component = factory(...args);
							mounts++;
							waiter?.();
							return component;
						}, options);
				});
			},
		],
	});
	return {
		host,
		manager,
		get mounts() {
			return mounts;
		},
		/** Resolve once the next overlay mounts (or at once if one mounted since `before`). */
		mounted(before: number) {
			return new Promise<void>((resolve) => {
				if (mounts > before) resolve();
				else waiter = resolve;
			});
		},
		/** Ask the model something and report what the provider saw and what the file holds. */
		async next() {
			let outgoing = "";
			host.harness.setResponses([
				(context) => {
					outgoing = JSON.stringify(context);
					return fauxAssistantMessage("synthetic-answer");
				},
			]);
			await host.submit(QUESTION);
			return { outgoing, persisted: readSession(manager) };
		},
		persisted: () => readSession(manager),
	};
}

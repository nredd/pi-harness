import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AgentSessionRuntime,
	type ExtensionFactory,
	runPrintMode,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { createHarness, fauxAssistantMessage, type Harness } from "@nredd/pi-test-lib/harness";
import { vi } from "vitest";

export interface CapturedStreams {
	stdout: string;
	stderr: string;
	restore(): void;
}

export function captureStreams(): CapturedStreams {
	const seen = { stdout: "", stderr: "" };
	const capture = (append: (text: string) => void) =>
		((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
			append(String(chunk));
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") done();
			return true;
		}) as typeof process.stdout.write;
	const out = vi.spyOn(process.stdout, "write").mockImplementation(
		capture((text) => {
			seen.stdout += text;
		}),
	);
	const err = vi.spyOn(process.stderr, "write").mockImplementation(
		capture((text) => {
			seen.stderr += text;
		}),
	);
	return {
		get stdout() {
			return seen.stdout;
		},
		get stderr() {
			return seen.stderr;
		},
		restore() {
			out.mockRestore();
			err.mockRestore();
		},
	};
}

export function readSessionFile(manager: SessionManager): string {
	const file = manager.getSessionFile();
	if (!file) return "";
	try {
		return readFileSync(file, "utf8");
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
}

export interface HeadlessObserved {
	stdout: string;
	stderr: string;
	persisted: string;
	outgoing: string[];
	sessionName: string | undefined;
}

export async function runHeadlessMode(options: HeadlessRunOptions): Promise<HeadlessObserved> {
	const manager = SessionManager.create(options.root, join(options.root, "sessions"));
	const harness = await createHarness({
		cwd: options.root,
		sessionManager: manager,
		extensionFactories: options.extensionFactories,
		models: options.models,
		initialActiveToolNames: options.initialActiveToolNames,
	});
	const outgoing: string[] = [];
	if (options.setupHarness) {
		options.setupHarness(harness);
	} else {
		harness.setResponses([
			(context) => {
				outgoing.push(JSON.stringify(context));
				return fauxAssistantMessage("synthetic-answer");
			},
		]);
	}
	const streams = captureStreams();
	const runtime = {
		session: harness.session,
		setRebindSession() {},
		takeUnreportedDiagnostics: () => [],
		dispose: async () => {},
	} as unknown as AgentSessionRuntime;
	try {
		const [first = "", ...rest] = options.commands;
		const code = await runPrintMode(runtime, {
			mode: options.mode,
			initialMessage: first,
			messages: rest,
		});
		if (code !== 0) throw new Error(`print mode exited ${code}`);
		return {
			stdout: streams.stdout,
			stderr: streams.stderr,
			persisted: readSessionFile(manager),
			outgoing,
			sessionName: harness.session.sessionName,
		};
	} finally {
		streams.restore();
		harness.cleanup();
	}
}

/** Interactive stock-host probe helper for transcript and outbound-request assertions. */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import { fauxAssistantMessage } from "./harness.js";
import { createInteractiveHarness, type InteractiveHarness } from "./interactive.js";
import { makeTestTempDir } from "./temp-dir.js";

/** Split one outbound provider context into its leading system message (if any) and conversation tail. */
export function splitContext(context: { messages: unknown[] }): { system: string; convo: string } {
	const [first, ...rest] = context.messages as Array<{ role?: string }>;
	if (first?.role === "system") return { system: JSON.stringify(first), convo: JSON.stringify(rest) };
	return { system: "", convo: JSON.stringify(context.messages) };
}

/** Options for `openProbe`. */
export interface OpenProbeOptions {
	columns?: number;
	rows?: number;
	cwd?: string;
	toolNames?: string[];
}

/** Live stock TUI probe with captured stdout/stderr, session snapshot, and recorded provider contexts. */
export interface Probe {
	host: InteractiveHarness;
	manager: SessionManager;
	root: string;
	requests: string[];
	contexts: Array<{ system: string; convo: string }>;
	stderr: string[];
	stdout: string[];
	screen: () => string;
	flat: () => string;
	session: () => string;
	record: (context: { messages: unknown[] }) => void;
	answer: (...replies: string[]) => void;
}

/** Mount extensions in a headless stock InteractiveMode session with stdout/stderr and context capture. */
export async function openProbe(
	onTestFinished: (fn: () => void | Promise<void>) => void,
	extensionFactories: ExtensionFactory[],
	options: OpenProbeOptions = {},
): Promise<Probe> {
	const root = options.cwd ?? makeTestTempDir("pi-probe-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const stderr: string[] = [];
	const stdout: string[] = [];
	const capture = (sink: string[]) =>
		((chunk: string | Uint8Array, encodingOrCallback?: unknown, callback?: unknown) => {
			sink.push(String(chunk));
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") done();
			return true;
		}) as typeof process.stderr.write;
	const errSpy = vi.spyOn(process.stderr, "write").mockImplementation(capture(stderr));
	const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(capture(stdout));
	let host: InteractiveHarness;
	try {
		host = await createInteractiveHarness({
			cwd: root,
			sessionManager: manager,
			extensionFactories,
			...(options.toolNames ? { initialActiveToolNames: options.toolNames, allowedToolNames: options.toolNames } : {}),
			columns: options.columns ?? 140,
			rows: options.rows ?? 60,
		});
	} catch (error) {
		errSpy.mockRestore();
		outSpy.mockRestore();
		throw error;
	}
	const requests: string[] = [];
	const contexts: Probe["contexts"] = [];
	const record = (context: { messages: unknown[] }) => {
		requests.push(JSON.stringify(context));
		contexts.push(splitContext(context));
	};
	onTestFinished(async () => {
		await host.dispose();
		errSpy.mockRestore();
		outSpy.mockRestore();
	});
	return {
		host,
		manager,
		root,
		requests,
		contexts,
		stderr,
		stdout,
		screen: () => host.viewport().join("\n"),
		flat: () => host.viewport().join(" ").replace(/\s+/g, " "),
		session() {
			const file = manager.getSessionFile();
			const disk = file && existsSync(file) ? readFileSync(file, "utf8") : "";
			return `${disk}\n${JSON.stringify(manager.getEntries())}`;
		},
		record,
		answer(...replies) {
			host.harness.setResponses(
				replies.map((reply) => (context: { messages: unknown[] }) => {
					record(context);
					return fauxAssistantMessage(reply);
				}),
			);
		},
	};
}

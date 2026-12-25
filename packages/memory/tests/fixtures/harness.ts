/** Shared stand-ins for the Pi extension API, session context and the `qmd` binary. */

import type { execFile } from "node:child_process";
import * as fs from "node:fs";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { vi } from "vitest";
import {
	_clearEmbedInFlight,
	_clearQmdStatusCaches,
	_clearUpdateTimer,
	_resetBaseDir,
	_resetExecFileForTest,
	_resetMemorySnapshot,
	_setBaseDir,
	_setExecFileForTest,
	_setQmdAvailable,
} from "../../src/index.ts";

// biome-ignore lint/suspicious/noExplicitAny: the mock Pi API, tool results and qmd stubs are intentionally loose
export type Loose = any;

/** One scripted `qmd` reply. `error` rejects the call; `killed` marks a timeout kill. */
export interface QmdReply {
	error?: Error & { killed?: boolean };
	stdout?: string;
	stderr?: string;
}

/** Point the extension at a fresh memory directory and reset every module-level cache. */
export function useMemoryDir(): { dir: string; teardown: () => void } {
	const { dir, remove } = makeOwnedTempDir("pi-memory-cov-");
	_setBaseDir(dir);
	_setQmdAvailable(false);
	_clearQmdStatusCaches();
	_clearEmbedInFlight();
	_resetMemorySnapshot();
	return {
		dir,
		teardown: () => {
			_clearUpdateTimer();
			_resetExecFileForTest();
			_setQmdAvailable(false);
			_clearQmdStatusCaches();
			_clearEmbedInFlight();
			_resetBaseDir();
			remove();
		},
	};
}

/** Replace `execFile` with a scripted `qmd`; every call's argv is recorded in `calls`. */
export function stubQmd(handler: (args: readonly string[]) => QmdReply | undefined = () => ({})): {
	calls: string[][];
} {
	const calls: string[][] = [];
	const fake = ((_file: string, args: readonly string[], _options: unknown, callback: Loose) => {
		calls.push([...args]);
		const reply = handler(args) ?? {};
		callback(reply.error ?? null, reply.stdout ?? "", reply.stderr ?? "");
	}) as unknown as typeof execFile;
	_setExecFileForTest(fake);
	return { calls };
}

/** Capture the tools, hooks, and commands an extension registers. */
export function createMockPi(): {
	pi: Loose;
	tools: Record<string, Loose>;
	hooks: Record<string, Loose>;
	commands: Record<string, Loose>;
	entries: Loose[];
} {
	const tools: Record<string, Loose> = {};
	const hooks: Record<string, Loose> = {};
	const commands: Record<string, Loose> = {};
	const entries: Loose[] = [];
	const pi = {
		registerTool(definition: Loose) {
			tools[definition.name] = definition;
		},
		registerCommand(name: string, definition: Loose) {
			commands[name] = definition;
		},
		on(event: string, handler: Loose) {
			hooks[event] = handler;
		},
		appendEntry(customType: string, data: Loose) {
			entries.push({ type: "custom", customType, data, timestamp: new Date().toISOString() });
		},
	};
	return { pi, tools, hooks, commands, entries };
}

/** A session context with the given overrides. */
export function createCtx(overrides: Loose = {}): Loose {
	return {
		sessionManager: { getSessionId: () => "abcdef1234567890", getBranch: () => [] },
		hasUI: false,
		ui: { notify: vi.fn(), onTerminalInput: vi.fn(() => vi.fn()), getEditorText: () => "" },
		isIdle: () => true,
		...overrides,
	};
}

/** A branch of `count` alternating user/assistant text messages. */
export function messageBranch(count: number, text = "We decided to use SQLite for storage."): Loose[] {
	return Array.from({ length: count }, (_, index) => ({
		type: "message",
		message: {
			role: index % 2 === 0 ? "user" : "assistant",
			content: [{ type: "text", text }],
			timestamp: 1_700_000_000_000 + index,
		},
	}));
}

/** Run a tool and return its first text block. */
export async function runTool(
	tools: Record<string, Loose>,
	name: string,
	params: Loose,
	ctx: Loose = createCtx(),
): Promise<{ text: string; result: Loose }> {
	const result = await tools[name].execute("call", params, undefined, undefined, ctx);
	return { text: result.content[0].text, result };
}

/** Allow `fs.chmodSync(dir, 0)` style denial in a `finally`. */
export function withDenied<T>(target: string, body: () => T): T {
	fs.chmodSync(target, 0o000);
	try {
		return body();
	} finally {
		fs.chmodSync(target, 0o755);
	}
}

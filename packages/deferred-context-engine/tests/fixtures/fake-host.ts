/**
 * A scriptable stand-in for the host Pi API, wired to the real extension entry.
 *
 * It mirrors the host behaviour the engine depends on: `registerTool` activates the tool,
 * `setActiveTools` replaces the active set, and handlers are kept by event name.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { onTestFinished, vi } from "vitest";
import extension from "../../src/index.ts";
import type { Dict, ToolLike } from "../../src/types.ts";

export interface Notice {
	text: string;
	level?: string;
}

export interface FakeHost {
	directory: string;
	configFile: string;
	tools: ToolLike[];
	active: string[];
	handlers: Map<string, (event: Dict, ctx: Dict) => unknown>;
	commands: Map<string, { handler: (args: unknown, ctx: Dict) => Promise<void> }>;
	registered: Map<string, Dict>;
	notices: Notice[];
	/** Called on every `getActiveTools` read; lets a test change state mid-transition. */
	onRead?: () => void;
	/** Replace `setActiveTools`, e.g. to make the host reject or defer a write. */
	setActiveTools: (names: string[]) => unknown;
	ui: {
		notify: (text: string, level?: string) => void;
		confirm?: (title: string, message: string) => Promise<boolean>;
	};
	/** Run a registered tool. */
	run: (name: string, params: unknown) => Promise<Dict>;
	/** Run the `/deferred` command. */
	command: (args: unknown, ctx?: Dict) => Promise<void>;
	/** Fire an event handler. */
	emit: (name: string, event?: Dict, ctx?: Dict) => Promise<unknown>;
	cleanup: () => void;
}

/** Build a host with `tools` registered (all active), a user config and the extension loaded. */
export async function createHost(
	config: Dict,
	tools: ToolLike[] = [],
	options: { start?: boolean; events?: { emit: (channel: string, data: unknown) => void } } = {},
): Promise<FakeHost> {
	const directory = makeTestTempDir("dce-host-", onTestFinished);
	const configFile = path.join(directory, "config.json");
	fs.writeFileSync(configFile, JSON.stringify(config));
	vi.stubEnv("PI_DEFERRED_TOOLS_CONFIG", configFile);

	const host: FakeHost = {
		directory,
		configFile,
		tools: [...tools],
		active: tools.map((tool) => tool.name),
		handlers: new Map(),
		commands: new Map(),
		registered: new Map(),
		notices: [],
		setActiveTools: (names) => {
			host.active = [...new Set(names)];
		},
		ui: { notify: (text, level) => host.notices.push({ text, level }) },
		run: async (name, params) => {
			const tool = host.registered.get(name);
			return await ((tool as Dict).execute as (id: string, p: unknown) => Promise<Dict>)("call", params);
		},
		command: async (args, ctx = {}) => {
			await host.commands.get("deferred")?.handler(args, { ui: host.ui, ...ctx });
		},
		emit: async (name, event = {}, ctx = {}) => await host.handlers.get(name)?.(event, { ui: host.ui, ...ctx }),
		cleanup: () => fs.rmSync(directory, { recursive: true, force: true }),
	};

	const pi = {
		getAllTools: () => host.tools,
		getActiveTools: () => {
			host.onRead?.();
			return [...host.active];
		},
		setActiveTools: (names: string[]) => host.setActiveTools(names),
		registerTool: (tool: Dict) => {
			host.tools.push(tool as ToolLike);
			host.active = [...new Set([...host.active, tool.name])];
			host.registered.set(tool.name, tool);
		},
		registerCommand: (name: string, command: { handler: (args: unknown, ctx: Dict) => Promise<void> }) => {
			host.commands.set(name, command);
		},
		on: (name: string, handler: (event: Dict, ctx: Dict) => unknown) => {
			host.handlers.set(name, handler);
		},
		...(options.events ? { events: options.events } : {}),
	};

	extension(pi as never);
	if (options.start !== false) {
		await host.emit("session_start");
		host.notices.length = 0;
	}
	return host;
}

/** Run `fn` as a delegated subagent child, whose engine instance is loaded inside the marker. */
export async function asChild<T>(fn: () => Promise<T>): Promise<T> {
	const key = Symbol.for("pi-subagents:child-session-context");
	const globals = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<boolean> };
	const previous = globals[key];
	const storage = new AsyncLocalStorage<boolean>();
	globals[key] = storage;
	try {
		return await storage.run(true, fn);
	} finally {
		if (previous === undefined) delete globals[key];
		else globals[key] = previous;
	}
}

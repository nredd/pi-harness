/** In-process harness for `src/index.ts`: a recording `pi`, a stub extension context and a text theme. */
import { vi } from "vitest";

/** A theme whose colour calls leave a visible `<colour>text</>` marker. */
export const theme = {
	fg: (colour: string, text: string) => `<${colour}>${text}</>`,
	bg: (colour: string, text: string) => `[${colour}:${text}]`,
	bold: (text: string) => `*${text}*`,
};

type Handler = (...args: any[]) => any;

/** A recording `pi` plus every registration it received. */
export interface FakePi {
	pi: Record<string, any>;
	tools: Map<string, any>;
	commands: Map<string, any>;
	shortcuts: Map<string, any>;
	handlers: Map<string, Handler[]>;
	messages: { message: any; options: any }[];
	entries: { type: string; data: any }[];
	exec: ReturnType<typeof vi.fn>;
	active: string[];
	emit(event: string, ...args: any[]): Promise<void>;
}

/**
 * Build a `pi` that records tools, commands, shortcuts and event handlers.
 *
 * @param options `dynamic: false` omits the tool-activation API so `web_enable` is not registered.
 */
export function makePi(options: { dynamic?: boolean } = {}): FakePi {
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const shortcuts = new Map<string, any>();
	const handlers = new Map<string, Handler[]>();
	const messages: { message: any; options: any }[] = [];
	const entries: { type: string; data: any }[] = [];
	const exec = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
	const state = { active: [] as string[] };
	const pi: Record<string, any> = {
		events: { emit() {} },
		registerTool(tool: any) {
			tools.set(tool.name, tool);
			state.active.push(tool.name);
		},
		registerCommand(name: string, command: any) {
			commands.set(name, command);
		},
		registerShortcut(key: string, shortcut: any) {
			shortcuts.set(key, shortcut);
		},
		on(event: string, handler: Handler) {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
		appendEntry(type: string, data: any) {
			entries.push({ type, data });
		},
		sendMessage(message: any, sendOptions: any) {
			messages.push({ message, options: sendOptions });
		},
		exec,
	};
	if (options.dynamic !== false) {
		pi.getAllTools = () => [...tools.values()];
		pi.getActiveTools = () => [...state.active];
		pi.setActiveTools = (names: string[]) => {
			state.active = [...names];
		};
	}
	return {
		pi,
		tools,
		commands,
		shortcuts,
		handlers,
		messages,
		entries,
		exec,
		get active() {
			return state.active;
		},
		async emit(event, ...args) {
			for (const handler of handlers.get(event) ?? []) await handler(...args);
		},
	};
}

/** A stub `ExtensionContext` with a recording UI. */
export function makeCtx(overrides: Record<string, any> = {}): Record<string, any> {
	return {
		hasUI: true,
		model: { provider: "p", id: "m", api: "openai-responses" },
		modelRegistry: { getAvailable: () => [], find: () => undefined },
		sessionManager: { getBranch: () => [] },
		scopedModels: [],
		ui: {
			theme,
			notify: vi.fn(),
			editor: vi.fn(async () => undefined),
			setWidget: vi.fn(),
			select: vi.fn(async () => undefined),
		},
		...overrides,
	};
}

/** Render a pi-tui component (or a fallback value) to plain text. */
export function renderText(component: any, width = 2000): string {
	return component
		.render(width)
		.map((line: string) => line.trimEnd())
		.join("\n");
}

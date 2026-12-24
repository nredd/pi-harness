/** Stock interactive mode on the suite's AgentSession. The terminal is headless; the runtime is built by the fixture. */

import { randomUUID } from "node:crypto";
import {
	AgentSessionRuntime,
	InteractiveMode,
	initTheme,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	Container,
	getKeybindings,
	setKeybindings,
	type Terminal,
	type TUI,
} from "@earendil-works/pi-tui";
import xterm from "@xterm/headless";
import chalk from "chalk";
import { deferred } from "./deferred.js";
import { createHarness, type HarnessOptions } from "./harness.js";
import { sandboxAgentDir } from "./sandbox.js";
import { readCell } from "./terminal.js";

/** Stock session options plus the terminal dimensions and explicit /new opt-in. */
export interface InteractiveHarnessOptions extends HarnessOptions {
	columns?: number;
	rows?: number;
	allowNewSession?: boolean;
}
/** The live stock session and its painted xterm viewport. */
export type InteractiveHarness = Awaited<ReturnType<typeof createInteractiveHarness>>;

let active = false;

/**
 * The container stock interactive mode keeps its transcript rows in. It is found by the user or
 * tool row in it, so look for it while it holds one and keep the result.
 *
 * Parameters:
 *     root (unknown): A component tree, such as `host.tui`.
 *
 * Returns:
 *     Component: The chat container.
 *
 * Raises:
 *     Error: When no container under `root` holds such a row.
 */
export function chatOf(root: unknown): Component {
	const seen = new Set<unknown>();
	type Node = Component & Record<"child" | "content" | "component" | "viewport" | "layout", unknown>;
	const walk = (node: unknown): Component | undefined => {
		if (!node || typeof node !== "object" || seen.has(node)) return undefined;
		seen.add(node);
		const { children = [], child, content, component, viewport, layout } = node as Node & { children?: unknown[] };
		if (children.some((c) => c instanceof ToolExecutionComponent || c instanceof UserMessageComponent)) {
			return node as Component;
		}
		for (const next of [...children, child, content, component, viewport, layout]) {
			const found = walk(next);
			if (found) return found;
		}
		return undefined;
	};
	const chat = walk(root);
	if (!chat) throw new Error("No chat container");
	return chat;
}

/** Mount the owned offline session in InteractiveMode, without entering the CLI's process loop. */
export async function createInteractiveHarness({
	columns = 120,
	rows = 40,
	allowNewSession = false,
	settings,
	agentSandbox,
	...options
}: InteractiveHarnessOptions) {
	// Stock reads PI_CODING_AGENT_DIR independently for themes and keybindings.
	const offline = process.env.PI_OFFLINE;
	const level = chalk.level;
	const keys = getKeybindings();
	if (active) throw new Error("Dispose the current interactive host before starting another");
	const scratch = agentSandbox ?? sandboxAgentDir();
	// Pi 1.9 publishes the current theme under both the current and legacy global aliases.
	const themes = ["@earendil-works", "@mariozechner"].map((scope) => {
		const key = Symbol.for(`${scope}/pi-coding-agent:theme`);
		return { key, descriptor: Object.getOwnPropertyDescriptor(globalThis, key) };
	});
	active = true;
	let closing: Promise<void> | undefined;
	const cleanup: Array<() => void | Promise<void>> = [
		() => {
			active = false;
		},
		() => {
			if (!agentSandbox) scratch.restore();
		},
		() => {
			for (const { key, descriptor } of themes) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else Reflect.deleteProperty(globalThis, key);
			}
		},
		() => {
			chalk.level = level;
			setKeybindings(keys);
			if (offline === undefined) delete process.env.PI_OFFLINE;
			else process.env.PI_OFFLINE = offline;
		},
	];
	function dispose(childrenDone?: Promise<void>) {
		if (!closing && childrenDone) cleanup.push(() => childrenDone);
		closing ??= Promise.resolve().then(releaseHost);
		return closing;
	}
	async function releaseHost() {
		const failures: unknown[] = [];
		for (const release of cleanup.splice(0).reverse())
			try {
				await release();
			} catch (error) {
				failures.push(error);
			}
		if (failures.length) throw new AggregateError(failures, "Interactive cleanup failed");
	}
	try {
		process.env.PI_OFFLINE = "1";
		chalk.level = 3;
		const initialActiveToolNames = options.initialActiveToolNames ?? options.allowedToolNames ?? [];
		function open(overrides: Pick<HarnessOptions, "sessionManager" | "sessionStartEvent"> = {}) {
			return createHarness({
				...options,
				...overrides,
				agentSandbox: scratch,
				initialActiveToolNames,
				allowedToolNames: options.allowedToolNames ?? initialActiveToolNames,
				settings: {
					theme: "dark",
					quietStartup: true,
					tuiMode: "fullscreen",
					retry: { enabled: false },
					compaction: { enabled: false },
					...settings,
				},
			});
		}
		let commandFailure: Error | undefined;
		let reload: Promise<void> | undefined;
		function observeReload({ session }: Awaited<ReturnType<typeof open>>) {
			const run = session.reload.bind(session);
			session.reload = (options) => {
				if (closing) return Promise.reject(new Error("Cannot reload a closing terminal"));
				const result = run(options);
				reload = result.catch((cause) => {
					commandFailure = new Error("Stock session reload failed", { cause });
				});
				return result;
			};
		}
		let harness = await open();
		observeReload(harness);
		let released = false;
		cleanup.push(() => {
			if (!released) harness.cleanup();
		});
		function services() {
			const { session, settingsManager, cwd } = harness;
			return {
				cwd,
				agentDir: harness.tempDir,
				settingsManager,
				modelRuntime: session.modelRuntime,
				resourceLoader: session.resourceLoader,
				diagnostics: [],
			};
		}
		const runtime = new AgentSessionRuntime(
			harness.session,
			services(),
			async ({ sessionManager, sessionStartEvent }) => {
				// Only the guarded newSession below reaches here: stock's other replacement entry points are refused.
				// /new tears down the old session first. Release its transport before registering the next one.
				released = true;
				harness.cleanup();
				harness = await open({ sessionManager, sessionStartEvent });
				released = false;
				observeReload(harness);
				return {
					session: harness.session,
					services: services(),
					diagnostics: [],
					extensionsResult: harness.session.resourceLoader.getExtensions(),
				};
			},
		);
		cleanup.push(() => runtime.dispose());
		// Stock treats thrown switch failures as fatal. Cancel before teardown and surface failures in settle.
		async function refuse() {
			commandFailure = new Error("Unexpected session replacement");
			return { cancelled: true };
		}
		runtime.switchSession = refuse;
		runtime.importFromJsonl = refuse;
		runtime.fork = refuse;
		let replacing: ReturnType<typeof runtime.newSession> | undefined;
		const replace = runtime.newSession.bind(runtime);
		runtime.newSession = (options) => {
			if (!allowNewSession || closing || replacing) return refuse();
			replacing = replace(options)
				.catch((cause) => {
					commandFailure = new Error("Stock /new failed", { cause });
					return { cancelled: true };
				})
				.finally(() => {
					replacing = undefined;
				});
			return replacing;
		};
		const emulator = new xterm.Terminal({ cols: columns, rows, allowProposedApi: true });
		cleanup.push(() => emulator.dispose());
		let receive: ((data: string) => void) | undefined;
		let resized: (() => void) | undefined;
		// Forward xterm replies to the same input handler as keystrokes.
		emulator.onData((data) => {
			if (!closing) receive?.(data);
		});
		let onPaint: (() => void) | undefined;
		const terminal: Terminal = {
			get columns() {
				return emulator.cols;
			},
			get rows() {
				return emulator.rows;
			},
			kittyProtocolActive: true,
			start(onInput, resize) {
				receive = onInput;
				resized = resize;
			},
			stop() {
				receive = undefined;
				resized = undefined;
			},
			write(data) {
				emulator.write(data, onPaint);
			},
			moveBy(n) {
				if (n) this.write(`\x1b[${Math.abs(n)}${n > 0 ? "B" : "A"}`);
			},
			clearLine() {
				this.write("\x1b[2K");
			},
			clearFromCursor() {
				this.write("\x1b[J");
			},
			clearScreen() {
				this.write("\x1b[2J\x1b[H");
			},
			hideCursor() {
				this.write("\x1b[?25l");
			},
			showCursor() {
				this.write("\x1b[?25h");
			},
			async drainInput() {},
			setTitle() {},
			setProgress() {},
			setProgramStatus() {},
		};
		function input(data: string) {
			if (closing || !receive) throw new Error(`Terminal not listening for ${JSON.stringify(data)}`);
			receive(data);
		}
		function viewport() {
			const buffer = emulator.buffer.active;
			return Array.from(
				{ length: terminal.rows },
				(_, i) => buffer.getLine(buffer.viewportY + i)?.translateToString(true) ?? "",
			);
		}
		/** Viewport rows that xterm soft-wrapped from a too-long line, i.e. real spill. */
		function wrappedRows() {
			const buffer = emulator.buffer.active;
			return Array.from({ length: terminal.rows }, (_, i) => i).filter(
				(i) => buffer.getLine(buffer.viewportY + i)?.isWrapped,
			);
		}
		function getStyledLine(row: number) {
			const buffer = emulator.buffer.active;
			// The alternate buffer wraps out-of-range indexes instead of returning undefined, so bound the row ourselves.
			const index = buffer.viewportY + row;
			const line = index < buffer.length ? buffer.getLine(index) : undefined;
			return Array.from({ length: terminal.columns }, (_, i) => {
				const cell = line?.getCell(i);
				if (!cell) throw new Error(`Missing xterm cell at row ${row}, column ${i}`);
				return readCell(cell);
			});
		}
		function drain() {
			return new Promise<void>((resolve) => emulator.write("", resolve));
		}

		let tui: TUI | undefined;
		function screen() {
			if (!tui) throw new Error("Interactive session did not bind its UI");
			return tui;
		}
		function requireOpen() {
			if (closing) throw new Error("Cannot complete terminal operation: terminal is closing");
		}
		async function settle() {
			await new Promise<void>((resolve) => process.nextTick(resolve));
			// The stock editor resumes after the public command promise. Fence its continuation before rendering.
			await replacing;
			await reload;
			await new Promise<void>((resolve) => process.nextTick(resolve));
			requireOpen();
			if (commandFailure) throw commandFailure;
			const frame = screen();
			// Force a frame (positive timers may be frozen by GoalStack, so do not wait for a native one), then fence xterm's write queue.
			frame.requestRender(true);
			await new Promise<void>((resolve) => process.nextTick(resolve));
			requireOpen();
			await drain();
			requireOpen();
		}
		initTheme("dark");
		const interactive = new InteractiveMode(runtime, { terminal });
		cleanup.push(
			() => interactive.stop(),
			async () => {
				await replacing;
				if (!released) await harness.session.abort();
				await reload;
			},
		);
		await interactive.init();
		// Capture the screen after binding so a caller-supplied resource loader stays in charge.
		const ui = harness.session.extensionRunner.getUIContext();
		const probe = randomUUID();
		ui.setWidget(probe, (screen) => {
			tui = screen;
			return new Container();
		});
		ui.setWidget(probe, undefined);
		const showError = interactive.showError.bind(interactive);
		interactive.showError = (message) => {
			if (message.startsWith("Reload failed:")) commandFailure ??= new Error(message);
			showError(message);
		};
		await settle();
		return {
			get harness() {
				return harness;
			},
			/** The screen the stock host bound; tests may spy on its frame requests. */
			get tui() {
				return screen();
			},
			terminal: {
				get columns() {
					return emulator.cols;
				},
				get rows() {
					return emulator.rows;
				},
				getStyledLine,
			},
			input,
			viewport,
			wrappedRows,
			drain,
			settle,
			dispose,
			/** A click with a paint target must wait for native repaint. */
			async click(column: number, row: number, painted?: RegExp) {
				const frame = painted ? deferred() : undefined;
				if (painted)
					onPaint = () => {
						if (viewport().some((line) => painted.test(line))) frame?.resolve();
					};
				try {
					input(`\x1b[<0;${column + 1};${row + 1}M`);
					input(`\x1b[<0;${column + 1};${row + 1}m`);
					await (frame?.promise ?? settle());
				} finally {
					onPaint = undefined;
				}
			},
			resize(width: number, height: number) {
				emulator.resize(width, height);
				resized?.();
			},
			/** Submit only the scenarios' idle editor lines. Propagate prompt errors instead of printing them. */
			async submit(text: string) {
				requireOpen();
				const { session } = harness;
				if (session.isStreaming || session.isCompacting) throw new Error("Editor submission requires an idle session");
				// Mirror InteractiveMode.run() without entering its infinite process loop. Built-ins consume raw input instead.
				const submitted = interactive.getUserInput();
				this.input(text);
				this.input("\r");
				const line = await submitted;
				requireOpen();
				if (line !== text) throw new Error(`Unexpected editor submission '${line}'`);
				await session.prompt(line);
				requireOpen();
				await session.waitForIdle();
				await settle();
			},
		};
	} catch (error) {
		try {
			await dispose();
		} catch (cleanup) {
			throw new AggregateError([error, cleanup], "Interactive startup failed and cleanup also failed", {
				cause: error,
			});
		}
		throw error;
	}
}

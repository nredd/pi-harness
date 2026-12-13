/** Stock interactive mode on the suite's AgentSession. The terminal is headless; the runtime is built by the fixture. */

import { AgentSessionRuntime, getAgentDir, InteractiveMode, initTheme } from "@earendil-works/pi-coding-agent";
import type { Terminal, TUI } from "@earendil-works/pi-tui";
import xterm from "@xterm/headless";
import { deferred } from "./deferred.ts";
import { createHarness, type HarnessOptions } from "./harness.ts";

/** Stock session options plus the terminal dimensions and explicit /new opt-in. */
export interface InteractiveHarnessOptions extends HarnessOptions {
	columns?: number;
	rows?: number;
	allowNewSession?: boolean;
}
/** The live stock session and its painted xterm viewport. */
export type InteractiveHarness = Awaited<ReturnType<typeof createInteractiveHarness>>;

/** Mount the owned offline session in InteractiveMode, without entering the CLI's process loop. */
export async function createInteractiveHarness({
	columns = 120,
	rows = 40,
	allowNewSession = false,
	settings,
	extensionFactories = [],
	...options
}: InteractiveHarnessOptions) {
	let tui: TUI | undefined;
	function open(overrides: HarnessOptions = {}) {
		return createHarness({
			...options,
			...overrides,
			settings: {
				theme: "dark",
				quietStartup: true,
				tuiMode: "fullscreen",
				retry: { enabled: false },
				compaction: { enabled: false },
				...settings,
			},
			extensionFactories: [
				...extensionFactories,
				(pi) => {
					pi.on("session_start", (_, ctx) => {
						// Reuse the first repaint handle across reloads. Remove the temporary widget right away so it adds no rows.
						if (tui) return;
						ctx.ui.setWidget("test-frame", (screen) => {
							tui = screen;
							return { render: () => [], invalidate() {} };
						});
						ctx.ui.setWidget("test-frame", undefined);
					});
				},
			],
		});
	}
	let harness = await open();
	let released = false;
	function services() {
		const { session, settingsManager, cwd } = harness;
		return {
			cwd,
			agentDir: getAgentDir(),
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
			if (!allowNewSession || sessionStartEvent?.reason !== "new") throw new Error("Unexpected session replacement");
			// /new tears down the old session first. Release its transport before registering the next one.
			released = true;
			harness.cleanup();
			harness = await open({ sessionManager, sessionStartEvent });
			released = false;
			return {
				session: harness.session,
				services: services(),
				diagnostics: [],
				extensionsResult: harness.session.resourceLoader.getExtensions(),
			};
		},
	);
	const emulator = new xterm.Terminal({ cols: columns, rows, allowProposedApi: true });
	let receive: ((data: string) => void) | undefined;
	let resized: (() => void) | undefined;
	// Forward xterm replies to the same input handler as keystrokes.
	emulator.onData((data) => receive?.(data));
	let onPaint: (() => void) | undefined;
	const terminal: Terminal = {
		get columns() {
			return emulator.cols;
		},
		get rows() {
			return emulator.rows;
		},
		kittyProtocolActive: true,
		start(input, resize) {
			receive = input;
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
		if (!receive) throw new Error("Terminal not listening");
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
	/** Wait for xterm to parse everything written so far, without requesting a repaint. */
	function getStyledLine(row: number) {
		const buffer = emulator.buffer.active;
		const line = buffer.getLine(buffer.viewportY + row);
		return Array.from({ length: terminal.columns }, (_, i) => {
			const cell = line?.getCell(i);
			if (!cell) throw new Error("Missing xterm cell");
			return {
				text: cell.getChars(),
				foregroundMode: cell.getFgColorMode(),
				foreground: cell.getFgColor(),
				bold: cell.isBold(),
			};
		});
	}
	function drain() {
		return new Promise<void>((resolve) => emulator.write("", resolve));
	}
	async function settle() {
		if (!tui) throw new Error("Interactive session did not bind its UI");
		// Force a frame (positive timers may be frozen by GoalStack, so do not wait for a native one), then fence xterm's write queue.
		tui.requestRender(true);
		await new Promise<void>((resolve) => process.nextTick(() => emulator.write("", resolve)));
	}
	let disposed = false;
	let mode: InteractiveMode | undefined;
	async function dispose() {
		if (disposed) return;
		disposed = true;
		try {
			try {
				mode?.stop();
			} finally {
				await runtime.dispose();
			}
		} finally {
			try {
				emulator.dispose();
			} finally {
				if (!released) harness.cleanup();
			}
		}
	}
	const offline = process.env.PI_OFFLINE;
	try {
		process.env.PI_OFFLINE = "1";
		initTheme("dark");
		const interactive = new InteractiveMode(runtime, { terminal });
		mode = interactive;
		await interactive.init();
		await settle();
		return {
			get harness() {
				return harness;
			},
			terminal: Object.assign(terminal, { getStyledLine }),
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
				const { session } = harness;
				if (session.isStreaming || session.isCompacting) throw new Error("Editor submission requires an idle session");
				// Mirror InteractiveMode.run() without entering its infinite process loop. Built-ins consume raw input instead.
				const submitted = interactive.getUserInput();
				this.input(text);
				this.input("\r");
				const line = await submitted;
				if (line !== text) throw new Error(`Unexpected editor submission '${line}'`);
				await session.prompt(line);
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
	} finally {
		if (offline === undefined) delete process.env.PI_OFFLINE;
		else process.env.PI_OFFLINE = offline;
	}
}

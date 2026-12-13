/** Stock interactive mode on the suite's AgentSession. The terminal is headless; the runtime is built by the fixture. */

import { AgentSessionRuntime, getAgentDir, InteractiveMode, initTheme } from "@earendil-works/pi-coding-agent";
import type { Terminal, TUI } from "@earendil-works/pi-tui";
import { git } from "@nredd/pi-test-lib/git";
import { createHarness, type HarnessOptions } from "@nredd/pi-test-lib/harness";
import xterm from "@xterm/headless";

/** Stock session options plus the dimensions and project used by footer scenarios. */
export interface InteractiveHarnessOptions extends HarnessOptions {
	columns?: number;
	rows?: number;
	gitBranch?: string;
	tuiMode?: "regular" | "fullscreen";
}
/** The live stock session and its painted xterm viewport. */
export type InteractiveHarness = Awaited<ReturnType<typeof createInteractiveHarness>>;

/** Mount the owned offline session in InteractiveMode, without entering the CLI's process loop. */
export async function createInteractiveHarness({
	columns = 120,
	rows = 40,
	gitBranch,
	tuiMode = "fullscreen",
	settings,
	extensionFactories = [],
	...options
}: InteractiveHarnessOptions & { cwd: string }) {
	if (gitBranch) git(options.cwd, "init", "-q", "-b", gitBranch);
	let tui: TUI | undefined;
	function open(overrides: HarnessOptions = {}) {
		return createHarness({
			...options,
			...overrides,
			settings: {
				theme: "dark",
				quietStartup: true,
				tuiMode,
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
			emulator.write(data);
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

	function getStyledLine(row: number) {
		const buffer = emulator.buffer.active;
		const line = buffer.getLine(buffer.viewportY + row);
		return Array.from({ length: terminal.columns }, (_, i) => {
			const cell = line?.getCell(i);
			if (!cell) throw new Error("Missing xterm cell");
			return { foregroundMode: cell.getFgColorMode(), foreground: cell.getFgColor(), bold: cell.isBold() };
		});
	}
	let notice: string | undefined;
	async function settle() {
		if (!tui) throw new Error("Interactive session did not bind its UI");
		// A frame alone does not prove an async built-in has completed. Require its painted acknowledgement.
		const deadline = Date.now() + 3000;
		do {
			tui.requestRender(true);
			await new Promise<void>((resolve) => process.nextTick(() => emulator.write("", resolve)));
			if (!notice || viewport().join("\n").includes(notice)) {
				notice = undefined;
				return;
			}
		} while (Date.now() < deadline);
		throw new Error(`Missing command acknowledgement: ${notice}`);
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
			terminal: { getStyledLine },
			input(data: string) {
				if (data === "/new") notice = "New session started";
				if (data === "/reload") notice = "Reloaded keybindings";
				input(data);
			},
			viewport,
			settle,
			dispose,
			resize(width: number, height: number) {
				emulator.resize(width, height);
				resized?.();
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

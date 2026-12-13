/** Stock interactive mode on the suite's AgentSession. The terminal is headless; the runtime is built by the fixture. */
import { AgentSessionRuntime, getAgentDir, InteractiveMode, initTheme } from "@earendil-works/pi-coding-agent";
import type { Terminal, TUI } from "@earendil-works/pi-tui";
import { createHarness, type HarnessOptions } from "@nredd/pi-test-lib/harness";
import xterm from "@xterm/headless";

/** Session options pass through unchanged, including Plan and tool scope. */
export type InteractiveHarnessOptions = HarnessOptions & { columns?: number; rows?: number };
/** Real stock editor and terminal around the shared agent harness. */
export type InteractiveHarness = Awaited<ReturnType<typeof createInteractiveHarness>>;

/** Initialize the editor without running the CLI's process-owning loop. */
export async function createInteractiveHarness({
	columns = 120,
	rows = 40,
	settings,
	extensionFactories = [],
	...options
}: InteractiveHarnessOptions) {
	let tui: TUI | undefined;
	const harness = await createHarness({
		...options,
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
	const { session, settingsManager, cwd } = harness;
	const runtime = new AgentSessionRuntime(
		session,
		{
			cwd,
			agentDir: getAgentDir(),
			settingsManager,
			modelRuntime: session.modelRuntime,
			resourceLoader: session.resourceLoader,
			diagnostics: [],
		},
		async () => {
			throw new Error("Unexpected session replacement");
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
	// The editor starts /reload on nextTick. Observe the real promise through resource discovery,
	// not just session_start, which runs before reload has completed.
	let pendingReload: Promise<void> | undefined;
	const reload = session.reload.bind(session);
	session.reload = (options) => {
		pendingReload = reload(options);
		return pendingReload;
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
	async function settle() {
		await new Promise<void>((resolve) => process.nextTick(resolve));
		if (pendingReload) {
			const result = pendingReload;
			pendingReload = undefined;
			await result;
		}
		if (!tui) throw new Error("Interactive session did not bind its UI");
		// Force a frame, then fence xterm's write queue.
		tui.requestRender(true);
		await new Promise<void>((resolve) => process.nextTick(() => emulator.write("", resolve)));
	}
	let mode: InteractiveMode | undefined;
	let disposed = false;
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
			emulator.dispose();
			harness.cleanup();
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
			harness,
			terminal: Object.assign(terminal, {
				getStyledLine(row: number) {
					const buffer = emulator.buffer.active;
					const line = buffer.getLine(buffer.viewportY + row);
					if (!line) throw new Error(`No terminal row ${row}`);
					return Array.from({ length: emulator.cols }, (_, x) => {
						const cell = line.getCell(x);
						if (!cell) throw new Error(`No terminal cell ${row}:${x}`);
						return { text: cell.getChars(), foregroundMode: cell.getFgColorMode(), foreground: cell.getFgColor() };
					});
				},
			}),
			input,
			viewport,
			settle,
			dispose,
			resize(width: number, height: number) {
				emulator.resize(width, height);
				resized?.();
			},
			/** Await an idle editor submission. Built-ins like /name and /reload never reach this queue. */
			readLine: () => interactive.getUserInput(),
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

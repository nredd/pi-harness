/** Stock interactive mode on the suite's AgentSession. The terminal is headless; the runtime is built by the fixture. */
import { mkdirSync } from "node:fs";
import { AgentSessionRuntime, getAgentDir, InteractiveMode, initTheme } from "@earendil-works/pi-coding-agent";
import type { Terminal, TUI } from "@earendil-works/pi-tui";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { createHarness, type HarnessOptions } from "@nredd/pi-test-lib/harness";
import xterm from "@xterm/headless";
import { expect, vi } from "vitest";

/** Input and viewport of one isolated interactive session. */
export type InteractiveHost = Awaited<ReturnType<typeof startInteractive>>;

/** Use init rather than run, which is expected to avoid the CLI update checks (input loop and process exit unverified). */
export async function startInteractive({
	columns,
	rows,
	cwd,
	extensionFactories = [],
	...options
}: Omit<HarnessOptions, "settings"> & { columns: number; rows: number; cwd: string }) {
	mkdirSync(cwd, { recursive: true });
	let tui: TUI | undefined;
	const harness = await createHarness({
		...options,
		cwd,
		settings: {
			theme: "dark",
			quietStartup: true,
			tuiMode: "fullscreen",
			fullscreenWheelScrollLines: 1,
			retry: { enabled: false },
			compaction: { enabled: false },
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
	const { session, settingsManager } = harness;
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
	function drain() {
		return new Promise<void>((resolve) => emulator.write("", resolve));
	}
	async function settle() {
		if (!tui) throw new Error("Interactive session did not bind its UI");
		// Force a frame (positive timers may be frozen by GoalStack, so do not wait for a native one), then fence xterm's write queue.
		tui.requestRender(true);
		await new Promise<void>((resolve) => process.nextTick(() => emulator.write("", resolve)));
	}
	let mode: InteractiveMode | undefined;
	async function dispose() {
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
			terminal,
			input,
			viewport,
			wrappedRows,
			drain,
			settle,
			dispose,
			/** Deliver a raw SGR click. An expected row waits for native repaint instead of forcing a frame. */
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
			/** Built-ins bypass getUserInput. Observe the real reload promise, then check the editor's completion notice. */
			async reload() {
				const started = deferred<Promise<void>>();
				const reload = session.reload.bind(session);
				const observer = vi.spyOn(session, "reload").mockImplementationOnce((options) => {
					const result = reload(options);
					started.resolve(result);
					return result;
				});
				try {
					input("/reload");
					input("\r");
					await started.promise;
					await settle();
					expect(observer).toHaveBeenCalledTimes(1);
					expect(viewport().join("\n")).toContain("Reloaded keybindings");
				} finally {
					observer.mockRestore();
				}
			},
			/** Submit only the scenarios' idle editor lines. Propagate prompt errors instead of printing them. */
			async submit(text: "go" | "/plan start" | "/plan exit") {
				const submitted = interactive.getUserInput();
				input(text);
				input("\r");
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

/** Locate an actual painted row, rejecting absent targets instead of clicking arbitrary coordinates. */
export function rowOf(host: InteractiveHost, pattern: RegExp): number {
	const rows = host.viewport();
	const row = rows.findIndex((text) => pattern.test(text));
	if (row < 0) throw new Error(`Missing row ${pattern}:\n${rows.join("\n")}`);
	return row;
}

/** Raw SGR wheel at zero-based coordinates, one rendered frame per gesture. */
export async function wheel(host: InteractiveHost, column: number, row: number, down: boolean): Promise<void> {
	host.input(`\x1b[<${down ? 65 : 64};${column + 1};${row + 1}M`);
	await host.settle();
}

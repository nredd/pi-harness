/** Stock interactive mode on the suite's AgentSession. Only the terminal device is headless. */
import { mkdirSync } from "node:fs";
import { AgentSessionRuntime, getAgentDir, InteractiveMode, initTheme } from "@earendil-works/pi-coding-agent";
import type { Terminal, TUI } from "@earendil-works/pi-tui";
import { createHarness, type HarnessOptions } from "@nredd/pi-test-lib/harness";
import xterm from "@xterm/headless";

/** Input and viewport of one isolated interactive session. */
export type InteractiveHost = Awaited<ReturnType<typeof startInteractive>>;

/** Use init rather than run: no CLI update checks, infinite input loop or process exit. */
export async function startInteractive({
	columns,
	rows,
	cwd,
	extensionFactories = [],
	...options
}: HarnessOptions & { columns: number; rows: number; cwd: string }) {
	mkdirSync(cwd, { recursive: true });
	let tui: TUI | undefined;
	const harness = await createHarness({
		...options,
		cwd,
		settings: {
			theme: "dark",
			quietStartup: true,
			tuiMode: "fullscreen",
			retry: { enabled: false },
			compaction: { enabled: false },
		},
		extensionFactories: [
			...extensionFactories,
			(pi) => {
				pi.on("session_start", (_, ctx) => {
					// Capture the public repaint handle, including after /reload. No visible rows.
					ctx.ui.setWidget("test-frame", (screen) => {
						tui = screen;
						return { render: () => [], invalidate() {} };
					});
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
	// Return xterm's device-attribute replies so stock color negotiation can finish without a timer.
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
	async function settle() {
		if (!tui) throw new Error("Interactive session did not bind its UI");
		// Positive timers are frozen in GoalStack. Force stock's nextTick frame, then fence xterm's write queue.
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
			settle,
			dispose,
			resize(width: number, height: number) {
				emulator.resize(width, height);
				resized?.();
			},
			async submit(text: string) {
				// Same dispatch as InteractiveMode.run, including extension commands.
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
		await dispose();
		throw error;
	} finally {
		if (offline === undefined) delete process.env.PI_OFFLINE;
		else process.env.PI_OFFLINE = offline;
	}
}

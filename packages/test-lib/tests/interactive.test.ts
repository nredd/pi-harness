import { existsSync } from "node:fs";
import { AgentSessionRuntime, ExtensionRunner } from "@earendil-works/pi-coding-agent";
import { getKeybindings, type TUI } from "@earendil-works/pi-tui";
import xterm from "@xterm/headless";
import chalk from "chalk";
import { expect, test, vi } from "vitest";
import { deferred } from "../src/deferred.ts";
import {
	createTestExtensionsResult,
	createTestResourceLoader,
	fauxAssistantMessage,
	fauxText,
	getAssistantTexts,
	getUserTexts,
} from "../src/harness.ts";
import { chatOf, createInteractiveHarness } from "../src/interactive.ts";
import { sandboxAgentDir } from "../src/sandbox.ts";

test("closing blocks pending editor dispatch, repaint, new input and reload", async () => {
	const host = await createInteractiveHarness({});
	try {
		const { session } = host.harness;
		expect(session.getActiveToolNames()).toEqual([]);
		const pending = host.submit("never dispatched");
		const frame = host.settle();
		const closing = host.dispose();
		expect(host.dispose()).toBe(closing);
		await Promise.all([
			expect(pending).rejects.toThrow("terminal is closing"),
			expect(frame).rejects.toThrow("terminal is closing"),
			expect(host.submit("late")).rejects.toThrow("terminal is closing"),
			expect(session.reload()).rejects.toThrow("Cannot reload"),
			closing,
		]);
		expect(session.messages).toEqual([]);
	} finally {
		await host.dispose();
	}
});

test("closing during a dispatched prompt rejects submission before the idle wait", async () => {
	const host = await createInteractiveHarness({});
	const childrenDone = deferred();
	const idle = vi.spyOn(host.harness.session, "waitForIdle");
	try {
		host.harness.setResponses([
			() => {
				// Start closing inside the provider, but hold teardown so abort cannot race the real prompt.
				void host.dispose(childrenDone.promise);
				return fauxAssistantMessage([fauxText("received")]);
			},
		]);
		await expect(host.submit("already dispatched")).rejects.toThrow("terminal is closing");
		expect(getUserTexts(host.harness)).toEqual(["already dispatched"]);
		expect(getAssistantTexts(host.harness)).toEqual(["received"]);
		expect(idle).not.toHaveBeenCalled();
	} finally {
		idle.mockRestore();
		childrenDone.resolve();
		await host.dispose();
	}
});

test.each(["render", "drain"])("closing during %s rejects the in-flight frame", async (phase) => {
	const host = await createInteractiveHarness({});
	const childrenDone = deferred();
	// Forward both real operations. Hold resource teardown until the interrupted frame has unwound.
	// Stock hands out a proxy that forwards reads but not defineProperty, so spy on the real renderer's prototype.
	const screen = Object.getPrototypeOf(host.tui) as { requestRender(this: TUI, force?: boolean): void };
	const render = screen.requestRender;
	const write = xterm.Terminal.prototype.write;
	let forced = false;
	let drained = false;
	const renderSpy = vi.spyOn(screen, "requestRender").mockImplementation(function (this: TUI, force) {
		render.call(this, force);
		if (force) {
			forced = true;
			if (phase === "render") void host.dispose(childrenDone.promise);
		}
	});
	const writeSpy = vi.spyOn(xterm.Terminal.prototype, "write").mockImplementation(function (
		this: InstanceType<typeof xterm.Terminal>,
		data,
		done,
	) {
		if (data !== "") return write.call(this, data, done);
		write.call(this, data, () => {
			drained = true;
			if (phase === "drain") void host.dispose(childrenDone.promise);
			done?.();
		});
	});
	try {
		await expect(host.settle()).rejects.toThrow("terminal is closing");
		expect(forced).toBe(true);
		expect(drained).toBe(phase === "drain");
	} finally {
		writeSpy.mockRestore();
		renderSpy.mockRestore();
		childrenDone.resolve();
		await host.dispose();
	}
});

test("successful editor turns paint styled cells and survive a resize", async () => {
	const host = await createInteractiveHarness({ columns: 90, rows: 24, allowedToolNames: ["read"] });
	try {
		expect(host.harness.session.getActiveToolNames()).toEqual(["read"]);
		host.harness.setResponses([fauxAssistantMessage([fauxText("visible-reply")])]);
		await host.submit("paint this");
		expect(getUserTexts(host.harness)).toEqual(["paint this"]);
		expect(host.viewport().join("\n")).toContain("visible-reply");
		host.resize(100, 30);
		await host.settle();
		expect([host.terminal.columns, host.terminal.rows]).toEqual([100, 30]);
		const rows = host.viewport();
		expect(rows).toHaveLength(30);
		const reply = rows.findIndex((line) => line.includes("visible-reply"));
		expect(reply).toBeGreaterThanOrEqual(0);
		const cells = host.terminal.getStyledLine(reply);
		expect(cells).toHaveLength(100);
		expect(cells.map((cell) => cell.text).join("")).toContain("visible-reply");
		expect(host.wrappedRows()).toEqual([]);
		expect(() => host.terminal.getStyledLine(10000)).toThrow("Missing xterm cell at row 10000, column 0");
	} finally {
		await host.dispose();
	}
});

test("mouse input reaches the widget and the painted click waits for its new label", async () => {
	// Stock fullscreen mode consumes SGR mouse for its own viewport, so raw listeners only see it in regular mode.
	const host = await createInteractiveHarness({ settings: { tuiMode: "regular" } });
	try {
		const ui = host.harness.session.extensionRunner.getUIContext();
		const seen: string[] = [];
		ui.onTerminalInput((data) => {
			seen.push(data);
			if (data === "\x1b[<0;4;6m") ui.setWidget("mouse", ["release-painted"]);
			return { consume: true };
		});
		await host.click(0, 0);
		host.input("\x1b[<64;1;1M");
		host.input("\x0f");
		await host.click(3, 5, /release-painted/);
		expect(seen).toEqual(
			expect.arrayContaining(["\x1b[<0;1;1M", "\x1b[<0;1;1m", "\x1b[<64;1;1M", "\x0f", "\x1b[<0;4;6M", "\x1b[<0;4;6m"]),
		);
		expect(host.viewport().join("\n")).toContain("release-painted");
	} finally {
		await host.dispose();
	}
});

test("a custom loader keeps its widget when the host captures the screen", async () => {
	const extensionsResult = await createTestExtensionsResult([
		(pi) => {
			pi.on("session_start", (_, ctx) => {
				ctx.ui.setWidget("test-frame", ["caller-owned-widget"]);
			});
		},
	]);
	const cause = new Error("scripted loader failure");
	const resourceLoader = createTestResourceLoader({
		extensionsResult,
		reloadExtensions: async () => {
			throw cause;
		},
	});
	const host = await createInteractiveHarness({ resourceLoader });
	try {
		expect(host.viewport().join("\n")).toContain("caller-owned-widget");
		await expect(host.harness.session.reload()).rejects.toBe(cause);
		await expect(host.settle()).rejects.toMatchObject({ message: "Stock session reload failed", cause });
	} finally {
		await host.dispose();
	}
});

test("raw reload retains the session and opted-in new replaces it inside the sandbox", async () => {
	const starts: string[] = [];
	const host = await createInteractiveHarness({
		allowNewSession: true,
		initialActiveToolNames: [],
		extensionFactories: [
			(pi) => {
				pi.on("session_start", (event) => {
					starts.push(event.reason);
				});
			},
		],
	});
	try {
		const first = host.harness;
		host.input("/reload");
		host.input("\r");
		await host.settle();
		expect(host.harness.session).toBe(first.session);
		expect(starts.at(-1)).toBe("reload");
		host.input("/new");
		host.input("\r");
		await host.settle();
		expect(host.harness.session).not.toBe(first.session);
		expect(host.harness.tempDir).toBe(first.tempDir);
		expect(starts.at(-1)).toBe("new");
		host.harness.setResponses([fauxAssistantMessage([fauxText("fresh-response")])]);
		await host.submit("fresh turn");
		expect(getUserTexts(host.harness)).toEqual(["fresh turn"]);
	} finally {
		await host.dispose();
	}
});

test("new without permission fails before session teardown", async () => {
	const host = await createInteractiveHarness({});
	try {
		const first = host.harness;
		host.input("/new");
		host.input("\r");
		await expect(host.settle()).rejects.toThrow("Unexpected session replacement");
		expect(host.harness).toBe(first);
		expect(existsSync(first.tempDir)).toBe(true);
	} finally {
		await host.dispose();
	}
});

test("failed child drainage still restores globals and releases the owned directory", async () => {
	const offline = process.env.PI_OFFLINE;
	const keys = getKeybindings();
	const level = chalk.level;
	const theme = Symbol.for("@earendil-works/pi-coding-agent:theme");
	const original = Object.getOwnPropertyDescriptor(globalThis, theme);
	const agent = process.env.PI_CODING_AGENT_DIR;
	const host = await createInteractiveHarness({});
	const failure = new Error("child drain failed");
	await expect(host.dispose(Promise.reject(failure))).rejects.toMatchObject({
		message: "Interactive cleanup failed",
		errors: [failure],
	});
	expect(existsSync(host.harness.tempDir)).toBe(false);
	expect(process.env.PI_CODING_AGENT_DIR).toBe(agent);
	expect(process.env.PI_OFFLINE).toBe(offline);
	expect(getKeybindings()).toBe(keys);
	expect(chalk.level).toBe(level);
	expect(Object.getOwnPropertyDescriptor(globalThis, theme)).toEqual(original);
	expect(() => host.input("late")).toThrow("Terminal not listening");
});

test("a forged sandbox fails startup without claiming the next terminal", async () => {
	const agentSandbox = sandboxAgentDir();
	try {
		await expect(createInteractiveHarness({ agentSandbox: { ...agentSandbox } })).rejects.toThrow(
			"unknown or restored sandbox",
		);
		const host = await createInteractiveHarness({ agentSandbox });
		await host.dispose();
	} finally {
		agentSandbox.restore();
	}
});

test("the caller retains its sandbox after terminal disposal", async () => {
	const agentSandbox = sandboxAgentDir();
	try {
		const host = await createInteractiveHarness({ agentSandbox });
		try {
			expect(host.harness.tempDir).toBe(agentSandbox.dir);
			await expect(createInteractiveHarness({})).rejects.toThrow("Dispose the current interactive host");
		} finally {
			await host.dispose();
		}
		expect(existsSync(agentSandbox.dir)).toBe(true);
	} finally {
		agentSandbox.restore();
	}
});

test("the stub terminal honors every stock Terminal method", async () => {
	const host = await createInteractiveHarness({ columns: 40, rows: 6 });
	try {
		// Stock 1.9 only calls setProgress and drainInput; the rest are interface-required cursor and clear primitives.
		const { terminal } = host.tui;
		expect(terminal.kittyProtocolActive).toBe(true);
		const onInput = vi.fn();
		const onResize = vi.fn();
		terminal.start(onInput, onResize);
		terminal.clearScreen();
		terminal.write("AAAA\r\nBBBB");
		terminal.moveBy(-1);
		terminal.clearLine();
		terminal.moveBy(0);
		terminal.moveBy(1);
		terminal.write("\r");
		terminal.clearFromCursor();
		terminal.hideCursor();
		terminal.showCursor();
		terminal.setTitle("title");
		terminal.setProgress(true);
		terminal.setProgress(false);
		terminal.setProgramStatus({ state: "idle" } as never);
		await expect(terminal.drainInput(1, 1)).resolves.toBeUndefined();
		await host.drain();
		expect(host.viewport().slice(0, 2)).toEqual(["", ""]);
		terminal.write("kept");
		await host.drain();
		expect(host.viewport()[1]).toBe("kept");
		terminal.stop();
		expect(() => host.input("late")).toThrow("Terminal not listening");
		expect(onInput).not.toHaveBeenCalled();
		expect(onResize).not.toHaveBeenCalled();
	} finally {
		await host.dispose();
	}
});

test("xterm replies after closing begins never reach the editor", async () => {
	const host = await createInteractiveHarness({});
	const childrenDone = deferred();
	try {
		const received: string[] = [];
		host.harness.session.extensionRunner.getUIContext().onTerminalInput((data) => {
			received.push(data);
			return { consume: true };
		});
		// A device status report makes xterm answer through onData, as a live terminal does.
		host.tui.terminal.write("\x1b[5n");
		await host.drain();
		expect(received).toContain("\x1b[0n");
		received.length = 0;
		void host.dispose(childrenDone.promise);
		host.tui.terminal.write("\x1b[5n");
		await host.drain();
		expect(received).toEqual([]);
	} finally {
		childrenDone.resolve();
		await host.dispose();
	}
});

test("a paint that misses the awaited label does not release a click", async () => {
	const host = await createInteractiveHarness({ settings: { tuiMode: "regular" } });
	try {
		const ui = host.harness.session.extensionRunner.getUIContext();
		ui.onTerminalInput((data) => {
			if (data === "\x1b[<0;1;1m") {
				host.tui.terminal.write("noise");
				ui.setWidget("late", ["late-label"]);
			}
			return { consume: true };
		});
		await host.click(0, 0, /late-label/);
		expect(host.viewport().join("\n")).toContain("late-label");
	} finally {
		await host.dispose();
	}
});

test("submit refuses a busy session and an editor that rewrites the line", async () => {
	const host = await createInteractiveHarness({});
	try {
		const { session } = host.harness;
		const streaming = vi.spyOn(session, "isStreaming", "get").mockReturnValue(true);
		await expect(host.submit("busy")).rejects.toThrow("idle session");
		streaming.mockReturnValue(false);
		const compacting = vi.spyOn(session, "isCompacting", "get").mockReturnValue(true);
		await expect(host.submit("busy")).rejects.toThrow("idle session");
		compacting.mockRestore();
		streaming.mockRestore();
		// Stock trims submissions, so padded text is not what the caller typed.
		await expect(host.submit(" padded ")).rejects.toThrow("Unexpected editor submission 'padded'");
	} finally {
		await host.dispose();
	}
});

test("a stock reload failure after the session reloaded is surfaced, other errors are not", async () => {
	const host = await createInteractiveHarness({});
	try {
		const ui = host.harness.session.extensionRunner.getUIContext();
		ui.notify("unrelated error", "error");
		await host.settle();
		const cause = new Error("themes unreadable");
		const themes = vi.spyOn(host.harness.session.resourceLoader, "getThemes").mockImplementation(() => {
			throw cause;
		});
		host.input("/reload");
		host.input("\r");
		await expect(host.settle()).rejects.toThrow("Reload failed: themes unreadable");
		themes.mockRestore();
	} finally {
		await host.dispose();
	}
});

test("host globals that existed before startup are put back exactly", async () => {
	const theme = Symbol.for("@earendil-works/pi-coding-agent:theme");
	const legacy = Symbol.for("@mariozechner/pi-coding-agent:theme");
	const original = [theme, legacy].map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
	const offline = process.env.PI_OFFLINE;
	const sentinel = { sentinel: true };
	Object.defineProperty(globalThis, theme, { value: sentinel, configurable: true, writable: true });
	process.env.PI_OFFLINE = "sentinel";
	try {
		const host = await createInteractiveHarness({});
		expect(process.env.PI_OFFLINE).toBe("1");
		await host.dispose();
		expect(process.env.PI_OFFLINE).toBe("sentinel");
		expect(Object.getOwnPropertyDescriptor(globalThis, theme)?.value).toBe(sentinel);
	} finally {
		if (offline === undefined) delete process.env.PI_OFFLINE;
		else process.env.PI_OFFLINE = offline;
		[theme, legacy].forEach((key, i) => {
			const descriptor = original[i];
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		});
	}
});

test("a failed new session is reported and its replaced harness is not released twice", async () => {
	let opens = 0;
	const cause = new Error("second harness failed");
	const host = await createInteractiveHarness({
		allowNewSession: true,
		extensionFactories: [
			() => {
				if (++opens > 1) throw cause;
			},
		],
	});
	try {
		host.input("/new");
		host.input("\r");
		await expect(host.settle()).rejects.toMatchObject({ message: "Stock /new failed" });
	} finally {
		await host.dispose();
	}
});

test("startup that cannot bind the screen and cannot clean up reports both failures", async () => {
	const getUIContext = ExtensionRunner.prototype.getUIContext;
	const bind = vi.spyOn(ExtensionRunner.prototype, "getUIContext").mockImplementation(function (this: ExtensionRunner) {
		return { ...getUIContext.call(this), setWidget() {} };
	});
	const failure = new Error("runtime dispose failed");
	const dispose = vi.spyOn(AgentSessionRuntime.prototype, "dispose").mockRejectedValueOnce(failure);
	try {
		await expect(createInteractiveHarness({})).rejects.toMatchObject({
			message: "Interactive startup failed and cleanup also failed",
			errors: [
				expect.objectContaining({ message: "Interactive session did not bind its UI" }),
				expect.objectContaining({ message: "Interactive cleanup failed", errors: [failure] }),
			],
		});
	} finally {
		dispose.mockRestore();
		bind.mockRestore();
	}
	const host = await createInteractiveHarness({});
	await host.dispose();
});

test("viewport rows the emulator cannot supply read as blank", async () => {
	const host = await createInteractiveHarness({ rows: 4 });
	try {
		const buffer = vi
			.spyOn(xterm.Terminal.prototype, "buffer", "get")
			.mockReturnValue({ active: { viewportY: 0, getLine: () => undefined } } as never);
		expect(host.viewport()).toEqual(["", "", "", ""]);
		buffer.mockRestore();
	} finally {
		await host.dispose();
	}
});

test("chatOf finds the container of the transcript rows", async () => {
	const host = await createInteractiveHarness({});
	try {
		expect(() => chatOf(host.tui)).toThrow("No chat container");
		host.harness.setResponses([fauxAssistantMessage("an answer")]);
		await host.submit("a question");
		const painted = chatOf(host.tui).render(80).join("\n");
		expect(painted).toContain("a question");
		// Each kind of link is followed, and a cycle ends.
		const chat = chatOf(host.tui);
		for (const link of ["child", "content", "component", "viewport", "layout"]) {
			const node: Record<string, unknown> = { children: [chat] };
			const root: Record<string, unknown> = { [link]: node };
			node.children = [root, chat];
			expect(chatOf(root)).toBe(chat);
		}
	} finally {
		await host.dispose();
	}
});

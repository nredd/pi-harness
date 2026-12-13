import { existsSync } from "node:fs";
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
import { createInteractiveHarness } from "../src/interactive.ts";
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

/** The viewer around the shared transcript painter: held position, clicks and expansion. */
import { type AgentSessionEventListener, initTheme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../../src/types.ts";
import type { Theme } from "../../src/ui/agent-widget.ts";
import { ConversationViewer } from "../../src/ui/conversation-viewer.ts";
import { perfHost, viewerSession } from "../fixtures/perf-fixtures.ts";

initTheme("dark");

const theme: Theme = { fg: (_color, text) => text, bold: (text) => text };
const lines = (prefix: string, count: number) =>
	Array.from({ length: count }, (_, i) => `${prefix}-${String(i).padStart(3, "0")}`).join("\n");
const shell = (id: number, output: string) => ({
	role: "bashExecution" as const,
	command: `command-${id}`,
	output,
	exitCode: 0,
	cancelled: false,
	truncated: false,
	timestamp: id,
});

/** A `read` call and its result, which Pi's row expands on a click. */
const read = (output: string) => [
	{
		role: "assistant",
		content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "clicked.ts" } }],
		stopReason: "toolUse",
	},
	{ role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: output }] },
];

/** A viewer over `messages`, with the keys and mouse events the host would deliver. */
function setup(messages: any[], tuiMode: "regular" | "fullscreen", rows = 30) {
	const listeners = new Set<AgentSessionEventListener>();
	const session = {
		...viewerSession(messages),
		subscribe: (listener: AgentSessionEventListener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
	const tui = { mode: tuiMode, terminal: { columns: 100, rows }, requestRender: vi.fn() } as unknown as TUI;
	const viewer = new ConversationViewer(
		perfHost,
		tui,
		session,
		{ id: "a", type: "general-purpose", description: "held", status: "running", toolUses: 0 } as AgentRecord,
		undefined,
		theme,
		vi.fn(),
	);
	const render = () => viewer.render(100).map((line) => stripTerminalSequences(line));
	render();
	const mouse = (event: Partial<TuiMouseEvent>) =>
		viewer.handleMouse({ type: "click", button: "left", x: 2, y: 2, modifiers: {}, ...event } as TuiMouseEvent);
	/** The transcript rows of the viewport, frame and scrollbar removed. */
	const body = () =>
		render()
			.slice(tuiMode === "fullscreen" ? 2 : 3)
			.map((line) => line.replace(/^[│ ] ?/, "").replace(/\s*[│┃█]?$/, ""));
	const up = (count: number) => {
		for (let i = 0; i < count; i++) viewer.handleInput("\x1b[A");
		render();
	};
	const send = (type: string, message: any) => {
		for (const listener of listeners) listener({ type, message } as never);
	};
	const emit = (message: any) => {
		messages.push(message);
		send("message_start", message);
		send("message_end", message);
	};
	/**
	 * A reply that starts streaming above what follows, so it can grow there.
	 *
	 * Returns:
	 *     (text: string) => void: Replaces the reply's text.
	 */
	const streaming = () => {
		const reply = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
		send("message_start", reply("first"));
		return (text: string) => send("message_update", reply(text));
	};
	/**
	 * A `bash` call that is still running.
	 *
	 * Returns:
	 *     (count: number) => void: Replaces its output so far with that many lines.
	 */
	const running = () => {
		const call = { toolCallId: "run-1", toolName: "bash", args: { command: "watch" } };
		const notify = (event: object) => {
			for (const listener of listeners) listener({ ...call, ...event } as never);
		};
		notify({ type: "tool_execution_start" });
		return (count: number) =>
			notify({
				type: "tool_execution_update",
				partialResult: { content: [{ type: "text", text: lines("live", count) }] },
			});
	};
	return { viewer, render, mouse, body, up, emit, streaming, running };
}

describe.each(["regular", "fullscreen"] as const)("held position (%s)", (tuiMode) => {
	it("keeps the text being read when rows above it grow and shrink", () => {
		const f = setup([shell(1, lines("out", 40)), { role: "user", content: lines("later", 60) }], tuiMode);
		f.up(20);
		const before = f.body()[0];
		expect(before).toContain("later-");
		f.viewer.handleInput("\x0f");
		expect(f.body()[0]).toBe(before);
		f.viewer.handleInput("\x0f");
		expect(f.body()[0]).toBe(before);
		f.viewer.dispose();
	});

	it("follows text that moved by less than the transcript grew", () => {
		const above = shell(1, lines("out", 40));
		const f = setup([above, { role: "user", content: lines("later", 40) }, shell(3, lines("tail", 40))], tuiMode);
		f.up(40);
		const before = f.body()[0];
		expect(before).toContain("later-");
		// Both shell rows grow, one above the text being read and one below it.
		f.viewer.handleInput("\x0f");
		expect(f.body()[0]).toBe(before);
		f.viewer.handleInput("\x0f");
		expect(f.body()[0]).toBe(before);
		f.viewer.dispose();
	});

	it("stays scrollable when the text being read is gone", () => {
		const f = setup([...read(lines("out", 200)), { role: "user", content: lines("later", 5) }], tuiMode);
		f.viewer.handleInput("\x0f");
		f.render();
		f.up(100);
		expect(f.body()[0]).toContain("out-");
		// A collapsed `read` shows none of its output, so only the range limits the offset.
		f.viewer.handleInput("\x0f");
		f.render();
		f.emit({ role: "user", content: lines("newer", 60), timestamp: 2 });
		const held = f.body()[0];
		f.up(1);
		expect(f.body()[1]).toBe(held);
		f.viewer.dispose();
	});

	it("keeps text that survives below a removed part of the window", () => {
		const second = read(lines("second", 40)).map((message: any) =>
			message.role === "toolResult"
				? { ...message, toolCallId: "call-2" }
				: { ...message, content: [{ ...message.content[0], id: "call-2" }] },
		);
		const intro = { role: "user", content: lines("intro", 30) };
		const kept = { role: "user", content: lines("kept", 40) };
		const f = setup([intro, ...read(lines("first", 40)), kept, ...second], tuiMode);
		f.viewer.handleInput("\x0f");
		f.render();
		// Ten lines of the first output above the kept text.
		while (!f.body()[10]?.includes("kept-000")) f.up(1);
		f.viewer.handleInput("\x0f");
		expect(f.body()[10]).toContain("kept-000");
		f.viewer.dispose();
	});

	it.each([
		["a run of identical lines", ["head-000", ...Array(8).fill("same"), lines("after", 60)].join("\n"), 0],
		["repeated blocks", Array.from({ length: 60 }, () => "alpha\nbravo\ncharlie").join("\n"), 60],
	])("keeps its place in %s when a row above grows", (_name, content, back) => {
		const f = setup([], tuiMode);
		const grow = f.streaming();
		f.emit({ role: "user", content, timestamp: 1 });
		f.render();
		if (back) f.up(back);
		else {
			f.viewer.handleInput("\x1b[H");
			f.render();
			while (!f.body()[0]?.includes("head-000")) {
				f.viewer.handleInput("\x1b[B");
				f.render();
			}
		}
		const count = () =>
			Number(
				f
					.render()
					.join("\n")
					.match(/(\d+) lines/)?.[1],
			);
		const total = count();
		const before = f.body().slice(0, 6);
		// Repeated text looks the same a period away, so check the offset too.
		const offset = (): number => (f.viewer as any).scrollView.scrollTop;
		const top = offset();
		grow("first\n\nsecond");
		// Fullscreen has no line count in its footer.
		if (tuiMode === "regular") expect(count()).toBe(total + 2);
		expect(f.body().slice(0, 6)).toEqual(before);
		expect(offset()).toBe(top + 2);
		f.viewer.dispose();
	});

	it.each([0, 1])("stays put while a rolling preview %i lines above the top moves on", (into) => {
		const f = setup([], tuiMode);
		const output = f.running();
		output(10);
		f.emit({ role: "user", content: lines("below", 60), timestamp: 1 });
		f.render();
		f.viewer.handleInput("\x1b[H");
		f.render();
		while (!f.body()[0]?.includes("live-005")) {
			f.viewer.handleInput("\x1b[B");
			f.render();
		}
		for (let i = 0; i < into; i++) f.viewer.handleInput("\x1b[B");
		f.render();
		const offset = (): number => (f.viewer as any).scrollView.scrollTop;
		const top = offset();
		const below = f.body().findIndex((line) => line.includes("below-000"));
		for (const count of [11, 12, 13]) {
			output(count);
			f.render();
		}
		expect(offset()).toBe(top);
		expect(f.body()[below]).toContain("below-000");
		f.viewer.dispose();
	});

	it("keeps the top line when a row further down the viewport grows", () => {
		const f = setup([{ role: "user", content: lines("above", 60) }], tuiMode);
		const grow = f.streaming();
		f.emit({ role: "user", content: lines("below", 60), timestamp: 1 });
		f.render();
		while (!f.body()[3]?.includes("first")) f.up(1);
		const before = f.body()[0];
		grow(`first\n\n${lines("more", 3).replaceAll("\n", "\n\n")}`);
		expect(f.body()[0]).toBe(before);
		expect(f.body().join("\n")).toContain("more-002");
		f.viewer.dispose();
	});

	it("follows most of the window when a row inside it grows too", () => {
		const middle = { role: "user", content: lines("middle", 16) };
		const tail = { role: "user", content: lines("tail", 40) };
		const f = setup([shell(1, lines("out", 40)), middle, shell(2, lines("in", 40)), tail], tuiMode);
		while (!f.body()[0]?.includes("middle-000")) f.up(1);
		f.viewer.handleInput("\x0f");
		expect(f.body()[0]).toContain("middle-000");
		f.viewer.dispose();
	});

	it("leaves the offset alone over a window with no text to find", () => {
		// Markdown keeps blank lines only inside a fence.
		const f = setup([{ role: "user", content: `\`\`\`\n${"\n".repeat(60)}end\n\`\`\`` }], tuiMode);
		f.viewer.handleInput("\x1b[H");
		for (let i = 0; i < 4; i++) f.viewer.handleInput("\x1b[B");
		f.render();
		const offset = (): number => (f.viewer as any).scrollView.scrollTop;
		const top = offset();
		expect(f.body().slice(0, 6).join("").trim()).toBe("");
		f.viewer.invalidate();
		f.render();
		expect(offset()).toBe(top);
		f.viewer.dispose();
	});

	it("holds the text being read while output arrives, and follows again at the end", () => {
		const f = setup([{ role: "user", content: lines("old", 60) }], tuiMode);
		f.up(10);
		const before = f.body()[0];
		f.emit({ role: "user", content: "newer words", timestamp: 2 });
		expect(f.body()[0]).toBe(before);
		f.viewer.handleInput("\x1b[F");
		expect(f.body().join("\n")).toContain("newer words");
		f.viewer.dispose();
	});

	it("keeps following the end when its own rows expand", () => {
		const f = setup([shell(1, lines("out", 60)), { role: "user", content: "last words" }], tuiMode);
		f.viewer.handleInput("\x0f");
		expect(f.body().join("\n")).toContain("last words");
		f.emit({ role: "user", content: "newer words", timestamp: 2 });
		expect(f.body().join("\n")).toContain("newer words");
		f.viewer.dispose();
	});
});

describe("clicks", () => {
	const messages = () => [...read(lines("out", 40)), { role: "user", content: lines("later", 40) }];

	it("expands the clicked row in place, even while scrolled away", () => {
		const f = setup(messages(), "fullscreen", 40);
		f.up(100);
		const top = f.render();
		const row = top.findIndex((line) => line.includes("clicked.ts"));
		expect(row, top.join("\n")).toBeGreaterThan(0);
		expect(top.join("\n")).not.toContain("out-000");
		expect(f.mouse({ y: row })).toEqual({ handled: true, render: true });
		const expanded = f.render();
		expect(expanded.findIndex((line) => line.includes("clicked.ts"))).toBe(row);
		expect(expanded.join("\n")).toContain("out-000");
		f.viewer.dispose();
	});

	// Events without a `y` aim at the expandable row, so only the guard under test stops them.
	it.each([
		["the header", { y: 0 }],
		["the footer", { y: 39 }],
		["the left margin", { x: 0 }],
		["a row with nothing to expand", { y: 20 }],
		["another button", { button: "right" as const }],
		["the scrollbar", { x: 99 }],
	])("changes nothing on %s", (_where, event: Partial<TuiMouseEvent>) => {
		const f = setup(messages(), "fullscreen", 40);
		f.up(100);
		const before = f.render();
		const clickable = before.findIndex((line) => line.includes("clicked.ts"));
		expect(clickable).toBeGreaterThan(0);
		expect(f.mouse({ y: clickable, ...event })).toMatchObject({ handled: true });
		expect(f.render()).toEqual(before);
		f.viewer.dispose();
	});
});

it("repaints the transcript after a theme change and paints nothing of it once closed", () => {
	const f = setup([{ role: "user", content: "hello" }], "regular");
	f.viewer.invalidate();
	expect(f.body().join("\n")).toContain("hello");
	f.viewer.dispose();
	expect(f.body().join("\n")).not.toContain("hello");
});

/** The viewer around the shared transcript painter: scroll offset, clicks and expansion. */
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
	const emit = (message: any) => {
		messages.push(message);
		for (const listener of listeners) listener({ type: "message_start", message } as never);
		for (const listener of listeners) listener({ type: "message_end", message } as never);
	};
	const offset = (): number => (viewer as any).scrollView.scrollTop;
	return { viewer, render, mouse, body, up, emit, offset };
}

describe.each(["regular", "fullscreen"] as const)("scroll offset (%s)", (tuiMode) => {
	it("stays put while output arrives below, and follows again at the end", () => {
		const f = setup([{ role: "user", content: lines("old", 60) }], tuiMode);
		f.up(10);
		const top = f.offset();
		const before = f.body()[0];
		f.emit({ role: "user", content: "newer words", timestamp: 2 });
		expect(f.body()[0]).toBe(before);
		expect(f.offset()).toBe(top);
		f.viewer.handleInput("\x1b[F");
		expect(f.body().join("\n")).toContain("newer words");
		f.emit({ role: "user", content: "newest words", timestamp: 3 });
		expect(f.body().join("\n")).toContain("newest words");
		f.viewer.dispose();
	});

	it("stays scrollable when the transcript shrinks under it", () => {
		const f = setup([...read(lines("out", 200)), { role: "user", content: lines("later", 5) }], tuiMode);
		f.viewer.handleInput("\x0f");
		f.render();
		f.up(100);
		const expanded = f.offset();
		// A collapsed `read` shows none of its output, so the offset is clamped to what is left.
		f.viewer.handleInput("\x0f");
		f.render();
		const end = f.offset();
		expect(end).toBeLessThan(expanded);
		// Clamped to the end is at the end, so new output is followed again.
		f.emit({ role: "user", content: lines("newer", 60), timestamp: 2 });
		expect(f.body().join("\n")).toContain("newer-059");
		const followed = f.offset();
		expect(followed).toBeGreaterThan(end);
		f.up(1);
		expect(f.offset()).toBe(followed - 1);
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

	it("expands the clicked row downward from where it is, even while scrolled away", () => {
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

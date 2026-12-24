/** Injected time, and visible navigation outcomes of the embedded viewer. */

import { type AgentSession, type AgentSessionEventListener, initTheme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type TUI } from "@earendil-works/pi-tui";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { describe, expect, it, vi } from "vitest";
import type { AgentRecord } from "../../src/types.ts";
import { ConversationViewer } from "../../src/ui/conversation-viewer.ts";
import { perfHost, viewerSession } from "../fixtures/perf-fixtures.ts";

initTheme("dark");

function fixture(messages: unknown[], fullscreen = false) {
	const clock = new FakeClock();
	const requestRender = vi.fn();
	const tui = { mode: fullscreen ? "fullscreen" : "regular", terminal: { rows: 100, columns: 100 }, requestRender };
	const unsubscribe = vi.fn();
	let listener: AgentSessionEventListener = () => {};
	const session = {
		...viewerSession(messages),
		subscribe: (value: AgentSessionEventListener) => {
			listener = value;
			return unsubscribe;
		},
	} as unknown as AgentSession;
	const record = {
		id: "observed",
		type: "Explore",
		description: "embedded",
		status: "running",
		startedAt: clock.now(),
		toolUses: 0,
	} as AgentRecord;
	const viewer = new ConversationViewer(
		perfHost,
		tui as unknown as TUI,
		session,
		record,
		undefined,
		{
			fg: (color, text) => `<${color}>${text}</${color}>`,
			bold: (text) => `<bold>${text}</bold>`,
		},
		vi.fn(),
		undefined,
		undefined,
		undefined,
		false,
		"hidden",
		undefined,
		clock,
	);
	return {
		clock,
		requestRender,
		tui,
		record,
		viewer,
		unsubscribe,
		emit: (event: Parameters<AgentSessionEventListener>[0]) => listener(event),
		render: () => viewer.render(240).join("\n"),
	};
}

describe("embedded conversation outcomes", () => {
	it("ticks only until the observed run settles and ignores stale events after disposal", () => {
		const f = fixture([]);
		expect(f.clock.pending).toBe(1);
		expect(f.render()).toContain("0.0s (running)");
		f.clock.advance(1000);
		expect(f.requestRender).toHaveBeenCalledTimes(1);
		expect(f.render()).toContain("1.0s (running)");
		f.record.status = "completed";
		f.record.completedAt = f.clock.now();
		f.clock.advance(1000);
		expect(f.clock.pending).toBe(0);
		expect(f.requestRender).toHaveBeenCalledTimes(2);
		expect(f.render()).toContain("1.0s");
		f.viewer.dispose();
		expect(f.unsubscribe).toHaveBeenCalledTimes(2); // the viewer and its painter
		f.viewer.dispose();
		expect(f.unsubscribe).toHaveBeenCalledTimes(2); // the viewer and its painter
		// Deliberately retain the subscribed callback, modeling delivery already in flight.
		// Unsubscription must not be what prevents this stale callback repainting the UI.
		f.emit({ type: "agent_end", messages: [], willRetry: false });
		expect(f.requestRender).toHaveBeenCalledTimes(2);
		f.clock.advance(10000);
		expect(f.clock.pending).toBe(0);
		expect(f.requestRender).toHaveBeenCalledTimes(2);
	});

	it("stops repainting once closed, even before the host disposes it", () => {
		const f = fixture([]);
		try {
			f.viewer.handleInput("q");
			f.clock.advance(1000);
			expect(f.requestRender).not.toHaveBeenCalled();
		} finally {
			f.viewer.dispose();
		}
	});

	it("moves down and pages from the first line using the fullscreen viewport height", () => {
		const f = fixture(
			[
				{
					role: "user",
					content: Array.from({ length: 200 }, (_, i) => `row-${i.toString().padStart(3, "0")}`).join("\n"),
				},
			],
			true,
		);
		f.tui.terminal.rows = 20;
		const first = () => stripTerminalSequences(f.render()).match(/row-\d+/)?.[0];
		try {
			f.viewer.render(100);
			f.viewer.handleInput("\x1b[H");
			expect(first()).toBe("row-000");
			f.viewer.handleInput("j");
			expect(first()).toBe("row-000"); // scrolls past the user row's top padding, not row zero
			f.viewer.handleInput("j");
			expect(first()).toBe("row-001");
			f.viewer.handleInput("\x1b[6~");
			expect(first()).toBe("row-017"); // 20 rows minus four rows of chrome
			f.viewer.handleInput("\x1b[5~");
			expect(first()).toBe("row-001");
		} finally {
			f.viewer.dispose();
		}
	});

	it("pages regular overlays by their capped viewport height and preserves pixels after invalidation", () => {
		const f = fixture([
			{
				role: "user",
				content: Array.from({ length: 200 }, (_, i) => `row-${i.toString().padStart(3, "0")}`).join("\n"),
			},
		]);
		f.tui.terminal.rows = 40;
		const first = () => stripTerminalSequences(f.render()).match(/row-\d+/)?.[0];
		try {
			f.render();
			f.viewer.handleInput("\x1b[H");
			expect(first()).toBe("row-000");
			f.viewer.handleInput("\x1b[6~");
			expect(first()).toBe("row-021"); // floor(40 * .7) minus six chrome rows
			f.viewer.handleInput("\x1b[5~");
			expect(first()).toBe("row-000");
			const before = f.render();
			f.viewer.invalidate();
			expect(f.render()).toBe(before);
		} finally {
			f.viewer.dispose();
		}
	});

	it("marks a failed run with a cross, any other settled run with a hollow dot, and counts one tool singly", () => {
		const f = fixture([]);
		const header = () => f.viewer.render(240)[1];
		try {
			f.record.toolUses = 1;
			f.record.status = "error";
			expect(header()).toContain("<error>✗</error>");
			expect(header()).toContain("1 tool ·");
			f.record.status = "stopped";
			expect(header()).toContain("<dim>○</dim>");
		} finally {
			f.viewer.dispose();
		}
	});
});

import { describe, expect, it, vi } from "vitest";
import type { Clock, TimerHandle } from "../../src/clock.ts";
import type { ExternalTaskControls, ExternalTaskSnapshot, StepItem } from "../../src/events.ts";
import {
	externalTaskStyle,
	StepsChecklistViewer,
	stepStatusStyle,
	TaskOutputViewer,
	type TaskViewerTui,
} from "../../src/ui/task-viewer.ts";

const theme = {
	fg: (_color: string, text: string) => text,
	bold: (text: string) => text,
};

function makeTui(rows = 24): TaskViewerTui & { renders: number } {
	const tui = {
		renders: 0,
		terminal: { rows },
		requestRender() {
			tui.renders++;
		},
	};
	return tui;
}

class FakeClock implements Clock {
	t = 1_000;
	intervals: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
	now(): number {
		return this.t;
	}
	setTimeout(fn: () => void, _ms: number): TimerHandle {
		fn();
		return { cancel() {} };
	}
	setInterval(fn: () => void, ms: number): TimerHandle {
		const entry = { fn, ms, cancelled: false };
		this.intervals.push(entry);
		return {
			cancel() {
				entry.cancelled = true;
			},
		};
	}
	tickIntervals(): void {
		for (const entry of [...this.intervals]) {
			if (!entry.cancelled) entry.fn();
		}
	}
}

describe("stepStatusStyle & externalTaskStyle", () => {
	it("maps every step status to its glyph and color", () => {
		expect(stepStatusStyle("done")).toEqual({ glyph: "✓", color: "success" });
		expect(stepStatusStyle("in_progress")).toEqual({ glyph: "●", color: "accent" });
		expect(stepStatusStyle("pending")).toEqual({ glyph: "○", color: "dim" });
		expect(stepStatusStyle("skipped")).toEqual({ glyph: "⊘", color: "muted" });
		expect(stepStatusStyle("failed")).toEqual({ glyph: "✗", color: "error" });
	});

	it("maps every external task status to its glyph, label, and color", () => {
		expect(externalTaskStyle("running")).toEqual({ glyph: "▶", label: "running", color: "accent" });
		expect(externalTaskStyle("matched")).toEqual({ glyph: "✓", label: "matched", color: "success" });
		expect(externalTaskStyle("completed")).toEqual({ glyph: "✓", label: "done", color: "success" });
		expect(externalTaskStyle("failed")).toEqual({ glyph: "✗", label: "failed", color: "error" });
		expect(externalTaskStyle("stopped")).toEqual({ glyph: "■", label: "stopped", color: "dim" });
	});
});

describe("StepsChecklistViewer", () => {
	it("renders an empty checklist and dismisses on Esc or q", () => {
		const tui = makeTui();
		const done = vi.fn();
		const viewer = new StepsChecklistViewer(tui, () => [], theme, done);
		viewer.invalidate();

		const output = viewer.render(60).join("\n");
		expect(output).toContain("Steps checklist (0/0)");
		expect(output).toContain("No steps.");
		expect(output).not.toContain("↑↓ scroll");
		expect(output).toContain("esc/q close");

		// Key release is ignored.
		viewer.handleInput("\x1b[27;1:3u");
		expect(done).not.toHaveBeenCalled();

		// Unrelated key is ignored.
		viewer.handleInput("x");
		expect(tui.renders).toBe(0);

		viewer.handleInput("q");
		expect(done).toHaveBeenCalledTimes(1);

		const viewer2 = new StepsChecklistViewer(tui, () => [], theme, done);
		viewer2.handleInput("\x1b");
		expect(done).toHaveBeenCalledTimes(2);
	});

	it("renders all step statuses and scrolls with arrows and page keys", () => {
		const steps: StepItem[] = [
			{ title: "Step 1", status: "done" },
			{ title: "Step 2", status: "in_progress" },
			{ title: "Step 3", status: "pending" },
			{ title: "Step 4", status: "skipped" },
			{ title: "Step 5", status: "failed" },
			{ title: "Step 6", status: "pending" },
			{ title: "Step 7", status: "pending" },
		];
		// Small terminal rows so viewportHeight clamps to 3 lines.
		const tui = makeTui(12);
		const done = vi.fn();
		const viewer = new StepsChecklistViewer(tui, () => steps, theme, done);

		const first = viewer.render(60).join("\n");
		expect(first).toContain("Steps checklist (1/7)");
		expect(first).toContain("✓ Step 1");
		expect(first).toContain("● Step 2");
		expect(first).toContain("○ Step 3");
		expect(first).toContain("(1-3/7)");
		expect(first).toContain("↑↓ scroll");

		viewer.handleInput("\x1b[B"); // down
		expect(viewer.render(60).join("\n")).toContain("⊘ Step 4");

		viewer.handleInput("\x1b[A"); // up
		expect(viewer.render(60).join("\n")).toContain("✓ Step 1");

		viewer.handleInput("\x1b[6~"); // pageDown
		expect(viewer.render(60).join("\n")).toContain("✗ Step 5");

		viewer.handleInput("\x1b[5~"); // pageUp
		expect(viewer.render(60).join("\n")).toContain("✓ Step 1");
	});
});

describe("TaskOutputViewer", () => {
	function makeTask(overrides: Partial<ExternalTaskSnapshot> = {}): ExternalTaskSnapshot {
		return {
			id: "cmd-1",
			kind: "command",
			title: "npm test",
			status: "running",
			hasPty: true,
			startedAt: 1_000,
			summary: "running tests",
			stats: "pid 42",
			...overrides,
		};
	}

	it("renders live output, polls until settled, scrolls, and closes cleanly", () => {
		const clock = new FakeClock();
		const tui = makeTui(12);
		const done = vi.fn();
		const notify = vi.fn();
		let task: ExternalTaskSnapshot | undefined = makeTask();
		let lines = ["line 1", "line 2", "line 3", "line 4", "line 5"];
		const controls: ExternalTaskControls = {
			readOutput: () => ({ lines, status: task?.status ?? "stopped", summary: task?.summary ?? "" }),
			sendInput: vi.fn(),
			stop: vi.fn(),
		};

		const viewer = new TaskOutputViewer(
			tui,
			() => task,
			() => controls,
			theme,
			done,
			notify,
			clock,
		);
		viewer.invalidate();

		const initial = viewer.render(80).join("\n");
		expect(initial).toContain("[command] npm test");
		expect(initial).toContain("▶ running");
		expect(initial).toContain("pid 42");
		expect(initial).toContain("line 5");
		expect(initial).toContain("i send input");
		expect(initial).toContain("k stop");

		// Scrolling up disables followTail; scrolling down to bottom re-enables it.
		viewer.handleInput("\x1b[A"); // up
		expect(viewer.render(80).join("\n")).toContain("line 2");
		viewer.handleInput("\x1b[B"); // down
		expect(viewer.render(80).join("\n")).toContain("line 5");
		viewer.handleInput("\x1b[5~"); // pageUp
		expect(viewer.render(80).join("\n")).toContain("line 1");
		viewer.handleInput("\x1b[6~"); // pageDown
		expect(viewer.render(80).join("\n")).toContain("line 5");

		// Unrelated key and key release do nothing.
		const rendersBefore = tui.renders;
		viewer.handleInput("x");
		viewer.handleInput("\x1b[27;1:3u");
		expect(tui.renders).toBe(rendersBefore);

		// Poll tick renders while running and stops polling once completed.
		clock.tickIntervals();
		expect(clock.intervals[0]?.cancelled).toBe(false);
		task = makeTask({ status: "completed", stats: undefined });
		lines = [];
		clock.tickIntervals();
		expect(clock.intervals[0]?.cancelled).toBe(true);
		const settled = viewer.render(80).join("\n");
		expect(settled).toContain("running tests");
		expect(settled).not.toContain("k stop");

		// Close with q.
		viewer.handleInput("q");
		expect(done).toHaveBeenCalledTimes(1);
	});

	it("handles stop (k) success, stop failure, and settled/missing controls", async () => {
		const clock = new FakeClock();
		const tui = makeTui();
		const done = vi.fn();
		const notify = vi.fn();
		let task: ExternalTaskSnapshot | undefined = makeTask();
		let stopFn: () => Promise<void> | void = () => undefined;
		let controls: ExternalTaskControls | undefined = {
			readOutput: () => ({ lines: [], status: task?.status ?? "stopped", summary: "" }),
			stop: () => stopFn(),
		};

		const viewer = new TaskOutputViewer(
			tui,
			() => task,
			() => controls,
			theme,
			done,
			notify,
			clock,
		);

		// Empty summary fallback when lines are empty.
		expect(viewer.render(80).join("\n")).toContain("No output yet.");

		// Stop succeeds.
		viewer.handleInput("k");
		await Promise.resolve();
		expect(notify).toHaveBeenCalledWith('Stopped "npm test".', "info");

		// Stop fails.
		stopFn = () => Promise.reject(new Error("boom"));
		viewer.handleInput("k");
		await Promise.resolve();
		await Promise.resolve();
		expect(notify).toHaveBeenCalledWith('Failed to stop "npm test": boom', "error");

		// When task is missing while controls report running, stop falls back to "task" title.
		task = undefined;
		stopFn = () => undefined;
		controls = {
			readOutput: () => ({ lines: [], status: "running", summary: "" }),
			stop: () => stopFn(),
		};
		viewer.handleInput("k");
		await Promise.resolve();
		expect(notify).toHaveBeenCalledWith('Stopped "task".', "info");

		controls = undefined;
		const fallback = viewer.render(80).join("\n");
		expect(fallback).toContain("[task] Task");
		expect(fallback).toContain("No output available.");

		// k does nothing when no controls.
		viewer.handleInput("k");
		// Esc closes.
		viewer.handleInput("\x1b");
		expect(done).toHaveBeenCalledTimes(1);
	});

	it("handles PTY input mode (i), cancel (Esc), empty Enter, send success and send failure", async () => {
		const clock = new FakeClock();
		const tui = makeTui();
		const done = vi.fn();
		const notify = vi.fn();
		let task = makeTask({ hasPty: false });
		let sendImpl: (data: string) => Promise<void> | void = vi.fn();
		const controls: ExternalTaskControls = {
			readOutput: () => ({ lines: ["prompt>"], status: task.status, summary: "ready" }),
			sendInput: (data) => sendImpl(data),
			stop: vi.fn(),
		};

		const viewer = new TaskOutputViewer(
			tui,
			() => task,
			() => controls,
			theme,
			done,
			notify,
			clock,
		);

		// i is ignored when hasPty is false.
		viewer.handleInput("i");
		expect(viewer.render(80).join("\n")).not.toContain("stdin>");

		// Enable PTY and enter input mode.
		task = makeTask({ hasPty: true });
		viewer.handleInput("i");
		expect(viewer.render(80).join("\n")).toContain("stdin>");
		expect(viewer.render(80).join("\n")).toContain("enter send · esc cancel");

		// Escape cancels input mode without closing viewer.
		viewer.handleInput("\x1b");
		expect(done).not.toHaveBeenCalled();
		expect(viewer.render(80).join("\n")).not.toContain("stdin>");

		// Empty Enter exits input mode without sending.
		viewer.handleInput("i");
		viewer.handleInput("\r");
		expect(sendImpl).not.toHaveBeenCalled();

		// Type text and press Enter -> sends text + newline.
		viewer.handleInput("i");
		viewer.handleInput("y");
		viewer.handleInput("\r");
		await Promise.resolve();
		expect(sendImpl).toHaveBeenCalledWith("y\n");

		// Rejected sendInput notifies error.
		sendImpl = () => Promise.reject(new Error("pipe closed"));
		viewer.handleInput("i");
		viewer.handleInput("n");
		viewer.handleInput("\r");
		await Promise.resolve();
		await Promise.resolve();
		expect(notify).toHaveBeenCalledWith("Failed to send input: pipe closed", "error");

		viewer.dispose();
	});

	it("handles default terminal rows and fallback when tui.terminal is omitted", () => {
		const tui: TaskViewerTui = { requestRender: vi.fn() };
		const viewer = new StepsChecklistViewer(tui, () => [{ title: "Only", status: "done" }], theme, vi.fn());
		expect(viewer.render(40).join("\n")).toContain("✓ Only");

		const taskViewer = new TaskOutputViewer(
			tui,
			() => makeTask({ status: "stopped", summary: "done" }),
			() => undefined,
			theme,
			vi.fn(),
			vi.fn(),
		);
		expect(taskViewer.render(40).join("\n")).toContain("■ stopped");
		taskViewer.dispose();
	});

	it("keeps polling and accepts PTY input (i) and stop (k) for matched external tasks", async () => {
		const clock = new FakeClock();
		const tui = makeTui();
		const done = vi.fn();
		const notify = vi.fn();
		const sendInput = vi.fn();
		const stop = vi.fn();
		let task = makeTask({ kind: "monitor", title: "watch deploy", status: "matched", hasPty: true });
		let lines = ["ready"];
		const controls: ExternalTaskControls = {
			readOutput: () => ({ lines, status: task.status, summary: "pattern matched" }),
			sendInput,
			stop,
		};

		const viewer = new TaskOutputViewer(
			tui,
			() => task,
			() => controls,
			theme,
			done,
			notify,
			clock,
		);

		const rendered = viewer.render(80).join("\n");
		expect(rendered).toContain("✓ matched");
		expect(rendered).toContain("i send input");
		expect(rendered).toContain("k stop");

		// Polling continues while status is "matched".
		lines = ["ready", "more output"];
		clock.tickIntervals();
		expect(clock.intervals[0]?.cancelled).toBe(false);
		expect(viewer.render(80).join("\n")).toContain("more output");

		// PTY input works while matched.
		viewer.handleInput("i");
		expect(viewer.render(80).join("\n")).toContain("stdin>");
		viewer.handleInput("c");
		viewer.handleInput("\r");
		await Promise.resolve();
		expect(sendInput).toHaveBeenCalledWith("c\n");

		// Stop (k) works while matched.
		viewer.handleInput("k");
		await Promise.resolve();
		expect(stop).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith('Stopped "watch deploy".', "info");

		// Once settled to stopped, polling stops.
		task = makeTask({ kind: "monitor", title: "watch deploy", status: "stopped", hasPty: true });
		clock.tickIntervals();
		expect(clock.intervals[0]?.cancelled).toBe(true);
		viewer.dispose();
	});
});

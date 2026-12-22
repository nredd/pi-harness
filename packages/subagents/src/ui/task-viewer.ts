/**
 * task-viewer.ts — Overlays for inspecting steps checklists and external tasks from the Fleet Deck.
 */

import {
	type Component,
	Input,
	isKeyRelease,
	Key,
	matchesKey,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { type Clock, realClock, type TimerHandle } from "../clock.ts";
import { errorMessage } from "../error-message.ts";
import {
	type ExternalTaskControls,
	type ExternalTaskSnapshot,
	type ExternalTaskStatus,
	isLiveExternalTaskStatus,
	type StepItem,
	type StepStatus,
} from "../events.ts";
import type { Theme } from "./agent-widget.ts";
import { VIEWPORT_HEIGHT_PCT } from "./conversation-viewer.ts";
import { createViewerKeys, type ViewerKeybindings } from "./viewer-keys.ts";

/** Base chrome lines: top border + header + header sep + footer sep + footer + bottom border. */
const CHROME_LINES = 6;
/** Minimum body lines in the overlay viewport. */
const MIN_VIEWPORT = 3;
/** Live tail poll cadence while an external task is running. */
const LIVE_POLL_MS = 250;
/** Maximum output lines requested from `controls.readOutput()`. */
const MAX_OUTPUT_LINES = 200;

/** Visual presentation of a step status: glyph + theme color token. */
export interface StepGlyphStyle {
	glyph: string;
	color: string;
}

/** Map a step status to its checklist glyph and theme color token. */
export function stepStatusStyle(status: StepStatus): StepGlyphStyle {
	switch (status) {
		case "done":
			return { glyph: "✓", color: "success" };
		case "in_progress":
			return { glyph: "●", color: "accent" };
		case "pending":
			return { glyph: "○", color: "dim" };
		case "skipped":
			return { glyph: "⊘", color: "muted" };
		case "failed":
			return { glyph: "✗", color: "error" };
	}
}

/** Visual presentation of an external task status. */
export interface ExternalTaskStateStyle {
	glyph: string;
	label: string;
	color: string;
}

/** Map an external task status to its glyph, label, and theme color token. */
export function externalTaskStyle(status: ExternalTaskStatus): ExternalTaskStateStyle {
	switch (status) {
		case "running":
			return { glyph: "▶", label: "running", color: "accent" };
		case "matched":
			return { glyph: "✓", label: "matched", color: "success" };
		case "completed":
			return { glyph: "✓", label: "done", color: "success" };
		case "failed":
			return { glyph: "✗", label: "failed", color: "error" };
		case "stopped":
			return { glyph: "■", label: "stopped", color: "dim" };
	}
}

/** Minimal TUI surface required by task-viewer overlays. */
export type TaskViewerTui = Pick<TUI, "requestRender"> & { terminal?: { rows?: number } };

/** Compute a clamped viewport height for an overlay given terminal rows. */
function viewportHeight(tui: TaskViewerTui, extraChrome = 0): number {
	const rows = tui.terminal?.rows ?? 24;
	const maxOverlay = Math.max(
		CHROME_LINES + MIN_VIEWPORT + extraChrome,
		Math.floor((rows * VIEWPORT_HEIGHT_PCT) / 100),
	);
	return Math.max(MIN_VIEWPORT, maxOverlay - CHROME_LINES - extraChrome);
}

/** Frame a body inside a single-line rounded/box border matching ConversationViewer. */
function renderFramedOverlay(
	width: number,
	theme: Theme,
	header: string,
	body: readonly string[],
	footer: string,
	inputLine?: string,
): string[] {
	const innerWidth = Math.max(1, width - 4);
	const border = (s: string) => theme.fg("dim", s);
	const horiz = "─".repeat(Math.max(1, width - 2));
	const frameLine = (content: string): string => {
		const clipped = truncateToWidth(content, innerWidth);
		const pad = " ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)));
		return `${border("│")} ${clipped}${pad} ${border("│")}`;
	};
	const lines: string[] = [border(`┌${horiz}┐`), frameLine(header), border(`├${horiz}┤`), ...body.map(frameLine)];
	if (inputLine !== undefined) {
		lines.push(border(`├${horiz}┤`));
		lines.push(frameLine(inputLine));
	}
	lines.push(border(`├${horiz}┤`));
	lines.push(frameLine(footer));
	lines.push(border(`└${horiz}┘`));
	return lines;
}

/**
 * Read-only, scrollable overlay displaying the active session's steps checklist.
 */
export class StepsChecklistViewer implements Component {
	private scrollOffset = 0;
	private readonly keys: ReturnType<typeof createViewerKeys>;
	private readonly tui: TaskViewerTui;
	private readonly getSteps: () => readonly StepItem[];
	private readonly theme: Theme;
	private readonly done: (result: undefined) => void;

	constructor(
		tui: TaskViewerTui,
		getSteps: () => readonly StepItem[],
		theme: Theme,
		done: (result: undefined) => void,
		keybindings?: ViewerKeybindings,
	) {
		this.tui = tui;
		this.getSteps = getSteps;
		this.theme = theme;
		this.done = done;
		this.keys = createViewerKeys(keybindings);
	}

	/** Handle keyboard navigation and dismissal (`Esc` / `q`). */
	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (matchesKey(data, "escape") || matchesKey(data, "q")) {
			this.done(undefined);
			return;
		}
		const vp = viewportHeight(this.tui);
		const maxScroll = Math.max(0, this.getSteps().length - vp);
		if (this.keys.scrollUp(data)) {
			this.scrollOffset = Math.max(0, this.scrollOffset - 1);
		} else if (this.keys.scrollDown(data)) {
			this.scrollOffset = Math.min(maxScroll, this.scrollOffset + 1);
		} else if (this.keys.pageUp(data)) {
			this.scrollOffset = Math.max(0, this.scrollOffset - vp);
		} else if (this.keys.pageDown(data)) {
			this.scrollOffset = Math.min(maxScroll, this.scrollOffset + vp);
		} else {
			return;
		}
		this.tui.requestRender();
	}

	/** Render the bordered checklist overlay. */
	render(width: number): string[] {
		const steps = this.getSteps();
		const doneCount = steps.filter((s) => s.status === "done").length;
		const header = `${this.theme.bold("Steps checklist")} ${this.theme.fg("muted", `(${doneCount}/${steps.length})`)}`;
		const vp = viewportHeight(this.tui);
		const maxScroll = Math.max(0, steps.length - vp);
		this.scrollOffset = Math.min(this.scrollOffset, maxScroll);

		const renderedRows =
			steps.length === 0
				? [this.theme.fg("dim", "No steps.")]
				: steps.slice(this.scrollOffset, this.scrollOffset + vp).map((step) => {
						const style = stepStatusStyle(step.status);
						const glyph = this.theme.fg(style.color, style.glyph);
						const title = step.status === "in_progress" ? this.theme.bold(step.title) : step.title;
						return `${glyph} ${title}`;
					});

		const scrollHint =
			maxScroll > 0
				? ` (${this.scrollOffset + 1}-${Math.min(steps.length, this.scrollOffset + vp)}/${steps.length})`
				: "";
		const footer = this.theme.fg("dim", `${maxScroll > 0 ? "↑↓ scroll · " : ""}esc/q close${scrollHint}`);
		return renderFramedOverlay(width, this.theme, header, renderedRows, footer);
	}

	/** No cached state to clear. */
	invalidate(): void {}
}

/**
 * Live-tail overlay for inspecting and controlling an external task (`command` / `monitor` / `schedule`).
 *
 * Supports scrolling, `k` to stop the task, `i` to send PTY input when `hasPty && controls.sendInput`,
 * and `Esc`/`q` to close.
 */
export class TaskOutputViewer implements Component {
	private scrollOffset = 0;
	private followTail = true;
	private inputMode = false;
	private readonly input = new Input();
	private pollTimer: TimerHandle | undefined;
	private readonly tui: TaskViewerTui;
	private readonly getTask: () => ExternalTaskSnapshot | undefined;
	private readonly getControls: () => ExternalTaskControls | undefined;
	private readonly theme: Theme;
	private readonly done: (result: undefined) => void;
	private readonly notify: (message: string, type?: "info" | "warning" | "error") => void;
	private readonly clock: Clock;

	constructor(
		tui: TaskViewerTui,
		getTask: () => ExternalTaskSnapshot | undefined,
		getControls: () => ExternalTaskControls | undefined,
		theme: Theme,
		done: (result: undefined) => void,
		notify: (message: string, type?: "info" | "warning" | "error") => void,
		clock: Clock = realClock,
	) {
		this.tui = tui;
		this.getTask = getTask;
		this.getControls = getControls;
		this.theme = theme;
		this.done = done;
		this.notify = notify;
		this.clock = clock;
		this.pollTimer = this.clock.setInterval(() => {
			const status = this.readSnapshot().status;
			this.tui.requestRender();
			if (!isLiveExternalTaskStatus(status)) this.stopPolling();
		}, LIVE_POLL_MS);
		this.pollTimer.unref?.();
	}

	private stopPolling(): void {
		this.pollTimer?.cancel();
		this.pollTimer = undefined;
	}

	/** Stop the live poll timer when the overlay closes. */
	dispose(): void {
		this.stopPolling();
	}

	private readSnapshot(): {
		task: ExternalTaskSnapshot | undefined;
		status: ExternalTaskStatus;
		summary: string;
		lines: readonly string[];
	} {
		const task = this.getTask();
		const controls = this.getControls();
		if (controls) {
			const output = controls.readOutput(MAX_OUTPUT_LINES);
			return { task, status: output.status, summary: output.summary, lines: output.lines };
		}
		return {
			task,
			status: task?.status ?? "stopped",
			summary: task?.summary ?? "No output available.",
			lines: [],
		};
	}

	private canSendInput(task: ExternalTaskSnapshot | undefined, status: ExternalTaskStatus): boolean {
		return Boolean(task?.hasPty && isLiveExternalTaskStatus(status) && this.getControls()?.sendInput);
	}

	/** Handle scrolling, stop (`k`), PTY input (`i`), and dismissal (`Esc` / `q`). */
	handleInput(data: string): void {
		if (isKeyRelease(data)) return;

		if (this.inputMode) {
			if (matchesKey(data, "escape")) {
				this.inputMode = false;
				this.input.setValue("");
				this.tui.requestRender();
				return;
			}
			if (matchesKey(data, Key.enter)) {
				const text = this.input.getValue();
				this.inputMode = false;
				this.input.setValue("");
				const sendInput = this.getControls()?.sendInput;
				if (text.length > 0 && sendInput) {
					void Promise.resolve(sendInput(`${text}\n`)).then(
						() => this.tui.requestRender(),
						(err) => {
							this.notify(`Failed to send input: ${errorMessage(err)}`, "error");
							this.tui.requestRender();
						},
					);
				} else {
					this.tui.requestRender();
				}
				return;
			}
			this.input.handleInput(data);
			this.tui.requestRender();
			return;
		}

		if (matchesKey(data, "escape") || matchesKey(data, "q")) {
			this.dispose();
			this.done(undefined);
			return;
		}

		const snap = this.readSnapshot();
		if (matchesKey(data, "k")) {
			const controls = this.getControls();
			if (controls && isLiveExternalTaskStatus(snap.status)) {
				const title = snap.task?.title ?? "task";
				void Promise.resolve(controls.stop()).then(
					() => {
						this.notify(`Stopped "${title}".`, "info");
						this.tui.requestRender();
					},
					(err) => {
						this.notify(`Failed to stop "${title}": ${errorMessage(err)}`, "error");
						this.tui.requestRender();
					},
				);
			}
			return;
		}

		if (matchesKey(data, "i")) {
			if (this.canSendInput(snap.task, snap.status)) {
				this.inputMode = true;
				this.input.setValue("");
				this.tui.requestRender();
			}
			return;
		}

		const vp = viewportHeight(this.tui);
		const maxScroll = Math.max(0, snap.lines.length - vp);
		const current = this.followTail ? maxScroll : Math.min(this.scrollOffset, maxScroll);
		if (matchesKey(data, "up")) {
			this.scrollOffset = Math.max(0, current - 1);
			this.followTail = false;
		} else if (matchesKey(data, "down")) {
			this.scrollOffset = Math.min(maxScroll, current + 1);
			this.followTail = this.scrollOffset >= maxScroll;
		} else if (matchesKey(data, "pageUp") || matchesKey(data, "shift+up")) {
			this.scrollOffset = Math.max(0, current - vp);
			this.followTail = false;
		} else if (matchesKey(data, "pageDown") || matchesKey(data, "shift+down")) {
			this.scrollOffset = Math.min(maxScroll, current + vp);
			this.followTail = this.scrollOffset >= maxScroll;
		} else {
			return;
		}
		this.tui.requestRender();
	}

	/** Render the bordered live-tail task viewer overlay. */
	render(width: number): string[] {
		const { task, status, summary, lines } = this.readSnapshot();
		const style = externalTaskStyle(status);
		const kindTag = this.theme.fg("muted", `[${task?.kind ?? "task"}]`);
		const title = this.theme.bold(task?.title ?? "Task");
		const badge = this.theme.fg(style.color, `${style.glyph} ${style.label}`);
		const stats = task?.stats ? ` · ${this.theme.fg("muted", task.stats)}` : "";
		const header = `${kindTag} ${title}  ${badge}${stats}`;

		const extraChrome = this.inputMode ? 2 : 0;
		const vp = viewportHeight(this.tui, extraChrome);
		const maxScroll = Math.max(0, lines.length - vp);
		this.scrollOffset = this.followTail ? maxScroll : Math.min(this.scrollOffset, maxScroll);

		const body =
			lines.length === 0
				? [this.theme.fg("dim", summary || "No output yet.")]
				: lines.slice(this.scrollOffset, this.scrollOffset + vp);

		const footerParts = ["↑↓ scroll"];
		if (this.canSendInput(task, status)) footerParts.push("i send input");
		if (isLiveExternalTaskStatus(status) && this.getControls()) footerParts.push("k stop");
		footerParts.push("esc/q close");
		const footer = this.theme.fg("dim", this.inputMode ? "enter send · esc cancel" : footerParts.join(" · "));

		const inputLine = this.inputMode
			? `${this.theme.fg("accent", "stdin> ")}${this.input.render(Math.max(1, width - 12))[0]!}`
			: undefined;

		return renderFramedOverlay(width, this.theme, header, body, footer, inputLine);
	}

	/** No cached state to clear. */
	invalidate(): void {}
}

/**
 * conversation-viewer.ts — Live conversation overlay for viewing agent sessions.
 *
 * The overlay owns the frame, scrolling, the composer and the run controls. The
 * conversation itself is painted by the shared transcript painter.
 */

import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	Input,
	matchesKey,
	type OverlayOptions,
	ScrollView,
	type ScrollViewScrollbar,
	stripTerminalSequences,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { openTranscript, type Transcript } from "@nredd/pi-compact-tools/transcript";
import { renderAgentName } from "../agent-color.ts";
import { type Clock, realClock, type TimerHandle } from "../clock.ts";
import type { AgentRecord } from "../types.ts";
import { getLifetimeCost, getLifetimeTotal, getSessionContextPercent } from "../usage.ts";
import type { Theme } from "./agent-widget.ts";
import {
	type AgentActivity,
	buildInvocationTags,
	fgRuns,
	fitActivity,
	formatCost,
	formatDuration,
	formatSessionTokens,
	getPromptModeLabel,
	type StyledRun,
} from "./agent-widget.ts";
import { fallbackFlag, withLeadingFlag } from "./fallback-flag.ts";
import { createViewerKeys, type ViewerKeybindings, type ViewerKeys } from "./viewer-keys.ts";

/** Base lines consumed by chrome: top border + header + header sep + footer sep + footer + bottom border. */
const CHROME_LINES_BASE = 6;
const MIN_VIEWPORT = 3;
/** Height ceiling shared by the overlay's `maxHeight` and the viewer's internal viewport cap. */
export const VIEWPORT_HEIGHT_PCT = 70;
const SCROLLBAR_WIDTH = 1;
/** Consecutive lines that have to agree before the viewport follows them. */
const ANCHOR_MATCH_LINES = 3;
/** Lines of the anchored text searched for further away than the transcript grew. */
const ANCHOR_SEARCH_MARKS = 8;

/** Follow the active renderer, not a setting that may require a restart. */
export function getConversationOverlayOptions(tui: Pick<TUI, "mode">): OverlayOptions {
	return tui.mode === "fullscreen"
		? { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 }
		: { anchor: "center", width: "90%", maxHeight: `${VIEWPORT_HEIGHT_PCT}%` };
}

/** Ticks the header and activity line forward while an agent runs, so `thinking · call 2m41s` keeps counting. */
const LIVE_TICK_MS = 1000;

/** The `b` affordance: whether this run can be handed to the background now, and the handoff. */
export interface ViewerBackgroundAction {
	available(): boolean;
	send(): void;
}

/** The manager returns false when the agent stopped accepting messages. */
type SteerHandler = (message: string) => boolean | void;

/** The armed stop action, spelled out while it fits beside `Esc`. */
const STOP_CONFIRM = "x again to STOP";

/**
 * The prompt-zone marks Pi's message rows carry. Pi drops them only at the start
 * of a terminal line, and inside the frame they are not there.
 */
const PROMPT_ZONES = /\x1b\]133;[ABC](?:\x07|\x1b\\)/g;

/** The transcript lines on screen in the last frame, while the viewer was above the bottom. */
interface Anchor {
	top: number;
	width: number;
	total: number;
	lines: string[];
}

/**
 * Where the anchored text starts now. Rows above the viewport can change height,
 * so the same offset may show other text.
 *
 * Returns:
 *     number | undefined: The new top line, or undefined when none of the text is left.
 */
function relocate(lines: readonly string[], anchor: Anchor): number | undefined {
	// A blank line says nothing about where it belongs, and one too near the end of
	// the window has too little text after it to be told apart.
	const last = Math.max(0, anchor.lines.length - ANCHOR_MATCH_LINES);
	const marks = anchor.lines.flatMap((line, i) => (i <= last && stripTerminalSequences(line).trim() ? [i] : []));
	const matches = (at: number, from: number): boolean =>
		at >= 0 && anchor.lines.slice(from, from + ANCHOR_MATCH_LINES).every((line, i) => lines[at + i] === line);
	// Text that stayed put, or moved by exactly what the transcript grew or shrank.
	for (const shift of [0, lines.length - anchor.total]) {
		if (marks.some((i) => matches(anchor.top + i + shift, i))) return Math.max(0, anchor.top + shift);
	}
	// A few lines are enough to search for, and bound the cost when the text is gone.
	for (const i of marks.slice(0, ANCHOR_SEARCH_MARKS)) {
		const expected = anchor.top + i;
		for (let distance = 1; distance <= expected || expected + distance < lines.length; distance++) {
			if (matches(expected - distance, i)) return Math.max(0, anchor.top - distance);
			if (matches(expected + distance, i)) return anchor.top + distance;
		}
	}
	return undefined;
}

export class ConversationViewer implements Component, Focusable {
	private scrollOffset = 0;
	private autoScroll = true;
	focused = false;
	private readonly fullscreen: boolean;
	private viewport:
		| {
				width: number;
				top: number;
				height: number;
				maxScroll: number;
				thumbTop: number;
				thumbHeight: number;
				/** First content line on screen, and how many of the content lines are the transcript's. */
				start: number;
				transcriptLines: number;
		  }
		| undefined;
	private readonly transcript: Transcript;
	private anchor: Anchor | undefined;
	/** Content lines and hidden lines of the last frame, which the scroll keys work from. */
	private maxScroll = 0;
	private scrollbarGrabOffset: number | undefined;
	private footerTargets: { start: number; end: number; key: string }[] = [];
	private latestTarget: { row: number; start: number; end: number } | undefined;
	private newMessages = 0;
	private readonly scrollView: ScrollView;
	private unsubscribe: (() => void) | undefined;
	private lastInnerW = 0;
	private closed = false;
	/** Repaints once a second while the agent runs; see `LIVE_TICK_MS`. */
	private liveTimer: TimerHandle | undefined;
	/** Two-press confirm guard for the stop key, so a stray key can't kill the agent. */
	private stopArmed = false;
	private keys: ViewerKeys;
	/** Steering composer — present while the user is typing a message to the agent. */
	private composer: Input | undefined;
	private tui: TUI;
	private session: AgentSession;
	private record: AgentRecord;
	private activity: AgentActivity | undefined;
	private theme: Theme;
	private done: (result: undefined) => void;
	private onStop?: () => void;
	private onSteer?: SteerHandler;
	private showCost: boolean;
	private onBackground?: ViewerBackgroundAction;
	private readonly clock: Clock;
	constructor(
		/** The `pi` of the session showing the viewer, not of the one it shows. */
		host: Pick<ExtensionAPI, "events" | "getSettings">,
		tui: TUI,
		session: AgentSession,
		record: AgentRecord,
		activity: AgentActivity | undefined,
		theme: Theme,
		done: (result: undefined) => void,
		/** Abort the agent shown here. Omitted → no stop affordance (e.g. read-only history). */
		onStop?: () => void,
		/** User keybindings from `ctx.ui.custom()`. Omitted → hardcoded defaults. */
		keybindings?: ViewerKeybindings,
		/** Send a steering message to the agent. Omitted → no compose affordance. */
		onSteer?: SteerHandler,
		/**
		 * Whether the header shows an estimated cost after the token count. Read
		 * once, at construction: the overlay is opened from a menu, so the setting
		 * cannot change while it is on screen.
		 */
		showCost = false,
		/** Pi's fullscreen scrollbar preference, captured when the observer opens. */
		scrollbarMode: ScrollViewScrollbar = "auto",
		/**
		 * Hand this run to the background. `available` is read live — it turns
		 * false the instant the handoff lands or the run ends. Omitted → no `b`
		 * affordance (history views).
		 */
		onBackground?: ViewerBackgroundAction,
		clock: Clock = realClock,
	) {
		this.tui = tui;
		this.session = session;
		this.record = record;
		this.activity = activity;
		this.theme = theme;
		this.done = done;
		this.onStop = onStop;
		this.onSteer = onSteer;
		this.showCost = showCost;
		this.onBackground = onBackground;
		this.clock = clock;

		this.fullscreen = tui.mode === "fullscreen";
		this.keys = createViewerKeys(keybindings);
		this.transcript = openTranscript({ session, tui, host });
		// Only its scroll state is used: the viewer slices the transcript's lines itself.
		this.scrollView = new ScrollView(this.transcript, {
			follow: "end",
			scrollbar: this.fullscreen ? scrollbarMode : "hidden",
		});
		// The painter repaints by itself; this only counts what arrives below a paused viewport.
		this.unsubscribe = session.subscribe((event) => {
			if (
				!this.closed &&
				this.fullscreen &&
				!this.scrollView.isFollowingEnd &&
				event.type === "message_start" &&
				["user", "assistant", "toolResult", "bashExecution"].includes(event.message.role)
			) {
				this.newMessages++;
			}
		});
		if (record.status === "running" || record.status === "queued") {
			this.liveTimer = this.clock.setInterval(() => {
				if (this.closed) return;
				this.tui.requestRender();
				if (this.record.status !== "running" && this.record.status !== "queued") this.stopLiveTimer();
			}, LIVE_TICK_MS);
			this.liveTimer.unref?.();
		}
	}

	private stopLiveTimer(): void {
		this.liveTimer?.cancel();
		this.liveTimer = undefined;
	}

	private close(): void {
		this.closed = true;
		this.done(undefined);
	}

	handleInput(data: string): void {
		if (this.closed) return;
		if (this.fullscreen && (matchesKey(data, "ctrl+end") || (!this.composer && matchesKey(data, "end")))) {
			this.jumpToLatest();
			return;
		}
		if (this.keys.toggleExpanded(data)) {
			this.stopArmed = false;
			this.transcript.toggleExpanded();
			return;
		}
		// While composing a steer message, the input owns all keys (Enter sends,
		// Esc cancels — both wired in openComposer()). Editing keys flow through.
		if (this.composer) {
			this.composer.handleInput(data);
			this.tui.requestRender();
			return;
		}

		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || matchesKey(data, "q")) {
			this.close();
			return;
		}

		// Enter opens the steering composer (only while the agent can still be
		// steered) — then type + Enter sends, Esc or an empty submit returns. When
		// not steerable, fall through so the key still disarms a pending stop.
		if (matchesKey(data, "enter") && this.canSteer()) {
			this.stopArmed = false;
			this.openComposer();
			return;
		}

		// Hand a live foreground run to the background. Single press, unlike stop:
		// the transition is one-way but keeps the agent working, so a stray key
		// costs a notification rather than the run.
		if (matchesKey(data, "b") && this.canSendToBackground()) {
			this.stopArmed = false;
			this.onBackground?.send();
			this.tui.requestRender();
			return;
		}

		// Stop/abort the agent (only while it can still be stopped). Two-press:
		// first "x" arms, second confirms — any other key disarms.
		if (matchesKey(data, "x")) {
			if (this.isStoppable()) {
				if (this.stopArmed) {
					this.stopArmed = false;
					this.onStop?.();
				} else {
					this.stopArmed = true;
				}
				this.tui.requestRender();
			}
			return;
		}

		if (this.stopArmed) this.stopArmed = false;

		const viewportHeight = this.viewportHeight();
		if (this.fullscreen) {
			if (this.keys.scrollUp(data)) this.scrollView.scrollBy(-1);
			else if (this.keys.scrollDown(data)) this.scrollView.scrollBy(1);
			else if (this.keys.pageUp(data)) this.scrollView.scrollBy(-viewportHeight);
			else if (this.keys.pageDown(data)) this.scrollView.scrollBy(viewportHeight);
			else if (matchesKey(data, "home")) this.scrollView.scrollToStart();
			return;
		}
		const maxScroll = this.maxScroll;

		if (this.keys.scrollUp(data)) {
			this.scrollOffset = Math.max(0, this.scrollOffset - 1);
			this.autoScroll = this.scrollOffset >= maxScroll;
		} else if (this.keys.scrollDown(data)) {
			this.scrollOffset = Math.min(maxScroll, this.scrollOffset + 1);
			this.autoScroll = this.scrollOffset >= maxScroll;
		} else if (this.keys.pageUp(data)) {
			this.scrollOffset = Math.max(0, this.scrollOffset - viewportHeight);
			this.autoScroll = false;
		} else if (this.keys.pageDown(data)) {
			this.scrollOffset = Math.min(maxScroll, this.scrollOffset + viewportHeight);
			this.autoScroll = this.scrollOffset >= maxScroll;
		} else if (matchesKey(data, "home")) {
			this.scrollOffset = 0;
			this.autoScroll = false;
		} else if (matchesKey(data, "end")) {
			this.scrollOffset = maxScroll;
			this.autoScroll = true;
		}
	}

	private jumpToLatest(): void {
		this.scrollView.scrollToEnd();
		this.newMessages = 0;
		this.stopArmed = false;
		this.tui.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult {
		if (!this.fullscreen) return { handled: false };
		// Every cell belongs to this observer. Even unused clicks/drags must not
		// fall through to Pi's transcript selection, scrolling, or editor.
		if (this.closed || !this.viewport) return { handled: true, render: false };
		const view = this.viewport;
		const onScrollbar =
			this.scrollView.scrollbar !== "hidden" &&
			event.x >= view.width - SCROLLBAR_WIDTH &&
			event.x < view.width &&
			event.y >= view.top &&
			event.y < view.top + view.height;
		if (event.type === "move") {
			this.scrollView.setScrollbarActive(onScrollbar);
			return { handled: true, render: false };
		}
		if (event.type === "wheel") {
			this.stopArmed = false;
			this.scrollView.scrollBy(event.wheelDelta ?? 0);
			return { handled: true, render: true };
		}
		if (event.type === "release") {
			const wasDragging = this.scrollbarGrabOffset !== undefined;
			this.scrollbarGrabOffset = undefined;
			this.scrollView.setScrollbarActive(onScrollbar);
			return { handled: true, render: wasDragging };
		}
		if (event.type === "drag" && this.scrollbarGrabOffset !== undefined) {
			const travel = view.height - view.thumbHeight;
			const position = Math.max(0, Math.min(travel, event.y - view.top - this.scrollbarGrabOffset));
			this.scrollView.scrollTo(travel > 0 ? Math.round((position / travel) * view.maxScroll) : 0);
			return { handled: true, render: true };
		}
		if (event.type === "click" && event.button === "left" && !onScrollbar) {
			return { handled: true, render: this.clickTranscript(event) };
		}
		if (event.type === "press" && event.button === "left") {
			this.scrollbarGrabOffset = undefined;
			this.scrollView.setScrollbarActive(onScrollbar);
			if (
				this.latestTarget &&
				event.y === this.latestTarget.row &&
				event.x >= this.latestTarget.start &&
				event.x < this.latestTarget.end
			) {
				this.jumpToLatest();
				return { handled: true, render: true };
			}
			if (event.y === this.tui.terminal.rows - 1) {
				const target = this.footerTargets.find((t) => event.x >= t.start && event.x < t.end);
				if (target) {
					this.handleInput(target.key);
					return { handled: true, render: true };
				}
			}
			this.stopArmed = false;
			if (this.composer && event.y === this.tui.terminal.rows - 2) {
				this.composer.handleMouse({ ...event, x: event.x - 1, y: 0, width: this.lastInnerW, height: 1 });
				return { handled: true, render: true };
			}
			if (onScrollbar && view.maxScroll > 0) {
				const y = event.y - view.top;
				if (y >= view.thumbTop && y < view.thumbTop + view.thumbHeight) {
					this.scrollbarGrabOffset = y - view.thumbTop;
					return { handled: true, capture: true, render: true };
				}
				this.scrollView.scrollBy(y < view.thumbTop ? -view.height : view.height);
				// A track click still pages, but holding it can grab the thumb too.
				this.scrollbarGrabOffset = Math.floor(view.thumbHeight / 2);
				return { handled: true, capture: true, render: true };
			}
			return { handled: true, render: true };
		}
		return { handled: true, render: false };
	}

	/** Hand a click inside the content area to the row under it. */
	private clickTranscript(event: TuiMouseEvent): boolean {
		const view = this.viewport!;
		const row = event.y - view.top;
		const line = view.start + row;
		// The fullscreen frame indents the content by one cell. Only fullscreen has a mouse.
		const x = event.x - 1;
		if (row < 0 || row >= view.height || line >= view.transcriptLines || x < 0 || x >= this.lastInnerW) return false;
		const target = { ...event, x, y: line, width: this.lastInnerW, height: view.transcriptLines };
		if (this.transcript.handleMouse(target) === undefined) return false;
		// The clicked row stays where it is and grows downward.
		this.anchor = undefined;
		return true;
	}

	render(width: number): string[] {
		this.footerTargets = [];
		this.latestTarget = undefined;
		this.viewport = undefined;
		const rows = Math.max(0, this.tui.terminal.rows);
		if (!this.fullscreen && width < 6) return []; // too narrow for any meaningful rendering
		if (width <= SCROLLBAR_WIDTH + 1) return Array.from({ length: rows }, () => " ".repeat(Math.max(0, width)));
		const th = this.theme;
		const innerW = this.fullscreen ? this.scrollView.getContentWidth(width - 1) : width - 4;
		this.lastInnerW = innerW;
		const lines: string[] = [];
		const footerActions: { label: string; key: string }[] = [];
		const pad = (s: string, len: number) => {
			const vis = visibleWidth(s);
			return s + " ".repeat(Math.max(0, len - vis));
		};
		const row = (content: string, scrollbar?: string): string => {
			if (this.fullscreen) {
				const contentWidth = width - 1 - (scrollbar ? SCROLLBAR_WIDTH : 0);
				return ` ${truncateToWidth(content, contentWidth, scrollbar ? "" : "...", true)}${scrollbar ?? ""}`;
			}
			return (
				th.fg("border", "│") +
				" " +
				truncateToWidth(pad(content, innerW), innerW, "...", true) +
				" " +
				th.fg("border", "│")
			);
		};
		const hrTop = th.fg("border", `╭${"─".repeat(width - 2)}╮`);
		const hrBot = th.fg("border", `╰${"─".repeat(width - 2)}╯`);
		const hrMid = row(th.fg("dim", "─".repeat(innerW)));

		// Header
		if (!this.fullscreen) lines.push(hrTop);
		const modeLabel = getPromptModeLabel(this.record.type);
		const modeTag = modeLabel ? ` ${th.fg("dim", `(${modeLabel})`)}` : "";
		const statusIcon =
			this.record.status === "running"
				? th.fg("accent", "●")
				: this.record.status === "completed"
					? th.fg("success", "✓")
					: this.record.status === "error"
						? th.fg("error", "✗")
						: th.fg("dim", "○");
		const duration = formatDuration(this.record.startedAt, this.record.completedAt, this.clock.now());

		const headerParts: StyledRun[] = [duration];
		const toolUses = this.activity?.toolUses ?? this.record.toolUses;
		if (toolUses > 0) headerParts.unshift(`${toolUses} tool${toolUses === 1 ? "" : "s"}`);
		// Spend from the record, context from the live session: the record is the
		// only total that survives the agent finishing and the only one carrying a
		// nested child's spend.
		const tokens = getLifetimeTotal(this.record.lifetimeUsage);
		if (tokens > 0) {
			const percent = getSessionContextPercent(this.activity?.session);
			headerParts.push({ styled: formatSessionTokens(tokens, percent, th, this.record.compactionCount) });
		}
		const cost = this.showCost ? formatCost(getLifetimeCost(this.record.lifetimeUsage)) : "";
		if (cost) headerParts.push(cost);

		lines.push(
			row(
				`${statusIcon} ${renderAgentName(this.record.type, th, { bold: true })}${modeTag}  ${th.fg("muted", this.record.description)} ${th.fg("dim", "·")} ${fgRuns(th, "dim", headerParts, " · ")}`,
			),
		);
		const invocationLine = this.invocationLine(innerW);
		if (invocationLine) lines.push(row(invocationLine));
		lines.push(hrMid);

		// Content area. The transcript is never copied whole: only the visible lines are read.
		const transcript = this.transcript.render(innerW);
		const { head, tail } = this.surroundings(transcript.length, innerW);
		const total = head.length + transcript.length + tail.length;
		const viewportHeight = this.viewportHeight();
		const maxScroll = Math.max(0, total - viewportHeight);
		this.maxScroll = maxScroll;
		this.holdPosition(transcript, innerW, total, viewportHeight);
		if (this.fullscreen) {
			if (this.scrollView.isFollowingEnd) this.newMessages = 0;
		} else if (this.autoScroll) {
			this.scrollOffset = maxScroll;
		}

		const visibleStart = this.fullscreen ? this.scrollView.scrollTop : Math.min(this.scrollOffset, maxScroll);
		const visible: string[] = [];
		for (let i = visibleStart; i < Math.min(total, visibleStart + viewportHeight); i++) {
			const line = head[i] ?? transcript[i - head.length] ?? tail[i - head.length - transcript.length]!;
			visible.push(line.replace(PROMPT_ZONES, ""));
		}
		const following = this.fullscreen ? this.scrollView.isFollowingEnd : this.autoScroll;
		this.anchor = following
			? undefined
			: {
					top: visibleStart,
					width: innerW,
					total: transcript.length,
					lines: transcript.slice(visibleStart, visibleStart + viewportHeight),
				};
		// Match Pi's scrollbar geometry: rounded size, at least two rows when available.
		const thumbHeight = Math.min(
			viewportHeight,
			Math.max(2, Math.round((viewportHeight * viewportHeight) / Math.max(1, total))),
		);
		const thumbTop = maxScroll > 0 ? Math.round((visibleStart / maxScroll) * (viewportHeight - thumbHeight)) : 0;
		this.viewport = {
			width,
			top: lines.length,
			height: viewportHeight,
			maxScroll,
			thumbTop,
			thumbHeight,
			start: visibleStart,
			transcriptLines: transcript.length,
		};

		for (let i = 0; i < viewportHeight; i++) {
			let scrollbar: string | undefined;
			if (this.scrollView.isScrollbarVisible) {
				const onThumb = i >= thumbTop && i < thumbTop + thumbHeight;
				if (onThumb) {
					scrollbar = th.fg("scrollbarThumb", this.scrollView.isScrollbarActive ? "█" : "┃");
				} else {
					scrollbar = th.fg("scrollbarTrack", "│");
				}
			}
			lines.push(row(visible[i] ?? "", scrollbar));
		}

		// Keep the divider pinned above the footer, with the jump control centered
		// inside it. Neither scrolling nor new messages change its position.
		if (this.fullscreen && !this.scrollView.isFollowingEnd && maxScroll > 0 && rows >= this.chromeLines()) {
			const text =
				this.newMessages > 0
					? `${this.newMessages} new message${this.newMessages === 1 ? "" : "s"}`
					: "Jump to latest message";
			const label = truncateToWidth(`[ ↓ ${text} · Ctrl+End ]`, innerW, "…");
			const labelWidth = visibleWidth(label);
			const padding = Math.floor((innerW - labelWidth) / 2);
			this.latestTarget = { row: lines.length, start: padding + 1, end: padding + 1 + labelWidth };
			lines.push(
				row(
					th.fg("dim", "─".repeat(padding)) +
						th.fg("accent", label) +
						th.fg("dim", "─".repeat(innerW - padding - labelWidth)),
				),
			);
		} else {
			lines.push(hrMid);
		}
		// Keep complete controls. A clipped shortcut is neither legible nor clickable.
		const align = (left: string, right: string) => {
			const gap = innerW - visibleWidth(left) - visibleWidth(right);
			return gap > 0 ? left + " ".repeat(gap) + right : undefined;
		};
		const escapeHint = (label: string, reserve: number) => {
			if (innerW < 3) return "";
			const text = innerW < label.length + reserve ? "Esc" : label;
			footerActions.push({ label: text, key: "\x1b" });
			return text;
		};
		if (this.composer) {
			// Composer row: the Input renders its own `> ` prompt and cursor.
			this.composer.focused = this.focused;
			// Input always renders exactly one row.
			lines.push(row(this.composer.render(innerW)[0]!));
			const active = this.canSteer();
			// Keep the steer/unsent marker visible down to narrow widths: shorten
			// `Esc cancel` / `Esc discard` to `Esc` first, drop `Enter send` before
			// the marker, then shorten the marker to its bare word.
			const mark = (active ? ["✎ steer", "steer"] : ["✎ unsent", "unsent"]).find(
				(candidate) => innerW > visibleWidth(candidate) + 3,
			);
			const sendLabel = "Enter send";
			const reserve = mark ? visibleWidth(mark) + 1 + (active ? visibleWidth(`${sendLabel} · `) : 0) : 0;
			const cancelText = escapeHint(active ? "Esc cancel" : "Esc discard", reserve);
			const cancel = th.fg("dim", cancelText);
			const composeLeft = mark ? th.fg(active ? "accent" : "warning", mark) : "";
			const fullHintText = active ? [sendLabel, cancelText].filter(Boolean).join(" · ") : cancelText;
			const composeHint = th.fg("dim", fullHintText);
			const alignedFull = align(composeLeft, composeHint);
			const alignedCancel = alignedFull === undefined ? align(composeLeft, cancel) : undefined;
			const showSend =
				active && (alignedFull !== undefined || (alignedCancel === undefined && visibleWidth(composeHint) <= innerW));
			if (showSend) footerActions.unshift({ label: sendLabel, key: "\r" });
			const footer = alignedFull ?? alignedCancel ?? (visibleWidth(composeHint) <= innerW ? composeHint : cancel);
			lines.push(row(footer));
		} else {
			const sep = th.fg("dim", " · ");
			if (this.canSteer()) footerActions.push({ label: "Enter steer", key: "\r" });
			// Abbreviated: the idle footer is already full at 80 columns.
			if (this.canSendToBackground()) footerActions.push({ label: "b bg", key: "b" });
			if (this.isStoppable()) {
				// Armed, the confirmation shortens before it would leave the row: with `Esc` beside it.
				const confirm = innerW > STOP_CONFIRM.length + 3 ? STOP_CONFIRM : "x again";
				footerActions.push({ label: this.stopArmed ? confirm : "x stop", key: "x" });
			}
			const actions = footerActions.map((a) => th.fg(a.key === "x" && this.stopArmed ? "error" : "dim", a.label));
			const confirmation = actions[footerActions.findIndex((action) => action.key === "x" && this.stopArmed)];
			const close = th.fg("dim", escapeHint("Esc close", confirmation ? visibleWidth(confirmation) + 1 : 0));
			const navigation = th.fg("dim", "↑↓ scroll · PgUp/PgDn or Shift+↑↓ · ") + close;

			// Prepend the line-count/scroll-% readout only when there's spare width —
			// it's the first thing dropped so it never crowds out the hints.
			const scrollPct =
				total <= viewportHeight ? "100%" : `${Math.round(((visibleStart + viewportHeight) / total) * 100)}%`;
			const count = th.fg("dim", `${total} lines · ${scrollPct}`);
			const withCount = [count, ...actions].join(sep);
			// Keep the confirmation under the pointer while the preceding controls fit.
			while (actions.length && !align(actions.join(sep), close)) {
				if (actions.at(-1) === confirmation) actions.shift();
				else actions.pop();
			}
			const left = actions.join(sep);
			lines.push(
				row(
					align(withCount, navigation) ??
						align(left, navigation) ??
						align(left, th.fg("dim", "↑↓ scroll · ") + close) ??
						align(left, close) ??
						close,
				),
			);
		}
		if (!this.fullscreen) {
			lines.push(hrBot);
			return lines;
		}
		// Keep the footer on screen even in a terminal shorter than the chrome.
		// Never empty: the header and footer rows were pushed above.
		const footer = lines.pop()!;
		const output = rows > 0 ? [...lines.slice(0, rows - 1), footer] : [];
		const footerText = stripTerminalSequences(footer);
		for (const action of footerActions) {
			const index = footerText.indexOf(action.label);
			if (index < 0) continue; // a clipped label is not a clickable control
			const start = visibleWidth(footerText.slice(0, index));
			this.footerTargets.push({ start, end: start + visibleWidth(action.label), key: action.key });
		}
		return output;
	}

	/** Stoppable only when a stop handler exists and the agent is still active. */
	private isStoppable(): boolean {
		return !!this.onStop && (this.record.status === "running" || this.record.status === "queued");
	}

	/** Steerable only when a steer handler exists and the agent is still active. */
	private canSteer(): boolean {
		return !!this.onSteer && (this.record.status === "running" || this.record.status === "queued");
	}

	/**
	 * Asked of the owner rather than derived from the record: only the caller
	 * blocked on this run knows it can let go of it, and `blocking` alone also
	 * matches spawns nobody can hand off (the agent generator).
	 */
	private canSendToBackground(): boolean {
		return this.onBackground?.available() === true;
	}

	/** Open the inline steering composer and route subsequent input to it. */
	private openComposer(): void {
		const input = new Input();
		input.focused = true;
		input.onSubmit = (value: string) => {
			const message = value.trim();
			const send = this.onSteer;
			if (!message) this.composer = undefined;
			else if (send && this.canSteer()) {
				// A stale viewer can still show a running record after its manager
				// has released it. Keep the draft and retire that send action.
				if (send(message) === false) this.onSteer = undefined;
				else this.composer = undefined;
			}
			this.tui.requestRender();
		};
		input.onEscape = () => {
			this.composer = undefined;
			this.tui.requestRender();
		};
		this.composer = input;
		this.tui.requestRender();
	}

	invalidate(): void {
		this.transcript.invalidate();
	}

	dispose(): void {
		this.closed = true;
		this.scrollView.setScrollbar("hidden"); // clears Pi's auto-hide timer
		this.stopLiveTimer();
		this.transcript.dispose();
		if (this.unsubscribe) {
			this.unsubscribe();
			this.unsubscribe = undefined;
		}
	}

	// ---- Private ----

	private viewportHeight(): number {
		if (this.fullscreen) return Math.max(0, this.tui.terminal.rows - this.chromeLines());
		// Cap mirrors the overlay's maxHeight — otherwise the viewer would render
		// more lines than the overlay shows and clip the footer.
		const maxRows = Math.floor((this.tui.terminal.rows * VIEWPORT_HEIGHT_PCT) / 100);
		return Math.max(MIN_VIEWPORT, maxRows - this.chromeLines());
	}

	private chromeLines(): number {
		// The composer adds one row above the footer hint while it's open.
		return CHROME_LINES_BASE - (this.fullscreen ? 2 : 0) + (this.invocationLine() ? 1 : 0) + (this.composer ? 1 : 0);
	}

	private invocationLine(width = Number.POSITIVE_INFINITY): string | undefined {
		// Canonical id here, short label everywhere else: this overlay is opened to
		// inspect one agent and has the width for it, and two providers can serve
		// models whose short names read alike.
		const { modelName, modelId, tags } = buildInvocationTags(this.record.invocation);
		const model = modelId ?? modelName;
		const flag = fallbackFlag(this.theme, this.record);
		const parts = [...(model ? [model] : []), ...tags];
		if (parts.length === 0 && !flag) return undefined;
		// The flag leads the (possibly very long) canonical model id, never clipping a warning flag.
		const rest = parts.length > 0 ? this.theme.fg("dim", parts.join(" · ")) : "";
		return withLeadingFlag(`${this.theme.fg("dim", "  ↳")} `, flag, rest, width, { carrier: this.record });
	}

	/**
	 * Keep the text being read in place when a row above the viewport changes
	 * height, and tell the scroll view how much content there is now.
	 */
	private holdPosition(transcript: readonly string[], width: number, total: number, viewportHeight: number): void {
		const { anchor } = this;
		const paused = this.fullscreen ? !this.scrollView.isFollowingEnd : !this.autoScroll;
		const top = this.fullscreen ? this.scrollView.scrollTop : this.scrollOffset;
		// Only while nothing else moved the viewport since that frame.
		const moved = paused && anchor?.width === width && anchor.top === top ? relocate(transcript, anchor) : undefined;
		if (this.fullscreen) {
			this.scrollView.updateLayout(total, viewportHeight, () => {
				if (!this.closed) this.tui.requestRender();
			});
			if (moved !== undefined && moved !== top) this.scrollView.scrollTo(moved);
		} else if (moved !== undefined) {
			this.scrollOffset = moved;
		}
	}

	/** The viewer's own lines around the transcript: the empty state, or the activity line. */
	private surroundings(transcriptLines: number, width: number): { head: string[]; tail: string[] } {
		const th = this.theme;
		if (transcriptLines === 0) return { head: [th.fg("dim", "(waiting for first message...)")], tail: [] };
		if (this.record.status !== "running" || !this.activity) return { head: [], tail: [] };
		const act = fitActivity(this.activity, this.clock.now(), width - 2);
		return { head: [], tail: ["", th.fg("accent", "▍ ") + th.fg("dim", act)] };
	}
}

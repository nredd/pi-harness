/**
 * Scrollable transient report component behind `pi-harness:inspector:v1:open`. Rendering is derived from the
 * current report and scroll offset, so resize, narrow widths and `update()` need no cached layout.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
// Vendored from session-kit/src/inspector/view.ts: the router must also run without session-kit.
// Keep behavior and inspector-view tests in sync when changing either copy.
import {
	type Component,
	Key,
	matchesKey,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { InspectorReport } from "./inspector-client.ts";

/** Mutable report shared between the listener (update/replace) and the mounted view. */
export interface InspectorState {
	report: Omit<InspectorReport, "copyText"> & { copyText: string };
}

/** Configuration and host callbacks for constructing an {@link InspectorView}. */
export interface InspectorViewOptions {
	state: InspectorState;
	theme: Theme;
	rows: () => number;
	requestRender: () => void;
	onClose: () => void;
	/** Copy the unwrapped text; a rejection is shown in the footer, never in the transcript. */
	onCopy: (text: string) => Promise<void>;
}

/** Rows kept for the top border, the footer and the host's own chrome. */
const CHROME_ROWS = 2;
const MIN_WIDTH = 20;

/** Scrollable TUI overlay component that renders transient inspector reports without writing to the transcript. */
export class InspectorView implements Component {
	private scroll = 0;
	private tab = 0;
	private total = 0;
	private visible = 1;
	private flash = "";
	private copying = 0;

	/**
	 * Create a new inspector view bound to shared mutable report state.
	 *
	 * @param o - View state, theme, viewport sizing and host interaction callbacks.
	 */
	constructor(private readonly o: InspectorViewOptions) {}

	/** Reset scroll position and footer flash state when a repeated open replaces the active report. */
	reset(): void {
		this.scroll = 0;
		this.tab = 0;
		this.flash = "";
		this.copying++;
	}

	/** No-op cache invalidation hook; every {@link render} rewraps the current report directly. */
	invalidate(): void {
		// Stateless: every render rewraps the current report.
	}

	/**
	 * Render the bordered report and footer constrained to the given terminal column width.
	 *
	 * @param width - Available terminal columns; rows are wrapped and bordered to never exceed this width.
	 * @returns Rendered lines ready for Pi's TUI compositor.
	 */
	render(width: number): string[] {
		const outer = Math.max(1, Math.floor(width));
		const tight = outer < MIN_WIDTH;
		const prefixWidth = outer >= 4 ? 2 : 0;
		const inner = tight ? outer - prefixWidth : outer - 4;
		const { title, body, tabs = [] } = this.o.state.report;
		this.tab = Math.min(this.tab, Math.max(0, tabs.length - 1));
		const activeBody = tabs[this.tab]?.body ?? body;
		this.visible = Math.max(1, this.o.rows() - CHROME_ROWS - (tabs.length ? 1 : 0));
		const wrapped = activeBody.split("\n").flatMap((line) => (line === "" ? [""] : wrapTextWithAnsi(line, inner)));
		this.total = wrapped.length;
		const maxScroll = Math.max(0, wrapped.length - this.visible);
		this.scroll = Math.min(this.scroll, maxScroll);
		const shown = wrapped.slice(this.scroll, this.scroll + this.visible);

		const border = (text: string): string => this.o.theme.fg("border", text);
		const cleanTitle = title.replace(/\s+/g, " ");
		const top = tight
			? border(truncateToWidth(cleanTitle, outer))
			: (() => {
					const heading = truncateToWidth(cleanTitle, outer - 6);
					return border(`╭─ ${heading} ${"─".repeat(Math.max(0, outer - 5 - visibleWidth(heading)))}╮`);
				})();
		const prefix = prefixWidth > 0 ? `${border("│")} ` : "";
		const rows = [top];
		if (tabs.length) {
			const tabRow = tabs
				.map((tab, i) =>
					i === this.tab ? this.o.theme.bg("selectedBg", this.o.theme.bold(` ${tab.label} `)) : ` ${tab.label} `,
				)
				.join(" ");
			const labels = tabs.map((tab) => truncateToWidth(tab.label, inner));
			const currentLabel = labels.slice(this.tab, this.tab + 1).join("");
			const ambiguous = labels.filter((label) => label === currentLabel).length > 1;
			const compact = ambiguous ? `${this.tab + 1}/${tabs.length} ${currentLabel}` : currentLabel;
			const visibleTabs = visibleWidth(tabRow) <= inner ? tabRow : compact;
			rows.push(`${prefix}${truncateToWidth(visibleTabs, inner)}`);
		}
		for (const line of shown) rows.push(`${prefix}${truncateToWidth(line, inner)}`);
		const position = maxScroll > 0 ? ` [${this.scroll + 1}-${this.scroll + shown.length}/${wrapped.length}]` : "";
		const hint =
			this.flash ||
			(tight
				? `${tabs.length ? "Tab switch · " : ""}q close${position}`
				: `${tabs.length ? "Tab switch · " : ""}Esc/q close · ↑↓ PgUp/PgDn Home/End scroll · y copy${position}`);
		const bottom = tight ? border(truncateToWidth(hint, outer)) : border(`╰─ ${truncateToWidth(hint, outer - 6)} ─╯`);
		rows.push(bottom);
		return rows;
	}

	/**
	 * Handle scrolling, clipboard copy (`y`) and dismissal (`Esc`/`q`) keystrokes.
	 *
	 * @param data - Raw terminal input sequence delivered by Pi's TUI.
	 * @returns Nothing.
	 */
	handleInput(data: string): void {
		const maxScroll = Math.max(0, this.total - this.visible);
		const to = (next: number): void => {
			const clamped = Math.max(0, Math.min(maxScroll, next));
			if (clamped !== this.scroll) {
				this.scroll = clamped;
				this.o.requestRender();
			}
		};
		const tabs = this.o.state.report.tabs ?? [];
		if (tabs.length && (matchesKey(data, Key.tab) || matchesKey(data, Key.shift("tab")))) {
			this.tab = (this.tab + (matchesKey(data, Key.shift("tab")) ? tabs.length - 1 : 1)) % tabs.length;
			this.scroll = 0;
			this.o.requestRender();
		} else if (matchesKey(data, "up") || data === "k") to(this.scroll - 1);
		else if (matchesKey(data, "down") || data === "j") to(this.scroll + 1);
		else if (matchesKey(data, "pageUp")) to(this.scroll - this.visible);
		else if (matchesKey(data, "pageDown")) to(this.scroll + this.visible);
		else if (matchesKey(data, "home") || data === "g") to(0);
		else if (matchesKey(data, "end") || data === "G") to(maxScroll);
		else if (data === "y") void this.copy();
		else if (matchesKey(data, "escape") || data === "q") this.o.onClose();
	}

	private async copy(): Promise<void> {
		const text = this.o.state.report.copyText;
		const mine = ++this.copying;
		try {
			await this.o.onCopy(text);
			if (mine !== this.copying) return;
			this.flash = "Copied";
		} catch (error) {
			if (mine !== this.copying) return;
			const message = error instanceof Error ? error.message : String(error);
			this.flash = `Copy failed: ${message}`.replace(/\s+/g, " ");
		}
		this.o.requestRender();
	}
}

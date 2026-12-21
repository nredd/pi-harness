/**
 * Scrollable transient report component behind `pi-harness:inspector:v1:open`. Rendering is derived from the
 * current report and scroll offset, so resize, narrow widths and `update()` need no cached layout.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { InspectorReport } from "../inspector-client.ts";

/** Mutable report shared between the listener (update/replace) and the mounted view. */
export interface InspectorState {
	report: Required<InspectorReport>;
}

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

export class InspectorView implements Component {
	private scroll = 0;
	private total = 0;
	private visible = 1;
	private flash = "";
	private copying = 0;

	constructor(private readonly o: InspectorViewOptions) {}

	/** A repeated open shows the new report from its top. */
	reset(): void {
		this.scroll = 0;
		this.flash = "";
		this.copying++;
	}

	invalidate(): void {
		// Stateless: every render rewraps the current report.
	}

	render(width: number): string[] {
		const outer = Math.max(1, Math.floor(width));
		const tight = outer < MIN_WIDTH;
		const prefixWidth = outer >= 4 ? 2 : 0;
		const inner = tight ? outer - prefixWidth : outer - 4;
		const { title, body } = this.o.state.report;
		this.visible = Math.max(1, this.o.rows() - CHROME_ROWS);
		const wrapped = body.split("\n").flatMap((line) => (line === "" ? [""] : wrapTextWithAnsi(line, inner)));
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
		for (const line of shown) rows.push(`${prefix}${truncateToWidth(line, inner)}`);
		const position = maxScroll > 0 ? ` [${this.scroll + 1}-${this.scroll + shown.length}/${wrapped.length}]` : "";
		const hint =
			this.flash || (tight ? `q close${position}` : `Esc/q close · ↑↓ PgUp/PgDn Home/End scroll · y copy${position}`);
		const bottom = tight ? border(truncateToWidth(hint, outer)) : border(`╰─ ${truncateToWidth(hint, outer - 6)} ─╯`);
		rows.push(bottom);
		return rows;
	}

	handleInput(data: string): void {
		const maxScroll = Math.max(0, this.total - this.visible);
		const to = (next: number): void => {
			const clamped = Math.max(0, Math.min(maxScroll, next));
			if (clamped !== this.scroll) {
				this.scroll = clamped;
				this.o.requestRender();
			}
		};
		if (matchesKey(data, "up") || data === "k") to(this.scroll - 1);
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

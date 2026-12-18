/**
 * Lightweight scrollable TUI overlay component for `/btw` answers and `/handoff` confirmation.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/** Action returned by {@link TextOverlayComponent}. */
export type OverlayAction = "dismiss" | "confirm" | "edit" | "cancel";

/** Configuration for {@link TextOverlayComponent}. */
export interface TextOverlayOptions {
	title: string;
	body: string;
	mode: "dismiss" | "confirm";
	maxBodyLines?: number;
	theme: Theme;
	requestRender: () => void;
	onDone: (action: OverlayAction) => void;
}

const DEFAULT_MAX_BODY_LINES = 18;

/** Scrollable bordered overlay supporting dismiss (`/btw`) and confirm/edit/cancel (`/handoff`). */
export class TextOverlayComponent implements Component {
	private scroll = 0;
	private totalWrapped = 0;

	constructor(private readonly opts: TextOverlayOptions) {}

	invalidate(): void {
		// Stateless rendering derived from current body and scroll offset.
	}

	render(width: number): string[] {
		const safeWidth = Math.max(20, width);
		const innerWidth = Math.max(10, safeWidth - 4);
		const maxBody = this.opts.maxBodyLines ?? DEFAULT_MAX_BODY_LINES;
		const wrapped = this.opts.body
			.split("\n")
			.flatMap((line) => (line === "" ? [""] : wrapTextWithAnsi(line, innerWidth)));
		this.totalWrapped = wrapped.length;
		const maxScroll = Math.max(0, wrapped.length - maxBody);
		this.scroll = Math.min(this.scroll, maxScroll);
		const visible = wrapped.slice(this.scroll, this.scroll + maxBody);

		const border = (text: string): string => this.opts.theme.fg("border", text);
		const top =
			border(`╭─ ${truncateToWidth(this.opts.title, Math.max(4, safeWidth - 6))} `) +
			border(
				`${"─".repeat(Math.max(0, safeWidth - 4 - Math.min(this.opts.title.length, Math.max(4, safeWidth - 6))))}╮`,
			);
		const scrollHint = maxScroll > 0 ? ` [${this.scroll + 1}-${this.scroll + visible.length}/${wrapped.length}]` : "";
		const footerText =
			this.opts.mode === "confirm"
				? `Enter confirm · Ctrl+G edit · Esc cancel${scrollHint}`
				: `Esc/Enter/q close · ↑↓ scroll${scrollHint}`;
		const bottom = border(`╰─ ${truncateToWidth(footerText, Math.max(4, safeWidth - 6))} ─╯`);

		const rows = [top];
		for (const line of visible) {
			const padded = truncateToWidth(line, innerWidth);
			rows.push(`${border("│")} ${padded}`);
		}
		rows.push(bottom);
		return rows;
	}

	handleInput(data: string): void {
		const maxBody = this.opts.maxBodyLines ?? DEFAULT_MAX_BODY_LINES;
		const maxScroll = Math.max(0, this.totalWrapped - maxBody);
		if (matchesKey(data, "up") || data === "k") {
			if (this.scroll > 0) {
				this.scroll -= 1;
				this.opts.requestRender();
			}
			return;
		}
		if (matchesKey(data, "down") || data === "j") {
			if (this.scroll < maxScroll) {
				this.scroll += 1;
				this.opts.requestRender();
			}
			return;
		}
		if (matchesKey(data, "pageUp")) {
			this.scroll = Math.max(0, this.scroll - maxBody);
			this.opts.requestRender();
			return;
		}
		if (matchesKey(data, "pageDown")) {
			this.scroll = Math.min(maxScroll, this.scroll + maxBody);
			this.opts.requestRender();
			return;
		}
		if (this.opts.mode === "confirm") {
			if (matchesKey(data, "enter") || matchesKey(data, "return") || data === "y") {
				this.opts.onDone("confirm");
			} else if (matchesKey(data, "ctrl+g") || data === "e") {
				this.opts.onDone("edit");
			} else if (matchesKey(data, "escape") || matchesKey(data, "esc") || data === "n" || data === "q") {
				this.opts.onDone("cancel");
			}
			return;
		}
		if (
			matchesKey(data, "escape") ||
			matchesKey(data, "esc") ||
			matchesKey(data, "enter") ||
			matchesKey(data, "return") ||
			data === "q"
		) {
			this.opts.onDone("dismiss");
		}
	}
}

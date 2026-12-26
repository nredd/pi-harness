/** A below-editor report with a focused one-line overlay for navigation. */

import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { renderContext } from "./layout.ts";
import type { ContextReport } from "./report.ts";

const WIDGET = "session-kit:context";

/** The current context reading and a subscription that returns its removal function. */
export interface ContextViewSource {
	/** Whose context it is, when it isn't this session's. */
	name?: string;
	getReport(): ContextReport;
	subscribe(listener: (report: ContextReport) => void): () => void;
}

// Register one lifecycle handler per extension instance, not one per opening. In particular, don't
// unregister during shutdown: Pi iterates the handler list in place, so removing one can skip the next.
type ViewOwner = { close?: () => void };
const owners = new WeakMap<ExtensionAPI, ViewOwner>();

function ownerOf(pi: ExtensionAPI): ViewOwner {
	const current = owners.get(pi);
	if (current) return current;
	const owner: ViewOwner = {};
	pi.on("session_shutdown", () => owner.close?.());
	owners.set(pi, owner);
	return owner;
}

/**
 * Open the live report without waiting for the agent or changing the editor text.
 * Resolves when mounted, not when dismissed. On false, the command should open its plain report
 * in the inspector instead. Closing due to session replacement never opens a fallback.
 */
export function openContextView(pi: ExtensionAPI, ctx: ExtensionContext, source: ContextViewSource): Promise<boolean> {
	if (ctx.mode !== "tui" || !ctx.hasUI) return Promise.resolve(false);
	const owner = ownerOf(pi);
	owner.close?.();
	return new Promise((resolve) => void mount(ctx, source, owner, resolve));
}

async function mount(
	ctx: ExtensionContext,
	source: ContextViewSource,
	owner: ViewOwner,
	resolve: (handled: boolean) => void,
): Promise<void> {
	let active = true;
	let hasWidget = false;
	let stop: (() => void) | undefined;
	let done: (() => void) | undefined;
	const close = (handled: boolean): void => {
		if (!active) return;
		active = false;
		owner.close = undefined;
		try {
			stop?.();
			if (hasWidget) ctx.ui.setWidget(WIDGET, undefined);
		} finally {
			done?.();
			resolve(handled);
		}
	};
	owner.close = () => close(true);

	try {
		await ctx.ui.custom<void>(
			(tui, _theme, _keys, finish) => {
				done = finish;
				let report = source.getReport();
				let page: "Overview" | "Sources" = "Overview";
				let offset = 0;
				let visible = 0;
				let total = 0;
				const render = (width: number): string[] => {
					const frame = renderContext(report, {
						width,
						height: tui.terminal.rows,
						page,
						offset,
						name: source.name,
						theme: process.env.NO_COLOR ? undefined : ctx.ui.theme,
					});
					({ offset, visible, total } = frame);
					return frame.lines;
				};
				ctx.ui.setWidget(WIDGET, () => ({ invalidate() {}, render }), { placement: "belowEditor" });
				hasWidget = true;
				stop = source.subscribe((next) => {
					if (!active) return;
					report = next;
					tui.requestRender();
				});
				return {
					invalidate() {},
					render(width) {
						const destination = page === "Overview" ? "Sources" : "Overview";
						const keys = `↑↓/jk Pg↑↓ Home/End Tab ${destination} Esc/q`;
						const compact = `↑↓ j/k · PgUp/PgDn · Home/End · Tab ${destination} · Esc/q`;
						const position = visible > 0 && visible < total ? ` · ${offset + 1}–${offset + visible}/${total}` : "";
						const full = `↑↓ j/k scroll · PgUp/PgDn · Home/End · Tab ${destination} · Esc/q close${position}`;
						const hint = [full, compact].find((line) => visibleWidth(line) <= width - 2) ?? keys;
						const fit = truncateToWidth(`  ${hint}`, width);
						return [process.env.NO_COLOR ? stripVTControlCharacters(fit) : ctx.ui.theme.fg("accent", fit)];
					},
					handleInput(data) {
						const max = Math.max(0, total - visible);
						if (matchesKey(data, "escape") || matchesKey(data, "q")) close(true);
						else if (matchesKey(data, "tab")) {
							page = page === "Overview" ? "Sources" : "Overview";
							offset = 0;
							// Update the bounds before a second key arrives, even if this page has not been painted yet.
							render(tui.terminal.columns);
						} else if (matchesKey(data, "up") || matchesKey(data, "k")) offset = Math.max(0, offset - 1);
						else if (matchesKey(data, "down") || matchesKey(data, "j")) offset = Math.min(max, offset + 1);
						else if (matchesKey(data, "pageUp")) offset = Math.max(0, offset - Math.max(1, visible));
						else if (matchesKey(data, "pageDown")) offset = Math.min(max, offset + Math.max(1, visible));
						else if (matchesKey(data, "home") || data === "g") offset = 0;
						else if (matchesKey(data, "end") || data === "G") offset = max;
					},
					dispose: () => close(true),
				};
			},
			{
				overlay: true,
				overlayOptions: { anchor: "bottom-left", width: "100%", maxHeight: 1 },
				onHandle: () => resolve(true),
			},
		);
	} catch {
		// An unavailable host surface is handled by the command's inspector fallback.
	} finally {
		close(false);
	}
}

import type { ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export const READY_PLAN_ACTIONS = [
	"show",
	"implement-here",
	"implement-fresh",
	"export",
	"edit",
	"save",
	"stay",
	"exit",
] as const;

export type ReadyPlanAction = (typeof READY_PLAN_ACTIONS)[number];

const READY_PLAN_LABELS: Record<ReadyPlanAction, string> = {
	show: "Show latest proposed plan",
	"implement-here": "Implement here",
	"implement-fresh": "Start fresh and implement",
	export: "Export plan…",
	edit: "Edit plan…",
	save: "Save for later",
	stay: "Stay in Plan mode",
	exit: "Discard plan and exit",
};

// Reserve room for a cursor, the longest label, and a gap between columns.
const COLUMN_WIDTH = 4 + Math.max(...Object.values(READY_PLAN_LABELS).map((label) => visibleWidth(label)));

function heading(width: number, theme: Theme, keybindings: KeybindingsManager): string[] {
	const title = theme.bold("Plan ready");
	// Ctrl+C closes without selecting Stay and Ctrl+G always opens the editor.
	const available = (key: string) => key !== "ctrl+c" && key !== "ctrl+g";
	const confirm = keybindings.getKeys("tui.select.confirm").find(available) ?? "space";
	const cancelKey = keybindings.getKeys("tui.select.cancel").find(available);
	const cancel = cancelKey === "escape" ? "esc" : cancelKey;
	const hints = ["←→ move", `${confirm} select`];
	if (cancel) hints.push(`${cancel} stay`);
	const controls = hints.join(" · ");
	const full = `${controls} · ctrl+g edit`;
	const room = width - visibleWidth(title);
	const help = visibleWidth(full) + 4 <= room ? full : controls;
	const gap = room - visibleWidth(help);
	if (gap >= 4) return [title + " ".repeat(gap) + theme.fg("dim", help)];
	const narrow = visibleWidth(controls) <= width ? controls : ["←→", confirm, cancel].filter(Boolean).join("  ");
	return [truncateToWidth(title, width), ...wrapTextWithAnsi(theme.fg("dim", narrow), width)];
}

/**
 * Shows the compact ready-plan action chooser used in fullscreen TUI sessions.
 *
 * Escape resolves to `stay` (keep the plan, remain in Plan mode), Ctrl+C closes with no action,
 * Ctrl+G resolves to `edit` (the same key core uses for its external editor), and the plan is only
 * discarded through the explicit `exit` item.
 */
export async function chooseReadyPlanAction(ctx: ExtensionContext): Promise<ReadyPlanAction | undefined> {
	if (ctx.mode !== "tui" || !ctx.hasUI) return undefined;

	return ctx.ui.custom<ReadyPlanAction | undefined>(
		(tui, theme, keybindings, done) => {
			let selected = 0;
			let closed = false;
			let cells: Array<{ action: ReadyPlanAction; x: number; y: number; width: number }> = [];

			const finish = (action: ReadyPlanAction | undefined) => {
				if (closed) return;
				closed = true;
				done(action);
			};
			const select = (index: number) => {
				selected = (index + READY_PLAN_ACTIONS.length) % READY_PLAN_ACTIONS.length;
				tui.requestRender();
			};
			const activate = () => finish(READY_PLAN_ACTIONS[selected]);

			return {
				render(width: number) {
					cells = [];
					if (width <= 0) return [];
					const lines = heading(width, theme, keybindings);
					const columns = width >= 4 * COLUMN_WIDTH ? 4 : width >= 2 * COLUMN_WIDTH ? 2 : 1;
					const stride = Math.floor(width / columns);
					let row = "";
					for (const [index, action] of READY_PLAN_ACTIONS.entries()) {
						const label = READY_PLAN_LABELS[action];
						const cell = index === selected ? theme.fg("accent", theme.bold(`› ${label}`)) : `  ${label}`;
						const x = (index % columns) * stride;
						// Only a single column can wrap. Limit hit targets to the text on each row.
						for (const line of wrapTextWithAnsi(cell, width)) {
							const left = x === 0 ? "" : row;
							if (x === 0) lines.push("");
							const y = lines.length - 1;
							row = left + " ".repeat(x - visibleWidth(left)) + line;
							lines[y] = row;
							cells.push({ action, x, y, width: visibleWidth(line) });
						}
					}
					return lines;
				},
				invalidate() {},
				handleInput(data: string) {
					if (matchesKey(data, Key.ctrl("c"))) {
						finish(undefined);
						return;
					}
					if (matchesKey(data, Key.ctrl("g"))) {
						finish("edit");
						return;
					}
					if (keybindings.matches(data, "tui.select.cancel")) {
						finish("stay");
						return;
					}
					if (keybindings.matches(data, "tui.select.down") || matchesKey(data, Key.right) || data === "\t") {
						select(selected + 1);
						return;
					}
					if (keybindings.matches(data, "tui.select.up") || matchesKey(data, Key.left)) {
						select(selected - 1);
						return;
					}
					if (keybindings.matches(data, "tui.select.confirm") || data === " ") activate();
				},
				handleMouse(event: { type: string; button: string; x: number; y: number }) {
					const cell = cells.find(
						(candidate) => candidate.y === event.y && event.x >= candidate.x && event.x < candidate.x + candidate.width,
					);
					if (!cell) return undefined;
					const index = READY_PLAN_ACTIONS.indexOf(cell.action);
					if (index >= 0 && index !== selected) select(index);
					if (event.type === "click" && event.button === "left") finish(cell.action);
					return { handled: true, capture: event.type === "press" };
				},
			};
		},
		{ blocked: { kind: "permission", message: "Plan ready for review" } },
	);
}

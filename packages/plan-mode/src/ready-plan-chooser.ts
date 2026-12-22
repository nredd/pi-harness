import type { ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/** The ready-plan actions in the order the chooser lists them. */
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

/** One action the ready-plan chooser can resolve to. */
export type ReadyPlanAction = (typeof READY_PLAN_ACTIONS)[number];

/** The label of each ready-plan action, shared by the chooser and the selector RPC hosts get. */
export const READY_PLAN_LABELS: Record<ReadyPlanAction, string> = {
	show: "Show latest proposed plan",
	"implement-here": "Implement here",
	"implement-fresh": "Start fresh and implement",
	export: "Export plan…",
	edit: "Edit plan…",
	save: "Save for later",
	stay: "Stay in Plan mode",
	exit: "Discard plan and exit",
};

const READY_PLAN_DESCRIPTIONS: Record<ReadyPlanAction, string> = {
	show: "Read the plan in a viewer",
	"implement-here": "Build in this session, keeping the conversation",
	"implement-fresh": "Build in a new session with only the plan",
	export: "Write the plan to a Markdown file",
	edit: "Revise the plan in your editor",
	save: "Keep the plan and leave Plan mode",
	stay: "Keep the plan and continue planning",
	exit: "Drop the plan and leave Plan mode",
};

// Review, implement, keep, stay, discard: each of these actions opens the next group. Discard
// stands alone so the one destructive row is set apart before it is selected.
const GROUP_STARTS: ReadonlySet<ReadyPlanAction> = new Set(["implement-here", "export", "stay", "exit"]);
// The only action that loses work. It is drawn in the error color and a digit never runs it.
const DESTRUCTIVE: ReadyPlanAction = "exit";

const widest = (texts: readonly string[]) => Math.max(...texts.map((text) => visibleWidth(text)));
// A cursor and a space, then a digit and two spaces.
const CURSOR_WIDTH = 2;
const NUMBER_WIDTH = 3;
const DESCRIPTION_GAP = 3;
const LABEL_WIDTH = widest(Object.values(READY_PLAN_LABELS));
const NUMBERED_WIDTH = CURSOR_WIDTH + NUMBER_WIDTH + LABEL_WIDTH;
const DESCRIBED_WIDTH = NUMBERED_WIDTH + DESCRIPTION_GAP + widest(Object.values(READY_PLAN_DESCRIPTIONS));
// A fixed allowance, not the host's layout: the host passes a component no height and nothing public
// measures the footer an extension may have replaced. One transcript row and four rows under the
// chooser cover stock's footer (two rows and a status row) and a footer of two rows, a quota row and
// a status row. Past that the host takes rows from the bottom of the chooser and of the footer.
const ROW_ALLOWANCE = 5;

interface ChooserLine {
	text: string;
	/** The action this row selects. Group separators have none. */
	action?: ReadyPlanAction;
}

function heading(width: number, theme: Theme, keybindings: KeybindingsManager, position: string): string[] {
	const cue = "Plan ready";
	const title = theme.bold(cue) + (position && visibleWidth(cue + position) <= width ? theme.fg("dim", position) : "");
	// Ctrl+C closes without selecting Stay and Ctrl+G always opens the editor.
	const available = (key: string) => key !== "ctrl+c" && key !== "ctrl+g";
	const confirm = keybindings.getKeys("tui.select.confirm").find(available) ?? "space";
	const cancelKey = keybindings.getKeys("tui.select.cancel").find(available);
	const cancel = cancelKey === "escape" ? "esc" : cancelKey;
	const arrow = (binding: "tui.select.up" | "tui.select.down", name: string, glyph: string) => {
		const key = keybindings.getKeys(binding)[0] ?? name;
		return key === name ? glyph : key;
	};
	const up = arrow("tui.select.up", "up", "↑");
	const down = arrow("tui.select.down", "down", "↓");
	const move = up.length + down.length === 2 ? up + down : `${up}/${down}`;
	const stay = cancel ? [`${cancel} stay`] : [];
	const pick = `1-${READY_PLAN_ACTIONS.length} pick`;
	const hints = [
		[`${move} move`, pick, `${confirm} select`, ...stay, "ctrl+g edit"],
		[`${move} move`, pick, `${confirm} select`, ...stay],
		[`${move} move`, `${confirm} select`, ...stay],
	].map((parts) => parts.join(" · "));
	const room = width - visibleWidth(title);
	const inline = hints.find((hint) => visibleWidth(hint) + 4 <= room);
	if (inline) return [title + " ".repeat(room - visibleWidth(inline)) + theme.fg("dim", inline)];
	const keysOnly = [move, confirm, ...(cancel ? [cancel] : [])].join("  ");
	const below = hints.find((hint) => visibleWidth(hint) <= width) ?? keysOnly;
	return [truncateToWidth(title, width, ""), ...wrapTextWithAnsi(theme.fg("dim", below), width)];
}

/** Draws one action as a row, or as several when a narrow terminal wraps its label between words. */
function actionRows(action: ReadyPlanAction, index: number, selected: boolean, width: number, theme: Theme): string[] {
	const label = READY_PLAN_LABELS[action];
	const mark = (text: string) => theme.fg(action === DESTRUCTIVE ? "error" : "accent", theme.bold(text));
	const cursor = selected ? "› " : "  ";
	if (width < NUMBERED_WIDTH) {
		// Too narrow for the digits: wrap the label between words under a hanging indent.
		return wrapTextWithAnsi(label, Math.max(1, width - CURSOR_WIDTH)).map((line, row) => {
			const text = truncateToWidth((row === 0 ? cursor : "  ") + line, width, "");
			return selected ? mark(text) : text;
		});
	}
	const number = `${index + 1}  `;
	const row = selected ? mark(cursor + number + label) : cursor + theme.fg("dim", number) + label;
	if (width < DESCRIBED_WIDTH) return [row];
	const gap = " ".repeat(LABEL_WIDTH - visibleWidth(label) + DESCRIPTION_GAP);
	return [row + gap + theme.fg(selected ? "muted" : "dim", READY_PLAN_DESCRIPTIONS[action])];
}

/**
 * Shows the ready-plan action list used in fullscreen TUI sessions: one action per row, grouped
 * as review, implement, keep, stay and discard.
 *
 * Escape resolves to `stay` (keep the plan, remain in Plan mode), Ctrl+C closes with no action,
 * Ctrl+G resolves to `edit` (the same key core uses for its external editor), and a digit runs
 * the action on that row. The plan is only discarded through the explicit `exit` item, which a
 * digit selects without running.
 */
export async function chooseReadyPlanAction(
	ctx: ExtensionContext,
	signal?: AbortSignal,
): Promise<ReadyPlanAction | undefined> {
	if (ctx.mode !== "tui" || !ctx.hasUI || signal?.aborted) return undefined;

	return ctx.ui.custom<ReadyPlanAction | undefined>(
		(tui, theme, keybindings, done) => {
			let selected = 0;
			let closed = false;
			// First body line shown when the list is taller than the terminal.
			let top = 0;
			// The action on each rendered row, for the mouse.
			let targets: Array<ReadyPlanAction | undefined> = [];

			const finish = (action: ReadyPlanAction | undefined) => {
				closed = true;
				signal?.removeEventListener("abort", close);
				done(action);
			};
			const close = () => finish(undefined);
			signal?.addEventListener("abort", close, { once: true });
			const select = (index: number) => {
				selected = (index + READY_PLAN_ACTIONS.length) % READY_PLAN_ACTIONS.length;
				tui.requestRender();
			};

			return {
				render(width: number) {
					targets = [];
					if (width <= 0) return [];
					const rows = Number.isFinite(tui.terminal.rows) ? Math.floor(tui.terminal.rows) : 24;
					const maxRows = Math.max(1, rows - ROW_ALLOWANCE);
					const current = READY_PLAN_ACTIONS[selected];
					const spaced: ChooserLine[] = [];
					for (const [index, action] of READY_PLAN_ACTIONS.entries()) {
						if (GROUP_STARTS.has(action)) spaced.push({ text: "" });
						for (const text of actionRows(action, index, action === current, width, theme)) {
							spaced.push({ text, action });
						}
					}
					let head = heading(width, theme, keybindings, "");
					let body = spaced;
					// A short terminal gives up the group spacing first, then the hint row, then scrolls.
					if (head.length + body.length > maxRows) body = spaced.filter((line) => line.action);
					if (head.length + body.length > maxRows) {
						const position = ` ${selected + 1}/${READY_PLAN_ACTIONS.length}`;
						head = maxRows > 1 ? heading(width, theme, keybindings, position).slice(0, 1) : [];
						const room = maxRows - head.length;
						const first = body.findIndex((line) => line.action === current);
						const last = first + body.filter((line) => line.action === current).length - 1;
						top = Math.max(Math.min(top, body.length - room, first), Math.min(first, last - room + 1));
						body = body.slice(top, top + room);
					} else {
						top = 0;
					}
					targets = [...head.map(() => undefined), ...body.map((line) => line.action)];
					return [...head, ...body.map((line) => line.text)];
				},
				invalidate() {},
				dispose() {
					closed = true;
					signal?.removeEventListener("abort", close);
				},
				handleInput(data: string) {
					if (closed) return;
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
					if (keybindings.matches(data, "tui.select.down") || matchesKey(data, Key.down) || data === "\t") {
						select(selected + 1);
						return;
					}
					if (keybindings.matches(data, "tui.select.up") || matchesKey(data, Key.up)) {
						select(selected - 1);
						return;
					}
					if (keybindings.matches(data, "tui.select.confirm") || data === " ") {
						finish(READY_PLAN_ACTIONS[selected]);
						return;
					}
					// Only a lone digit picks a row, so a pasted number never runs an action.
					const picked = data.length === 1 ? READY_PLAN_ACTIONS[Number.parseInt(data, 10) - 1] : undefined;
					if (!picked) return;
					if (picked === DESTRUCTIVE) select(READY_PLAN_ACTIONS.indexOf(picked));
					else finish(picked);
				},
				handleMouse(event: { type: string; button: string; x: number; y: number }) {
					// The whole row is the target, not only its text.
					if (closed) return undefined;
					const action = targets[event.y];
					if (!action) return undefined;
					const index = READY_PLAN_ACTIONS.indexOf(action);
					if (index !== selected) select(index);
					if (event.type === "click" && event.button === "left") finish(action);
					return { handled: true, capture: event.type === "press" };
				},
			};
		},
		{ blocked: { kind: "permission", message: "Plan ready for review" } },
	);
}

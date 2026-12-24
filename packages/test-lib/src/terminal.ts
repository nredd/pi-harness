/** Terminal constants shared by footer and status-line scenarios, and a painted view of rendered rows. */

import { initTheme, type Theme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import { Text, type TUI } from "@earendil-works/pi-tui";
import xterm, { type IBufferCell, type IBufferLine } from "@xterm/headless";

/** Marker the status-line fixtures render, asserted verbatim at every width. */
export const STATUS = "STATUS-LINE-OK";

/** Widths every layout scenario must survive, from narrow to ultrawide. */
export const WIDTHS = [60, 80, 120, 160, 200, 240, 320];

/** One cell as a terminal shows it. A color is `undefined` when it is the terminal default. */
export interface PaintedCell {
	text: string;
	background: number | undefined;
	foregroundMode: number;
	foreground: number | undefined;
	bold: boolean;
	faint: boolean;
	inverse: boolean;
}

/** Map one xterm buffer cell to its painted representation. */
export function readCell(cell: IBufferCell): PaintedCell {
	return {
		text: cell.getChars(),
		background: cell.isBgDefault() ? undefined : cell.getBgColor(),
		foregroundMode: cell.getFgColorMode(),
		foreground: cell.isFgDefault() ? undefined : cell.getFgColor(),
		bold: cell.isBold() !== 0,
		faint: cell.isDim() !== 0,
		inverse: cell.isInverse() !== 0,
	};
}

/** The theme stock Pi hands a tool renderer. Initializes `name` (default `"dark"`). */
export function stockTheme(name = "dark"): Theme {
	initTheme(name, false);
	let theme: Theme | undefined;
	const renderCall = (_args: unknown, given: Theme) => {
		theme = given;
		return new Text("", 0, 0);
	};
	const ui = {} as unknown as TUI;
	new ToolExecutionComponent("probe", "probe", {}, {}, { renderCall } as never, ui, process.cwd()).render(20);
	return theme as Theme;
}

/**
 * Paint rendered `lines` into a headless terminal `columns` wide and read every cell back.
 * The terminal interprets the escape sequences, so an assertion on a cell holds for any spelling of them.
 */
export async function paintRows(lines: readonly string[], columns: number): Promise<PaintedCell[][]> {
	const emulator = new xterm.Terminal({ cols: columns, rows: Math.max(1, lines.length), allowProposedApi: true });
	try {
		await new Promise<void>((resolve) => emulator.write(lines.join("\r\n"), resolve));
		const buffer = emulator.buffer.active;
		// The terminal was created with exactly these rows and columns, so every cell exists.
		return lines.map((_, row) =>
			Array.from({ length: columns }, (_, column) =>
				readCell((buffer.getLine(row) as IBufferLine).getCell(column) as IBufferCell),
			),
		);
	} finally {
		emulator.dispose();
	}
}

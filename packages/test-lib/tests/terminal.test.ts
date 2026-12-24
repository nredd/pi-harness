import { expect, test } from "vitest";
import { paintRows, STATUS, stockTheme, WIDTHS } from "../src/terminal.ts";

test("exposes the status marker and ascending widths", () => {
	expect(STATUS).toBe("STATUS-LINE-OK");
	expect([...WIDTHS].sort((a, b) => a - b)).toEqual(WIDTHS);
});

test("painted rows report each cell as the terminal shows it, whatever spelling ends a style", async () => {
	const tint = "\u001b[48;2;10;20;30m";
	const [full, cut, bare, compound, later] = await paintRows(
		[
			`${tint}a\u001b[1;31mb\u001b[22;39m\u001b[2;7m \u001b[49m`,
			`${tint}a\u001b[0mb `,
			`${tint}a\u001b[mb`,
			`${tint}a\u001b[1;49mb`,
			"x",
		],
		3,
	);
	const rgb = (10 << 16) | (20 << 8) | 30;
	expect(full).toEqual([
		{ text: "a", background: rgb, foregroundMode: 0, foreground: undefined, bold: false, faint: false, inverse: false },
		{ text: "b", background: rgb, foregroundMode: 16777216, foreground: 1, bold: true, faint: false, inverse: false },
		{ text: " ", background: rgb, foregroundMode: 0, foreground: undefined, bold: false, faint: true, inverse: true },
	]);
	// A full reset, its bare spelling and a compound code each end the background.
	for (const row of [cut, bare, compound]) {
		expect(row?.map((cell) => cell.background)).toEqual([rgb, undefined, undefined]);
	}
	expect(later?.map((cell) => cell.text)).toEqual(["x", "", ""]);
	expect(await paintRows([], 2)).toEqual([]);
});

test("stockTheme returns the initialized stock Pi theme", () => {
	const darkBg = stockTheme().getBgAnsi("toolPendingBg");
	const lightBg = stockTheme("light").getBgAnsi("toolPendingBg");
	expect(darkBg.startsWith("\u001b[")).toBe(true);
	expect(lightBg.startsWith("\u001b[")).toBe(true);
	expect(darkBg).not.toBe(lightBg);
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { initTheme } from "@earendil-works/pi-coding-agent";
import {
	Box,
	getOsc8LinkAtColumn,
	hyperlink,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { paintRows } from "@nredd/pi-test-lib/terminal";
import { test } from "vitest";
import { clipRow, indentedRow, rowBullet, rowIndent } from "../src/row.ts";
import { stockTheme } from "./test-helpers.ts";

const tagged = { fg: (color: string, text: string) => `<${color}>${text}</>` };

test("the bullet says how a row stands in one shape and color per tone", () => {
	assert.equal(rowBullet(tagged, "live"), "<muted>○</>");
	assert.equal(rowBullet(tagged, "done"), "<success>●</>");
	assert.equal(rowBullet(tagged, "failed"), "<error>●</>");
	assert.equal(rowBullet(tagged, "idle"), "<dim>●</>");
});

test("a row is indented by two columns from 32 columns up", () => {
	assert.equal(rowIndent(32), "  ");
	assert.equal(rowIndent(31), "");
	let invalidated = 0;
	const row = indentedRow({ render: (width) => [`w${width}`, "next"], invalidate: () => invalidated++ });
	assert.deepEqual(row.render(32), ["  w30", "  next"]);
	assert.deepEqual(row.render(31), ["w31", "next"]);
	row.invalidate();
	assert.equal(invalidated, 1);
});

initTheme("dark", false);

test("a row that fits is returned as it is, padded on request", () => {
	assert.equal(clipRow("abc", 3), "abc");
	assert.equal(clipRow("abc", 5), "abc");
	assert.equal(clipRow("abc", 5, "…", true), "abc  ");
	assert.equal(clipRow("", 2, "…", true), "  ");
	assert.equal(clipRow("abc", 0, "…", true), "");
	assert.equal(clipRow("abc", -1), "");
});

test("a cut row shows what stock truncation shows, at every width", () => {
	const theme = stockTheme();
	const styled = `${theme.fg("error", "✗")} ${theme.fg("toolTitle", theme.bold("read"))} ${theme.fg("accent", "src/directory/file.ts")}`;
	const samples = [
		"plain ascii text",
		styled,
		"日本語のテキスト",
		`tab\there`,
		hyperlink("transcript ↗", "https://example.invalid/t"),
	];
	for (const text of samples) {
		for (const ellipsis of ["…", "...", ""]) {
			for (let width = 1; width <= visibleWidth(text) + 1; width++) {
				for (const pad of [false, true]) {
					const ours = clipRow(text, width, ellipsis, pad);
					const stock = truncateToWidth(text, width, ellipsis, pad);
					const where = `${JSON.stringify(text)} at ${width} with ${JSON.stringify(ellipsis)}`;
					assert.equal(stripTerminalSequences(ours), stripTerminalSequences(stock), where);
					assert.ok(visibleWidth(ours) <= width, where);
				}
			}
		}
	}
	// An ellipsis wider than the row is itself cut, and a wide character never straddles the edge.
	assert.equal(stripTerminalSequences(clipRow("abcdef", 2, "...")), "..");
	assert.equal(stripTerminalSequences(clipRow("日本語", 4)), "日…");
	assert.equal(stripTerminalSequences(clipRow("日本語", 4, "…", true)), "日… ");
});

test("a cut row keeps its background through the ellipsis and the right edge in a stock box", async () => {
	const theme = stockTheme();
	const line = `${theme.fg("error", "✗")} ${theme.fg("toolTitle", theme.bold("read"))} ${theme.fg("accent", "src/directory/directory/directory/file.ts")}`;
	for (const width of [5, 12, 30, 80]) {
		// The row as every tinted row is built: clipped text inside a stock `Box` with a plain background.
		const box = new Box(1, 0, (text) => theme.bg("toolErrorBg", text));
		box.addChild({ render: (inner) => [clipRow(line, inner)], invalidate() {} });
		const rendered = box.render(width);
		assert.deepEqual(rendered.map(visibleWidth), [width]);
		const [cells = []] = await paintRows(rendered, width);
		const [first] = cells;
		assert.notEqual(first?.background, undefined);
		assert.deepEqual(
			cells.map((cell) => cell.background),
			cells.map(() => first?.background),
			`width ${width}`,
		);
		// The same row cut by stock truncation loses the background at the ellipsis, which is why rows use `clipRow`.
		const stock = new Box(1, 0, (text) => theme.bg("toolErrorBg", text));
		stock.addChild({ render: (inner) => [truncateToWidth(line, inner, "…")], invalidate() {} });
		const [stockCells = []] = await paintRows(stock.render(width), width);
		assert.equal(
			stockCells.some((cell) => cell.background === undefined),
			width < 80,
			`width ${width}`,
		);
	}
});

test("the ellipsis and what follows it are plain text, and a cut link ends", async () => {
	const theme = stockTheme();
	// Bold is written here by hand: the theme's own bold is off without a color terminal.
	const cut = clipRow(theme.fg("accent", "\u001b[1mabcdefgh\u001b[22m"), 5);
	const [cells = []] = await paintRows([`${cut}z`], 6);
	assert.deepEqual(
		cells.map((cell) => cell.text),
		["a", "b", "c", "d", "…", "z"],
	);
	assert.deepEqual(
		cells.map((cell) => cell.bold),
		[true, true, true, true, false, false],
	);
	assert.notEqual(cells[3]?.foreground, undefined);
	assert.equal(cells[4]?.foreground, undefined);
	assert.equal(cells[5]?.foreground, undefined);

	const url = "https://example.invalid/transcript";
	const linked = clipRow(`${hyperlink("transcript", url)} tail`, 6);
	assert.equal(getOsc8LinkAtColumn(linked, 4), url);
	assert.equal(getOsc8LinkAtColumn(`${linked} after`, 5), undefined);
	assert.equal(getOsc8LinkAtColumn(`${linked} after`, 8), undefined);
	// A cut after the link has nothing to end, and neither has a row cut down to its ellipsis.
	const past = clipRow(`${hyperlink("ab", url)} tail text`, 6);
	assert.equal(stripTerminalSequences(past), "ab ta…");
	assert.equal(past.split(url).length, 2);
	assert.equal(stripTerminalSequences(clipRow(hyperlink("abc", url), 1)), "…");
});

test("the shared entries are the only exports and each stands alone", () => {
	const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	assert.deepEqual(manifest.exports, { "./row": "./src/row.ts", "./transcript": "./src/transcript.ts" });
	// Consumers bundle each file alone, so it may import stock Pi and nothing of this package.
	for (const path of Object.values<string>(manifest.exports)) {
		const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
		const imports = [...source.matchAll(/(?:from|import\()\s*"([^"]+)"/g)].map((match) => match[1] as string);
		assert.ok(imports.length > 0, path);
		for (const specifier of imports) assert.match(specifier, /^@earendil-works\/pi-(coding-agent|tui)$/, path);
	}
});

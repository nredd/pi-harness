/** Responsive overview and source list for the below-editor context widget. */

import { stripVTControlCharacters } from "node:util";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { sanitize } from "../diff/view.ts";
import { formatTokens, percent } from "../stats/format.ts";
import { seriesPalette } from "../stats/palette.ts";
import { CATEGORIES, type ContextReport } from "./report.ts";
import { MAX_UNEXPLAINED } from "./text.ts";

const LEADING = "  ";
const GUTTER = "   ";
const LETTERS = [...Object.values(CATEGORIES).map(({ letter }) => letter), "O"];
const PALETTE_SIZE = 17;
const GRID_COLUMNS = 25;
/** From this width on the cells stand apart, which makes them about as wide as they are high. */
const SPACED_WIDTH = 110;

type Row = { label: string; letter: string; tokens: number };

interface LayoutOptions {
	width: number;
	height: number;
	offset: number;
	page: "Overview" | "Sources";
	selectedModel?: string;
	theme?: Theme;
}

function overviewRows(report: ContextReport, limit: number | undefined, compact: boolean): Row[] {
	const rows: Row[] = [];
	let small = 0;
	for (const { category, tokens } of report.rows) {
		// The largest one always has its row, also in a nearly empty context.
		if (rows.length > 0 && limit !== undefined && tokens < limit * 0.005) small += tokens;
		else rows.push({ ...CATEGORIES[category], tokens });
	}
	if (small) rows.push({ label: "Other", letter: "O", tokens: small });
	rows.sort((a, b) => b.tokens - a.tokens);
	if (report.unexplained) rows.push({ label: "Not explained", letter: "?", tokens: report.unexplained });
	if (limit !== undefined) {
		const label = report.compaction ? (compact ? "Free to limit" : "Free until compaction") : "Free";
		rows.push({ label, letter: "○", tokens: Math.max(0, limit - report.used) });
	}
	return rows;
}

function heading(report: ContextReport, limit: number | undefined, width: number, options: LayoutOptions): string[] {
	const { theme } = options;
	const model = sanitize(report.model ?? options.selectedModel ?? "Model not reported");
	const title = theme?.bold(theme.fg("accent", model)) ?? model;
	const amount = limit ? `${formatTokens(report.used)} of ${formatTokens(limit)}` : formatTokens(report.used);
	const tail = `${limit ? ` (${percent(report.used, limit)})` : ""}${report.exact ? "" : " · estimate"}`;
	const full = `${amount} tokens${tail}`;
	const usage = visibleWidth(full) <= width ? full : `${amount}${tail}`;
	const inline = `${title} · ${usage}`;
	const header = visibleWidth(inline) <= width ? [inline] : [title, usage];
	const window = `window ${report.window ? formatTokens(report.window) : "unknown"}`;
	const left = limit === undefined ? undefined : limit - report.used;
	const room =
		left === undefined ? window : `${formatTokens(Math.abs(left))} ${left < 0 ? "over" : "left"} · ${window}`;
	const compacts = report.compaction?.by === "session-kit" ? "Compacts at" : "Pi compacts at";
	const detail = report.compaction ? `${compacts} ${formatTokens(report.compaction.tokens)} · ${room}` : room;
	const capacity = visibleWidth(detail) <= width ? detail : room;
	header.push(theme?.fg("muted", capacity) ?? capacity);
	if (Math.abs(report.unexplained) > report.used * MAX_UNEXPLAINED) {
		const warning = `! ${percent(Math.abs(report.unexplained), report.used)} isn't explained`;
		header.push(theme?.fg("warning", warning) ?? warning);
	}
	return header;
}

function ink(theme: Theme | undefined): (letter: string, length: number, gap?: string) => string {
	const cells = (cell: string, length: number, gap = "") => Array.from({ length }, () => cell).join(gap);
	if (!theme) return cells;
	const palette = seriesPalette(theme.colors.accent, PALETTE_SIZE);
	return (letter, length, gap) => {
		if (letter === "○") return theme.fg("dim", cells(letter, length, gap));
		const circles = cells("●", length, gap);
		if (letter === "?") return theme.fg("warning", circles);
		// Keep a category's hue when it changes rank; spread neighboring categories around the wheel.
		return theme.style(circles, { fg: palette[(LETTERS.indexOf(letter) * 7) % PALETTE_SIZE] });
	};
}

function grid(
	rows: Row[],
	columns: number,
	height: number,
	used: number,
	limit: number,
	paint: ReturnType<typeof ink>,
	gap: string,
): string[] {
	const size = columns * height;
	const occupied = Math.min(size, Math.round((used / limit) * size));
	const weights = rows.filter(({ letter, tokens }) => letter !== "○" && tokens > 0);
	// With no known categories, any filled cells are unattributed.
	if (!weights.length) weights.push({ label: "", letter: "?", tokens: 1 });
	const sum = weights.reduce((total, { tokens }) => total + tokens, 0);
	// Allocate the exact occupied count. A minimum of one makes small categories visible when they fit.
	const minimum = occupied >= weights.length ? 1 : 0;
	const shares = weights.map(({ letter, tokens }) => ({ letter, quota: (tokens / sum) * occupied, cells: minimum }));
	for (let i = minimum * weights.length; i < occupied; i++) {
		const best = shares.reduce((top, candidate) =>
			candidate.quota - candidate.cells > top.quota - top.cells ? candidate : top,
		);
		best.cells++;
	}
	const cells = shares
		.map(({ letter, cells }) => letter.repeat(cells))
		.join("")
		.padEnd(size, "○");
	return Array.from({ length: height }, (_, i) => {
		const line = cells.slice(i * columns, (i + 1) * columns);
		return Array.from(line.matchAll(/(.)\1*/g), ([run]) => paint(run.charAt(0), run.length, gap)).join(gap);
	});
}

function columns(label: string, figures: string, width: number, maxLabel: number): string {
	const space = Math.min(maxLabel, width - figures.length - 2);
	if (space <= 0) return figures.trim().replace(/ +/g, " ");
	const fit = truncateToWidth(label, space);
	return `${fit}${" ".repeat(space - visibleWidth(fit) + 2)}${figures}`;
}

function legend(rows: Row[], width: number, limit: number | undefined, paint: ReturnType<typeof ink>): string[] {
	return rows.map(({ label, letter, tokens }) => {
		const mark = letter === "○" || letter === "?" ? "" : "~";
		const amount = `${mark}${formatTokens(tokens)}`.padStart(6);
		const share = (limit ? percent(tokens, limit) : "—").padStart(7);
		return `${paint(letter, 1)} ${columns(label, `${amount} ${share}`, width - 2, 23)}`;
	});
}

function sources(report: ContextReport, width: number, theme: Theme | undefined): string[] {
	const title = (text: string) => theme?.bold(theme.fg("accent", text)) ?? text;
	const rows: string[] = [];
	for (const [category, { label }] of Object.entries(CATEGORIES)) {
		const group = report.sources.filter((source) => source.category === category);
		if (group.length) {
			rows.push(title(label));
			for (const { name, tokens, count } of group) {
				rows.push(`  ${columns(sanitize(name), `~${formatTokens(tokens)} ×${count}`, width - 2, 32)}`);
			}
		}
		if (category === "results" && report.largest.length) {
			rows.push(title("Largest single results"));
			for (const { tool, tokens } of report.largest)
				rows.push(`  ${columns(sanitize(tool), `~${formatTokens(tokens)}`, width - 2, 32)}`);
		}
	}
	return rows.length ? rows : ["No sources yet"];
}

/** Render one page and return its scroll bounds; all dimensions are terminal cells, not string lengths. */
export function renderContext(
	report: ContextReport,
	options: LayoutOptions,
): { lines: string[]; offset: number; visible: number; total: number } {
	const { width, height, offset, page, theme } = options;
	const budget = Math.floor(height / 2);
	const inner = width - LEADING.length * 2;
	const limit = report.compaction?.tokens ?? report.window;
	const paint = ink(theme);
	const main = page === "Overview";
	const side = main && !!limit && width >= 86 && budget >= 5;
	const gap = side && width >= SPACED_WIDTH ? " " : "";
	const sideWidth = GRID_COLUMNS + (GRID_COLUMNS - 1) * gap.length;
	const headingWidth = side ? inner - sideWidth - GUTTER.length : inner;
	const header = heading(report, limit, headingWidth, options);
	if (!main) header.push(theme?.bold("Sources") ?? "Sources");
	else if (side) header.push("");
	const visible = Math.max(0, budget - header.length);
	const rows = overviewRows(report, limit, width < 70);
	// Prefer another legend line over a grid when only one body line fits.
	const stacked = main && !!limit && width < 55 && visible > 1;
	const narrowGrid = main && !!limit && width >= 55 && !side && visible > 1;
	const beside = side || narrowGrid;
	const gridWidth = beside ? (side ? sideWidth : Math.min(20, inner - GUTTER.length - 35)) : inner;
	const rowWidth = beside ? inner - gridWidth - GUTTER.length : inner;
	const body = main ? legend(rows, rowWidth, limit, paint) : sources(report, inner, theme);
	const room = visible - Number(stacked);
	const start = Math.min(offset, Math.max(0, body.length - room));
	const shown = body.slice(start, start + room);
	const gridHeight = side ? Math.min(17, budget) : narrowGrid ? Math.min(5, visible) : Number(stacked);
	const columnCount = side ? GRID_COLUMNS : gridWidth;
	const cells = limit && gridHeight ? grid(rows, columnCount, gridHeight, report.used, limit, paint, gap) : [];
	const pair = (labels: string[]) =>
		Array.from(
			{ length: Math.max(labels.length, cells.length) },
			(_, i) => `${cells[i] ?? " ".repeat(gridWidth)}${labels[i] ? `${GUTTER}${labels[i]}` : ""}`,
		);
	const lines = side ? pair([...header, ...shown]) : [...header, ...(narrowGrid ? pair(shown) : [...cells, ...shown])];
	return {
		lines: lines.slice(0, budget).map((line) => {
			const fit = truncateToWidth(`${LEADING}${line}`, width);
			return theme ? fit : stripVTControlCharacters(fit);
		}),
		offset: start,
		visible: room,
		total: body.length,
	};
}

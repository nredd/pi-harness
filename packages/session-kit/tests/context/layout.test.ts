import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";
import { renderContext } from "../../src/context/layout.ts";
import type { ContextReport } from "../../src/context/report.ts";

const report: ContextReport = {
	version: 1,
	source: "live",
	model: "test/demo-model",
	exact: true,
	used: 147_000,
	window: 1_000_000,
	compaction: { tokens: 367_000, by: "session-kit" },
	rows: [
		{ category: "results", count: 8, tokens: 100_000 },
		{ category: "tools", count: 3, tokens: 30_000 },
		{ category: "user", count: 1, tokens: 1_000 },
	],
	unexplained: 16_000,
	sources: [{ category: "user", name: "Prompt", count: 1, tokens: 1_000 }],
	largest: [],
};

const gridFrom = (lines: string[]) =>
	lines
		.map((line) => line.match(/^ {2}((?:[RDO?○] ){24}[RDO?○]|[RDO?○]{2,})(?= {3}|$)/)?.[1] ?? "")
		.join("")
		.replaceAll(" ", "");

describe("context layout without color", () => {
	it.each([
		[160, 425, 170],
		[100, 425, 170],
		[60, 90, 36],
		[40, 36, 14],
	])("renders at %i columns without clipping accounting", (width, cells, filled) => {
		const { lines } = renderContext(report, { width, height: 40, offset: 0, page: "Overview" });
		const grid = gridFrom(lines);
		expect(grid).toHaveLength(cells);
		expect(grid.replaceAll("○", "")).toHaveLength(filled);
		expect(grid).toMatch(/^R+D+O\?+○+$/);
		expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
		expect(lines.length).toBeLessThanOrEqual(20);
		const text = lines.join("\n");
		expect(text).toContain("147k of 367k tokens (40.1%)");
		expect(text).toContain("220k left");
		// The window is what gives way first.
		expect(text).toContain(width > 40 ? "Compacts at 367k · 220k left · window 1M" : "Compacts at 367k · 220k left");
		expect(text.includes("window")).toBe(width > 40);
		expect(text).toMatch(/R Tool results +~100k +27.2%/);
		expect(text).toMatch(/O Other +~1k +0.3%/);
		expect(text).toMatch(/Not explained +16k +4.4%/);
		expect(text).toMatch(/Free.*220k +59.9%/);
		expect(text).toContain("! 10.9% isn't explained");
	});

	it("names the largest row of a nearly empty context, and lists what is added up last", () => {
		const rows: ContextReport["rows"] = [
			{ category: "results", count: 1, tokens: 1_900 },
			{ category: "calls", count: 1, tokens: 1_200 },
			{ category: "text", count: 1, tokens: 1_100 },
		];
		const paint = (tokens: number) =>
			renderContext(
				{ ...report, used: 4_200, rows, unexplained: 0, compaction: { by: "session-kit", tokens } },
				{ width: 100, height: 40, offset: 0, page: "Overview" },
			).lines.join("\n");
		expect(paint(1_000_000)).toMatch(/R Tool results +~2k.*O Other +~2k.*○ Free/s);
		expect(paint(230_000)).toMatch(/R Tool results +~2k.*C Tool calls +~1k.*O Other +~1k.*○ Free/s);
	});

	it("scales by Pi's trigger, then falls back to the window, without inventing a limit", () => {
		const { lines } = renderContext(
			{ ...report, compaction: { by: "pi", tokens: 100_000 } },
			{ width: 160, height: 40, offset: 0, page: "Overview" },
		);
		expect(lines.join("\n")).toContain("Pi compacts at 100k · 47k over · window 1M");
		expect(gridFrom(lines)).not.toContain("○");
		const withoutCompaction = { ...report, compaction: undefined, unexplained: -3_000, exact: false };
		const paint = (data: ContextReport) =>
			renderContext(data, { width: 100, height: 20, offset: 0, page: "Overview" }).lines.join("\n");
		expect(paint(withoutCompaction)).toMatch(/147k of 1M tokens .*estimate/);
		expect(paint(withoutCompaction)).toMatch(/Not explained +-3k +-0.3%/);
		const unknown = paint({ ...withoutCompaction, model: undefined, window: undefined });
		expect(unknown).toContain("No reply yet · 147k tokens · estimate");
		expect(unknown).toContain("window unknown");
		expect(unknown).not.toContain("left");
		expect(unknown).not.toContain("○");
	});

	it("uses zero filled cells when nearly empty and shrinks before scrolling counts", () => {
		const nearEmpty = {
			...report,
			used: 3,
			rows: [{ category: "user" as const, tokens: 3, count: 1 }],
			unexplained: 0,
		};
		const { lines } = renderContext(nearEmpty, { width: 40, height: 16, offset: 0, page: "Overview" });
		expect(gridFrom(lines)).toBe("○".repeat(36));
		const short = renderContext(report, { width: 60, height: 8, offset: 99, page: "Overview" });
		expect(short.lines).toHaveLength(4);
		expect(short.lines.at(-1)).toMatch(/Free to limit +220k +59.9%/);
		expect(gridFrom(short.lines)).toBe("");
	});

	it("cuts the grid before the numbers on short or unusually narrow terminals", () => {
		const narrow = renderContext(report, { width: 24, height: 40, offset: 0, page: "Overview" });
		expect(narrow.lines.join("\n")).toContain("147k of 367k (40.1%)");
		expect(narrow.lines.join("\n")).toContain("27.2%");
		const tiny = renderContext(report, { width: 16, height: 40, offset: 0, page: "Overview" });
		expect(tiny.lines.join("\n")).toMatch(/^ {2}R ~100k 27.2%$/m);
		const unknown = { ...report, compaction: undefined, window: undefined };
		const narrowest = renderContext(unknown, { width: 16, height: 40, offset: 0, page: "Overview" });
		expect(narrowest.lines.join("\n")).toContain("window unkn");
		const tallLegend = renderContext(report, { width: 100, height: 40, offset: 0, page: "Overview" });
		const noAttribution: ContextReport = { ...report, used: 0, rows: [], unexplained: 0 };
		const empty = renderContext(noAttribution, { width: 100, height: 24, offset: 0, page: "Overview" });
		expect(gridFrom(tallLegend.lines)).toHaveLength(425);
		expect(gridFrom(empty.lines)).toBe("○".repeat(300));
		const fiveRows = renderContext(report, { width: 60, height: 32, offset: 0, page: "Overview" });
		const moreRows = renderContext(
			{ ...report, rows: [...report.rows, { category: "calls", count: 1, tokens: 4_000 }] },
			{ width: 60, height: 32, offset: 0, page: "Overview" },
		);
		expect(moreRows.lines).toHaveLength(fiveRows.lines.length + 1);
		expect(moreRows.lines.at(-1)).toMatch(/^ +○ Free to limit/);
	});

	it("shows all kinds of sources, even tiny ones, and preserves figures beside unsafe or wide labels", () => {
		const reading: ContextReport = {
			...report,
			model: "\x1btest/模型模型模型模型模型模型模型模型",
			sources: [
				{ category: "results", name: "read", tokens: 2_000, count: 5 },
				{ category: "calls", name: "read", tokens: 40, count: 5 },
				{ category: "tools", name: "package-a", tokens: 3_000, count: 2 },
				{ category: "agents", name: "worker", tokens: 599, count: 1 },
				{ category: "resent", name: "\x1b模型".repeat(20), tokens: 123, count: 44 },
			],
			largest: [{ tool: "read", tokens: 750 }],
		};
		const { lines } = renderContext(reading, { width: 40, height: 40, offset: 0, page: "Sources" });
		const text = lines.join("\n");
		expect(text).not.toContain("\x1b");
		expect(lines.every((line) => visibleWidth(line) <= 40)).toBe(true);
		expect(text).toMatch(/Tool results\n +read +~2k ×5/);
		expect(text).toMatch(/Largest single results\n +read +~750/);
		expect(text).toMatch(/Tool calls\n +read +~40 ×5/);
		expect(text).toMatch(/Tool definitions\n +package-a +~3k ×2/);
		expect(text).toMatch(/Subagent reports\n +worker +~599 ×1/);
		expect(text).toMatch(/Prompt sent again\n.*~123 ×44/);
		const empty = renderContext(
			{ ...reading, sources: [], largest: [] },
			{ width: 40, height: 40, offset: 0, page: "Sources" },
		);
		expect(empty.lines.at(-1)).toContain("No sources yet");
	});
});

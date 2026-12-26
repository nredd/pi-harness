import { expect, it } from "vitest";
import type { ContextReport } from "../../src/context/report.ts";
import { formatContext } from "../../src/context/text.ts";

const report: ContextReport = {
	version: 1,
	source: "live",
	model: "p/demo-model",
	used: 147_000,
	exact: true,
	window: 1_000_000,
	compaction: { tokens: 367_000, by: "session-kit" },
	rows: [
		{ category: "results", tokens: 61_000, count: 40 },
		{ category: "calls", tokens: 24_000, count: 44 },
		{ category: "tools", tokens: 19_000, count: 41 },
		{ category: "resent", tokens: 41_000, count: 2 },
	],
	unexplained: 2_000,
	sources: [],
	largest: [],
};
const lines = (changes: Partial<ContextReport>) => formatContext({ ...report, ...changes }).split("\n");

it("prints the numbers of the view, with shares of the compaction limit", () => {
	expect(formatContext(report)).toBe(
		[
			"p/demo-model · 147k of 367k tokens (40.1%)",
			"Compacts at 367k · 220k left · window 1M",
			"",
			"Tool results            ~61k  16.6%",
			"Tool calls              ~24k   6.5%",
			"Tool definitions        ~19k   5.2%",
			"Prompt sent again       ~41k  11.2%",
			"Not explained             2k   0.5%",
			"Free until compaction   220k  59.9%",
		].join("\n"),
	);
});

it("says that a total is an estimate, and that nobody answered yet", () => {
	expect(lines({ exact: false, model: undefined })[0]).toBe("No reply yet · 147k of 367k tokens (40.1%) · estimate");
});

it.each([
	[
		"Pi's trigger",
		{ compaction: { tokens: 160_000, by: "pi" as const }, window: 200_000 },
		"Pi compacts at 160k · 13k left · window 200k",
		"Free until compaction    13k   8.1%",
	],
	[
		"the window without compaction",
		{ compaction: undefined, window: 200_000 },
		"Doesn't compact by itself · 53k left · window 200k",
		"Free                     53k  26.5%",
	],
	[
		"a context over its limit",
		{ compaction: { tokens: 100_000, by: "session-kit" as const }, window: undefined },
		"Compacts at 100k · 47k over",
		"Not explained             2k   2.0%",
	],
])("measures against %s", (_name, changes, second, last) => {
	expect([lines(changes)[1], lines(changes).at(-1)]).toEqual([second, last]);
});

it("leaves out shares where nothing is known of the model, and what is fully explained", () => {
	expect(lines({ compaction: undefined, window: undefined, unexplained: 0, rows: report.rows.slice(0, 1) })).toEqual([
		"p/demo-model · 147k tokens",
		"window unknown",
		"",
		"Tool results            ~61k",
	]);
});

it.each([
	[14_700, undefined],
	[14_701, "Warning: 10.0% of the context isn't explained, so the rows may be wrong."],
	[-29_400, "Warning: 20.0% of the context isn't explained, so the rows may be wrong."],
])("warns past a tenth of the context: %i", (unexplained, warning) => {
	expect(lines({ unexplained }).find((line) => line.startsWith("Warning"))).toBe(warning);
});

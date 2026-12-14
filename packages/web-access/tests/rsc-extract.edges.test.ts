import assert from "node:assert/strict";
import { test } from "vitest";

import { extractRSCContent } from "../src/rsc-extract.ts";

type Chunks = Record<string, unknown>;

/** Build an HTML page whose flight payload carries `chunks` (strings are used verbatim, others JSON-encoded). */
function page(chunks: Chunks, title = "Doc | Site"): string {
	const payload = `${Object.entries(chunks)
		.map(([id, value]) => `${id}:${typeof value === "string" ? value : JSON.stringify(value)}`)
		.join("\n")}\n`;
	const encoded = JSON.stringify(payload).slice(1, -1);
	return `<html><head>${title ? `<title>${title}</title>` : ""}</head><body><script>self.__next_f.push([1,"${encoded}"])</script></body></html>`;
}

const el = (tag: string, children?: unknown, extra: Record<string, unknown> = {}) => [
	"$",
	tag,
	null,
	children === undefined ? extra : { ...extra, children },
];

const FILLER = "Filler sentence to push the body above the length threshold. ".repeat(3);

test("returns null without the flight marker or with no parseable chunks", () => {
	assert.equal(extractRSCContent("<html></html>"), null);
	assert.equal(extractRSCContent('<script>self.__next_f.push([1,"nothing"])</script>'), null);
	// A malformed JSON string escape is skipped, not thrown.
	assert.equal(extractRSCContent('<script>self.__next_f.push([1,"bad \\q escape"])</script>'), null);
});

test("chunk lines: blanks, bad ids, empty payloads and shorter duplicates are ignored", () => {
	const lines = [
		"",
		"   ",
		"nocolon",
		":leading",
		"toolong1:x",
		"zz:y",
		"5:",
		`7:${JSON.stringify(el("p", "short"))}`,
		"7:[1]",
	];
	const html = `<script>self.__next_f.push([1,${JSON.stringify(`${lines.join("\n")}\n`)}])</script>`;
	// Only chunk 7 survives and is too short to be content.
	assert.equal(extractRSCContent(html), null);
});

test("main chunk renders headings, inline markup, lists, links, code and alerts", () => {
	const tree = el("div", [
		el("h1", "One"),
		el("h2", "Two"),
		el("h3", "Three"),
		el("h4", "Four"),
		el("h5", "Five"),
		el("h6", "Six"),
		el("p", ["plain ", el("strong", "bold"), " ", el("b", "b"), " ", el("em", "em"), " ", el("i", "i")]),
		el("ul", [el("li", "a"), el("li", "b")]),
		el("ol", el("li", "c")),
		el("blockquote", "quoted"),
		el("p", [el("a", "link", { href: "https://x.test/" }), el("a", "anchor", { href: "#frag" }), el("a", "nohref")]),
		el("code", "inline"),
		el("pre", el("code", "block")),
		el("pre"),
		el("code"),
		el("div", "alert!", { role: "alert" }),
		el("div", "slot alert", { "data-slot": "alert" }),
		el("div", "plain div"),
		el("span", "span content"),
		el("section", undefined),
		el("script", "skipped"),
		42,
		true,
		{ not: "array" },
		null,
		"$undefined",
		"$",
		"$Lfoo-not-ref",
		"   ",
		FILLER,
	]);
	const result = extractRSCContent(page({ "23": tree }));
	assert.ok(result);
	assert.equal(result.title, "Doc");
	for (const part of [
		"# One",
		"## Two",
		"### Three",
		"#### Four",
		"##### Five",
		"###### Six",
		"**bold**",
		"*em*",
		"- a\n",
		"> quoted",
		"[link](https://x.test/)",
		"anchor",
		"`inline`",
		"```\nblock\n```",
		"> alert!",
		"> slot alert",
		"plain div",
		"span content",
		"42",
	]) {
		assert.ok(result.content.includes(part), `missing ${part}`);
	}
	assert.ok(!result.content.includes("skipped"));
	assert.ok(!result.content.includes("$undefined"));
});

test("code blocks keep RSC-looking literals and nested code is not re-wrapped", () => {
	const tree = el("div", [
		el("pre", el("code", ["$undefined", " ", "$Lzz"])),
		el("code", el("code", "nested")),
		el("p", FILLER),
	]);
	const result = extractRSCContent(page({ "23": tree }, ""));
	assert.ok(result);
	assert.equal(result.title, "");
	assert.ok(result.content.includes("$undefined"));
	assert.ok(result.content.includes("`nested`"));
});

test("string and component references resolve, with cycle protection and headings", () => {
	const chunks: Chunks = {
		"23": el("div", [
			"$L30",
			["$", "$L31", null, { children: "fallback child text" }],
			["$", "$L32", null, { children: "unresolved child fallback" }],
			["$", "$L33", null, {}],
			["$", "$L34", null, { baseId: "x", children: "Heading Comp" }],
			["$", "$L35", null, { children: "never rendered, cyclic" }],
			"$L99",
			"$L36",
			el("p", FILLER),
		]),
		"30": el("p", "resolved via string ref"),
		"31": el("p", "resolved via component ref"),
		"35": ["$", "$L35", null, {}],
		"36": ["$L36", "after-cycle"],
		"37": "not json",
		"38": "[broken",
	};
	chunks["23"] = el("div", [...((chunks["23"] as unknown[])[3] as { children: unknown[] }).children, "$L38"]);
	const result = extractRSCContent(page(chunks));
	assert.ok(result);
	for (const part of [
		"resolved via string ref",
		"resolved via component ref",
		"unresolved child fallback",
		"## Heading Comp",
	]) {
		assert.ok(result.content.includes(part), `missing ${part}`);
	}
	assert.ok(!result.content.includes("never rendered"));
});

test("a component whose own chunk is already being visited is skipped", () => {
	const chunks: Chunks = {
		"23": el("div", [["$", "$L40", null, {}], el("p", FILLER)]),
		"40": ["$", "$L40", null, { children: "self" }],
	};
	const result = extractRSCContent(page(chunks));
	assert.ok(result);
	assert.ok(!result.content.includes("self"));
});

test("tables render with headers, ragged rows, escapes and component refs", () => {
	const cell = (tag: string, text: unknown) => el(tag, text);
	const table = el("table", [
		el("thead", el("tr", [cell("th", "H1"), cell("th", "H2")])),
		el("tbody", [
			el("tr", [cell("td", "a|b"), cell("td", "back\\slash")]),
			el("tr", [cell("td", el("p", "line1\nline2"))]),
			["$", "$L50", null, {}],
			"$L51",
			["$", "$L53", null, {}],
			el("tr", []),
			null,
			5,
			"$L51",
			["$", "$L50", null, {}],
		]),
		"$Lffff",
		["$", "$L99", null, {}],
		el("caption", "ignored"),
		el("colgroup", [el("tr", ["$L54", ["$", "$L55", null, {}], el("td", "wrapped")])]),
	]);
	const chunks: Chunks = {
		"23": el("div", [table, el("p", FILLER)]),
		"50": el("tr", [cell("td", "viaRef1"), cell("td", "viaRef2")]),
		"51": el("tr", ["$L52"]),
		"52": cell("td", "nested-ref-cell"),
		"53": ["$", "$L53", null, {}],
		"54": cell("td", "cell54"),
		"55": ["$", "$L55", null, {}],
	};
	const result = extractRSCContent(page(chunks));
	assert.ok(result);
	assert.ok(result.content.includes("| H1 | H2 |\n| --- | --- |"));
	assert.ok(result.content.includes("a\\|b"));
	assert.ok(result.content.includes("back\\\\slash"));
	assert.ok(result.content.includes("line1 line2"));
	assert.ok(result.content.includes("viaRef1"));
	assert.ok(result.content.includes("nested-ref-cell"));
});

test("a headerless table uses the first row as header and an empty table renders nothing", () => {
	const chunks: Chunks = {
		"23": el("div", [
			el("table", el("tr", [el("td", "x"), el("td", "y")])),
			el("table", el("tbody", el("tr", []))),
			el("table"),
			el("p", FILLER),
		]),
	};
	const result = extractRSCContent(page(chunks));
	assert.ok(result);
	assert.ok(result.content.includes("| x | y |\n| --- | --- |"));
});

test("table cells in component refs that are already visited are skipped", () => {
	const chunks: Chunks = {
		"23": el("div", [el("table", el("tr", [["$", "$L60", null, {}], el("td", "ok")])), el("p", FILLER)]),
		"60": el("td", ["$", "$L60", null, {}]),
	};
	const result = extractRSCContent(page(chunks));
	assert.ok(result);
	assert.ok(result.content.includes("| ok |"));
});

test("falls back to other chunks when the main chunk is absent or too short", () => {
	const long = (text: string) => el("p", `${text} ${FILLER}`);
	const chunks: Chunks = {
		"23": el("p", "tiny"),
		"2": long("second"),
		"1": long("first"),
		"3": long("first"),
		"4": long("page was not found"),
		"5": long("error 404"),
		"6": "not a chunk",
		"7": el("p", "short"),
	};
	const result = extractRSCContent(page(chunks));
	assert.ok(result);
	assert.ok(result.content.indexOf("first") < result.content.indexOf("second"));
	assert.equal(result.content.match(/first/g)?.length, 1);
	assert.ok(!result.content.includes("404"));
});

test("fallback returns null when nothing usable or too little remains", () => {
	assert.equal(extractRSCContent(page({ "1": "not json", "2": el("p", "short") })), null);
	// Joined parts under the 100 character floor.
	assert.equal(extractRSCContent(page({ "1": el("p", "x".repeat(60)) })), null);
});

test("malformed element shapes and sparse table cells are tolerated", () => {
	const chunks: Chunks = {
		"23": el("div", [
			["$", "div"],
			["$", "table"],
			el("table", [
				["$", "tbody"],
				["$", "tr", null, { children: ["bare", 7, "$L70", ["$", "td"], ["$", "$L71", null, {}], null, "$Ldd"] }],
				el("tr", undefined),
				"literal",
				7,
				"$Labc",
			]),
			el("p", FILLER),
		]),
		"70": ["$", "td", null, { children: "from-ref" }],
	};
	const result = extractRSCContent(page(chunks));
	assert.ok(result);
	assert.ok(result.content.includes("from-ref"));
});

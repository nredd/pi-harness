import assert from "node:assert/strict";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { test } from "vitest";
import { activityBullet, activityInk, activityLine } from "../src/render/line.ts";
import { renderActivityTitle, type Summary } from "../src/render/summarize.ts";
import { activityVerb, countedPhrase } from "../src/render/verbs.ts";
import { mockTheme } from "./test-helpers.ts";

/** Wrap each painted span in its token, so a test can read which colour a cell got. */
const tokenTheme = {
	fg: (token: string, text: string) => `<${token}>${text}</>`,
	bg: (_token: string, text: string) => text,
	bold: (text: string) => `*${text}*`,
} as unknown as Theme;

test("each tool family has a past and a live verb, and unknown tools read as used", () => {
	const table: [string, string, string][] = [
		["read", "Read", "Reading"],
		["write", "Wrote", "Writing"],
		["edit", "Edited", "Editing"],
		["bash", "Ran", "Running"],
		["powershell", "Ran", "Running"],
		["grep", "Searched", "Searching"],
		["find", "Searched", "Searching"],
		["web_search", "Searched", "Searching"],
		["memory_search", "Searched", "Searching"],
		["search_tools", "Searched", "Searching"],
		["ls", "Listed", "Listing"],
		["fetch_content", "Fetched", "Fetching"],
		["get_search_content", "Fetched", "Fetching"],
		["update_steps", "Updated steps", "Updating steps"],
		["memory_write", "Saved memory", "Saving memory"],
		["sample_tool", "Used sample_tool", "Using sample_tool"],
	];
	for (const [tool, past, live] of table) {
		const verb = activityVerb(tool);
		assert.deepEqual([verb.past, verb.live], [past, live], tool);
	}
	// The two shells and the two file searches are one family each.
	assert.equal(activityVerb("bash").id, activityVerb("powershell").id);
	assert.equal(activityVerb("grep").id, activityVerb("find").id);
	assert.notEqual(activityVerb("read").id, activityVerb("write").id);
	// A covering kind names an unknown tool. A known tool keeps its verb.
	const covered = activityVerb("mcp__docs__search", "mcp");
	assert.deepEqual([covered.id, covered.past, covered.fixed], ["tool:mcp", "Used mcp", true]);
	assert.equal(activityVerb("read", "mcp").past, "Read");
	assert.notEqual(activityVerb("alpha").id, activityVerb("beta").id);
	// Changes rank ahead of what only looked.
	const ranks = ["edit", "write", "bash", "read", "grep", "ls", "fetch_content", "update_steps", "memory_write", "x"];
	const order = ranks.map((tool) => activityVerb(tool).rank);
	assert.deepEqual(
		order,
		[...order].sort((a, b) => a - b),
	);
	assert.equal(new Set(order).size, order.length);
});

test("a counted phrase reads without a target in singular, plural and repeat forms", () => {
	assert.equal(countedPhrase(activityVerb("read"), 1), "Read 1 file");
	assert.equal(countedPhrase(activityVerb("read"), 3), "Read 3 files");
	assert.equal(countedPhrase(activityVerb("bash"), 1), "Ran 1 command");
	assert.equal(countedPhrase(activityVerb("bash"), 6), "Ran 6 commands");
	assert.equal(countedPhrase(activityVerb("ls"), 2), "Listed 2 directories");
	assert.equal(countedPhrase(activityVerb("fetch_content"), 2), "Fetched 2 pages");
	assert.equal(countedPhrase(activityVerb("grep"), 1), "Searched");
	assert.equal(countedPhrase(activityVerb("grep"), 3), "Searched 3 times");
	assert.equal(countedPhrase(activityVerb("update_steps"), 1), "Updated steps");
	assert.equal(countedPhrase(activityVerb("update_steps"), 2), "Updated steps 2 times");
	assert.equal(countedPhrase(activityVerb("sample_tool"), 4), "Used sample_tool 4 times");
});

test("the bullet carries the only colour and the ink follows the background", () => {
	assert.equal(activityBullet(tokenTheme, "done"), "<success>●</>");
	assert.equal(activityBullet(tokenTheme, "live"), "<muted>○</>");
	assert.equal(activityBullet(tokenTheme, "failed"), "<error>●</>");
	assert.equal(activityBullet(tokenTheme, "idle"), "<dim>●</>");
	const page = activityInk(tokenTheme, true);
	assert.equal(page.verb("Read"), "<muted>*Read*</>");
	assert.equal(page.detail(" 3 files"), "<dim> 3 files</>");
	const block = activityInk(tokenTheme, false);
	assert.equal(block.verb("Read"), "<toolTitle>*Read*</>");
	assert.equal(block.detail(" 3 files"), "<muted> 3 files</>");
	// Rows narrower than 32 columns give the indent back to the text.
	assert.equal(
		activityLine(32, (available) => `${available}`),
		"  30",
	);
	assert.equal(
		activityLine(31, (available) => `${available}`),
		"31",
	);
});

test("a quiet call reads as a sentence in every state", () => {
	const title = (summary: Summary, tone: "done" | "live" | "idle", width = 80) =>
		stripTerminalSequences(renderActivityTitle(mockTheme, summary, width, tone));
	assert.equal(
		title({ toolName: "read", target: "notes.md", stats: "42 lines" }, "done"),
		"● Read notes.md · 42 lines",
	);
	assert.equal(title({ toolName: "read", target: "notes.md" }, "idle"), "● Read notes.md");
	// The status mark a shell row carries is the bullet's job here.
	assert.equal(
		title({ toolName: "bash", target: "npm test", stats: "2s", status: "success" }, "done"),
		"● Ran npm test · 2s",
	);
	// A live row drops the stat that only repeats its verb and keeps what the stat adds.
	assert.equal(title({ toolName: "read", target: "notes.md", stats: "reading…" }, "live"), "○ Reading notes.md");
	assert.equal(title({ toolName: "bash", target: "npm test", stats: "running…" }, "live"), "○ Running npm test");
	assert.equal(title({ toolName: "bash", target: "npm test", stats: "running 3s" }, "live"), "○ Running npm test · 3s");
	assert.equal(
		title({ toolName: "bash", target: "npm test", stats: "running… · ctrl+b bg" }, "live"),
		"○ Running npm test · ctrl+b bg",
	);
	assert.equal(
		title({ toolName: "bash", target: "npm test", stats: "running 3s · ctrl+b bg" }, "live"),
		"○ Running npm test · 3s · ctrl+b bg",
	);
	assert.equal(title({ toolName: "edit", target: "a.ts", stats: "1 edit" }, "live"), "○ Editing a.ts · 1 edit");
	assert.equal(title({ toolName: "sample_tool", target: "x" }, "live"), "○ Using sample_tool x");
	assert.equal(
		title({ toolName: "get_subagent_result", target: "@scout", stats: "waiting…" }, "live"),
		"○ Using get_subagent_result @scout · waiting…",
	);
	// The same stat on a settled row is not the verb's echo.
	assert.equal(title({ toolName: "read", target: "a.ts", stats: "reading…" }, "done"), "● Read a.ts · reading…");
	// While the arguments stream there is no target to name.
	assert.equal(title({ toolName: "read", target: "…", status: "pending" }, "live"), "○ Reading…");
	assert.equal(title({ toolName: "sample_tool", target: "…", status: "pending" }, "live", 12), "○ Using sam…");
	// Fixed phrases and unknown tools keep their target and stats after the phrase.
	assert.equal(
		title({ toolName: "memory_write", target: "notes", stats: "saved" }, "done"),
		"● Saved memory notes · saved",
	);
	assert.equal(title({ toolName: "sample_tool", target: "x", stats: "ok" }, "done"), "● Used sample_tool x · ok");
	const checklist = { done: 4, total: 6, title: "Wire the fold", failed: 0, skipped: 0 };
	assert.equal(
		title({ toolName: "update_steps", target: "", stats: "4/6 done · Wire the fold", checklist }, "done"),
		"● Updated steps · 4/6 done · Wire the fold",
	);
	// Below 50 columns the stats give way, and a long target clips instead of the verb.
	assert.equal(title({ toolName: "read", target: "notes.md", stats: "42 lines" }, "done", 49), "● Read notes.md");
	assert.equal(title({ toolName: "read", target: "a/very/long/path/to/notes.md" }, "done", 20), "● Read a/very/long/…");

	const painted = renderActivityTitle(
		tokenTheme,
		{ toolName: "read", target: "notes.md", stats: "42 lines" },
		80,
		"done",
	);
	assert.equal(painted, "<success>●</> <muted>*Read*</> <dim>notes.md</><dim> · 42 lines</>");
});

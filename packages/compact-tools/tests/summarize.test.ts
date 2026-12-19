import assert from "node:assert/strict";
import type { AgentToolResult, Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { test } from "vitest";
import type { ToolPolicy } from "../src/policy.ts";
import type { ToolRenderContext } from "../src/render/context.ts";
import {
	buildSummary,
	renderMemberTitle,
	renderPreviewLines,
	renderTitleLine,
	type Summary,
} from "../src/render/summarize.ts";
import type { RowState } from "../src/state.ts";

const cwd = process.cwd();
const context: ToolRenderContext = {
	cwd,
	isPartial: false,
	isError: false,
	expanded: false,
	outputPad: 0,
	state: {},
};
const policy: ToolPolicy = { density: "compact" };

function state(overrides: Partial<RowState> = {}): RowState {
	return {
		hasResult: true,
		isError: false,
		...overrides,
	};
}

function result(text: string, details: unknown = {}): AgentToolResult<unknown> {
	return { content: [{ type: "text", text }], details };
}

function summary(
	toolName: string,
	args: unknown,
	stateValue: RowState,
	policyValue: ToolPolicy = policy,
	contextValue: ToolRenderContext = context,
): Summary {
	return buildSummary({
		toolName,
		args,
		state: stateValue,
		context: contextValue,
		policy: policyValue,
		width: 78,
	});
}

test("summaries cover legacy edits and partial previews", () => {
	const edited = summary(
		"edit",
		{ path: "a", edits: [{ from: "old", text: "new" }] },
		state({ result: result("Updated (+3 -2)") }),
		{ density: "preview" },
	);
	assert.equal(edited.stats, "+3 -2");
	assert.match(edited.preview ?? "", /old/);
	const incomplete = summary("find", { pattern: "x" }, state({ hasResult: false }), { density: "preview" });
	assert.equal(incomplete.preview, "… running");
	const empty = summary("ls", { path: "." }, state({ result: result("") }), { density: "preview" });
	assert.equal(empty.preview, "(no output)");
});

test("edit preview tolerates a malformed legacy edit entry", () => {
	const value = summary("edit", { edits: [null] }, state({ result: result("updated") }), { density: "preview" });
	assert.equal(value.preview, "1 edit");
});

test("broken native renderers do not hide edit previews", () => {
	const broken = {
		render() {
			throw new Error("bad renderer");
		},
		invalidate() {},
	};
	const value = summary(
		"edit",
		{ edits: [{ oldText: "old", newText: "new" }] },
		state({ result: result("updated"), callBase: broken }),
		{ density: "preview" },
	);
	assert.match(value.preview ?? "", /old/);
});

test("unrecognized bracketed read text remains content", () => {
	const value = summary("read", { path: "a" }, state({ result: result("[ordinary text]") }));
	assert.equal(value.stats, "1 line");
});

test("edit with no diff or edit arguments has no fabricated counts", () => {
	const value = summary("edit", {}, state({ result: result("ok") }), { density: "diff" });
	assert.equal(value.stats, undefined);
});

test("read with an offset and no total reports the visible range", () => {
	const value = summary("read", { path: "a", offset: 5 }, state({ result: result("a\nb") }));
	assert.equal(value.stats, "5-6");
});

test("single-line reads show the position once and keep whole-file counts", () => {
	const read = (text: string, offset?: number, limit = 1) =>
		summary("read", { path: "sample", offset, limit }, state({ result: result(text) })).stats;
	assert.equal(read("first\n\n[215 more lines in file. Use offset=2 to continue.]"), "L1/216");
	assert.equal(read("middle\n\n[3 more lines in file. Use offset=8 to continue.]", 7), "L7/10");
	assert.equal(read("sample · lines 10-10 of 10\nlast"), "L10/10");
	assert.equal(read("middle", 7), "L7");
	// A file of one line is a whole-file read, and a real range keeps both ends.
	assert.equal(read("sample · 1 line\nonly"), "1 line");
	assert.equal(read("only"), "1 line");
	assert.equal(read("a\nb\n\n[8 more lines in file. Use offset=9 to continue.]", 7, 2), "7-8/16");
	assert.equal(read("a\nb", 7, 2), "7-8");
});

test("diff context and success previews use their theme colors", () => {
	const theme = { fg: (color: string, text: string) => `${color}:${text}` } as unknown as Theme;
	const base: Summary = { toolName: "edit", target: "a", preview: "@@ hunk", previewKind: "diff" };
	assert.match(renderPreviewLines(theme, base, 100)[0] ?? "", /toolDiffContext/);
	assert.match(renderPreviewLines(theme, { ...base, preview: "ok", previewKind: "success" }, 100)[0] ?? "", /success/);
	assert.match(renderPreviewLines(theme, { ...base, preview: "waiting", previewKind: "muted" }, 100)[0] ?? "", /muted/);
});

test("summary variants remain safe across streaming, failure, and tool shapes", () => {
	const toolNames = ["read", "edit", "write", "grep", "find", "ls", "bash", "powershell", "custom"];
	const args = [
		null,
		{},
		{ path: ".", pattern: "x", command: "echo ok", content: "a\nb" },
		{ path: "../x", pattern: "x", offset: 5, edits: [{ oldText: "a", newText: "b" }] },
	];
	const results = [
		undefined,
		result(""),
		result("a\nb"),
		result("No matches found"),
		result("@@ -1 +1 @@\n-old\n+new", { diff: "@@ -1 +1 @@\n-old\n+new", truncation: { truncated: true } }),
		{ content: [{ type: "image" as const, data: "x", mimeType: "image/png" }], details: {} },
	];
	for (const name of toolNames)
		for (const arg of args)
			for (const output of results) {
				for (const partial of [false, true])
					for (const error of [false, true]) {
						for (const density of ["compact", "preview", "diff"] as const) {
							const item = summary(
								name,
								arg,
								state({ result: output, hasResult: Boolean(output), isError: error, isPartial: partial }),
								{ density },
							);
							assert.equal(item.toolName, name);
							assert.equal(typeof item.target, "string");
							if (error && output) assert.equal(item.status, "error");
						}
					}
			}
});

test("read summary reads a legacy ranged header", () => {
	const value = summary(
		"read",
		{ path: "src/a.ts", offset: 2, limit: 3 },
		state({ result: result("src/a.ts · lines 2-4 of 10\n1|a") }),
	);
	assert.equal(value.target, "src/a.ts");
	assert.equal(value.stats, "2-4/10");
});

test("a file line that quotes a notice never rewrites the read range", () => {
	const body = ['log.info("[Showing lines 5-6 of 99]")', "{", '}("plain tail")'].join("\n");
	const value = summary("read", { path: "src/a.ts" }, state({ result: result(body) }));
	// Only the last non-empty line counts as a notice; this file has none.
	assert.equal(value.stats, "3 lines");
});

test("running summaries use progress labels without a result", () => {
	assert.equal(summary("read", { path: "a.ts" }, state({ hasResult: false })).stats, "reading…");
	assert.equal(summary("write", { path: "a.ts", content: "x" }, state({ hasResult: false })).stats, "writing…");
	assert.equal(summary("grep", { pattern: "x" }, state({ hasResult: false })).stats, "searching…");
	assert.equal(summary("find", { pattern: "*" }, state({ hasResult: false })).stats, "searching…");
	assert.equal(summary("ls", { path: "." }, state({ hasResult: false })).stats, "listing…");
});

test("grep preview selects a matching result rather than a notice", () => {
	const value = summary("grep", { pattern: "foo" }, state({ result: result("notice\nsrc/a.ts:4:foo") }), {
		density: "preview",
	});
	assert.equal(value.preview, "src/a.ts:4:foo");
});

test("grep, find and ls count visible result lines", () => {
	const grep = summary(
		"grep",
		{ pattern: "foo" },
		state({
			result: result("src/a.ts:1:foo\nsrc/b.ts:2:foo\n... truncated"),
		}),
	);
	assert.equal(grep.stats, "2 matches · 2 files");

	const find = summary(
		"find",
		{ pattern: "*.ts" },
		state({
			result: result("src/a.ts\nsrc/b.ts\n[Truncated]"),
		}),
	);
	assert.equal(find.stats, "2 files");

	const ls = summary(
		"ls",
		{ path: "." },
		state({
			result: result("src\ntests"),
		}),
	);
	assert.equal(ls.stats, "2 entries");

	assert.equal(summary("grep", { pattern: "x" }, state({ result: result("No matches found") })).stats, "0 matches");
	assert.equal(summary("find", { pattern: "x" }, state({ result: result("No files found") })).stats, "0 files");
	assert.equal(summary("ls", { path: "." }, state({ result: result("No entries found") })).stats, "0 entries");
});

test("grep and find titles show a non-default search scope", () => {
	const grep = summary(
		"grep",
		{ pattern: "foo", path: "src/lib" },
		state({
			result: result("src/lib/a.ts:1:foo"),
		}),
	);
	assert.equal(grep.target, '"foo" in src/lib');

	const find = summary(
		"find",
		{ pattern: "*.ts", path: "tests" },
		state({
			result: result("tests/a.test.mjs"),
		}),
	);
	assert.equal(find.target, '"*.ts" in tests');

	assert.equal(summary("grep", { pattern: "foo" }, state({ result: result("src/a.ts:1:foo") })).target, '"foo"');
	assert.equal(
		summary("grep", { pattern: "foo", path: "." }, state({ result: result("src/a.ts:1:foo") })).target,
		'"foo"',
	);
	assert.equal(
		summary("grep", { pattern: "foo", path: cwd }, state({ result: result("src/a.ts:1:foo") })).target,
		'"foo"',
	);
});

test("limit and byte truncation add an explicit lower-bound marker", () => {
	const grep = summary(
		"grep",
		{ pattern: "foo" },
		state({
			result: result("src/a.ts:1:foo\nsrc/b.ts:2:foo", {
				matchLimitReached: 100,
				linesTruncated: true,
			}),
		}),
	);
	assert.equal(grep.stats, "2+ matches · 2 files · lines truncated");

	const find = summary(
		"find",
		{ pattern: "*.ts" },
		state({
			result: result("src/a.ts\nsrc/b.ts", { resultLimitReached: 100 }),
		}),
	);
	assert.equal(find.stats, "2+ files");

	const ls = summary(
		"ls",
		{ path: "." },
		state({
			result: result("src\ntests", { entryLimitReached: 100 }),
		}),
	);
	assert.equal(ls.stats, "2+ entries");

	const truncated = summary(
		"find",
		{ pattern: "*.ts" },
		state({
			result: result("src/a.ts", { truncation: { truncated: true } }),
		}),
	);
	assert.equal(truncated.stats, "1+ file");

	const linesOnly = summary(
		"grep",
		{ pattern: "foo" },
		state({
			result: result("src/a.ts:1:foo", { linesTruncated: true }),
		}),
	);
	assert.equal(linesOnly.stats, "1 match · 1 file · lines truncated");
});

test("write, shell success and shell failure expose their own stats", () => {
	const write = summary(
		"write",
		{ path: "a.ts", content: "a\nb" },
		state({
			result: result("Successfully wrote to a.ts"),
		}),
	);
	assert.equal(write.stats, "+2 lines · 3 B");

	const trailingNewline = summary(
		"write",
		{ path: "a.ts", content: "a\nb\n" },
		state({
			result: result("Successfully wrote to a.ts"),
		}),
	);
	assert.equal(trailingNewline.stats, "+2 lines · 4 B");

	const bash = summary(
		"bash",
		{ command: "pnpm test" },
		state({
			result: result("start\ndone"),
			startedAt: Date.now(),
		}),
		policy,
		{ ...context, durationMs: 1250 },
	);
	assert.equal(bash.stats, "1.3s");
	assert.equal(bash.status, "success");
	assert.equal(bash.preview, "done");

	const failed = summary(
		"powershell",
		{ command: "Get-ChildItem" },
		state({
			result: result("Command exited with code 1\naccess denied"),
			isError: true,
		}),
	);
	assert.equal(failed.stats, "exit 1");
	assert.equal(failed.preview, "Command exited with code 1");
	assert.equal(failed.previewKind, "error");
	assert.equal(failed.status, "error");
});

test("generic fallback reports images and empty output", () => {
	const image = summary(
		"mcp/remote_image",
		{ query: "cat" },
		state({
			result: { content: [{ type: "image", data: "abc", mimeType: "image/png" }], details: {} },
		}),
	);
	assert.equal(image.preview, "[1 image]");

	const empty = summary("mcp/empty", {}, state({ result: { content: [], details: {} } }));
	assert.equal(empty.preview, "[no output]");
	assert.equal(empty.status, undefined);
});

test("preview density returns one preview line for read and write", () => {
	const previewPolicy: ToolPolicy = { density: "preview" };
	const read = summary(
		"read",
		{ path: "a.ts" },
		state({
			result: result("a.ts · lines 1-2 of 2\n1|a\n2|b"),
		}),
		previewPolicy,
	);
	assert.equal(read.preview, "1|a");

	const write = summary(
		"write",
		{ path: "a.ts", content: "first\nsecond" },
		state({
			result: result("ok"),
		}),
		previewPolicy,
	);
	assert.equal(write.preview, "first");
});

test("read summary counts Pi 1.10 headerless content", () => {
	const value = summary(
		"read",
		{ path: "demo/alpha.txt" },
		state({ result: result("alpha line 1\nalpha line 2\nalpha line 3\nalpha line 4\n") }),
		{ density: "preview" },
	);
	assert.equal(value.stats, "4 lines");
	assert.equal(value.preview, "alpha line 1");
});

test("read summary drops an old header but keeps its total", () => {
	const value = summary(
		"read",
		{ file_path: "probe.txt" },
		state({ result: result("probe.txt · 8 lines\nabc|L1\nabc|L2") }),
		{ density: "preview" },
	);
	assert.equal(value.stats, "8 lines");
	assert.equal(value.preview, "abc|L1");
});

function fileLines(count: number, from = 1) {
	return Array.from({ length: count }, (_, index) => `${from + index}\tline ${from + index}`).join("\n");
}

test("read summary uses offset/limit plus the trailing continuation notice", () => {
	const ranged = summary(
		"read",
		{ path: "src/a.ts", offset: 41, limit: 40 },
		state({ result: result(`${fileLines(40, 41)}\n\n[40 more lines in file. Use offset=81 to continue.]`) }),
	);
	assert.equal(ranged.stats, "41-80/120");

	const zeroOffset = summary(
		"read",
		{ path: "src/a.ts", offset: 0, limit: 40 },
		state({ result: result(`${fileLines(40)}\n\n[60 more lines in file. Use offset=41 to continue.]`) }),
	);
	assert.equal(zeroOffset.stats, "1-40/100");

	const truncated = summary(
		"read",
		{ path: "src/big.ts" },
		state({
			result: result(`${fileLines(2000)}\n\n[Showing lines 1-2000 of 2500. Use offset=2001 to continue.]`, {
				truncation: { truncated: true, totalLines: 2500, outputLines: 2000 },
			}),
		}),
	);
	assert.equal(truncated.stats, "1-2000/2500");

	const complete = summary(
		"read",
		{ path: "src/small.ts" },
		state({
			result: result(fileLines(20), { truncation: { truncated: false, totalLines: 20, outputLines: 20 } }),
		}),
	);
	assert.equal(complete.stats, "20 lines");
});

test("read, find and ls counts ignore the trailing notice block", () => {
	const find = summary(
		"find",
		{ pattern: "*.ts" },
		state({ result: result("src/a.ts\nsrc/b.ts\nsrc/c.ts\n\n[3 results limit reached]", { resultLimitReached: 3 }) }),
	);
	assert.equal(find.stats, "3+ files");

	const ls = summary(
		"ls",
		{ path: "src" },
		state({ result: result("a.ts\nb.ts\n\n[2 entries limit reached]", { entryLimitReached: 2 }) }),
	);
	assert.equal(ls.stats, "2+ entries");

	const empty = summary("ls", { path: "empty" }, state({ result: result("(empty directory)") }));
	assert.equal(empty.stats, "0 entries");
});

test('grep keeps a literal "no matches" hit', () => {
	const value = summary(
		"grep",
		{ pattern: "no matches" },
		state({ result: result('src/a.ts:5:const message = "no matches found";') }),
	);
	assert.equal(value.stats, "1 match · 1 file");
	assert.equal(value.target, '"no matches"');
});

test("read of an image reports the image instead of an empty row", () => {
	const value = summary(
		"read",
		{ path: "shots/demo.png" },
		state({
			result: { content: [{ type: "image", data: "abc", mimeType: "image/png" }], details: {} },
		}),
		{ density: "preview" },
	);
	assert.equal(value.stats, "1 image");
	assert.equal(value.preview, "[1 image]");
});

test("streaming results are re-read instead of cached", () => {
	const streamed = result("start");
	const streamCtx: ToolRenderContext = {
		cwd,
		isPartial: true,
		isError: false,
		expanded: false,
		outputPad: 0,
		state: {},
	};
	const first = summary(
		"bash",
		{ command: "pnpm test" },
		state({ result: streamed, isPartial: true }),
		policy,
		streamCtx,
	);
	assert.equal(first.preview, "start");

	const firstBlock = streamed.content[0];
	if (firstBlock && firstBlock.type === "text") firstBlock.text = "start\nfinished";
	const second = summary(
		"bash",
		{ command: "pnpm test" },
		state({ result: streamed, isPartial: true }),
		policy,
		streamCtx,
	);
	assert.equal(second.preview, "finished");

	// A settled row may cache: this is what keeps long transcripts cheap to repaint.
	const settled = summary("bash", { command: "pnpm test" }, state({ result: streamed }), policy);
	assert.equal(settled.preview, "finished");
});

test("edit summary reads Pi 1.10 edit argument fields", () => {
	const value = summary(
		"edit",
		{ path: "src/a.ts", edits: [{ oldText: "const a = 1;\n", newText: "const a = 2;\n" }] },
		state({ result: result("Successfully replaced 1 block(s) in src/a.ts.") }),
		{ density: "preview" },
	);
	assert.equal(value.stats, "1 edit");
	assert.equal(value.preview, "const a = 1; → 1 line");
});

test("an image read counts the image, not Pi's caption and resize hints", () => {
	const value = summary(
		"read",
		{ path: "shots/demo.png" },
		state({
			result: {
				content: [
					{
						type: "text",
						text: [
							"Read image file [image/png]",
							"[Image converted from image/heic to image/png.]",
							"[Image: original 1600x900, displayed at 800x450. Multiply coordinates by 2.00 to map to original image.]",
						].join("\n"),
					},
					{ type: "image", data: "abc", mimeType: "image/png" },
				],
				details: {},
			},
		}),
	);
	assert.equal(value.stats, "1 image");
});

test("a read with an empty file reports zero lines", () => {
	const value = summary("read", { path: "empty.txt" }, state({ result: result("") }));
	assert.equal(value.stats, "0 lines");
});

test("edit stats prefer Pi's details.added/removed over the rendered diff", () => {
	const value = summary(
		"edit",
		{ path: "src/a.ts" },
		state({
			result: {
				content: [{ type: "text", text: "@@ -1,1 +1,1 @@\n-a\n+b" }],
				details: { added: 4, removed: 2 },
			},
		}),
	);
	assert.equal(value.stats, "+4 -2");
});

test("a partial result still reads as running until it settles", () => {
	const partial = state({ isPartial: true, result: result("start") });
	assert.equal(summary("bash", { command: "pnpm test" }, partial).stats?.startsWith("running"), true);
	const settled = state({ isPartial: false, result: result("start\nfinished") });
	assert.doesNotMatch(summary("bash", { command: "pnpm test" }, settled).stats ?? "", /running/);
});

test("a restored bash row never invents a duration from paint time", () => {
	const restored = state({ result: result("ok"), startedAt: Date.now() - 5000 });
	const input = {
		toolName: "bash",
		args: { command: "pnpm test" },
		state: restored,
		context,
		policy,
		width: 78,
	};
	assert.equal(buildSummary({ ...input, historical: true }).stats, undefined);
	// A live row still counts from its start time while durationMs is absent.
	assert.equal(buildSummary(input).stats, "5.0s");
});

test("raw details.diff is sanitized before preview selection", () => {
	const value = buildSummary({
		toolName: "edit",
		args: {},
		state: state({ result: result("edited", { diff: "\u202E-a\n+b" }) }),
		context,
		policy: { density: "diff" },
		width: 78,
	});
	assert.deepEqual(value.previewLines, ["-a", "+b"]);
});

test("diff content that looks like a file header is counted inside a hunk", () => {
	const value = buildSummary({
		toolName: "edit",
		args: {},
		state: state({
			result: result("edited", { diff: "--- a/x\n+++ b/x\n@@ -1 +1 @@\n--- old text\n+++ new text" }),
		}),
		context,
		policy: { density: "diff" },
		width: 78,
	});
	assert.equal(value.stats, "+1 -1");
	assert.deepEqual(value.previewLines, ["--- old text", "+++ new text"]);
});

test("a restored row keeps its target even though its args never complete", () => {
	const restored = {
		...context,
		argsComplete: false,
		executionStarted: false,
		toolCallId: "call-old",
	};
	const input = {
		toolName: "read",
		args: { path: "src/a.ts" },
		state: state({ hasResult: false }),
		context: restored,
		policy,
		width: 78,
	};
	const live = buildSummary(input);
	assert.equal(live.target, "…", "a live row still hides half-streamed arguments");
	const historical = buildSummary({ ...input, historical: true });
	assert.equal(historical.target, "src/a.ts");
});

test("summarize covers edge inputs for counts, diffs, scopes, images, and narrow/empty member titles", () => {
	// Non-array content in statsContent, non-finite exit code, and sanitized-to-empty search path.
	const weird = buildSummary({
		toolName: "bash",
		args: { command: "run" },
		state: state({
			isError: true,
			result: { content: "not-array" as unknown as AgentToolResult<unknown>["content"], details: {} },
		}),
		context,
		policy,
		width: 78,
	});
	assert.equal(weird.stats, "failed");

	const hugeExit = summary(
		"bash",
		{ command: "run" },
		state({ isError: true, result: result(`exit code ${"9".repeat(400)}`) }),
	);
	assert.equal(hugeExit.stats, "failed");

	const emptyScope = summary("grep", { pattern: "foo", path: "\u200B" }, state({ result: result("No matches found") }));
	assert.equal(emptyScope.target, '"foo"');

	// >=1000 grep matches caps at 999+.
	const thousandMatches = Array.from({ length: 1005 }, (_, i) => `file${i}.ts:1:foo`).join("\n");
	assert.match(
		summary("grep", { pattern: "foo" }, state({ result: result(thousandMatches) })).stats ?? "",
		/^999\+ matches/,
	);

	// firstChangedLine skips --- header when looking for '-'; diffPreviewLines handles blank lines, second hunk, and context break.
	const previewOnlyMinus = summary("edit", {}, state({ result: result("--- a/f\n+++ b/f\n@@ -1,1 +1,1 @@\n-old1") }), {
		density: "preview",
	});
	assert.equal(previewOnlyMinus.preview, "-old1");

	const multiHunk = buildSummary({
		toolName: "edit",
		args: {},
		state: state({
			result: result("--- a/f\n+++ b/f\n\n@@ -1,2 +1,2 @@\n-old1\n context\n@@ -10,1 +10,1 @@\n-old2"),
		}),
		context,
		policy: { density: "diff" },
		width: 78,
	});
	assert.equal(multiHunk.preview, "-old1");
	assert.deepEqual(multiHunk.previewLines, ["-old1"]);

	const secondHunk = buildSummary({
		toolName: "edit",
		args: {},
		state: state({
			result: result("@@ -1,1 +1,1 @@\n-first\n@@ -5,1 +5,1 @@\n+second"),
		}),
		context,
		policy: { density: "diff" },
		width: 78,
	});
	assert.deepEqual(secondHunk.previewLines, ["-first"]);

	// editStats with only added, only removed, and (+0 -0); editCount with oldText/newText.
	assert.equal(summary("edit", { path: "a.ts" }, state({ result: result("ok", { added: 3 }) })).stats, "+3 -0");
	assert.equal(summary("edit", { path: "a.ts" }, state({ result: result("ok", { removed: 2 }) })).stats, "+0 -2");
	assert.equal(
		summary("edit", { path: "a.ts", oldText: "x", newText: "y" }, state({ result: result("(+0 -0)") })).stats,
		"1 edit",
	);

	// editPreview falls back from details.diff with no changed lines -> callBase -> args.edits edge cases.
	const fromCallBase = buildSummary({
		toolName: "edit",
		args: { path: "a.ts", edits: [{ oldText: "", newText: "x" }] },
		state: state({
			result: result("ok", { diff: "no change markers" }),
			callBase: { render: () => ["+from callBase"], invalidate() {} },
		}),
		context,
		policy: { density: "preview" },
		width: 78,
	});
	assert.equal(fromCallBase.preview, "+from callBase");

	const missingNewText = buildSummary({
		toolName: "edit",
		args: { path: "a.ts", edits: [{ oldText: "alpha" }] },
		state: state({ result: result("ok") }),
		context,
		policy: { density: "preview" },
		width: 78,
	});
	assert.equal(missingNewText.preview, "alpha → 1 edit");

	const blankOldText = buildSummary({
		toolName: "edit",
		args: { path: "a.ts", edits: [{ oldText: "   ", newText: "y" }] },
		state: state({ result: result("ok") }),
		context,
		policy: { density: "preview" },
		width: 78,
	});
	assert.equal(blankOldText.preview, "1 edit");

	const noOldText = buildSummary({
		toolName: "edit",
		args: { path: "a.ts", edits: [{ newText: "y" }] },
		state: state({ result: result("ok") }),
		context,
		policy: { density: "preview" },
		width: 78,
	});
	assert.equal(noOldText.preview, "1 edit");

	// Read image-only without text lines -> [1 image] / [2 images] preview.
	const imgOnly = buildSummary({
		toolName: "read",
		args: { path: "a.png" },
		state: state({ result: { content: [{ type: "image", data: "x", mimeType: "image/png" }], details: {} } }),
		context,
		policy: { density: "preview" },
		width: 78,
	});
	assert.equal(imgOnly.preview, "[1 image]");

	const imgsOnly = buildSummary({
		toolName: "read",
		args: { path: "a.png" },
		state: state({
			result: {
				content: [
					{ type: "image", data: "x", mimeType: "image/png" },
					{ type: "image", data: "y", mimeType: "image/png" },
				],
				details: {},
			},
		}),
		context,
		policy: { density: "preview" },
		width: 78,
	});
	assert.equal(imgsOnly.preview, "[2 images]");

	// renderMemberTitle with empty target and narrow width; renderPreviewLines with no previews.
	const memberTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
	const emptyTitle = renderMemberTitle(memberTheme, { toolName: "read", target: "" }, 40, "success");
	assert.equal(emptyTitle, "✓ read");
	const fullTitle = renderMemberTitle(
		memberTheme,
		{ toolName: "read", target: "a.ts", stats: "1 line" },
		78,
		"success",
	);
	assert.equal(fullTitle, "✓ read a.ts · 1 line");
	assert.deepEqual(renderPreviewLines(memberTheme, { toolName: "read", target: "a.ts" }, 78), []);
});

test("step progress keeps the tool name and count ahead of a long title in either view", () => {
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
	const steps = [
		{ title: "Setup", status: "done" },
		{ title: `Check\n${"columns ".repeat(20)}`, status: "in_progress" },
	];
	const row = summary("update_steps", { steps }, state({ result: result("ok") }));
	for (const width of [32, 49, 54, 140]) {
		for (const line of [
			renderTitleLine(theme, row, width, false, false),
			renderMemberTitle(theme, row, width, "success"),
		]) {
			assert.match(line, /^[▸✓] update_steps · 1\/2 done · Ch/);
			assert.ok(!line.includes("\n"));
			assert.ok(visibleWidth(line) <= width);
			assert.ok(stripTerminalSequences(line).endsWith("…"));
		}
	}
	const done = summary("update_steps", { steps: steps.slice(0, 1) }, state({ result: result("ok") }));
	assert.equal(renderTitleLine(theme, done, 40, false, false), "▸ update_steps · 1/1 done");
});

test("narrow checklists keep whole progress and outcome fields", () => {
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
	const row = (statuses: string[]) =>
		summary(
			"update_steps",
			{
				steps: statuses.map((status) => ({ title: "Try again", status })),
			},
			state({ result: result("ok") }),
		);
	const render = (steps: Summary, width: number) =>
		stripTerminalSequences(renderTitleLine(theme, steps, width, false, false));
	const settled = row(["done", "failed", "skipped"]);
	const retrying = row(["in_progress", "failed", "skipped"]);
	assert.equal(render(retrying, 24), "▸ update_steps · 0/3 ✗1");
	assert.equal(render(retrying, 54), "▸ update_steps · 0/3 done ✗1 ⊘1 · Try again");
	assert.equal(render(retrying, 140), "▸ update_steps · 0/3 done ✗1 ⊘1 · Try again");
	assert.equal(render(settled, 32), "▸ update_steps · 1/3 done ✗1 ⊘1");
	assert.equal(render(settled, 26), "▸ update_steps · 1/3 ✗1 ⊘1");
	assert.equal(render(settled, 24), "▸ update_steps · 1/3 ✗1");
	assert.equal(render(settled, 20), "▸ update_steps · 1/3");
	assert.equal(render(settled, 19), "▸ update_steps");
	assert.equal(render(row(["done", "in_progress"]), 24), "▸ update_steps · 1/2");
	assert.equal(render(row(["skipped"]), 24), "▸ update_steps · 0/1 ⊘1");
	assert.equal(render(row(["done"]), 24), "▸ update_steps · 1/1");
	assert.equal(render(row([]), 24), "▸ update_steps · 0 steps");
});

test("only active or pending titles describe the next step", () => {
	const steps = [
		{ title: "Checked", status: "done" },
		{ title: "Optional", status: "skipped" },
		{ title: "Missing input", status: "failed" },
	];
	const stats = () => summary("update_steps", { steps }, state({ result: result("ok") })).stats;
	assert.equal(stats(), "1/3 done · 1 failed · 1 skipped");
	steps.pop();
	assert.equal(stats(), "1/2 done · 1 skipped");
	steps.push({ title: "Retry", status: "pending" });
	assert.equal(stats(), "1/3 done ⊘1 · Retry");
});

test("harness tool summarizers produce crisp English one-line targets and stats", () => {
	// update_steps
	const stepsActive = summary(
		"update_steps",
		{
			steps: [
				{ title: "Install deps", status: "completed" },
				{ title: "Run build", status: "done" },
				{ title: "Wire summarizers", status: "in_progress" },
				{ title: "Verify coverage", status: "pending" },
			],
		},
		state({ result: result("ok") }),
	);
	assert.equal(stepsActive.target, "");
	assert.equal(stepsActive.stats, "2/4 done · Wire summarizers");
	assert.equal(
		summary("update_steps", { steps: [{ title: "All done", status: "done" }] }, state({ result: result("ok") })).stats,
		"1/1 done",
	);
	assert.equal(
		summary("update_steps", { steps: [{ label: "Queued", status: "pending" }] }, state({ result: result("ok") })).stats,
		"0/1 done · Queued",
	);
	assert.equal(summary("update_steps", {}, state({ result: result("ok") })).stats, "0 steps");

	// manage_task & schedule
	assert.equal(
		summary("manage_task", { Action: "status", TaskId: "task-1" }, state({ hasResult: false })).stats,
		"managing…",
	);
	const task = summary("manage_task", { action: "kill", taskId: "task-2" }, state({ result: result("killed") }));
	assert.equal(task.target, "kill task-2");
	assert.equal(task.stats, "done");

	assert.equal(
		summary("schedule", { CronExpression: "*/5 * * * *" }, state({ hasResult: false })).target,
		"every */5 * * * *",
	);
	assert.equal(
		summary("schedule", { CronExpression: "*/5 * * * *" }, state({ hasResult: false })).stats,
		"scheduling…",
	);
	assert.equal(summary("schedule", { DurationSeconds: 30 }, state({ result: result("ok") })).target, "in 30s");
	assert.equal(summary("schedule", { durationSeconds: 10 }, state({ result: result("ok") })).stats, "scheduled");
	assert.equal(summary("schedule", { Prompt: "check build" }, state({ result: result("ok") })).target, "check build");

	// monitor_*
	assert.equal(summary("monitor_start", { command: "npm test" }, state({ hasResult: false })).stats, "starting…");
	assert.equal(summary("monitor_start", { label: "ci-watch" }, state({ result: result("id-1") })).target, "ci-watch");
	assert.equal(summary("monitor_start", { label: "ci-watch" }, state({ result: result("id-1") })).stats, "started");
	assert.equal(summary("monitor_read", { id: "m1" }, state({ hasResult: false })).stats, "reading…");
	assert.equal(summary("monitor_read", { monitorId: "m1" }, state({ result: result("a\nb") })).stats, "2 lines");
	assert.equal(summary("monitor_stop", { id: "m1" }, state({ hasResult: false })).stats, "stopping…");
	assert.equal(summary("monitor_stop", { id: "m1" }, state({ result: result("ok") })).stats, "stopped");

	// goal_update & orchestrator_checkpoint
	assert.equal(summary("goal_update", { title: "Ship 1791" }, state({ hasResult: false })).stats, "updating…");
	assert.equal(
		summary("goal_update", { title: "Ship 1791", status: "in_progress" }, state({ result: result("ok") })).stats,
		"in_progress",
	);
	assert.equal(
		summary("goal_update", { title: "   ", goal: "Ship" }, state({ result: result("ok") })).stats,
		"updated",
	);
	assert.equal(summary("orchestrator_checkpoint", { phase: "verify" }, state({ hasResult: false })).stats, "saving…");
	assert.equal(
		summary("orchestrator_checkpoint", { phase: "verify", status: "green" }, state({ result: result("ok") })).stats,
		"green",
	);
	assert.equal(summary("orchestrator_checkpoint", { summary: "done" }, state({ result: result("ok") })).stats, "saved");

	// git_*
	assert.equal(
		summary("git_status", { path: "packages/compact-tools" }, state({ hasResult: false })).stats,
		"checking…",
	);
	assert.equal(summary("git_status", {}, state({ result: result("M a.ts\nM b.ts") })).stats, "2 lines");
	assert.equal(summary("git_diff", { ref: "main" }, state({ hasResult: false })).stats, "diffing…");
	assert.equal(
		summary("git_diff", { path: "src/index.ts" }, state({ result: result("@@ -1 +1 @@\n-a\n+b") })).stats,
		"+1 -1",
	);
	assert.equal(summary("git_diff", {}, state({ result: result("") })).stats, "no diff");
	assert.equal(summary("git_log", { ref: "HEAD" }, state({ hasResult: false })).stats, "loading…");
	assert.equal(summary("git_log", { path: "src" }, state({ result: result("abc\ndef") })).stats, "2 commits");
	assert.equal(summary("git_show", { rev: "HEAD" }, state({ hasResult: false })).stats, "loading…");
	assert.equal(summary("git_show", { commit: "abc123" }, state({ result: result("line 1") })).stats, "1 line");
	assert.equal(summary("git_commit", { message: "Fix bug\n\nBody" }, state({ hasResult: false })).stats, "committing…");
	assert.equal(summary("git_commit", { message: "Fix bug" }, state({ result: result("ok") })).stats, "committed");
	assert.equal(summary("git_worktree_list", {}, state({ hasResult: false })).stats, "running…");
	assert.equal(summary("git_worktree_list", {}, state({ result: result("main\nfeature") })).stats, "2 worktrees");
	assert.equal(summary("git_worktree_add", { branch: "feat" }, state({ result: result("ok") })).target, "feat");
	assert.equal(summary("git_worktree_remove", { path: "wt" }, state({ result: result("ok") })).stats, "done");

	// gh_*
	assert.equal(summary("gh_pr_view", { number: 42 }, state({ hasResult: false })).target, "#42");
	assert.equal(summary("gh_pr_view", { number: 42 }, state({ hasResult: false })).stats, "fetching…");
	assert.equal(summary("gh_pr_view", { number: 42 }, state({ result: result("title\nopen") })).stats, "2 lines");
	assert.equal(summary("gh_pr_diff", { pr: 42 }, state({ result: result("@@ -1 +1 @@\n+x") })).stats, "+1 -0");
	assert.equal(summary("gh_pr_diff", { pr: 42 }, state({ result: result("") })).stats, "no diff");
	assert.equal(summary("gh_api", { endpoint: "/repos/o/r" }, state({ result: result("{}") })).target, "/repos/o/r");

	// cargo_* and py_*
	assert.equal(
		summary("cargo_test", { package: "core", filter: "smoke" }, state({ hasResult: false })).stats,
		"running…",
	);
	assert.equal(
		summary("cargo_test", { package: "core", filter: "smoke" }, state({ result: result("ok") })).target,
		"core smoke",
	);
	assert.equal(
		summary("cargo_add", { crates: ["serde", "tokio"] }, state({ result: result("ok") })).target,
		"serde +1",
	);
	assert.equal(summary("cargo_check", {}, state({ result: result("ok") })).stats, "passed");
	assert.equal(summary("py_test", { paths: ["tests/a.py"] }, state({ hasResult: false })).target, "tests/a.py");
	assert.equal(summary("py_lint", { path: "src" }, state({ result: result("ok") })).stats, "passed");

	// ssh_* and resource_snapshot
	assert.equal(
		summary("ssh_exec", { host: "box", command: "uptime" }, state({ hasResult: false })).target,
		"box: uptime",
	);
	assert.equal(summary("ssh_exec", { host: "box", command: "uptime" }, state({ hasResult: false })).stats, "running…");
	assert.equal(summary("ssh_exec", { host: "box", command: "uptime" }, state({ result: result("up") })).stats, "done");
	assert.equal(
		summary("ssh_pull", { host: "box", remotePath: "/tmp/a" }, state({ hasResult: false })).stats,
		"pulling…",
	);
	assert.equal(
		summary("ssh_pull", { host: "box", remotePath: "/tmp/a" }, state({ result: result("ok") })).stats,
		"pulled",
	);
	assert.equal(summary("ssh_push", { host: "box", localPath: "a.txt" }, state({ hasResult: false })).stats, "pushing…");
	assert.equal(
		summary("ssh_push", { host: "box", localPath: "a.txt" }, state({ result: result("ok") })).stats,
		"pushed",
	);
	assert.equal(summary("resource_snapshot", {}, state({ hasResult: false })).target, "local");
	assert.equal(summary("resource_snapshot", { host: "box" }, state({ hasResult: false })).stats, "sampling…");
	assert.equal(summary("resource_snapshot", { host: "box" }, state({ result: result("cpu") })).stats, "captured");

	// memory_* and scratchpad
	assert.equal(summary("memory_write", { title: "prefs" }, state({ hasResult: false })).stats, "saving…");
	assert.equal(summary("memory_write", { title: "prefs" }, state({ result: result("ok") })).stats, "saved");
	assert.equal(summary("memory_read", { id: "m1" }, state({ hasResult: false })).stats, "reading…");
	assert.equal(summary("memory_read", { id: "m1" }, state({ result: result("a\nb") })).stats, "2 lines");
	assert.equal(summary("memory_search", { query: "auth" }, state({ hasResult: false })).target, '"auth"');
	assert.equal(summary("memory_search", {}, state({ hasResult: false })).stats, "searching…");
	assert.equal(summary("memory_search", { query: "auth" }, state({ result: result("hit1") })).stats, "1 result");
	assert.equal(summary("memory_forget", { id: "m1" }, state({ hasResult: false })).stats, "removing…");
	assert.equal(summary("memory_forget", { id: "m1" }, state({ result: result("ok") })).stats, "forgotten");
	assert.equal(summary("memory_restore", { id: "m1" }, state({ hasResult: false })).stats, "restoring…");
	assert.equal(summary("memory_restore", { id: "m1" }, state({ result: result("ok") })).stats, "restored");
	assert.equal(summary("memory_status", {}, state({ hasResult: false })).stats, "checking…");
	assert.equal(summary("memory_status", {}, state({ result: result("ok") })).stats, "ready");
	assert.equal(summary("memory_consolidate", { topic: "db" }, state({ hasResult: false })).stats, "consolidating…");
	assert.equal(summary("memory_consolidate", { topic: "db" }, state({ result: result("ok") })).stats, "consolidated");
	assert.equal(
		summary("scratchpad", { action: "write", key: "notes" }, state({ hasResult: false })).stats,
		"updating…",
	);
	assert.equal(summary("scratchpad", { action: "write", key: "notes" }, state({ result: result("ok") })).stats, "done");

	// web_* and deferred-context-engine and subscription_usage
	assert.equal(summary("web_search", { query: "pi" }, state({ hasResult: false })).target, '"pi"');
	assert.equal(summary("web_search", { queries: ["a", "b"] }, state({ hasResult: false })).target, '"a +1"');
	assert.equal(summary("web_search", {}, state({ hasResult: false })).stats, "searching…");
	assert.equal(summary("web_search", { query: "pi" }, state({ result: result("r1\nr2") })).stats, "2 lines");
	assert.equal(
		summary("fetch_content", { url: "https://example.com" }, state({ hasResult: false })).stats,
		"fetching…",
	);
	assert.equal(
		summary("fetch_content", { urls: ["https://a.test", "https://b.test"] }, state({ result: result("ok") })).target,
		"https://a.test +1",
	);
	assert.equal(summary("fetch_content", { url: "https://a.test" }, state({ result: result("ok") })).stats, "1 line");
	assert.equal(
		summary("get_search_content", { responseId: "r1", findText: "api" }, state({ hasResult: false })).target,
		'r1 "api"',
	);
	assert.equal(summary("get_search_content", { responseId: "r1" }, state({ hasResult: false })).stats, "reading…");
	assert.equal(summary("get_search_content", { responseId: "r1" }, state({ result: result("a\nb") })).stats, "2 lines");
	assert.equal(summary("source_check", { url: "https://example.com" }, state({ hasResult: false })).stats, "checking…");
	assert.equal(
		summary("source_check", { url: "https://example.com" }, state({ result: result("ok") })).stats,
		"checked",
	);
	assert.equal(summary("search_tools", { query: "git" }, state({ hasResult: false })).target, '"git"');
	assert.equal(summary("search_tools", {}, state({ hasResult: false })).stats, "searching…");
	assert.equal(
		summary("search_tools", { query: "git" }, state({ result: result("hit", { matches: [1, 2] }) })).stats,
		"2 matches",
	);
	assert.equal(summary("search_tools", { query: "git" }, state({ result: result("hit") })).stats, "1 line");
	assert.equal(summary("list_capabilities", { filter: "git" }, state({ hasResult: false })).stats, "listing…");
	assert.equal(summary("list_capabilities", {}, state({ result: result("x", { count: 5 }) })).stats, "5 items");
	assert.equal(summary("list_capabilities", {}, state({ result: result("x") })).stats, "1 item");
	assert.equal(
		summary("promote_tools", { names: ["git_status", "git_diff"] }, state({ hasResult: false })).stats,
		"promoting…",
	);
	assert.equal(
		summary("promote_tools", { names: ["git_status", "git_diff"] }, state({ result: result("ok") })).stats,
		"2 promoted",
	);
	assert.equal(summary("demote_tools", { names: ["git_status"] }, state({ hasResult: false })).stats, "demoting…");
	assert.equal(summary("demote_tools", { names: ["git_status"] }, state({ result: result("ok") })).stats, "1 demoted");
	assert.equal(summary("subscription_usage", { provider: "acme" }, state({ hasResult: false })).stats, "checking…");
	assert.equal(summary("subscription_usage", { provider: "acme" }, state({ result: result("ok") })).stats, "loaded");
});

test("bash and powershell prefer toolSummary and append ctrl+b bg when canBackground is true", () => {
	assert.equal(
		summary("bash", { toolSummary: "Unit test execution", command: "npm test" }, state({ result: result("ok") }))
			.target,
		"Unit test execution",
	);
	assert.equal(
		summary("powershell", { toolSummary: "   ", command: "Get-Date" }, state({ result: result("ok") })).target,
		"Get-Date",
	);
	assert.equal(summary("bash", {}, state({ result: result("ok") })).target, "");

	const runningNoDuration = summary(
		"bash",
		{ command: "npm test" },
		state({ hasResult: true, isPartial: true, result: result("running", { canBackground: true }) }),
	);
	assert.equal(runningNoDuration.stats, "running… · ctrl+b bg");

	const runningWithDuration = summary(
		"bash",
		{ command: "npm test" },
		state({ hasResult: true, isPartial: true, result: result("running", { canBackground: true }) }),
		policy,
		{ ...context, durationMs: 2500 },
	);
	assert.equal(runningWithDuration.stats, "running 2.5s · ctrl+b bg");

	const runningNonBackgroundable = summary(
		"bash",
		{ command: "npm test" },
		state({ hasResult: true, isPartial: true, result: result("running", { canBackground: false }) }),
		policy,
		{ ...context, durationMs: 2500 },
	);
	assert.equal(runningNonBackgroundable.stats, "running 2.5s");
});

test("codemode, subagent helper, and get_search_content summaries cover targets, stats, and previews", () => {
	// codemode targets: leading comment (after @options), details.calls, code tools.<name>(, line 1, empty.
	assert.equal(
		summary(
			"codemode",
			{ code: '// @options: {"timeout": 10}\n// Check git status and branch\nconst x = await tools.git_status({});' },
			state({ hasResult: false }),
		).target,
		"Check git status and branch",
	);
	assert.equal(
		summary(
			"codemode",
			{ code: "const a = await tools.read({});" },
			state({
				result: result("ok", {
					calls: [
						{ name: "git_diff", status: "ok" },
						{ name: "git_log", status: "ok" },
					],
				}),
			}),
		).target,
		"git_diff +1",
	);
	assert.equal(
		summary(
			"codemode",
			{
				code: "await tools.read({ path: 'a' });\nawait tools.grep({ pattern: 'x' });\nawait tools.read({ path: 'b' });",
			},
			state({ hasResult: false }),
		).target,
		"read +1",
	);
	assert.equal(
		summary("codemode", { code: "const total = 1 + 2;\nconsole.log(total);" }, state({ hasResult: false })).target,
		"const total = 1 + 2;",
	);
	assert.equal(summary("codemode", { code: "//   \nconst y = 2;" }, state({ hasResult: false })).target, "//");
	assert.equal(summary("codemode", {}, state({ hasResult: false })).target, "");

	// codemode stats and envelope stripping in previews and errors.
	assert.equal(summary("codemode", { code: "1" }, state({ hasResult: false })).stats, "running…");
	assert.equal(summary("codemode", { code: "1" }, state({ result: result("ok") })).stats, "0 calls");
	const codemodeOk = summary(
		"codemode",
		{ code: "1" },
		state({
			result: result("Script completed\nWall time: 0.4s\nOutput:\nactual output\nline 2", {
				calls: [
					{ name: "read", status: "ok" },
					{ name: "grep", status: "error" },
				],
			}),
		}),
		{ density: "preview" },
	);
	assert.equal(codemodeOk.stats, "2 calls · 1 failed");
	assert.equal(codemodeOk.preview, "actual output");

	const codemodeErr = summary(
		"codemode",
		{ code: "1" },
		state({
			isError: true,
			result: result("Script failed\nWall time 0.1 seconds\nOutput:\nReferenceError: x is not defined"),
		}),
		{ density: "preview" },
	);
	assert.equal(codemodeErr.preview, "ReferenceError: x is not defined");

	// Subagent helper tools.
	assert.equal(
		summary("get_subagent_result", { agent_id: "worker-1", wait: true }, state({ hasResult: false })).stats,
		"waiting…",
	);
	assert.equal(
		summary("get_subagent_result", { agent_id: "worker-1" }, state({ hasResult: false })).stats,
		"checking…",
	);
	assert.equal(
		summary("get_subagent_result", { agent_id: "worker-1" }, state({ hasResult: false })).target,
		"worker-1",
	);
	const subagentFromHandle = summary(
		"get_subagent_result",
		{ agent_id: "uuid-1234" },
		state({
			result: result("Agent: uuid-1234\nType: Explore | Status: completed | Tool uses: 3", {
				agentHandle: "explore-1",
			}),
		}),
	);
	assert.equal(subagentFromHandle.target, "@explore-1");
	assert.equal(subagentFromHandle.stats, "completed");

	const subagentFromDetailsStatus = summary(
		"get_subagent_result",
		{ agent_id: "uuid-1234" },
		state({ result: result("ok", { agentHandle: "@reviewer", status: "Running" }) }),
	);
	assert.equal(subagentFromDetailsStatus.target, "@reviewer");
	assert.equal(subagentFromDetailsStatus.stats, "running");

	assert.equal(
		summary("get_subagent_result", { agent_id: "a1" }, state({ result: result("plain output") })).stats,
		"done",
	);
	assert.equal(summary("steer_subagent", { agent_id: "a1" }, state({ hasResult: false })).stats, "steering…");
	assert.equal(summary("steer_subagent", { agent_id: "a1" }, state({ result: result("ok") })).stats, "steered");
	assert.equal(summary("stop_subagent", { agent_id: "a1" }, state({ hasResult: false })).stats, "stopping…");
	assert.equal(summary("stop_subagent", { agent_id: "a1" }, state({ result: result("ok") })).stats, "stopped");

	// get_search_content targets and stats.
	assert.equal(
		summary(
			"get_search_content",
			{
				responseId: "12345678-90ab-cdef-1234-567890abcdef",
				url: "https://example.com/docs",
				findText: ["alpha", "beta"],
				offset: 1200,
			},
			state({ result: result("hit", { matchCount: 3 }) }),
		).target,
		'https://example.com/docs "alpha +1" @1200',
	);
	assert.equal(
		summary(
			"get_search_content",
			{ responseId: "12345678-90ab-cdef-1234-567890abcdef", findText: "needle" },
			state({ result: result("hit", { matchCount: 3 }) }),
		).target,
		'12345678 "needle"',
	);
	assert.equal(
		summary(
			"get_search_content",
			{ responseId: "12345678-90ab-cdef" },
			state({ result: result("hit", { title: "Docs Page", resultCount: 4 }) }),
		).target,
		"Docs Page",
	);
	assert.equal(
		summary("get_search_content", { responseId: "r1" }, state({ result: result("hit", { matchCount: 1 }) })).stats,
		"1 match",
	);
	assert.equal(
		summary("get_search_content", { responseId: "r1" }, state({ result: result("hit", { resultCount: 4 }) })).stats,
		"4 results",
	);
	assert.equal(
		summary("get_search_content", { responseId: "r1" }, state({ result: result("hit", { returnedChars: 512 }) })).stats,
		"512 chars",
	);
});

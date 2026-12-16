import assert from "node:assert/strict";
import { test } from "vitest";
import { buildSummary, renderMemberTitle, renderPreviewLines } from "../src/render/summarize.ts";

const cwd = process.cwd();
const context = {
	cwd,
	isPartial: false,
	isError: false,
	expanded: false,
	outputPad: 0,
};
const policy = { density: "compact" };

function state(overrides = {}) {
	return {
		hasResult: true,
		isError: false,
		...overrides,
	};
}

function result(text, details = {}) {
	return { content: [{ type: "text", text }], details };
}

function summary(toolName, args, stateValue, policyValue = policy, contextValue = context) {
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
	assert.match(edited.preview, /old/);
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
	};
	const value = summary(
		"edit",
		{ edits: [{ oldText: "old", newText: "new" }] },
		state({ result: result("updated"), callBase: broken }),
		{ density: "preview" },
	);
	assert.match(value.preview, /old/);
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

test("diff context and success previews use their theme colors", () => {
	const theme = { fg: (color, text) => `${color}:${text}` };
	const base = { toolName: "edit", target: "a", preview: "@@ hunk", previewKind: "diff" };
	assert.match(renderPreviewLines(theme, base, 100)[0], /toolDiffContext/);
	assert.match(renderPreviewLines(theme, { ...base, preview: "ok", previewKind: "success" }, 100)[0], /success/);
	assert.match(renderPreviewLines(theme, { ...base, preview: "waiting", previewKind: "muted" }, 100)[0], /muted/);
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
		{ content: [{ type: "image", data: "x", mimeType: "image/png" }], details: {} },
	];
	for (const name of toolNames)
		for (const arg of args)
			for (const output of results) {
				for (const partial of [false, true])
					for (const error of [false, true]) {
						for (const density of ["compact", "preview", "diff"]) {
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
	const previewPolicy = { density: "preview" };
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

function fileLines(count, from = 1) {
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
	const context = { cwd, isPartial: true, isError: false, expanded: false, outputPad: 0 };
	const first = summary(
		"bash",
		{ command: "pnpm test" },
		state({ result: streamed, isPartial: true }),
		policy,
		context,
	);
	assert.equal(first.preview, "start");

	streamed.content[0].text = "start\nfinished";
	const second = summary(
		"bash",
		{ command: "pnpm test" },
		state({ result: streamed, isPartial: true }),
		policy,
		context,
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
		state: state({ isError: true, result: { content: "not-array", details: {} } }),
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
			callBase: { render: () => ["+from callBase"] },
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
	const memberTheme = { fg: (_color, text) => text, bold: (text) => text };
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

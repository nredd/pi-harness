/**
 * Row stats for the results stock Pi's own tools return. Every result here comes from running the stock
 * tool on real files, so a release that changes what a tool declares in `details` fails here, and one that
 * only rewords the notice it writes for the model changes nothing.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AgentToolResult,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadTool,
} from "@earendil-works/pi-coding-agent";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterAll, beforeAll, test } from "vitest";
import type { ToolRenderContext } from "../src/render/context.ts";
import { buildSummary } from "../src/render/summarize.ts";

const scratch = makeOwnedTempDir("compact-stock-results-");
const cwd = scratch.dir;
const offline = process.env.PI_OFFLINE;

/** A file of numbered lines that ends in a newline, as files do. */
function numbered(name: string, count: number, width = 0): void {
	const lines = Array.from({ length: count }, (_, index) => `line ${index + 1}`.padEnd(width, "."));
	writeFileSync(join(cwd, name), `${lines.join("\n")}\n`);
}

beforeAll(() => {
	// A missing ripgrep or fd must fail the test, not start a download.
	process.env.PI_OFFLINE = "1";
	numbered("small.txt", 3);
	numbered("ten.txt", 10);
	numbered("long.txt", 2500);
	// 1000 lines of 100 bytes: twice the byte limit, under the line limit.
	numbered("wide.txt", 1000, 99);
	writeFileSync(join(cwd, "empty.txt"), "");
	writeFileSync(join(cwd, "quoting.txt"), "first\nsecond\n\n[Showing lines 5-6 of 99. Use offset=7 to continue.]");
	writeFileSync(join(cwd, "huge-line.txt"), `${"x".repeat(60_000)}\nsecond\n`);
	writeFileSync(
		join(cwd, "pixel.png"),
		Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
			"base64",
		),
	);
	mkdirSync(join(cwd, "src"));
	for (const name of ["a.ts", "b.ts", "c.ts"]) writeFileSync(join(cwd, "src", name), "needle one\nneedle two\n");
	writeFileSync(join(cwd, "src", "long.ts"), `${"needle ".repeat(100)}\n`);
	mkdirSync(join(cwd, "hollow"));
	mkdirSync(join(cwd, "crowded"));
	// 600 names of 100 bytes: more than the byte limit lists.
	for (let index = 0; index < 600; index++) {
		writeFileSync(join(cwd, "crowded", `${String(index).padStart(4, "0")}-${"n".repeat(95)}`), "");
	}
});

afterAll(() => {
	if (offline === undefined) delete process.env.PI_OFFLINE;
	else process.env.PI_OFFLINE = offline;
	scratch.remove();
});

const TOOLS = {
	read: createReadTool(cwd),
	grep: createGrepTool(cwd),
	find: createFindTool(cwd),
	ls: createLsTool(cwd),
};

const context: ToolRenderContext = {
	args: {},
	toolCallId: "call-1",
	invalidate: () => {},
	lastComponent: undefined,
	cwd,
	executionStarted: true,
	argsComplete: true,
	isPartial: false,
	isError: false,
	expanded: false,
	outputPad: 0,
	state: {},
};

/** Run the stock tool and summarize what it returned, as a collapsed row does. */
async function row(
	toolName: keyof typeof TOOLS,
	args: Record<string, unknown>,
	density: "compact" | "preview" = "compact",
) {
	const result = (await TOOLS[toolName].execute("call-1", args as never)) as AgentToolResult<unknown>;
	const summary = buildSummary({
		toolName,
		args,
		state: { hasResult: true, isError: false, result },
		context,
		policy: { density },
		width: 78,
	});
	return { stats: summary.stats, preview: summary.preview, result };
}

async function stats(toolName: keyof typeof TOOLS, args: Record<string, unknown>): Promise<string | undefined> {
	return (await row(toolName, args)).stats;
}

test("a read of a whole file counts its lines", async () => {
	assert.equal(await stats("read", { path: "small.txt" }), "3 lines");
	assert.equal(await stats("read", { path: "empty.txt" }), "0 lines");
	// The last line of this file reads like Pi's own notice. It is a line of the file.
	assert.equal(await stats("read", { path: "quoting.txt" }), "4 lines");
});

test("a read from an offset shows the range the call asked for", async () => {
	assert.equal(await stats("read", { path: "ten.txt", offset: 5 }), "5-10");
	assert.equal(await stats("read", { path: "ten.txt", offset: 10 }), "L10");
	// The limit reaches the end of the file, or runs past it.
	assert.equal(await stats("read", { path: "ten.txt", offset: 8, limit: 3 }), "8-10");
	assert.equal(await stats("read", { path: "ten.txt", offset: 8, limit: 50 }), "8-10");
	assert.equal(await stats("read", { path: "ten.txt", limit: 50 }), "10 lines");
});

test("a read that a limit stopped short shows its range and no file size", async () => {
	// Pi tells the model how many lines remain in a sentence and declares nothing, so the row names no total.
	const stopped = await row("read", { path: "long.txt", offset: 41, limit: 40 });
	assert.equal(stopped.result.details, undefined);
	assert.equal(stopped.stats, "41-80");
	assert.equal(await stats("read", { path: "long.txt", limit: 40 }), "1-40");
	assert.equal(await stats("read", { path: "long.txt", offset: 0, limit: 40 }), "1-40");
	assert.equal(await stats("read", { path: "long.txt", limit: 1 }), "L1");
	assert.equal(await stats("read", { path: "long.txt", offset: 7, limit: 1 }), "L7");
});

test("a read that Pi cut short takes its range and file size from the declared truncation", async () => {
	const byLines = await row("read", { path: "long.txt" });
	assert.deepEqual(
		(({ truncated, truncatedBy, outputLines, totalLines }) => ({ truncated, truncatedBy, outputLines, totalLines }))(
			(byLines.result.details as { truncation: Record<string, unknown> }).truncation,
		),
		{ truncated: true, truncatedBy: "lines", outputLines: 2000, totalLines: 2500 },
	);
	assert.equal(byLines.stats, "1-2000/2500");
	assert.equal(await stats("read", { path: "long.txt", offset: 101 }), "101-2100/2500");
	// The byte limit keeps 512 lines of 100 bytes.
	assert.equal(await stats("read", { path: "wide.txt" }), "1-512/1000");
	// A limit past the end of the file selects the rest of it, so the size is known.
	assert.equal(await stats("read", { path: "long.txt", limit: 3000 }), "1-2000/2500");
	// A limit inside the file says nothing about what follows it.
	assert.equal(await stats("read", { path: "long.txt", limit: 2200 }), "1-2000");
});

test("a read with nothing to count shows no line stats", async () => {
	// The first line is over the byte limit, so Pi returns only a hint for the model.
	assert.equal(await stats("read", { path: "huge-line.txt" }), undefined);
	// Pi selects by other rules for a limit that is not a positive whole number.
	assert.equal(await stats("read", { path: "ten.txt", limit: 0 }), undefined);
	assert.equal(await stats("read", { path: "ten.txt", limit: -1 }), undefined);
});

test("a read of an image counts the image and ignores the caption beside it", async () => {
	const image = await row("read", { path: "pixel.png" }, "preview");
	assert.deepEqual(
		image.result.content.map((part) => part.type),
		["text", "image"],
	);
	assert.equal(image.stats, "1 image");
	assert.equal(image.preview, "[1 image]");
});

test("grep counts its match rows whatever notice follows them", async () => {
	assert.equal(await stats("grep", { pattern: "needle one", path: "src", glob: "?.ts" }), "3 matches · 3 files");
	assert.equal(await stats("grep", { pattern: "absent", path: "src" }), "0 matches");
	const limited = await row("grep", { pattern: "needle", path: "src", glob: "?.ts", limit: 4 });
	assert.deepEqual(limited.result.details, { matchLimitReached: 4 });
	assert.equal(limited.stats, "4+ matches · 2 files");
	const long = await row("grep", { pattern: "needle", path: "src/long.ts" });
	assert.deepEqual(long.result.details, { linesTruncated: true });
	assert.equal(long.stats, "1 match · 1 file · lines truncated");
});

test("find and ls count their rows, or take the count Pi declares when it stopped early", async () => {
	assert.equal(await stats("find", { pattern: "*.ts", path: "src" }), "4 files");
	assert.equal(await stats("find", { pattern: "*.absent", path: "src" }), "0 files");
	const found = await row("find", { pattern: "*.ts", path: "src", limit: 2 });
	assert.deepEqual(found.result.details, { resultLimitReached: 2 });
	assert.equal(found.stats, "2+ files");

	assert.equal(await stats("ls", { path: "src" }), "4 entries");
	assert.equal(await stats("ls", { path: "hollow" }), "0 entries");
	const listed = await row("ls", { path: "src", limit: 3 });
	assert.deepEqual(listed.result.details, { entryLimitReached: 3 });
	assert.equal(listed.stats, "3+ entries");
	// The byte limit cuts the listing before the entry limit does: the count is the lines Pi kept.
	const cut = await row("ls", { path: "crowded", limit: 600 });
	const { truncation } = cut.result.details as { truncation: { truncated: boolean; outputLines: number } };
	assert.equal(truncation.truncated, true);
	assert.ok(truncation.outputLines > 400 && truncation.outputLines < 600);
	assert.equal(cut.stats, `${truncation.outputLines}+ entries`);
});

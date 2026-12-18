import assert from "node:assert/strict";
import { join } from "node:path";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { test, vi } from "vitest";
import {
	displayPath,
	firstStringArg,
	formatBytes,
	formatDuration,
	lineCount,
	sanitizeLabel,
	stripUnsafeFormatting,
	textLines,
	textOf,
	truncateMiddle,
	truncatePlain,
	widthOf,
} from "../src/util.ts";

const ESC = String.fromCharCode(27);

test("sanitizeLabel strips terminal sequences and control characters", () => {
	assert.equal(sanitizeLabel(`${ESC}[31mred${ESC}[0m\n\tnext`), "red next");
	assert.equal(sanitizeLabel("a\u0000b\u0007c\u007fd"), "a b c d");
	assert.equal(sanitizeLabel(undefined), "");
	assert.equal(sanitizeLabel(42), "");
});

test("sanitizeLabel strips bidi and zero-width formatting", () => {
	assert.equal(sanitizeLabel("src/\u202Eevil\u202C.ts"), "src/evil.ts");
	assert.equal(sanitizeLabel("a\u200Bb\u200Ec\u200Dd\uFEFFe"), "abcde");
	assert.equal(sanitizeLabel("a\u2028b"), "a b");
	assert.equal(stripUnsafeFormatting("a\u2028b"), "a\nb");
});

test("textOf and textLines honor limits and normalize output", () => {
	const result = {
		content: [
			{ type: "text", text: "abc" },
			{ type: "image", data: "ignored" },
			{ type: "text", text: "def" },
		],
	};
	assert.equal(textOf(result, 3), "abc");
	assert.equal(textOf(result, 10), "abc\ndef");
	assert.equal(textOf({ content: [{ type: "text", text: "a\u001b[31mred\u001b[0m\u202Eb" }] }), "aredb");
	assert.equal(textOf({ content: [{ type: "text", text: "a\u0007b\rc" }] }), "ab\nc");
	assert.equal(textOf({ content: [{ type: "text", text: "a😀b" }] }, 2), "a");
	assert.equal(textOf({ content: [{ type: "text", text: "a😀b" }] }, 3), "a😀");
	assert.equal(textOf({}), "");
	assert.equal(textOf({ content: [{ type: "text", text: "a" }] }, 0), "");
	assert.deepEqual(textLines({ content: [{ type: "text", text: "a\u2028b\u200Bc" }] }), ["a", "bc"]);
	assert.deepEqual(textLines({ content: [{ type: "text", text: " a\tb\n\n c " }] }), [" a    b", " c"]);
	assert.equal(lineCount(""), 0);
	assert.equal(lineCount("a\nb"), 2);
	assert.equal(lineCount("a\nb\n"), 2);
	assert.equal(lineCount("a\n\n"), 2);
	assert.equal(lineCount("a\r\nb\r\n"), 2);
	assert.equal(lineCount("\n"), 1);
});

test("duration and byte formatting cover boundaries", () => {
	assert.equal(formatDuration(undefined), undefined);
	assert.equal(formatDuration(-1), undefined);
	assert.equal(formatDuration(Number.NaN), undefined);
	assert.equal(formatDuration(0), "1ms");
	assert.equal(formatDuration(999), "999ms");
	assert.equal(formatDuration(999.4), "999ms");
	assert.equal(formatDuration(999.6), "1.0s");
	assert.equal(formatDuration(1000), "1.0s");
	assert.equal(formatDuration(59_949), "59.9s");
	assert.equal(formatDuration(59_950), "1m 0s");
	assert.equal(formatDuration(59_999), "1m 0s");
	assert.equal(formatDuration(60_000), "1m 0s");
	assert.equal(formatDuration(3_600_000), "1h 0m");
	assert.equal(formatDuration(3_661_000), "1h 1m");
	assert.equal(formatBytes(-1), "0 B");
	assert.equal(formatBytes(0), "0 B");
	assert.equal(formatBytes(1023), "1023 B");
	assert.equal(formatBytes(1024), "1.0 KB");
	assert.equal(formatBytes(1024 * 1024), "1.0 MB");
});

test("displayPath normalizes separators and handles absolute paths", () => {
	assert.equal(displayPath("src\\nested\\a.ts", process.cwd()), "src/nested/a.ts");
	assert.equal(displayPath(`${ESC}[31msrc/a.ts${ESC}[0m\n`, process.cwd()), "src/a.ts");
	assert.equal(displayPath(join(process.cwd(), "src", "a.ts"), process.cwd()), "src/a.ts");
	assert.equal(displayPath(undefined, process.cwd()), "");
	assert.equal(displayPath("", process.cwd()), "");
	if (process.platform === "win32") {
		assert.equal(displayPath("C:\\repo\\src\\a.ts", "C:\\repo"), "src/a.ts");
		assert.equal(displayPath("\\\\server\\share\\src\\a.ts", "\\\\server\\share"), "src/a.ts");
	}
});

test("displayPath falls back when the host supplies an invalid cwd", () => {
	assert.equal(displayPath("src/a.ts", null as unknown as string), "src/a.ts");
});

test("truncation falls back when a segmenter reports no graphemes", () => {
	const segmenter = vi.spyOn(Intl, "Segmenter").mockImplementation(
		class {
			segment() {
				return [] as unknown as Intl.Segments;
			}
			resolvedOptions() {
				return { locale: "en", granularity: "grapheme" as const };
			}
		} as unknown as typeof Intl.Segmenter,
	);
	try {
		assert.equal(stripTerminalSequences(truncateMiddle("abcdefghij", 7)), "abcdef…");
	} finally {
		segmenter.mockRestore();
	}
});

test("grapheme splitting falls back when Intl.Segmenter is unavailable", () => {
	const segmenter = vi.spyOn(Intl, "Segmenter").mockImplementation(
		class {
			constructor() {
				throw new Error("unavailable");
			}
		} as unknown as typeof Intl.Segmenter,
	);
	try {
		assert.equal(truncateMiddle("abcdefghij", 7), "abc…hij");
	} finally {
		segmenter.mockRestore();
	}
});

test("displayPath canonicalizes relative paths like the native renderer", () => {
	assert.equal(displayPath("./src/a.ts", process.cwd()), "src/a.ts");
	assert.equal(displayPath("src/./nested/../a.ts", process.cwd()), "src/a.ts");
	// A path outside cwd keeps its relative form instead of becoming absolute.
	assert.equal(displayPath("../outside/a.ts", process.cwd()), "../outside/a.ts");
	assert.equal(displayPath("/outside/a.ts", process.cwd()), "/outside/a.ts");
	assert.equal(displayPath("..", "/"), "..");
});

test("firstStringArg prefers known keys and falls back to any string", () => {
	assert.equal(firstStringArg({ path: "p", command: "cmd" }), "p");
	assert.equal(firstStringArg({ command: "cmd", query: "q" }), "cmd");
	assert.equal(firstStringArg({ unknown: "value" }), "value");
	assert.equal(firstStringArg({ blank: "   ", num: 1 }), undefined);
	assert.equal(firstStringArg({}), undefined);
	assert.equal(firstStringArg(null), undefined);
});

test("truncateMiddle keeps both ends and respects display width", () => {
	assert.equal(truncateMiddle("abcdef", 10), "abcdef");
	assert.equal(truncateMiddle("abcdefghij", 7), "abc…hij");
	assert.equal(widthOf(truncateMiddle("abcdefghij", 7)), 7);
	assert.equal(truncateMiddle("abcdef", 0), "");
	assert.equal(truncateMiddle("abcdef", 1), "…");
	assert.equal(stripTerminalSequences(truncatePlain("abcdefghij", 7)), "abcdef…");

	const cjk = "文档/说明喵😹/final.txt".repeat(3);
	const clipped = truncateMiddle(cjk, 20);
	assert.ok(clipped.includes("…"));
	assert.ok(widthOf(clipped) <= 20);
});

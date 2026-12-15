/** Pure helpers: truncation, previews, summary formatting, qmd parsing and the qmd availability caches. */

import * as fs from "node:fs";
import * as path from "node:path";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	_getQmdAvailable,
	_resetQmdJsResolutionForTest,
	_setExecFileForTest,
	_setQmdAvailable,
	buildExitSummaryPrompt,
	buildMemoryContext,
	buildPreview,
	buildQmdEnv,
	buildQmdSpawn,
	capContext,
	checkCollection,
	detectQmd,
	execFileWithQmdOptions,
	formatContextSection,
	formatExitSummaryEntry,
	formatExitSummaryReason,
	formatPreviewBlock,
	getMemoryInventory,
	getQmdResultPath,
	getQmdResultText,
	getQmdUpdateMode,
	getSnapshotMode,
	isRecoveryRecord,
	parseQmdJson,
	probeEmbeddings,
	resolveMemoryDir,
	resolveQmdJsPath,
	runQmdSearch,
	setupQmdCollection,
	stripAnsi,
	truncateConversationForSummary,
	truncateLines,
	truncateText,
} from "../src/index.ts";
import { type Loose, stubQmd, useMemoryDir, withDenied } from "./fixtures/harness.ts";

let memory: ReturnType<typeof useMemoryDir>;
beforeEach(() => {
	memory = useMemoryDir();
});
afterEach(() => {
	memory.teardown();
	vi.unstubAllEnvs();
});

describe("resolveMemoryDir", () => {
	test("prefers PI_MEMORY_DIR, then HOME, USERPROFILE, HOMEDRIVE+HOMEPATH, then ~", () => {
		expect(resolveMemoryDir({ PI_MEMORY_DIR: "/custom", HOME: "/h" })).toBe("/custom");
		expect(resolveMemoryDir({ HOME: "/h" })).toBe(path.join("/h", ".pi", "agent", "memory"));
		expect(resolveMemoryDir({ USERPROFILE: "/u" })).toBe(path.join("/u", ".pi", "agent", "memory"));
		expect(resolveMemoryDir({ HOMEDRIVE: "C:", HOMEPATH: "/x" })).toBe(path.join("C:/x", ".pi", "agent", "memory"));
		expect(resolveMemoryDir({ HOMEDRIVE: "C:" })).toBe(path.join("~", ".pi", "agent", "memory"));
		expect(resolveMemoryDir({})).toBe(path.join("~", ".pi", "agent", "memory"));
	});

	test("reads the process environment by default", () => {
		vi.stubEnv("PI_MEMORY_DIR", "/from-env");
		expect(resolveMemoryDir()).toBe("/from-env");
	});
});

describe("truncateLines", () => {
	const lines = ["a", "b", "c", "d", "e"];

	test("returns every line when the limit is unset or not exceeded", () => {
		expect(truncateLines(lines, 0, "start")).toEqual({ lines, truncated: false });
		expect(truncateLines(lines, 5, "start")).toEqual({ lines, truncated: false });
	});

	test("keeps the tail, a head and tail around a marker, or the head", () => {
		expect(truncateLines(lines, 2, "end")).toEqual({ lines: ["d", "e"], truncated: true });
		expect(truncateLines(lines, 4, "middle")).toEqual({
			lines: ["a", "b", "... (truncated) ...", "e"],
			truncated: true,
		});
		expect(truncateLines(lines, 2, "start")).toEqual({ lines: ["a", "b"], truncated: true });
	});

	test("middle with a single line falls back to the head, and with two lines keeps no tail", () => {
		expect(truncateLines(lines, 1, "middle")).toEqual({ lines: ["a"], truncated: true });
		expect(truncateLines(lines, 2, "middle")).toEqual({ lines: ["a", "... (truncated) ..."], truncated: true });
	});
});

describe("truncateText", () => {
	test("returns short or unbounded text untouched", () => {
		expect(truncateText("hello", 0, "start")).toEqual({ text: "hello", truncated: false });
		expect(truncateText("hello", 5, "start")).toEqual({ text: "hello", truncated: false });
	});

	test("keeps the tail, the head, or both sides around a marker", () => {
		expect(truncateText("abcdefghij", 3, "end")).toEqual({ text: "hij", truncated: true });
		expect(truncateText("abcdefghij", 3, "start")).toEqual({ text: "abc", truncated: true });
		const middle = truncateText("x".repeat(100), 40, "middle");
		expect(middle.truncated).toBe(true);
		expect(middle.text).toHaveLength(40);
		expect(middle.text).toContain("... (truncated) ...");
	});

	test("middle falls back to the head when the budget cannot hold the marker", () => {
		expect(truncateText("abcdefghijklmnopqrstuvwxyz", 8, "middle").text).toBe("abcdefgh");
		expect(truncateText("abcdefghijklmnopqrstuvwxyz", 15, "middle").text).toBe("abcdefghijklmno");
	});
});

describe("previews", () => {
	test("buildPreview of blank content is empty", () => {
		expect(buildPreview("  \n ", { maxLines: 5, maxChars: 50, mode: "start" })).toMatchObject({
			preview: "",
			truncated: false,
			totalLines: 0,
		});
	});

	test("buildPreview reports both line and character truncation", () => {
		const content = Array.from({ length: 10 }, (_, i) => `line ${i}`).join("\n");
		const byLines = buildPreview(content, { maxLines: 3, maxChars: 1000, mode: "start" });
		expect(byLines).toMatchObject({ truncated: true, totalLines: 10, previewLines: 3 });
		const byChars = buildPreview("abcdefghij", { maxLines: 10, maxChars: 4, mode: "start" });
		expect(byChars).toMatchObject({ preview: "abcd", truncated: true, previewChars: 4 });
		expect(buildPreview("short", { maxLines: 10, maxChars: 100, mode: "end" }).truncated).toBe(false);
	});

	test("formatPreviewBlock labels empty, full and truncated previews", () => {
		expect(formatPreviewBlock("Log", "", "start")).toBe("Log: empty.");
		expect(formatPreviewBlock("Log", "one\ntwo", "start")).toBe("Log (2 lines, 7 chars)\n\none\ntwo");
		const long = Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n");
		expect(formatPreviewBlock("Log", long, "end")).toContain("[preview truncated: showing 120/200 lines");
	});

	test("formatContextSection skips blanks and annotates truncation", () => {
		expect(formatContextSection("## Label", "  ", "start", 5, 100)).toBe("");
		expect(formatContextSection("## Label", "body", "start", 5, 100)).toBe("## Label\n\nbody");
		expect(formatContextSection("## Label", "abcdefghij", "start", 5, 4)).toContain("4/10 chars]");
	});
});

describe("exit summary formatting", () => {
	test("names every exit reason", () => {
		expect(formatExitSummaryReason("ctrl+d")).toBe("ctrl+d");
		expect(formatExitSummaryReason("slash-quit")).toBe("/quit");
		expect(formatExitSummaryReason("session-end")).toBe("session-end");
	});

	test("truncateConversationForSummary trims, empties and bounds the transcript", () => {
		expect(truncateConversationForSummary("  \n")).toEqual({ text: "", truncated: false, totalChars: 0 });
		expect(truncateConversationForSummary(" hello ")).toEqual({ text: "hello", truncated: false, totalChars: 5 });
		const long = truncateConversationForSummary("x".repeat(80_001));
		expect(long).toMatchObject({ truncated: true, totalChars: 80_001 });
		expect(long.text).toHaveLength(80_000);
	});

	test("buildExitSummaryPrompt notes a truncated transcript only when it was cut", () => {
		const plain = buildExitSummaryPrompt("hi", false, 2);
		expect(plain).toContain("<conversation>\nhi\n</conversation>");
		expect(plain).not.toContain("truncated");
		expect(buildExitSummaryPrompt("hi", true, 50)).toContain("most recent 2 of 50 characters");
	});

	test("formatExitSummaryEntry stamps the session and trims the summary", () => {
		expect(formatExitSummaryEntry("  body  ", "slash-quit", "abcd1234", "2026-01-02 03:04:05")).toBe(
			"<!-- 2026-01-02 03:04:05 [abcd1234] -->\n## Session Summary (auto, exit: /quit)\n\nbody",
		);
	});
});

describe("buildMemoryContext", () => {
	test("includes relevant memories and skips blank search results", () => {
		expect(buildMemoryContext("  ")).toBe("");
		expect(buildMemoryContext("found it")).toContain("## Relevant memories (auto-retrieved)\n\nfound it");
	});

	test("capContext leaves a fitting context alone and bounds an oversized one", () => {
		expect(capContext("small")).toBe("small");
		const capped = capContext(`# Memory\n${"x".repeat(20_000)}`);
		expect(capped).toContain("[truncated overall context: showing 16000/20009 chars]");
		expect(capped.length).toBeLessThan(16_100);
	});
});

describe("snapshot and update mode readers", () => {
	test("getSnapshotMode defaults to stable and honors per-turn and refresh", () => {
		expect(getSnapshotMode()).toBe("stable");
		vi.stubEnv("PI_MEMORY_SNAPSHOT", "per-turn");
		expect(getSnapshotMode()).toBe("per-turn");
		vi.stubEnv("PI_MEMORY_SNAPSHOT", "REFRESH");
		expect(getSnapshotMode()).toBe("refresh");
		vi.stubEnv("PI_MEMORY_SNAPSHOT", "nonsense");
		expect(getSnapshotMode()).toBe("stable");
	});

	test("getQmdUpdateMode honors manual and off and rejects unknown values", () => {
		expect(getQmdUpdateMode()).toBe("background");
		vi.stubEnv("PI_MEMORY_QMD_UPDATE", "Manual");
		expect(getQmdUpdateMode()).toBe("manual");
		vi.stubEnv("PI_MEMORY_QMD_UPDATE", "off");
		expect(getQmdUpdateMode()).toBe("off");
		vi.stubEnv("PI_MEMORY_QMD_UPDATE", "background");
		expect(getQmdUpdateMode()).toBe("background");
		vi.stubEnv("PI_MEMORY_QMD_UPDATE", "sometimes");
		expect(getQmdUpdateMode()).toBe("background");
	});
});

describe("isRecoveryRecord", () => {
	const id = "123e4567-e89b-42d3-a456-426614174000";
	test("accepts a well-formed record and rejects every malformed shape", () => {
		const good = { version: 1, id, target: "long_term", removedContent: ["x"] };
		expect(isRecoveryRecord(good)).toBe(true);
		expect(isRecoveryRecord({ ...good, target: "daily", date: "2026-01-02" })).toBe(true);
		for (const bad of [
			null,
			"text",
			{ ...good, version: 2 },
			{ ...good, id: "nope" },
			{ ...good, target: "elsewhere" },
			{ ...good, target: "daily" },
			{ ...good, target: "daily", date: "2026-13-40" },
			{ ...good, removedContent: [] },
			{ ...good, removedContent: [1] },
			{ ...good, removedContent: "x" },
		]) {
			expect(isRecoveryRecord(bad)).toBe(false);
		}
	});
});

describe("qmd result readers", () => {
	test("fall back across path and text field aliases", () => {
		expect(getQmdResultPath({ path: "a" })).toBe("a");
		expect(getQmdResultPath({ file: "b" })).toBe("b");
		expect(getQmdResultPath({})).toBeUndefined();
		expect(getQmdResultText({ content: "c" })).toBe("c");
		expect(getQmdResultText({ chunk: "k" })).toBe("k");
		expect(getQmdResultText({ snippet: "s" })).toBe("s");
		expect(getQmdResultText({})).toBe("");
	});
});

describe("parseQmdJson", () => {
	test("treats empty and no-result output as an empty list", () => {
		expect(parseQmdJson("  ")).toEqual([]);
		expect(parseQmdJson("No results found.")).toEqual([]);
		expect(parseQmdJson("No results found")).toEqual([]);
	});

	test("skips progress noise before the JSON payload", () => {
		expect(parseQmdJson('\u001b[?25lloading\n  {"results": [1]}\n')).toEqual({ results: [1] });
		expect(parseQmdJson("spinner\n[1, 2]")).toEqual([1, 2]);
	});

	test("rejects output with no JSON and invalid JSON", () => {
		expect(() => parseQmdJson("just words")).toThrow("Failed to parse qmd output: just words");
		expect(() => parseQmdJson("[oops")).toThrow(SyntaxError);
	});

	test("stripAnsi removes CSI and OSC sequences", () => {
		expect(stripAnsi("\u001b[31mred\u001b[0m \u001b]0;title\u0007ok")).toBe("red ok");
	});
});

describe("runQmdSearch", () => {
	test("picks the subcommand per mode and returns an array payload", async () => {
		const qmd = stubQmd(() => ({ stdout: '[{"path":"a.md"}]', stderr: "warn" }));
		expect(await runQmdSearch("keyword", "q", 3)).toEqual({ results: [{ path: "a.md" }], stderr: "warn" });
		await runQmdSearch("semantic", "q", 3);
		await runQmdSearch("deep", "q", 3, 99);
		expect(qmd.calls.map((c) => c[0])).toEqual(["search", "vsearch", "query"]);
		expect(qmd.calls[0]).toEqual(["search", "--json", "-c", "pi-memory", "-n", "3", "q"]);
	});

	test("unwraps results and hits envelopes and tolerates an empty envelope or missing stderr", async () => {
		stubQmd(() => ({ stdout: '{"results":[{"file":"r"}]}' }));
		expect((await runQmdSearch("keyword", "q", 1)).results).toEqual([{ file: "r" }]);
		stubQmd(() => ({ stdout: '{"hits":[{"file":"h"}]}' }));
		expect((await runQmdSearch("keyword", "q", 1)).results).toEqual([{ file: "h" }]);
		stubQmd(() => ({ stdout: "{}" }));
		expect((await runQmdSearch("keyword", "q", 1)).results).toEqual([]);
		_stubUndefinedStderr('{"hits":[]}');
		expect(await runQmdSearch("keyword", "q", 1)).toEqual({ results: [], stderr: "" });
	});

	test("rejects with the cleaned stderr, the error message, or a timeout hint", async () => {
		stubQmd(() => ({ error: new Error("exit 1"), stderr: "\u001b[31mbad collection\u001b[0m" }));
		await expect(runQmdSearch("keyword", "q", 1)).rejects.toThrow("bad collection");
		stubQmd(() => ({ error: new Error("spawn failed") }));
		await expect(runQmdSearch("keyword", "q", 1)).rejects.toThrow("spawn failed");
		const killed = Object.assign(new Error("killed"), { killed: true });
		stubQmd(() => ({ error: killed }));
		await expect(runQmdSearch("deep", "q", 1, 2_000)).rejects.toThrow("qmd timed out after 2s");
		_stubErrorWithoutStderr(new Error("no stderr"));
		await expect(runQmdSearch("keyword", "q", 1)).rejects.toThrow("no stderr");
	});

	test("rejects unparseable output", async () => {
		stubQmd(() => ({ stdout: "garbage" }));
		await expect(runQmdSearch("keyword", "q", 1)).rejects.toThrow("Failed to parse qmd output");
	});
});

function _stubUndefinedStderr(stdout: string): void {
	_setExecFileForTest(((_f: string, _a: string[], _o: unknown, cb: Loose) => cb(null, stdout, undefined)) as Loose);
}

function _stubErrorWithoutStderr(error: Error): void {
	_setExecFileForTest(((_f: string, _a: string[], _o: unknown, cb: Loose) => cb(error, "", undefined)) as Loose);
}

describe("probeEmbeddings", () => {
	test("is ready without a warning and missing with one", async () => {
		stubQmd(() => ({ stdout: "[]" }));
		expect(await probeEmbeddings()).toBe("ready");
		stubQmd(() => ({ stdout: "[]", stderr: "Some documents need embeddings" }));
		expect(await probeEmbeddings()).toBe("missing");
		_stubUndefinedStderr("[]");
		expect(await probeEmbeddings()).toBe("ready");
	});

	test("maps a failure to missing when it names embeddings, else unknown", async () => {
		stubQmd(() => ({ error: new Error("x"), stderr: "need embeddings first" }));
		expect(await probeEmbeddings()).toBe("missing");
		stubQmd(() => ({ error: new Error("boom") }));
		expect(await probeEmbeddings()).toBe("unknown");
	});

	test("gives up with unknown when qmd never answers", async () => {
		vi.stubEnv("PI_MEMORY_EMBED_PROBE_TIMEOUT_MS", "10");
		_setExecFileForTest((() => undefined) as Loose);
		expect(await probeEmbeddings()).toBe("unknown");
	});
});

describe("availability caches", () => {
	test("detectQmd records the result, caches positive and negative answers", async () => {
		const ok = stubQmd();
		expect(await detectQmd()).toBe(true);
		expect(await detectQmd()).toBe(true);
		expect(ok.calls).toHaveLength(1);
		expect(_getQmdAvailable()).toBe(true);

		_setQmdAvailable(false);
		vi.useFakeTimers();
		try {
			vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
			_setQmdAvailable(false);
			const bad = stubQmd(() => ({ error: new Error("missing") }));
			expect(await detectQmd()).toBe(false);
			vi.setSystemTime(new Date("2026-01-01T00:00:01Z"));
			expect(await detectQmd()).toBe(false);
			expect(bad.calls).toHaveLength(0);
			vi.setSystemTime(new Date("2026-01-01T00:00:10Z"));
			expect(await detectQmd()).toBe(false);
			expect(bad.calls).toHaveLength(1);
		} finally {
			vi.useRealTimers();
		}
	});

	test("checkCollection understands string, object and non-array listings", async () => {
		stubQmd(() => ({ stdout: JSON.stringify(["a", "pi-memory"]) }));
		expect(await checkCollection("pi-memory")).toBe(true);
		memory.teardown();
		memory = useMemoryDir();
		stubQmd(() => ({ stdout: JSON.stringify([null, 3, { id: 1 }, { name: "other" }]) }));
		expect(await checkCollection("pi-memory")).toBe(false);
		memory.teardown();
		memory = useMemoryDir();
		stubQmd(() => ({ stdout: JSON.stringify({ collections: ["pi-memory"] }) }));
		expect(await checkCollection("pi-memory")).toBe(true);
		memory.teardown();
		memory = useMemoryDir();
		stubQmd(() => ({ stdout: "pi-memory (not json)" }));
		expect(await checkCollection("pi-memory")).toBe(true);
		memory.teardown();
		memory = useMemoryDir();
		stubQmd(() => ({ error: new Error("down") }));
		expect(await checkCollection("pi-memory")).toBe(false);
	});

	test("checkCollection serves a cached answer within the TTL", async () => {
		const qmd = stubQmd(() => ({ stdout: "[]" }));
		expect(await checkCollection("pi-memory")).toBe(false);
		expect(await checkCollection("pi-memory")).toBe(false);
		expect(qmd.calls).toHaveLength(1);
	});

	test("setupQmdCollection fails when the collection cannot be added and ignores context errors", async () => {
		stubQmd(() => ({ error: new Error("add failed") }));
		expect(await setupQmdCollection()).toBe(false);
		const qmd = stubQmd((args) => (args[0] === "context" ? { error: new Error("exists") } : {}));
		expect(await setupQmdCollection()).toBe(true);
		expect(qmd.calls.map((c) => c.slice(0, 2).join(" "))).toEqual(["collection add", "context add", "context add"]);
	});
});

describe("getMemoryInventory", () => {
	test("reports an empty memory directory", () => {
		expect(getMemoryInventory()).toMatchObject({
			longTermChars: 0,
			scratchpadOpen: 0,
			scratchpadTotal: 0,
			dailyCount: 0,
			latestDaily: null,
		});
	});

	test("counts files, ignores non-markdown entries and names the latest daily log", () => {
		fs.mkdirSync(path.join(memory.dir, "daily"), { recursive: true });
		fs.writeFileSync(path.join(memory.dir, "MEMORY.md"), " abc ", "utf-8");
		fs.writeFileSync(path.join(memory.dir, "SCRATCHPAD.md"), "- [ ] a\n- [x] b\n", "utf-8");
		for (const name of ["2026-01-01.md", "2026-01-03.md", "notes.txt"]) {
			fs.writeFileSync(path.join(memory.dir, "daily", name), "x", "utf-8");
		}
		expect(getMemoryInventory()).toMatchObject({
			longTermChars: 3,
			scratchpadOpen: 1,
			scratchpadTotal: 2,
			dailyCount: 2,
			latestDaily: "2026-01-03",
		});
	});

	test.skipIf(process.getuid?.() === 0)("treats an unreadable daily directory as empty", () => {
		fs.mkdirSync(path.join(memory.dir, "daily"), { recursive: true });
		withDenied(path.join(memory.dir, "daily"), () => {
			expect(getMemoryInventory().dailyCount).toBe(0);
		});
	});
});

describe("qmd process wrapper", () => {
	let scratch: { dir: string; remove: () => void };
	const originalPath = process.env.PATH;
	const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;

	beforeEach(() => {
		scratch = makeOwnedTempDir("pi-memory-wrapper-");
		_resetQmdJsResolutionForTest();
	});
	afterEach(() => {
		process.env.PATH = originalPath;
		Object.defineProperty(process, "platform", originalPlatform);
		_resetQmdJsResolutionForTest();
		scratch.remove();
	});

	test("runs a non-qmd command untouched and a missing qmd with the quiet environment", async () => {
		const outcome = await new Promise<{ error: Error | null; stdout: string }>((resolve) => {
			execFileWithQmdOptions(process.execPath, ["-e", "process.stdout.write('hi')"], {}, ((
				error: Error | null,
				stdout: string,
			) => resolve({ error, stdout })) as Loose);
		});
		expect(outcome).toEqual({ error: null, stdout: "hi" });

		process.env.PATH = scratch.dir;
		const missing = await new Promise<Error | null>((resolve) => {
			execFileWithQmdOptions("qmd", ["collection", "list"], { timeout: 5_000 }, ((error: Error | null) =>
				resolve(error)) as Loose);
		});
		expect(missing).toBeInstanceOf(Error);
	});

	test("on Windows runs qmd's JS entry through node instead of the shim", async () => {
		const entry = path.join(scratch.dir, "node_modules", "@tobilu", "qmd", "dist", "cli", "qmd.js");
		fs.mkdirSync(path.dirname(entry), { recursive: true });
		fs.writeFileSync(entry, "process.stdout.write(JSON.stringify(process.argv.slice(2)))", "utf-8");
		process.env.PATH = [scratch.dir, originalPath].join(path.delimiter);
		Object.defineProperty(process, "platform", { value: "win32" });
		const outcome = await new Promise<{ error: Error | null; stdout: string }>((resolve) => {
			execFileWithQmdOptions("qmd", ["a", "b"], { env: process.env }, ((error: Error | null, stdout: string) =>
				resolve({ error, stdout })) as Loose);
		});
		expect(outcome.error).toBeNull();
		expect(JSON.parse(outcome.stdout)).toEqual(["a", "b"]);
	});

	test("defaults resolve from the process environment", () => {
		process.env.PATH = scratch.dir;
		expect(resolveQmdJsPath()).toBeNull();
		expect(buildQmdEnv().NO_COLOR).toBe("1");
		expect(buildQmdSpawn("qmd", ["x"])).toEqual({ file: "qmd", args: ["x"] });
	});

	test("resolveQmdJsPath scans past directories without the install and honors a Path key", () => {
		const entry = path.join(scratch.dir, "node_modules", "@tobilu", "qmd", "dist", "cli", "qmd.js");
		fs.mkdirSync(path.dirname(entry), { recursive: true });
		fs.writeFileSync(entry, "", "utf-8");
		expect(resolveQmdJsPath({ Path: [path.join(scratch.dir, "nowhere"), scratch.dir].join(path.delimiter) })).toBe(
			entry,
		);
		_resetQmdJsResolutionForTest();
		expect(resolveQmdJsPath({})).toBeNull();
		_resetQmdJsResolutionForTest();
		fs.mkdirSync(path.join(scratch.dir, "empty", "node_modules", "@tobilu", "qmd", "dist", "cli", "qmd.js"), {
			recursive: true,
		});
		expect(resolveQmdJsPath({ PATH: path.join(scratch.dir, "empty") })).toBeNull();
	});
});

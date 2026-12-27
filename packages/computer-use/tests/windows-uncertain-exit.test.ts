import { PassThrough } from "node:stream";
import { describe, expect, test } from "vitest";
import { watchUncertainExit } from "../src/platform/windows/exit-report.ts";

const PREFIX = "Mutating input outcome uncertain; terminating without acknowledgement or replay:";
const LINE = `${PREFIX} command=act code=app_blocked raised=input.rs:10 marked=input.rs:20`;

function feed(...chunks: string[]): string {
	const stderr = new PassThrough();
	const detail = watchUncertainExit(stderr);
	for (const chunk of chunks) stderr.write(chunk);
	return detail();
}

const EXPECTED =
	" The helper reported an uncertain input outcome: command 'act', code app_blocked, raised at input.rs:10, marked at input.rs:20.";

describe("uncertain helper exit report", () => {
	test("reads the line across chunks, after other diagnostics and with CRLF", () => {
		expect(feed("x".repeat(10_000), `\n${LINE.slice(0, 40)}`, `${LINE.slice(40)}\r\n`)).toBe(EXPECTED);
	});

	test.each([
		["no stderr", ""],
		["unrelated diagnostics", "[uia] WARN extraction skipped: private window title\n"],
		["an unterminated line", LINE],
		["free text in a field", `${PREFIX} command=act code=private title raised=input.rs:1 marked=input.rs:2\n`],
		["a path in a position", `${PREFIX} command=act code=a raised=C:\\u\\input.rs:1 marked=input.rs:2\n`],
		["trailing text", `${LINE} private\n`],
		["a quoted line", `error: ${LINE}\n`],
	])("appends nothing for %s", (_name, stderr) => {
		expect(feed(stderr)).toBe("");
	});
});

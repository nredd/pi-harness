import { describe, expect, it } from "vitest";
import { sanitizeTerminalText } from "../src/sanitize.ts";

describe("sanitizeTerminalText", () => {
	it("strips ANSI CSI, OSC, ESC sequences, control chars, and bidi marks", () => {
		expect(sanitizeTerminalText("\u001b[31mred\u001b[0m")).toBe("red");
		expect(sanitizeTerminalText("\u009b32mgreen")).toBe("green");
		expect(sanitizeTerminalText("before\u001b]8;;https://example.com\u0007link\u001b]8;;\u001b\\after")).toBe(
			"beforelinkafter",
		);
		expect(sanitizeTerminalText("a\u001bXb")).toBe("ab");
		expect(sanitizeTerminalText("line1\nline2\r\tline3\u2028line4\u2029line5")).toBe("line1 line2  line3 line4 line5");
		expect(sanitizeTerminalText("ok\u0000\u0007\u007f\u200e\u202e\u2066end")).toBe("okend");
	});
});

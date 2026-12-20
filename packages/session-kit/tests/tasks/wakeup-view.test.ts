import type { MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { keyHint, keyText } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it } from "vitest";
import type { WakeupNotice } from "../../src/contracts.ts";
import { register as registerTasks } from "../../src/tasks/index.ts";
import { WAKEUP_MESSAGE_TYPE } from "../../src/tasks/wakeup-outbox.ts";
import { renderWakeupMessage, sanitizeWakeupLine, wakeupHeading } from "../../src/tasks/wakeup-view.ts";

type WakeupMessage = Parameters<MessageRenderer>[0];

function fakeTheme(): Theme {
	return {
		fg: (role: string, text: string) => `[${role}]${text}[/${role}]`,
		bold: (text: string) => `[b]${text}[/b]`,
	} as unknown as Theme;
}

function plainTheme(): Theme {
	return { fg: (_role: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
}

function makeNotice(overrides: Partial<WakeupNotice> = {}): WakeupNotice {
	return {
		version: 1,
		sessionId: "s1",
		senderId: "cmd-5",
		kind: "command",
		timestamp: Date.UTC(2026, 0, 1, 12, 0, 0),
		content: "build succeeded\nall tests green",
		...overrides,
	};
}

function makeMessage(overrides: Partial<WakeupMessage> = {}): WakeupMessage {
	return {
		role: "custom",
		customType: WAKEUP_MESSAGE_TYPE,
		content: "[Message] sender=cmd-5 kind=command priority=normal timestamp=2026-01-01T12:00:00.000Z\nbuild succeeded",
		display: true,
		timestamp: 0,
		...overrides,
	};
}

const BASE_OPTIONS = { expanded: false, outputPad: 1, keyText, keyHint };

/** The 1-line collapsed summary, as a row wide enough for every source shows it. */
const summary = (...args: Parameters<typeof wakeupHeading>): string => wakeupHeading(...args).full;

describe("wakeup-view", () => {
	it("registers the session-kit:wakeup message renderer on tasks module registration", () => {
		const rec = createRecordingPi();
		registerTasks(rec.pi);
		expect(rec.messageRenderers.get(WAKEUP_MESSAGE_TYPE)).toBe(renderWakeupMessage);
	});

	it("sanitizes ANSI escapes, bidi overrides, and control characters", () => {
		expect(sanitizeWakeupLine("ok\u001b[31mred\u001b[0m\u202e\n\x07\x7fnext")).toBe("okred   next");
	});

	it("renders a 1-line collapsed summary for single and batched wakeups", () => {
		const theme = fakeTheme();
		const single = makeNotice({ senderId: "sched-2", kind: "schedule", priority: "high" });
		const singleComp = renderWakeupMessage(
			makeMessage({
				details: { count: 1, priority: "high", senders: ["sched-2"], notices: [single] },
			}),
			BASE_OPTIONS,
			theme,
		);
		singleComp.invalidate();
		expect(singleComp.render(120)).toEqual([
			"[warning]⚡[/warning] [b]Wakeup[/b] [dim]·[/dim] sched-2 [dim](schedule)[/dim]",
		]);

		const second = makeNotice({ senderId: "cmd-5", kind: "command" });
		const batchComp = renderWakeupMessage(
			makeMessage({
				details: { count: 2, priority: "normal", senders: ["sched-2", "cmd-5"], notices: [single, second] },
			}),
			BASE_OPTIONS,
			theme,
		);
		// Notice priority="high" on an individual notice promotes the icon even when details.priority is normal.
		expect(batchComp.render(160)).toEqual([
			"[warning]⚡[/warning] [b]2 wakeups[/b] [dim]·[/dim] sched-2 [dim](schedule)[/dim][dim], [/dim]cmd-5 [dim](command)[/dim]",
		]);

		// Normal priority uses accent icon; blank sender/kind fall back cleanly.
		expect(summary([{ senderId: "   ", kind: "" as WakeupNotice["kind"] }], "normal", theme)).toBe(
			"[accent]⚡[/accent] [b]Wakeup[/b] [dim]·[/dim] unknown",
		);
		expect(summary([], "normal", theme)).toBe("[accent]⚡[/accent] [b]Wakeup[/b]");
		expect(
			summary(
				[
					{ senderId: "a", kind: "command" },
					{ senderId: "  ", kind: "" as WakeupNotice["kind"] },
				],
				"normal",
				theme,
			),
		).toBe("[accent]⚡[/accent] [b]2 wakeups[/b] [dim]·[/dim] a [dim](command)[/dim][dim], [/dim]unknown");
	});

	it("folds repeated sender labels without dropping any notices or urgency", () => {
		const notices = ["first", "second", "third", "exit"].map((content) =>
			makeNotice({ content, priority: content === "third" ? "high" : "normal" }),
		);
		const message = makeMessage({ details: { notices } });
		const collapsed = renderWakeupMessage(message, BASE_OPTIONS, plainTheme());
		expect(collapsed.render(54)).toEqual(["⚡ 4 wakeups · cmd-5 (command)"]);
		expect(collapsed.render(28)).toEqual(["⚡ 4 wakeups · cmd-5"]);
		expect(collapsed.render(16)).toEqual(["⚡ 4 wakeups"]);
		expect(collapsed.render(8).map(stripTerminalSequences)).toEqual(["⚡ 4 wa…"]);
		collapsed.invalidate();
		expect(collapsed.render(54)).toEqual(["⚡ 4 wakeups · cmd-5 (command)"]);
		const expanded = renderWakeupMessage(message, { ...BASE_OPTIONS, expanded: true }, fakeTheme()).render(160);
		expect(expanded[0]).toBe("[warning]⚡[/warning] [b]4 wakeups[/b] [dim]·[/dim] cmd-5 [dim](command)[/dim]");
		expect(expanded.filter((line) => line.includes("[Message]"))).toHaveLength(4);
		expect(expanded.filter((_, index) => index > 0 && index % 2 === 0)).toEqual([
			"  first",
			"  second",
			"  third",
			"  exit",
		]);
	});

	it("keeps sender and kind pairs distinct in first-seen order", () => {
		const a = makeNotice({ senderId: "item" });
		const b = makeNotice({ senderId: "item", kind: "schedule" });
		const c = makeNotice({ senderId: "next" });
		expect(summary([a, b, c, a], "normal", fakeTheme())).toBe(
			"[accent]⚡[/accent] [b]4 wakeups[/b] [dim]·[/dim] item [dim](command)[/dim] [dim]×2[/dim][dim], [/dim]item [dim](schedule)[/dim][dim], [/dim]next [dim](command)[/dim]",
		);
	});

	it("folds senders and kinds that read the same once styling and padding are removed", () => {
		const plain = makeNotice({ senderId: "next" });
		const styled = makeNotice({ senderId: "\x1b[33mnext\x1b[0m ", kind: " command\x1b[0m" as WakeupNotice["kind"] });
		const other = makeNotice({ senderId: "other" });
		const blank = makeNotice({ senderId: " " });
		const unknown = makeNotice({ senderId: "unknown" });
		const theme = plainTheme();
		expect(summary([styled, plain, styled, plain], "normal", theme)).toBe("⚡ 4 wakeups · next (command)");
		expect(summary([other, styled, other, plain, blank, unknown], "normal", theme)).toBe(
			"⚡ 6 wakeups · other (command) ×2, next (command) ×2, unknown (command) ×2",
		);
	});

	it("keeps a sender prefix and the count of other sources in a narrow summary", () => {
		const long = makeNotice({ senderId: "nightly-dependency-audit", kind: "schedule" });
		const theme = plainTheme();
		const render = (notices: WakeupNotice[], width: number) =>
			renderWakeupMessage(makeMessage({ details: { notices } }), BASE_OPTIONS, theme)
				.render(width)
				.map(stripTerminalSequences);
		expect(render([long], 47)).toEqual(["⚡ Wakeup · nightly-dependency-audit (schedule)"]);
		expect(render([long], 46)).toEqual(["⚡ Wakeup · nightly-dependency-audit"]);
		expect(render([long], 36)).toEqual(["⚡ Wakeup · nightly-dependency-audit"]);
		expect(render([long], 35)).toEqual(["⚡ Wakeup · nightly-dependency-aud…"]);
		expect(render([long], 18)).toEqual(["⚡ Wakeup · night…"]);
		expect(render([long], 17)).toEqual(["⚡ Wakeup"]);

		const mixed = [long, makeNotice(), long, makeNotice({ senderId: "cmd-6" })];
		expect(render(mixed, 42)).toEqual(["⚡ 4 wakeups · nightly-dependency-audit +2"]);
		expect(render(mixed, 24)).toEqual(["⚡ 4 wakeups · night… +2"]);
		expect(render(mixed, 23)).toEqual(["⚡ 4 wakeups"]);

		// A short sender is shown whole or not at all.
		const short = [makeNotice({ senderId: "a" }), makeNotice({ senderId: "b" })];
		expect(render(short, 19)).toEqual(["⚡ 2 wakeups · a +1"]);
		expect(render(short, 18)).toEqual(["⚡ 2 wakeups"]);
		for (let width = 1; width <= 60; width++) {
			expect(visibleWidth(render(mixed, width)[0] ?? "")).toBeLessThanOrEqual(width);
		}
	});

	it("expands to show structured [Message] headers and full output lines", () => {
		const theme = fakeTheme();
		const n1 = makeNotice({ senderId: "sched-2", kind: "schedule", priority: "high", content: "check PR" });
		const n2 = makeNotice({ senderId: "cmd-5", kind: "command", content: "line 1\nline 2" });
		const comp = renderWakeupMessage(
			makeMessage({
				details: { count: 2, priority: "high", senders: ["sched-2", "cmd-5"], notices: [n1, n2] },
			}),
			{ ...BASE_OPTIONS, expanded: true },
			theme,
		);
		const lines = comp.render(200);
		expect(lines).toEqual([
			"[warning]⚡[/warning] [b]2 wakeups[/b] [dim]·[/dim] sched-2 [dim](schedule)[/dim][dim], [/dim]cmd-5 [dim](command)[/dim]",
			"  [dim][Message] sender=sched-2 kind=schedule priority=high timestamp=2026-01-01T12:00:00.000Z[/dim]",
			"  check PR",
			"  [dim][Message] sender=cmd-5 kind=command priority=normal timestamp=2026-01-01T12:00:00.000Z[/dim]",
			"  line 1",
			"  line 2",
		]);
	});

	it("keeps wrapped metadata and output under the wakeup heading across resizes", () => {
		const content = 'Background command "Check notifications" (cmd-1) exited with code 0.\n\nREADY';
		const notice = makeNotice({ content, priority: "high" });
		const view = renderWakeupMessage(
			makeMessage({ details: { notices: [notice] } }),
			{ ...BASE_OPTIONS, expanded: true },
			plainTheme(),
		);
		const wide = view.render(160);
		expect(wide.slice(1)).toEqual([
			"  [Message] sender=cmd-5 kind=command priority=high timestamp=2026-01-01T12:00:00.000Z",
			'  Background command "Check notifications" (cmd-1) exited with code 0.',
			"  ",
			"  READY",
		]);
		const body = view.render(54).slice(1);
		expect(body).toEqual([
			"  [Message] sender=cmd-5 kind=command priority=high",
			"  timestamp=2026-01-01T12:00:00.000Z",
			'  Background command "Check notifications" (cmd-1)',
			"  exited with code 0.",
			"  ",
			"  READY",
		]);
		expect(view.render(160)).toEqual(wide);
	});

	it("reserves room for fallback text and wide glyphs in the smallest views", () => {
		const view = renderWakeupMessage(
			makeMessage({ content: "one two three\n例", details: undefined }),
			{ ...BASE_OPTIONS, expanded: true },
			fakeTheme(),
		);
		expect(view.render(9).slice(1)).toEqual(["  one two", "  three", "  例"]);
		expect(view.render(3).at(-1)).toBe(" 例");
		expect(view.render(2).at(-1)).toBe("例");
		expect(view.render(1).map(stripTerminalSequences).at(-1)).toBe("…");
		for (let width = 1; width <= 54; width++) {
			expect(view.render(width).every((line) => visibleWidth(line) <= width)).toBe(true);
		}
	});

	it("falls back cleanly when details are missing, invalid, or content uses text blocks", () => {
		const theme = fakeTheme();
		const collapsed = renderWakeupMessage(
			makeMessage({
				details: {
					notices: [
						null,
						{ senderId: 123 },
						{ senderId: "bad-ts", kind: "command", content: "x", timestamp: Number.NaN },
						{ senderId: "inf-ts", kind: "command", content: "x", timestamp: Number.POSITIVE_INFINITY },
					],
				},
				content: "raw line 1\nraw line 2",
			}),
			BASE_OPTIONS,
			theme,
		);
		expect(collapsed.render(80)).toEqual(["[accent]⚡[/accent] [b]Wakeup[/b]"]);

		// Missing sessionId and non-"high" priority normalize safely without throwing.
		const normalized = renderWakeupMessage(
			makeMessage({
				details: {
					notices: [
						{
							senderId: "cmd-9",
							kind: "command",
							priority: "bogus",
							timestamp: Date.UTC(2026, 0, 1, 12, 0, 0),
							content: "ok",
						},
					],
				},
			}),
			{ ...BASE_OPTIONS, expanded: true },
			theme,
		);
		expect(normalized.render(160)).toEqual([
			"[accent]⚡[/accent] [b]Wakeup[/b] [dim]·[/dim] cmd-9 [dim](command)[/dim]",
			"  [dim][Message] sender=cmd-9 kind=command priority=normal timestamp=2026-01-01T12:00:00.000Z[/dim]",
			"  ok",
		]);

		const expandedString = renderWakeupMessage(
			makeMessage({ details: undefined, content: "raw line 1\nraw line 2" }),
			{ ...BASE_OPTIONS, expanded: true },
			theme,
		);
		expect(expandedString.render(80)).toEqual(["[accent]⚡[/accent] [b]Wakeup[/b]", "  raw line 1", "  raw line 2"]);

		const expandedBlocks = renderWakeupMessage(
			makeMessage({
				details: null,
				content: [{ type: "text", text: "block text" }, { type: "image", data: "abc", mimeType: "image/png" } as never],
			}),
			{ ...BASE_OPTIONS, expanded: true },
			theme,
		);
		expect(expandedBlocks.render(80)).toEqual(["[accent]⚡[/accent] [b]Wakeup[/b]", "  block text"]);

		const expandedEmpty = renderWakeupMessage(
			makeMessage({ details: undefined, content: "" }),
			{ ...BASE_OPTIONS, expanded: true },
			theme,
		);
		expect(expandedEmpty.render(80)).toEqual(["[accent]⚡[/accent] [b]Wakeup[/b]"]);
	});
});

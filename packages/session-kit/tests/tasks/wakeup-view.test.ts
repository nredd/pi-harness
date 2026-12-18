import type { MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { keyHint, keyText } from "@earendil-works/pi-coding-agent";
import { createRecordingPi } from "@nredd/pi-test-lib/pi";
import { describe, expect, it } from "vitest";
import type { WakeupNotice } from "../../src/contracts.ts";
import { register as registerTasks } from "../../src/tasks/index.ts";
import { WAKEUP_MESSAGE_TYPE } from "../../src/tasks/wakeup-outbox.ts";
import { formatWakeupSummary, renderWakeupMessage, sanitizeWakeupLine } from "../../src/tasks/wakeup-view.ts";

type WakeupMessage = Parameters<MessageRenderer>[0];

function fakeTheme(): Theme {
	return {
		fg: (role: string, text: string) => `[${role}]${text}[/${role}]`,
		bold: (text: string) => `[b]${text}[/b]`,
	} as unknown as Theme;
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
		expect(formatWakeupSummary([{ senderId: "   ", kind: "" as WakeupNotice["kind"] }], "normal", theme)).toBe(
			"[accent]⚡[/accent] [b]Wakeup[/b] [dim]·[/dim] unknown",
		);
		expect(formatWakeupSummary([], "normal", theme)).toBe("[accent]⚡[/accent] [b]Wakeup[/b]");
		expect(
			formatWakeupSummary(
				[
					{ senderId: "a", kind: "command" },
					{ senderId: "  ", kind: "" as WakeupNotice["kind"] },
				],
				"normal",
				theme,
			),
		).toBe("[accent]⚡[/accent] [b]2 wakeups[/b] [dim]·[/dim] a [dim](command)[/dim][dim], [/dim]unknown");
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

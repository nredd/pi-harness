/**
 * Compact 1-line collapsible message renderer for `session-kit:wakeup` notices.
 *
 * Pi core draws the `▸`/`▾` disclosure gutter and collapses custom messages with a registered
 * renderer to their first line. Collapsed shows a single summary line matching
 * `subagent-notification` ergonomics (`⚡ Wakeup · sched-2 (schedule)` or
 * `⚡ 2 wakeups · sched-2 (schedule), cmd-5 (command)`); expanded shows the structured
 * `[Message]` headers and full notice output. A sender and kind that repeat in a batch are
 * listed once. A summary too wide for the row shortens to `⚡ 5 wakeups · cmd-5 +1`.
 */

import type { MessageRenderer, MessageRenderOptions, Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { WakeupNotice } from "../contracts.ts";

type WakeupMessage = Parameters<MessageRenderer>[0];
type TextBlock = Extract<Exclude<WakeupMessage["content"], string>[number], { type: "text" }>;

const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

/** Structured `details` payload attached to `session-kit:wakeup` custom messages. */
export interface WakeupMessageDetails {
	count: number;
	priority: "high" | "normal";
	senders: string[];
	notices: WakeupNotice[];
}

/** Strip ANSI escape sequences, bidi overrides, and control characters from a display line. */
export function sanitizeWakeupLine(value: string): string {
	let text = "";
	for (const character of stripTerminalSequences(value).replace(BIDI_CONTROLS, "")) {
		const codePoint = character.charCodeAt(0);
		const isControl = codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f);
		text += isControl ? " " : character;
	}
	return text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractNotices(details: unknown): WakeupNotice[] {
	if (!isRecord(details) || !Array.isArray(details.notices)) return [];
	const notices: WakeupNotice[] = [];
	for (const item of details.notices) {
		if (
			isRecord(item) &&
			typeof item.senderId === "string" &&
			typeof item.kind === "string" &&
			typeof item.content === "string" &&
			typeof item.timestamp === "number" &&
			Number.isFinite(item.timestamp)
		) {
			notices.push({
				version: 1,
				sessionId: typeof item.sessionId === "string" ? item.sessionId : "",
				senderId: item.senderId,
				kind: item.kind as WakeupNotice["kind"],
				priority: item.priority === "high" ? "high" : "normal",
				timestamp: item.timestamp,
				content: item.content,
			});
		}
	}
	return notices;
}

function extractFallbackText(content: WakeupMessage["content"]): string {
	if (typeof content === "string") return content;
	return content
		.filter((block): block is TextBlock => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

/** Narrowest sender prefix worth showing beside the total. */
const SENDER_MIN_WIDTH = 6;

interface WakeupHeading {
	/** Icon and total. */
	title: string;
	/** The title and the separator that precedes the sources. */
	lead: string;
	/** Every source, the form used when it fits. */
	full: string;
	/** First sender without its kind, for a narrow row. Empty without notices. */
	sender: string;
	/** Count of the other sources, for a narrow row. */
	more: string;
}

function wakeupHeading(
	notices: readonly Pick<WakeupNotice, "senderId" | "kind">[],
	priority: "high" | "normal",
	theme: Theme,
): WakeupHeading {
	const icon = priority === "high" ? theme.fg("warning", "⚡") : theme.fg("accent", "⚡");
	const title = `${icon} ${theme.bold(notices.length > 1 ? `${notices.length} wakeups` : "Wakeup")}`;
	// Pattern matches and the exit of one command can arrive in a single batch.
	// Fold on the displayed text so two ids that read the same share a label.
	const sources = new Map<string, { sender: string; kind: string; count: number }>();
	for (const notice of notices) {
		const sender = sanitizeWakeupLine(notice.senderId).trim() || "unknown";
		const kind = sanitizeWakeupLine(notice.kind).trim();
		const key = JSON.stringify([sender, kind]);
		const source = sources.get(key);
		if (source) source.count++;
		else sources.set(key, { sender, kind, count: 1 });
	}
	const [first] = sources.values();
	const lead = `${title} ${theme.fg("dim", "·")} `;
	if (!first) return { title, lead, full: title, sender: "", more: "" };
	const items = Array.from(sources.values(), ({ sender, kind, count }) => {
		const label = kind ? `${sender} ${theme.fg("dim", `(${kind})`)}` : sender;
		// The total already counts a lone source.
		return sources.size > 1 && count > 1 ? `${label} ${theme.fg("dim", `×${count}`)}` : label;
	});
	return {
		title,
		lead,
		full: lead + items.join(theme.fg("dim", ", ")),
		sender: first.sender,
		more: sources.size > 1 ? ` +${sources.size - 1}` : "",
	};
}

/** Format the 1-line collapsed wakeup summary header. */
export function formatWakeupSummary(
	notices: readonly Pick<WakeupNotice, "senderId" | "kind">[],
	priority: "high" | "normal",
	theme: Theme,
): string {
	return wakeupHeading(notices, priority, theme).full;
}

class WakeupView implements Component {
	private readonly heading: WakeupHeading;
	private readonly rest: readonly string[];

	constructor(heading: WakeupHeading, rest: readonly string[]) {
		this.heading = heading;
		this.rest = rest;
	}

	render(width: number): string[] {
		const w = Math.max(1, width);
		// Wrap inside the indent so continuation rows stay under the notice body.
		// Reserve two cells for a wide glyph before indenting.
		const indent = " ".repeat(Math.min(2, Math.max(0, w - 2)));
		const rows = [this.fitHeading(w)];
		for (const line of this.rest) {
			for (const part of wrapTextWithAnsi(line, w - indent.length)) {
				rows.push(indent + (w === 1 ? truncateToWidth(part, w, "…") : part));
			}
		}
		return rows;
	}

	/** Cutting the full list would split a kind and lose the count of other sources. */
	private fitHeading(width: number): string {
		const { title, lead, full, sender, more } = this.heading;
		if (visibleWidth(full) <= width) return full;
		const room = width - visibleWidth(lead) - visibleWidth(more);
		if (sender && room >= Math.min(visibleWidth(sender), SENDER_MIN_WIDTH)) {
			return lead + truncateToWidth(sender, room, "…") + more;
		}
		return truncateToWidth(title, width, "…");
	}

	invalidate(): void {
		/* static */
	}
}

/**
 * Message renderer for `session-kit:wakeup`.
 * Collapsed: 1-line summary of wakeup senders and kinds.
 * Expanded: structured `[Message]` headers and full notice bodies.
 */
export function renderWakeupMessage(message: WakeupMessage, options: MessageRenderOptions, theme: Theme): Component {
	const notices = extractNotices(message.details);
	const priority: "high" | "normal" =
		(isRecord(message.details) && message.details.priority === "high") || notices.some((n) => n.priority === "high")
			? "high"
			: "normal";
	const heading = wakeupHeading(notices, priority, theme);
	const rest: string[] = [];
	if (options.expanded) {
		if (notices.length > 0) {
			for (const notice of notices) {
				const noticePriority = notice.priority === "high" ? "high" : "normal";
				const iso = new Date(notice.timestamp).toISOString();
				const header = `[Message] sender=${sanitizeWakeupLine(notice.senderId)} kind=${sanitizeWakeupLine(notice.kind)} priority=${noticePriority} timestamp=${iso}`;
				rest.push(theme.fg("dim", header));
				for (const line of notice.content.split("\n")) {
					rest.push(sanitizeWakeupLine(line));
				}
			}
		} else {
			const fallback = extractFallbackText(message.content);
			if (fallback) {
				for (const line of fallback.split("\n")) {
					rest.push(sanitizeWakeupLine(line));
				}
			}
		}
	}
	return new WakeupView(heading, rest);
}

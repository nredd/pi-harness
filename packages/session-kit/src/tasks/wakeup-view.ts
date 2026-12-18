/**
 * Compact 1-line collapsible message renderer for `session-kit:wakeup` notices.
 *
 * Pi core draws the `▸`/`▾` disclosure gutter and collapses custom messages with a registered
 * renderer to their first line. Collapsed shows a single summary line matching
 * `subagent-notification` ergonomics (`⚡ Wakeup · sched-2 (schedule)` or
 * `⚡ 2 wakeups · sched-2 (schedule), cmd-5 (command)`); expanded shows the structured
 * `[Message]` headers and full notice output.
 */

import type { MessageRenderer, MessageRenderOptions, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, stripTerminalSequences, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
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

function formatSenderLabel(notice: Pick<WakeupNotice, "senderId" | "kind">, theme: Theme): string {
	const sender = sanitizeWakeupLine(notice.senderId).trim() || "unknown";
	const kind = sanitizeWakeupLine(notice.kind).trim();
	return kind ? `${sender} ${theme.fg("dim", `(${kind})`)}` : sender;
}

/** Format the 1-line collapsed wakeup summary header. */
export function formatWakeupSummary(
	notices: readonly Pick<WakeupNotice, "senderId" | "kind">[],
	priority: "high" | "normal",
	theme: Theme,
): string {
	const icon = priority === "high" ? theme.fg("warning", "⚡") : theme.fg("accent", "⚡");
	const dot = ` ${theme.fg("dim", "·")} `;
	const [firstNotice] = notices;
	if (!firstNotice) return `${icon} ${theme.bold("Wakeup")}`;
	if (notices.length === 1) {
		return `${icon} ${theme.bold("Wakeup")}${dot}${formatSenderLabel(firstNotice, theme)}`;
	}
	const items = notices.map((notice) => formatSenderLabel(notice, theme)).join(theme.fg("dim", ", "));
	return `${icon} ${theme.bold(`${notices.length} wakeups`)}${dot}${items}`;
}

class WakeupView implements Component {
	private readonly first: string;
	private readonly rest: readonly string[];

	constructor(first: string, rest: readonly string[]) {
		this.first = first;
		this.rest = rest;
	}

	render(width: number): string[] {
		const w = Math.max(1, width);
		return [truncateToWidth(this.first, w), ...this.rest.flatMap((line) => wrapTextWithAnsi(line, w))];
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
	const first = formatWakeupSummary(notices, priority, theme);
	const rest: string[] = [];
	if (options.expanded) {
		if (notices.length > 0) {
			for (const notice of notices) {
				const noticePriority = notice.priority === "high" ? "high" : "normal";
				const iso = new Date(notice.timestamp).toISOString();
				const header = `[Message] sender=${sanitizeWakeupLine(notice.senderId)} kind=${sanitizeWakeupLine(notice.kind)} priority=${noticePriority} timestamp=${iso}`;
				rest.push(`  ${theme.fg("dim", header)}`);
				for (const line of notice.content.split("\n")) {
					rest.push(`  ${sanitizeWakeupLine(line)}`);
				}
			}
		} else {
			const fallback = extractFallbackText(message.content);
			if (fallback) {
				for (const line of fallback.split("\n")) {
					rest.push(`  ${sanitizeWakeupLine(line)}`);
				}
			}
		}
	}
	return new WakeupView(first, rest);
}

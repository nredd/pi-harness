import type { MarkdownTransformContext } from "@earendil-works/pi-coding-agent";
import { type CompactConfig, getConfig } from "./config.ts";
import { currentRuntime } from "./runtime.ts";
import { recordOf, sanitizeLabel } from "./util.ts";

/** Subset of Pi's extension UI context used for thinking label and live working status. */
export interface ThinkingUi {
	/** Override or reset Pi's hidden-thinking placeholder label. */
	setHiddenThinkingLabel?: (label?: string) => void;
	/** Update or clear Pi's working status message in the editor border. */
	setWorkingMessage?: (message?: string) => void;
}

/** Context supplied to thinking lifecycle event handlers. */
export interface ThinkingEventContext {
	/** False in headless/child sessions where TUI updates must be skipped. */
	hasUI?: boolean;
	/** Optional UI surface for working message updates. */
	ui?: ThinkingUi;
}

/** Minimal event host required to wire live thinking status updates. */
export interface ThinkingHost {
	/** Subscribe to a lifecycle event on the Pi extension host. */
	on(
		event: "message_update" | "message_end" | "agent_end" | "session_shutdown",
		handler: (payload: unknown, ctx: ThinkingEventContext) => void,
	): void;
}

const REDACTED_MARKER = "[Reasoning redacted]";
const FENCE_OPEN = /^\s*(`{3,}|~{3,})/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/;
const BARE_HEADING = /^\*\*([^*\n]+?)\*\*$/;
const LEADING_HEADING = /^\*\*([^*\n]+?)\*\*\n([\s\S]+)$/;
const INLINE_HEADING = /^\*\*([^*\n]+?)\*\*/;
const FIRST_SENTENCE = /^(.+?[.!?])(?:\s|$)/;

function stripInlineMarkdown(text: string): string {
	return sanitizeLabel(
		text
			.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/, "")
			.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
			.replace(/[*`~]/g, "")
			.replace(/(^|[^\w])_+([^\n]+?)_+(?=$|[^\w])/g, "$1$2"),
	);
}

function truncateText(text: string, maxChars: number): string {
	const chars = Array.from(text);
	if (chars.length <= maxChars) return text;
	return `${chars
		.slice(0, Math.max(1, maxChars - 1))
		.join("")
		.trimEnd()}…`;
}

function firstClause(text: string, maxChars: number): string {
	const newline = text.indexOf("\n");
	const firstLine = newline === -1 ? text : text.slice(0, newline);
	const cleaned = stripInlineMarkdown(firstLine);
	if (!cleaned || cleaned === REDACTED_MARKER) return "";
	const match = FIRST_SENTENCE.exec(cleaned);
	const sentence = match ? (match[1] as string) : cleaned;
	return truncateText(sentence, maxChars);
}

/**
 * Synchronize Pi's hidden-thinking placeholder label with the active configuration.
 * Passing an empty string activates Pi 1.10's zero-row, zero-spacer fast path when
 * `hideThinkingBlock` is enabled.
 */
export function syncThinkingUi(ui: ThinkingUi, config: CompactConfig = getConfig()): void {
	ui.setHiddenThinkingLabel?.(suppressesThinkingLabel(config) ? "" : undefined);
}

/** Whether this extension blanks the label, so a hidden thinking block draws no row. */
export function suppressesThinkingLabel(config: CompactConfig = getConfig()): boolean {
	return config.thinking.mode === "compact" && config.verbosity !== "high";
}

/**
 * Extract a concise single-line headline from the latest non-empty reasoning section.
 * Prefers `**Title**` headers emitted by OpenAI/Gemini summaries and falls back to the
 * first non-empty line or sentence with inline Markdown stripped.
 */
export function extractThinkingHeadline(thinking: string, maxChars = 72): string | undefined {
	const normalized = thinking.replace(/\r\n?/g, "\n");
	const sections = normalized.split(/\n{2,}/);
	const limit = Math.max(1, maxChars);
	for (let i = sections.length - 1; i >= 0; i--) {
		const raw = sections[i];
		const section = raw ? raw.trim() : "";
		if (!section || section === REDACTED_MARKER) continue;
		const headingMatch = INLINE_HEADING.exec(section);
		if (headingMatch) {
			const clean = stripInlineMarkdown(headingMatch[1] as string);
			if (clean && clean !== REDACTED_MARKER) return truncateText(clean, limit);
			continue;
		}
		const clause = firstClause(section, limit);
		if (clause) return clause;
	}
	return undefined;
}

function resetWorkingHeadline(ui: ThinkingUi | undefined): void {
	const runtime = currentRuntime();
	if (runtime.lastWorkingHeadline === undefined) return;
	runtime.lastWorkingHeadline = undefined;
	ui?.setWorkingMessage?.(undefined);
}

function hasVisibleAssistantOutput(content: readonly unknown[]): boolean {
	return content.some((part) => {
		const block = recordOf(part);
		return (
			block?.type === "toolCall" ||
			(block?.type === "text" && typeof block.text === "string" && block.text.trim().length > 0)
		);
	});
}

function thinkingTextOf(content: readonly unknown[]): string {
	return content
		.map((part) => {
			const block = recordOf(part);
			return block?.type === "thinking" && typeof block.thinking === "string" ? block.thinking : "";
		})
		.filter((part) => part.trim().length > 0)
		.join("\n\n");
}

/** Subscribe to streaming assistant events to surface live reasoning headlines in the working indicator. */
export function registerThinkingEvents(host: ThinkingHost): void {
	host.on("message_update", (payload, ctx) => {
		if (ctx.hasUI === false) return;
		const eventRecord = recordOf(payload);
		const assistantEvent = recordOf(eventRecord?.assistantMessageEvent);
		const eventType = typeof assistantEvent?.type === "string" ? assistantEvent.type : undefined;
		if (eventType === "text_start" || eventType === "text_delta" || eventType === "toolcall_start") {
			resetWorkingHeadline(ctx.ui);
			return;
		}
		if (eventType !== "thinking_start" && eventType !== "thinking_delta") return;

		const config = getConfig();
		if (!config.thinking.liveStatus || config.verbosity === "high") {
			resetWorkingHeadline(ctx.ui);
			return;
		}

		const message = recordOf(eventRecord?.message) ?? recordOf(assistantEvent?.partial);
		const content = Array.isArray(message?.content) ? message.content : undefined;
		if (!content) return;
		if (hasVisibleAssistantOutput(content)) {
			resetWorkingHeadline(ctx.ui);
			return;
		}

		const headline = extractThinkingHeadline(thinkingTextOf(content));
		if (!headline) return;
		const runtime = currentRuntime();
		if (headline === runtime.lastWorkingHeadline) return;
		runtime.lastWorkingHeadline = headline;
		ctx.ui?.setWorkingMessage?.(headline);
	});

	for (const event of ["message_end", "agent_end", "session_shutdown"] as const) {
		host.on(event, (_payload, ctx) => {
			if (ctx.hasUI === false) return;
			resetWorkingHeadline(ctx.ui);
		});
	}
}

type ThinkingPart = { heading: string; body?: string } | { heading?: undefined; body: string };

function splitMarkdownSections(normalized: string): string[] {
	const sections: string[] = [];
	let current: string[] = [];
	let fence: { char: string; length: number } | undefined;

	for (const line of normalized.split("\n")) {
		if (fence === undefined) {
			const openMatch = FENCE_OPEN.exec(line);
			if (openMatch) {
				const run = openMatch[1] as string;
				fence = { char: run[0] as string, length: run.length };
				current.push(line);
				continue;
			}
			if (line.trim() === "") {
				if (current.length > 0) {
					sections.push(current.join("\n"));
					current = [];
				}
				continue;
			}
		} else {
			const closeMatch = FENCE_CLOSE.exec(line);
			if (closeMatch) {
				const run = closeMatch[1] as string;
				if (run[0] === fence.char && run.length >= fence.length) fence = undefined;
			}
		}
		current.push(line);
	}
	sections.push(current.join("\n"));
	return sections;
}

function splitThinkingParts(sections: readonly string[]): ThinkingPart[] {
	const parts: ThinkingPart[] = [];
	for (let i = 0; i < sections.length; i++) {
		const section = sections[i] as string;
		const bare = BARE_HEADING.exec(section.trim());
		if (bare) {
			const heading = (bare[1] as string).trim();
			const next = sections[i + 1];
			if (next !== undefined && !BARE_HEADING.test(next.trim()) && !LEADING_HEADING.test(next)) {
				parts.push({ heading, body: next });
				i++;
			} else {
				parts.push({ heading });
			}
			continue;
		}
		const leading = LEADING_HEADING.exec(section);
		if (leading) {
			parts.push({ heading: (leading[1] as string).trim(), body: leading[2] as string });
			continue;
		}
		parts.push({ body: section });
	}
	return parts;
}

/**
 * Compact expanded `assistant-thinking` Markdown for display without mutating session data.
 * In `native` mode or `high` verbosity, returns `text` unchanged.
 */
export function compactThinkingMarkdown(
	text: string,
	_context: MarkdownTransformContext,
	config: CompactConfig = getConfig(),
): string {
	if (config.thinking.mode === "native" || config.verbosity === "high") return text;
	const normalized = text.replace(/\r\n?/g, "\n").trim();
	if (!normalized) return text;
	const sections = splitMarkdownSections(normalized);
	const parts = splitThinkingParts(sections);

	if (config.verbosity === "low") {
		const rendered = parts
			.map((part) => {
				const heading = part.heading ? `**${part.heading}**` : "";
				const clause = part.body ? firstClause(part.body, 80) : "";
				if (heading && clause) return `${heading} — ${clause}`;
				return heading || clause;
			})
			.filter(Boolean);
		return rendered.length > 0 ? rendered.join(" · ") : text;
	}

	if (sections.every((section) => BARE_HEADING.test(section.trim()))) {
		return sections.map((section) => section.trim()).join(" · ");
	}

	return parts
		.map((part) => {
			if (part.heading) return part.body ? `**${part.heading}**\n${part.body}` : `**${part.heading}**`;
			return part.body;
		})
		.join("\n\n");
}

import { leadingSummaryBoundary } from "./mode-contract.ts";
import { PLAN_MESSAGE_TYPE } from "./presentation.ts";
import type { ActiveImplementationPlan } from "./state.ts";

const PLAN_CONTEXT_MESSAGE_TYPE = "plan-mode-context";
export const PLAN_IMPLEMENTATION_CONTEXT_MESSAGE_TYPE = "plan-mode-implementation-context";
const PLAN_IMPLEMENTATION_HANDOFF_PREFIX =
	"Plan mode is now disabled. Full tool access is restored. Implement this proposed plan now:";
export const PLAN_HISTORY_IMPLEMENTATION_PROMPT = "Implement the plan.";
const PROPOSED_PLAN_PATTERN = /^<proposed_plan>[\t ]*\r?\n([\s\S]*?)\r?\n<\/proposed_plan>[\t ]*$/gm;

export type ProposedPlanParseResult =
	| { kind: "absent" }
	| { kind: "valid"; plan: string }
	| { kind: "empty" }
	| { kind: "multiple" }
	| { kind: "malformed" }
	| { kind: "unclosed" };

type SessionMessage = {
	role?: string;
	content?: unknown;
	stopReason?: string;
};

type TextBlock = {
	type?: string;
	text?: string;
};

export function parseProposedPlan(text: string): ProposedPlanParseResult {
	const openingCount = text.match(/<proposed_plan>/gi)?.length ?? 0;
	const closingCount = text.match(/<\/proposed_plan>/gi)?.length ?? 0;
	if (openingCount === 0 && closingCount === 0) return { kind: "absent" };
	if (openingCount > 1 || closingCount > 1) return { kind: "multiple" };
	if (openingCount === 1 && closingCount === 0) return { kind: "unclosed" };
	if (openingCount !== 1 || closingCount !== 1) return { kind: "malformed" };

	const matches = Array.from(text.matchAll(PROPOSED_PLAN_PATTERN));
	if (matches.length !== 1) return { kind: "malformed" };
	const plan = matches[0]![1]!.trim();
	return plan ? { kind: "valid", plan } : { kind: "empty" };
}

export function extractProposedPlan(text: string) {
	const result = parseProposedPlan(text);
	return result.kind === "valid" ? result.plan : undefined;
}

export function invalidPlanMessage(kind: "empty" | "multiple" | "malformed" | "unclosed") {
	const detail = {
		empty: "the block is empty",
		multiple: "more than one plan block was produced",
		malformed: "the tags must be on their own lines",
		unclosed: "the closing tag is missing",
	}[kind];
	return `Proposed plan is not ready: ${detail}. Continue Plan mode and produce one complete non-empty <proposed_plan> block.`;
}

export function latestAssistantText(messages: unknown) {
	if (!Array.isArray(messages)) return "";
	for (const entry of [...messages].reverse()) {
		const message = (entry as { message?: SessionMessage })?.message ?? (entry as SessionMessage);
		if (message?.role !== "assistant") continue;
		const text = messageText(message);
		if (text) return text;
	}
	return "";
}

export function latestAssistantStopReason(messages: unknown) {
	if (!Array.isArray(messages)) return undefined;
	for (const entry of [...messages].reverse()) {
		const message = (entry as { message?: SessionMessage })?.message ?? (entry as SessionMessage);
		if (message?.role === "assistant") return message.stopReason;
	}
	return undefined;
}

export function messageTextContent(message: unknown) {
	return messageText((message as { message?: SessionMessage })?.message ?? (message as SessionMessage));
}

/**
 * Messages that older versions saved to the session and nothing sends now: the context repeated per request and the
 * copy of a proposal for display. They are left out of every request, so this never changes what a request held.
 */
export function messageContainsLegacyPlanModeArtifact(message: unknown) {
	const { customType } = unwrapSessionMessage(message);
	return customType === PLAN_CONTEXT_MESSAGE_TYPE || customType === PLAN_MESSAGE_TYPE;
}

export function messageContainsPlanModeImplementationContextArtifact(message: unknown) {
	return unwrapSessionMessage(message).customType === PLAN_IMPLEMENTATION_CONTEXT_MESSAGE_TYPE;
}

/** Puts the exact plan back, behind the summaries, when neither the hand-off nor an earlier copy still shows it. */
export function injectActiveImplementationContext(messages: unknown[], activeImplementation: ActiveImplementationPlan) {
	const expectedContext = activeImplementationContextContent(activeImplementation);
	const shown = messages.some(
		(message) =>
			messageContainsExactPlanModeImplementationHandoff(message, activeImplementation.plan) ||
			(messageContainsPlanModeImplementationContextArtifact(message) &&
				unwrapSessionMessage(message).content === expectedContext),
	);
	if (shown) return messages;

	const insertionIndex = leadingSummaryBoundary(messages);
	const contextMessage = {
		role: "custom" as const,
		customType: PLAN_IMPLEMENTATION_CONTEXT_MESSAGE_TYPE,
		content: expectedContext,
		display: false,
		timestamp: activeImplementation.startedAt,
	};
	return [...messages.slice(0, insertionIndex), contextMessage, ...messages.slice(insertionIndex)];
}

function activeImplementationContextContent(activeImplementation: ActiveImplementationPlan) {
	return `[ACTIVE IMPLEMENTATION PLAN]\n\nThe user approved the exact implementation plan below. Continue following it until the user explicitly clears or supersedes it. The exact plan is the remainder of this message:\n\n${activeImplementation.plan}`;
}

export function messageContainsExactPlanModeImplementationHandoff(message: unknown, plan: string) {
	const candidate = unwrapSessionMessage(message);
	if (candidate.role !== "user") return false;
	return contentText(candidate.content).trim() === `${PLAN_IMPLEMENTATION_HANDOFF_PREFIX}\n\n${plan}`.trim();
}

function isSummaryMessage(message: unknown) {
	const role = unwrapSessionMessage(message)?.role;
	return role === "compactionSummary" || role === "branchSummary";
}

/** The session entry that remembers where this extension put a message into a request. */
export const SENT_CONTEXT_ENTRY_TYPE = "plan-mode-sent-context";

/** A message that a request held and the session doesn't: the plan put back, a contract or a decline. */
export interface SentContext {
	/** The latest summary at that time. The next one rewrites the history, and the message is gone with it. */
	summary: string;
	/** The message it followed, empty at the start of the history. */
	after: string;
	message: unknown;
}

function messageIdentity(message: unknown) {
	const { role, customType, timestamp, toolCallId, content } = unwrapSessionMessage(message);
	// Added messages may share a timestamp, so only their text tells them apart.
	return JSON.stringify([role, customType, timestamp, toolCallId, customType ? content : undefined]);
}

function latestSummary(messages: unknown[]) {
	const message = messages[leadingSummaryBoundary(messages) - 1];
	return isSummaryMessage(message) ? messageIdentity(message) : "";
}

/** What the branch remembers, oldest first. */
export function sentContext(branch: readonly unknown[]): SentContext[] {
	return branch.flatMap((entry) => {
		const { type, customType, data } = entry as { type?: string; customType?: string; data?: SentContext };
		return type === "custom" && customType === SENT_CONTEXT_ENTRY_TYPE && data ? [data] : [];
	});
}

/** Put every remembered message back where it was first sent. */
export function replaySentContext(messages: unknown[], sent: SentContext[]) {
	const summary = latestSummary(messages);
	const result = [...messages];
	const identities = result.map(messageIdentity);
	for (const record of sent) {
		if (record.summary !== summary) continue;
		const at = record.after ? identities.lastIndexOf(record.after) : -1;
		if (record.after && at < 0) continue;
		result.splice(at + 1, 0, record.message);
		identities.splice(at + 1, 0, messageIdentity(record.message));
	}
	return result;
}

/** What to remember of the messages that `added` holds, at their places in `messages`. */
export function newSentContext(messages: unknown[], added: (message: unknown) => boolean): SentContext[] {
	const summary = latestSummary(messages);
	return messages.flatMap((message, index) =>
		added(message) ? [{ summary, after: index ? messageIdentity(messages[index - 1]) : "", message }] : [],
	);
}

function unwrapSessionMessage(message: unknown) {
	const entry = message as { message?: unknown } | null | undefined;
	return (entry?.message ?? message ?? {}) as {
		role?: string;
		customType?: string;
		toolCallId?: string;
		timestamp?: number;
		content?: unknown;
	};
}

function messageText(message: SessionMessage) {
	return contentText(message.content);
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			const textBlock = block as TextBlock;
			return textBlock.type === "text" && typeof textBlock.text === "string" ? textBlock.text : "";
		})
		.filter(Boolean)
		.join("\n");
}

import { leadingSummaryBoundary } from "./mode-contract.ts";
import { AUTO_HANDOFF_MESSAGE_TYPE, PLAN_MESSAGE_TYPE } from "./presentation.ts";
import type { ActiveImplementationPlan } from "./state.ts";

const PLAN_CONTEXT_MESSAGE_TYPE = "plan-mode-context";
export const PLAN_IMPLEMENTATION_CONTEXT_MESSAGE_TYPE = "plan-mode-implementation-context";
export function formatImplementationHandoff(plan: string) {
	return `Plan mode is now disabled. Full tool access is restored. Implement this proposed plan now:\n\n${plan}`;
}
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

function messageContainsPlanModeImplementationContextArtifact(message: unknown) {
	return unwrapSessionMessage(message).customType === PLAN_IMPLEMENTATION_CONTEXT_MESSAGE_TYPE;
}

/** The newest of the summaries that open the history, if it was compacted or branched. */
export function latestSummary(messages: unknown[]) {
	const message = messages[leadingSummaryBoundary(messages) - 1];
	return isSummaryMessage(message) ? message : undefined;
}

/**
 * Puts the exact plan back when neither the hand-off nor an earlier copy still shows it. Right after a compaction it
 * goes behind the summaries, where the history is rewritten anyway, so the user's newest message stays last. Once the
 * model has answered since then, or without a summary, it goes to the end, so nothing that was sent moves.
 */
export function injectActiveImplementationContext(messages: unknown[], activeImplementation: ActiveImplementationPlan) {
	const expectedContext = activeImplementationContextContent(activeImplementation);
	const shown = messages.some(
		(message) =>
			messageContainsExactPlanModeImplementationHandoff(message, activeImplementation.plan) ||
			(messageContainsPlanModeImplementationContextArtifact(message) &&
				unwrapSessionMessage(message).content === expectedContext),
	);
	if (shown) return messages;

	const contextMessage = {
		role: "custom" as const,
		customType: PLAN_IMPLEMENTATION_CONTEXT_MESSAGE_TYPE,
		content: expectedContext,
		display: false,
		timestamp: activeImplementation.startedAt,
	};
	const behind = leadingSummaryBoundary(messages);
	const time = (message: unknown) => unwrapSessionMessage(message).timestamp ?? 0;
	// Kept messages are older than the compaction, an older branch summary right behind its own among them. A reply
	// that is newer was requested with everything before it.
	const compactedAt = Math.max(...messages.slice(0, behind).filter(isSummaryMessage).map(time));
	const sentSince = messages.some(
		(message) => unwrapSessionMessage(message).role === "assistant" && time(message) > compactedAt,
	);
	const at = latestSummary(messages) && !sentSince ? behind : messages.length;
	return [...messages.slice(0, at), contextMessage, ...messages.slice(at)];
}

function activeImplementationContextContent(activeImplementation: ActiveImplementationPlan) {
	return `[ACTIVE IMPLEMENTATION PLAN]\n\nThe user approved the exact implementation plan below. Continue following it until the user explicitly clears or supersedes it. The exact plan is the remainder of this message:\n\n${activeImplementation.plan}`;
}

/** Whether this is the hand-off of `plan`: the prompt of `/plan implement`, or the message of `/plan auto`. */
export function messageContainsExactPlanModeImplementationHandoff(message: unknown, plan: string) {
	const candidate = unwrapSessionMessage(message);
	if (candidate.customType === AUTO_HANDOFF_MESSAGE_TYPE) return candidate.details?.plan === plan;
	if (candidate.role !== "user") return false;
	return contentText(candidate.content).trim() === formatImplementationHandoff(plan).trim();
}

function isSummaryMessage(message: unknown) {
	const role = unwrapSessionMessage(message)?.role;
	return role === "compactionSummary" || role === "branchSummary";
}

/** What the model is told when a guaranteed plan is cleared or superseded. */
export const PLAN_CLEARED_MESSAGE = {
	customType: "plan-mode-plan-cleared",
	content:
		"The approved implementation plan no longer applies. Don't carry it out, also where it appears above, unless the user asks for it again.",
	display: false,
} as const;

export function unwrapSessionMessage(message: unknown) {
	const entry = message as { message?: unknown } | null | undefined;
	return (entry?.message ?? message ?? {}) as {
		role?: string;
		customType?: string;
		toolCallId?: string;
		timestamp?: number;
		content?: unknown;
		details?: { plan?: unknown };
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

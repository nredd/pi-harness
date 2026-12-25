/**
 * What the `context_with_system` hook adds to a request and the session doesn't hold: the plan put back, a mode
 * contract and a decline. Each is remembered in a session entry and put back in the same place, so nothing that was
 * sent is taken out or moved later.
 */
import { createHash } from "node:crypto";
import { isSummaryMessage, unwrapSessionMessage } from "./message-transform.ts";
import { leadingSummaryBoundary } from "./mode-contract.ts";

/** How many preceding messages a record holds. */
const ANCHORS = 4;

/** The session entry that remembers where this extension put a message into a request. */
export const SENT_CONTEXT_ENTRY_TYPE = "plan-mode-sent-context";

/** A message that a request held and the session doesn't: the plan put back, a contract or a decline. */
export interface SentContext {
	/** The latest summary at that time. The next one rewrites the history, and the message is gone with it. */
	summary: string;
	/**
	 * The messages it followed, nearest first, none at the start of the history. Another extension may add one for a
	 * single request or change its text later, so the nearest one that is still there places it.
	 */
	after: string[];
	message: unknown;
}

function messageKey(message: unknown) {
	const { role, customType, timestamp, toolCallId, content } = unwrapSessionMessage(message);
	// A custom message that started a run has another time live than in the session, so only its text counts.
	const key = JSON.stringify(customType ? [role, customType, content] : [role, timestamp, toolCallId]);
	// Records hold keys, and a custom message can be as long as a plan.
	return createHash("sha256").update(key).digest("base64");
}

/** Tell equal messages apart by how many of them came before. */
function identities(keys: string[]) {
	const seen = new Map<string, number>();
	return keys.map((key) => {
		const count = seen.get(key) ?? 0;
		seen.set(key, count + 1);
		return `${count} ${key}`;
	});
}

function latestSummary(messages: unknown[]) {
	const message = messages[leadingSummaryBoundary(messages) - 1];
	return isSummaryMessage(message) ? messageKey(message) : "";
}

/** What the branch remembers, oldest first. */
export function sentContext(branch: readonly unknown[]): SentContext[] {
	return branch.flatMap((entry) => {
		const { type, customType, data } = entry as { type?: string; customType?: string; data?: unknown };
		return type === "custom" && customType === SENT_CONTEXT_ENTRY_TYPE && isSentContext(data) ? [data] : [];
	});
}

function isSentContext(data: unknown): data is SentContext {
	const { summary, after, message } = (data ?? {}) as Partial<Record<keyof SentContext, unknown>>;
	return (
		typeof summary === "string" &&
		Array.isArray(after) &&
		after.every((key) => typeof key === "string") &&
		typeof message === "object" &&
		message !== null
	);
}

/** Put every remembered message back where it was first sent. */
export function replaySentContext(messages: unknown[], sent: SentContext[]) {
	const summary = latestSummary(messages);
	const result = [...messages];
	const keys = result.map(messageKey);
	for (const record of sent) {
		if (record.summary !== summary) continue;
		const ids = identities(keys);
		const anchor = record.after.find((id) => ids.includes(id));
		const at = anchor ? ids.indexOf(anchor) : -1;
		if (record.after.length > 0 && at < 0) continue;
		result.splice(at + 1, 0, record.message);
		keys.splice(at + 1, 0, messageKey(record.message));
	}
	return result;
}

/** What to remember of the messages that `added` holds, at their places in `messages`. */
export function newSentContext(messages: unknown[], added: (message: unknown) => boolean): SentContext[] {
	const summary = latestSummary(messages);
	const ids = identities(messages.map(messageKey));
	return messages.flatMap((message, index) =>
		added(message) ? [{ summary, after: ids.slice(Math.max(0, index - ANCHORS), index).reverse(), message }] : [],
	);
}

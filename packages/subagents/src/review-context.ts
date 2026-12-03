/**
 * review-context.ts — the root review evidence context every delegated session is told (#1593).
 *
 * `evidence.mjs` (preset `code-review` skill) needs a root-session Agent `Output file:`
 * anchor and `PI_REVIEW_ROOT_SESSION_ID`. A top-level agent's own transcript is that
 * anchor: it lives in the root session's `tasks/` directory. Its nested descendants are
 * handed the same context unchanged, so a whole branch prepares and reconciles evidence
 * against one root. Session-scoped by construction: it is a system prompt line, never a
 * process environment variable, so concurrent branches cannot see each other's.
 */

import type { AgentRecord } from "./types.ts";

export interface ReviewContext {
	/** The top-level agent's `.output` transcript, in the root session's `tasks/` directory. */
	anchor: string;
	/** The root pi session's id, exported as `PI_REVIEW_ROOT_SESSION_ID`. */
	rootSessionId: string;
}

/** Said instead of the context when the branch has no root transcript to anchor on. */
export const REVIEW_CONTEXT_UNAVAILABLE =
	"Review context: unavailable (this delegation has no root Agent transcript: transcripts are off, or it was not started by the Agent tool)";

/**
 * The context for `record`: its parent's, unchanged, for a nested child; its own
 * transcript under the root session for a top-level agent; undefined when there is none.
 */
export function reviewContextFor(
	record: Pick<AgentRecord, "parentAgentId" | "outputFile" | "rootSessionId">,
	parent: Pick<AgentRecord, "reviewContext"> | undefined,
): ReviewContext | undefined {
	if (record.parentAgentId !== undefined) return parent?.reviewContext;
	if (!record.outputFile || !record.rootSessionId) return undefined;
	return { anchor: record.outputFile, rootSessionId: record.rootSessionId };
}

/** The system prompt line for `context`, or the unavailable line. */
export function reviewContextLine(context: ReviewContext | undefined): string {
	return context
		? `Review context: root anchor ${context.anchor}; PI_REVIEW_ROOT_SESSION_ID=${context.rootSessionId}`
		: REVIEW_CONTEXT_UNAVAILABLE;
}

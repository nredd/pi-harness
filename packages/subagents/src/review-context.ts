/**
 * review-context.ts — the root review evidence context every delegated session is told (#1593).
 *
 * `evidence.mjs` (preset `code-review` skill) needs a native root-session task anchor
 * and `PI_REVIEW_ROOT_SESSION_ID`. The root session's `tasks/` directory is independent
 * of per-agent transcripts. Descendants are
 * handed the same context unchanged, so a whole branch prepares and reconciles evidence
 * against one root. Session-scoped by construction: it is a system prompt line, never a
 * process environment variable, so concurrent branches cannot see each other's.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { encodeCwd, sessionTaskDir, tempFallbackRoot } from "./output-file.ts";
import type { AgentRecord } from "./types.ts";

export interface ReviewContext {
	/** The root session's native task directory. */
	anchor: string;
	/** The root pi session's id, exported as `PI_REVIEW_ROOT_SESSION_ID`. */
	rootSessionId: string;
}

/** Older or synthetic hosts may supply no session ID. */
export const REVIEW_CONTEXT_UNAVAILABLE =
	"Review context: unavailable (no valid root session ID or native task storage)";

/**
 * Nested children inherit their owner’s context. Top-level tool, workflow and RPC
 * runs all anchor on the host session, even if their own transcript is disabled.
 */
export function reviewContextFor(
	record: Pick<AgentRecord, "parentAgentId" | "rootSessionId">,
	parent: Pick<AgentRecord, "reviewContext"> | undefined,
	rootCwd: string,
	hostSessionId?: string,
): ReviewContext | undefined {
	if (record.parentAgentId !== undefined) return parent?.reviewContext;
	const rootSessionId = record.rootSessionId ?? hostSessionId;
	if (!rootSessionId || !/^[a-z0-9][a-z0-9-]*$/i.test(rootSessionId)) return undefined;
	try {
		return { anchor: sessionTaskDir(rootCwd, rootSessionId), rootSessionId };
	} catch {
		// An unavailable state volume must not prevent tool, workflow or RPC delegation.
		try {
			const anchor = join(tempFallbackRoot(), encodeCwd(rootCwd), rootSessionId, "tasks");
			mkdirSync(anchor, { recursive: true });
			return { anchor, rootSessionId };
		} catch {
			return undefined;
		}
	}
}

/** The system prompt line for `context`, or the unavailable line. */
export function reviewContextLine(context: ReviewContext | undefined): string {
	return context
		? `Review context: root anchor ${context.anchor}; PI_REVIEW_ROOT_SESSION_ID=${context.rootSessionId}`
		: REVIEW_CONTEXT_UNAVAILABLE;
}

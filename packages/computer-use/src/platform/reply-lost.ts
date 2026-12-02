/** The code of a request that was written but whose reply will never be read. */
export const REPLY_LOST = "reply_lost";

/**
 * Mark a request already written whose reply will never be read: timed out, aborted, orphaned by a helper exit or
 * answered with garbage. The helper may have executed it, or part of it, so callers must treat its effect as unknown,
 * never replay it. `act_ui` stops that step as `unknown` and says not to replay it.
 * @param error What actually happened; kept as `cause`, and its message is kept.
 * @param create Builds the error to return from the message, for a client with its own error class.
 */
export function replyLost(
	error: unknown,
	create: (message: string) => Error = (message) => new Error(message),
): Error & { code: typeof REPLY_LOST } {
	const message = error instanceof Error ? error.message : String(error);
	return Object.assign(create(message), { code: REPLY_LOST as typeof REPLY_LOST, cause: error });
}

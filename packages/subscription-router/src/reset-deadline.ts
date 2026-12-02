/** Remaining milliseconds projected into a caller's current wall-clock frame. */
export type ResetDeadline = (wallNow: number) => number;

/** A relative budget ignores wall-clock corrections and never increases after observation. */
export function anchorElapsed(budget: number, started: number, monotonicNow: () => number): ResetDeadline {
	let remaining = budget;
	return (wallNow) => {
		remaining = Math.min(remaining, budget - Math.floor(monotonicNow() - started));
		return wallNow + remaining;
	};
}

/** Keep the provider's timestamp intact and retain only the shortest observed reset budget. */
export function anchorReset(
	resetAt: number,
	wallAtRead: number,
	monotonicAtRead: number,
	monotonicNow: () => number,
): ResetDeadline {
	let resetBudgetMs = resetAt - wallAtRead;
	return (wallNow) => {
		const elapsed = Math.floor(monotonicNow() - monotonicAtRead);
		// A forward step may shorten or expire the block. A later rollback cannot undo that.
		resetBudgetMs = Math.min(resetBudgetMs, elapsed + (resetAt - wallNow));
		return wallNow + (resetBudgetMs - elapsed);
	};
}

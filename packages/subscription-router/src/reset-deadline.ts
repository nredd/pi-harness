/** Remaining milliseconds projected into a caller's current wall-clock frame. */
export type ResetDeadline = (wallNow: number) => number;

/** Latch when wall and monotonic elapsed times differ by more than sampling jitter. */
export function trackClockDivergence(
	wallAtRead: number,
	monotonicAtRead: number,
	monotonicNow: () => number,
): (wallNow: number) => boolean {
	let unverified = false;
	return (wallNow) => {
		unverified ||= Math.abs(wallNow - wallAtRead - (monotonicNow() - monotonicAtRead)) > 200;
		return unverified;
	};
}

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
): ResetDeadline & { unverified(wallNow: number): boolean } {
	let resetBudgetMs = resetAt - wallAtRead;
	const unverified = trackClockDivergence(wallAtRead, monotonicAtRead, monotonicNow);
	const deadline = (wallNow: number) => {
		unverified(wallNow);
		const elapsed = Math.floor(monotonicNow() - monotonicAtRead);
		// A forward step may shorten or expire the block. A later rollback cannot undo that.
		resetBudgetMs = Math.min(resetBudgetMs, elapsed + (resetAt - wallNow));
		return wallNow + (resetBudgetMs - elapsed);
	};
	return Object.assign(deadline, { unverified });
}

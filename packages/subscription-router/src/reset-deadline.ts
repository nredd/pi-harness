/**
 * Remaining milliseconds projected into a caller's current wall-clock frame. A collected reset anchor
 * also reports whether the wall and monotonic clocks diverged since the read.
 */
export type ResetDeadline = ((wallNow: number) => number) & { unverified?(wallNow: number): boolean };

/** Sampling jitter tolerated between the wall and monotonic clocks. */
const CLOCK_SLACK_MS = 200;
/** Rate drift tolerated between the two clocks (0.1%), so NTP slewing over a long reset is not a divergence. */
const CLOCK_DRIFT = 0.001;

/**
 * Latch when wall and monotonic elapsed times differ by more than jitter plus rate drift. A latched anchor
 * cannot tell a suspended monotonic clock from a wall step, so its projection is no longer evidence.
 */
export function trackClockDivergence(
	wallAtRead: number,
	monotonicAtRead: number,
	monotonicNow: () => number,
): (wallNow: number) => boolean {
	let unverified = false;
	return (wallNow) => {
		const elapsed = monotonicNow() - monotonicAtRead;
		unverified ||= Math.abs(wallNow - wallAtRead - elapsed) > CLOCK_SLACK_MS + elapsed * CLOCK_DRIFT;
		return unverified;
	};
}

/** Whether `deadline` is a collected reset whose clocks diverged by `wallNow`. Observing latches it. */
export function unverifiedReset(deadline: ResetDeadline | undefined, wallNow: number): boolean {
	return deadline?.unverified?.(wallNow) === true;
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

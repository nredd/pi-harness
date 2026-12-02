import { FakeClock } from "@nredd/pi-test-lib/clock";
import { expect, it } from "vitest";
import { anchorElapsed, anchorReset, trackClockDivergence, unverifiedReset } from "../src/reset-deadline.ts";

// 200 ms of jitter plus 0.1% of 1000 ms elapsed.
const TOLERANCE_AFTER_1S = 201;

it("latches clock divergence outside the tolerance", () => {
	for (const jump of [-(TOLERANCE_AFTER_1S + 1), TOLERANCE_AFTER_1S + 1]) {
		const clock = new FakeClock();
		const unverified = trackClockDivergence(clock.now(), clock.monotonicNow(), clock.monotonicNow);
		clock.advance(1000);
		expect(unverified(clock.now())).toBe(false);
		clock.rollBackWall(-jump);
		expect(unverified(clock.now())).toBe(true);
		clock.rollBackWall(jump);
		expect(unverified(clock.now())).toBe(true);
	}
});

it("accepts clock divergence at the tolerance boundary", () => {
	for (const jump of [-TOLERANCE_AFTER_1S, TOLERANCE_AFTER_1S]) {
		const clock = new FakeClock();
		const unverified = trackClockDivergence(clock.now(), clock.monotonicNow(), clock.monotonicNow);
		clock.advance(1000);
		clock.rollBackWall(-jump);
		expect(unverified(clock.now())).toBe(false);
	}
});

it("tolerates rate drift over a long reset but not a suspend", () => {
	const week = 7 * 24 * 3_600_000;
	let wall = 0;
	let monotonic = 0;
	const unverified = trackClockDivergence(0, 0, () => monotonic);
	// 500 ppm drift over a week: about five minutes, inside 0.1% of elapsed.
	monotonic = week;
	wall = week + week * 0.0005;
	expect(unverified(wall)).toBe(false);
	// A ten-minute suspend the monotonic clock missed exceeds it.
	wall += 10 * 60_000;
	expect(unverified(wall)).toBe(true);
});

it("reports only collected reset anchors as unverified", () => {
	const clock = new FakeClock();
	const reset = anchorReset(clock.now() + 60_000, clock.now(), clock.monotonicNow(), clock.monotonicNow);
	const backoff = anchorElapsed(60_000, clock.monotonicNow(), clock.monotonicNow);
	clock.rollBackWall(1000);
	expect(unverifiedReset(undefined, clock.now())).toBe(false);
	expect(unverifiedReset(backoff, clock.now())).toBe(false);
	expect(unverifiedReset(reset, clock.now())).toBe(true);
});

it("keeps a ticking clock verified for the whole reset", () => {
	const clock = new FakeClock();
	const deadline = anchorReset(clock.now() + 60_000, clock.now(), clock.monotonicNow(), clock.monotonicNow);
	clock.advance(59_999);
	expect(deadline(clock.now())).toBe(clock.now() + 1);
	expect(deadline.unverified(clock.now())).toBe(false);
});

it("exposes a latched unverified reset after a paused clock", () => {
	const clock = new FakeClock();
	const deadline = anchorReset(clock.now() + 60_000, clock.now(), clock.monotonicNow(), clock.monotonicNow);
	clock.rollBackWall(-1000);
	deadline(clock.now());
	expect(deadline.unverified(clock.now())).toBe(true);
	clock.rollBackWall(1000);
	expect(deadline.unverified(clock.now())).toBe(true);
});

it("floors elapsed milliseconds before projecting the wall deadline", () => {
	let monotonic = 10.25;
	const deadline = anchorReset(1100, 1000, monotonic, () => monotonic);
	monotonic += 1.75;
	expect(deadline(900)).toBe(999);
	monotonic += 0.25;
	expect(deadline(900)).toBe(998);
});

it("ratchets to the smallest budget observed, including at expiry", () => {
	let monotonic = 10;
	const deadline = anchorReset(1100, 1000, monotonic, () => monotonic);
	monotonic += 20;
	expect(deadline(1060)).toBe(1100);
	expect(deadline(1000)).toBe(1040);
	expect(deadline(1100)).toBe(1100);
	expect(deadline(900)).toBe(900);
	monotonic += 1;
	expect(deadline(900)).toBe(899);
});

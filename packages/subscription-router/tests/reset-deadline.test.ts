import { FakeClock } from "@nredd/pi-test-lib/clock";
import { expect, it } from "vitest";
import { anchorReset, trackClockDivergence } from "../src/reset-deadline.ts";

it("latches clock divergence outside the tolerance", () => {
	for (const jump of [-201, 201]) {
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
	for (const jump of [-200, 200]) {
		const clock = new FakeClock();
		const unverified = trackClockDivergence(clock.now(), clock.monotonicNow(), clock.monotonicNow);
		clock.advance(1000);
		clock.rollBackWall(-jump);
		expect(unverified(clock.now())).toBe(false);
	}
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

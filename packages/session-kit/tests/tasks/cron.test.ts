import { describe, expect, it } from "vitest";
import { nextCronRun, parseCron } from "../../src/tasks/cron.ts";

describe("cron parser and scheduler", () => {
	it("parses wildcards, steps, ranges, lists, and Sunday=7 alias", () => {
		const sched = parseCron("*/15 9-17 1,15 1-6/2 0,7");
		expect([...sched.minutes]).toEqual([0, 15, 30, 45]);
		expect([...sched.hours]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
		expect([...sched.daysOfMonth]).toEqual([1, 15]);
		expect([...sched.months]).toEqual([1, 3, 5]);
		expect([...sched.daysOfWeek]).toEqual([0]);
		expect(sched.domWildcard).toBe(false);
		expect(sched.dowWildcard).toBe(false);

		const steppedSingle = parseCron("5/20 * * * *");
		expect([...steppedSingle.minutes]).toEqual([5, 25, 45]);
	});

	it("rejects malformed cron expressions and out-of-bounds fields", () => {
		expect(() => parseCron("* * *")).toThrow("5 fields");
		expect(() => parseCron("*/0 * * * *")).toThrow("Invalid cron minute step");
		expect(() => parseCron("1/2/3 * * * *")).toThrow("Invalid cron minute token");
		expect(() => parseCron("/5 * * * *")).toThrow("Invalid cron minute token");
		expect(() => parseCron("1-2-3 * * * *")).toThrow("Invalid cron minute range");
		expect(() => parseCron("60 * * * *")).toThrow("out of bounds");
		expect(() => parseCron("10-5 * * * *")).toThrow("out of bounds");
		expect(() => parseCron("* 24 * * *")).toThrow("out of bounds");
		expect(() => parseCron("* * 0 * *")).toThrow("out of bounds");
		expect(() => parseCron("* * * 13 *")).toThrow("out of bounds");
		expect(() => parseCron("* * * * 8")).toThrow("out of bounds");
	});

	it("computes the next matching run for wildcard, dom-only, dow-only, and dom+dow OR semantics", () => {
		const base = new Date(2026, 0, 1, 10, 15, 30).getTime(); // Thu Jan 1 2026 10:15:30

		const everyMin = parseCron("* * * * *");
		const nextEvery = nextCronRun(everyMin, base);
		expect(nextEvery).toBe(new Date(2026, 0, 1, 10, 16, 0).getTime());

		const domOnly = parseCron("0 12 2 1 *");
		expect(nextCronRun(domOnly, base)).toBe(new Date(2026, 0, 2, 12, 0, 0).getTime());

		const dowOnly = parseCron("30 8 * * 5"); // Friday
		expect(nextCronRun(dowOnly, base)).toBe(new Date(2026, 0, 2, 8, 30, 0).getTime());

		// Both dom (10th) and dow (Friday = Jan 2) specified: OR semantics -> Jan 2 matches first.
		const both = parseCron("0 9 10 1 5");
		expect(nextCronRun(both, base)).toBe(new Date(2026, 0, 2, 9, 0, 0).getTime());
	});

	it("returns undefined for impossible calendar dates like February 30", () => {
		const impossible = parseCron("0 0 30 2 *");
		expect(nextCronRun(impossible, new Date(2026, 0, 1, 0, 0, 0).getTime())).toBeUndefined();
	});
});

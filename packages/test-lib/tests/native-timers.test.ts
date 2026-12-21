import { expect, it } from "vitest";
import { freezeNativeTimers } from "../src/native-timers.ts";

it("freezes positive deadlines and preserves native zero-delay turns", async () => {
	const real = { setTimeout, setInterval };
	const restore = freezeNativeTimers();
	let fired = 0;
	try {
		const timeout = setTimeout(() => fired++, 1);
		using interval = setInterval(() => fired++, 1);
		expect(timeout.hasRef()).toBe(true);
		expect(timeout.unref().hasRef()).toBe(false);
		expect(timeout.ref().refresh()).toBe(timeout);
		expect(timeout.hasRef()).toBe(true);
		expect(Number(timeout)).toBeLessThan(0);
		await new Promise<void>((resolve) => setTimeout(resolve));
		await new Promise<void>((resolve) => {
			const zero = setInterval(() => {
				clearInterval(zero);
				resolve();
			}, 0);
		});
		expect(fired).toBe(0);
		clearInterval(Number(timeout));
		clearTimeout(interval);
		interval.refresh();
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		expect(fired).toBe(0);
	} finally {
		restore();
	}
	expect(setTimeout).toBe(real.setTimeout);
	expect(setInterval).toBe(real.setInterval);
});

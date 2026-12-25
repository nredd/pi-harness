import { expect, it, vi } from "vitest";
import { collector, reachable, recordDraws } from "../src/retention.ts";

it("counts each object that is still held once", async () => {
	const held = { name: "held" };
	const refs = [new WeakRef(held), new WeakRef(held)];
	for (let n = 0; n < 40; n++) refs.push(new WeakRef({ name: `${n}` }));
	const left = await reachable(refs);
	expect(left).toBeGreaterThanOrEqual(1);
	// An engine's stack can still point at the last few.
	expect(left).toBeLessThanOrEqual(6);
	expect(held.name).toBe("held");
});

it("collects with Bun's own call where there is one, else with Node's", () => {
	const gc = vi.fn();
	collector({ Bun: { gc } })();
	expect(gc).toHaveBeenCalledWith(true);
	// Bun has no other one.
	expect(typeof collector({})).toBe("Bun" in globalThis ? "undefined" : "function");
});

it("records what a renderer draws and whether it got its last component", () => {
	const { record, renderer } = recordDraws((name: string, _context: { lastComponent?: object }) => ({ name }));
	const first = renderer("first", {});
	renderer("second", { lastComponent: first });
	renderer("third", { lastComponent: first });
	expect(record.drawn).toHaveLength(3);
	expect(record.handed).toEqual([true, true, false]);
});

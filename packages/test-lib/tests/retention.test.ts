import vm from "node:vm";
import { expect, it, onTestFinished, vi } from "vitest";
import { collector, DRAWS, reachable, recordDraws, STRAYS } from "../src/retention.ts";

it("counts each object that is still held once", async () => {
	const held = { name: "held" };
	const refs = [new WeakRef(held), new WeakRef(held)];
	for (let n = 0; n < DRAWS; n++) refs.push(new WeakRef({ name: `${n}` }));
	const left = await reachable(refs);
	expect(left).toBeGreaterThanOrEqual(1);
	expect(left).toBeLessThanOrEqual(STRAYS);
	expect(held.name).toBe("held");
});

it("tells a leak of every tenth object from strays", async () => {
	const kept: object[] = [];
	const refs = Array.from({ length: DRAWS }, (_, n) => {
		const object = { n };
		if (n % 10 === 0) kept.push(object);
		return new WeakRef(object);
	});
	expect(await reachable(refs)).toBeGreaterThan(STRAYS);
	expect(kept).toHaveLength(DRAWS / 10);
});

it("collects with Bun's own call where there is one, else with Node's", () => {
	// Which engine gives a new context a `gc` varies (Bun 1.4 does not, Bun 1.5 does), so stand in for Node's.
	const nodeGc = vi.fn();
	const context = vi.spyOn(vm, "runInNewContext").mockReturnValue(nodeGc);
	onTestFinished(() => context.mockRestore());
	const gc = vi.fn();
	collector({ Bun: { gc } })();
	expect(gc).toHaveBeenCalledWith(true);
	expect(context).not.toHaveBeenCalled();
	collector({})();
	expect(context).toHaveBeenCalledWith("globalThis.gc");
	expect(nodeGc).toHaveBeenCalledOnce();
});

it("records what a renderer draws and whether it got its last component", () => {
	const { record, renderer } = recordDraws((name: string, _context: { lastComponent?: object }) => ({ name }));
	const first = renderer("first", {});
	renderer("second", { lastComponent: first });
	renderer("third", { lastComponent: first });
	expect(record.drawn).toHaveLength(3);
	expect(record.handed).toEqual([true, true, false]);
});
